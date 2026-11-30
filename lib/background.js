/**
 * Background tasks: a command that does not exit, and the four tools around it.
 *
 * `shell` blocks until the process ends, which is right for a build and wrong
 * for a dev server. The host owns these children (`ctx.process.background.*`),
 * writes their output to `.z1/bg/<id>/out.log` and keeps the record beside it;
 * this module owns the *words*. Nothing here touches the disk: a worker runs
 * under Node's permission model, and a per-chunk RPC per 64 KiB of server output
 * would be a request storm.
 *
 * The cursor is **bytes**, absolute over the whole stream — not characters, not
 * file-relative. `background.output` returns the head of the range at `cursor`,
 * echoes the cursor it was given, names how much a compaction dropped, and says
 * whether more is available. Text here is the model's whole view of a task, so
 * every row and every status line is one line, escaped, and carries the exit code
 * or signal rather than a bare "exited".
 *
 * A reply is **text, never an object**: `z1.tool.background` closes the turn
 * when every result of a step parses to `{ status: "running", runId }`, and a
 * background task's work is not handed off — the model keeps working while it
 * runs. This is the one shape decision a reviewer is likely to "improve" into a
 * bug.
 *
 * @module z1-tools/background
 */

import { fail, optionalBoolean, optionalInteger, optionalString, stringArg } from './args.js'
import { displayPath, ensureWorkspaceRoot, resolvePath, workspaceRoot } from './paths.js'

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error)
}

/** Bytes returned by one `background.output` call unless the caller asks for less. */
export const MAX_OUTPUT_CHUNK = 64 * 1024
/** The host's hard ceiling for one read; a larger `limit` is clamped with a note. */
export const MAX_OUTPUT_LIMIT = 1024 * 1024
/** Tasks the host lets one runtime run at once; the refusal names the way out. */
export const MAX_TASKS = 16
/** Largest `background.list` row, so one noisy argv cannot dominate a listing. */
const MAX_ROW_CHARS = 200
/** Part of a row reserved for the command itself. */
const MAX_COMMAND_CHARS = 110
/** Signals `background.stop` accepts; the host enforces the same list. */
export const SIGNALS = ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGQUIT']
/** Finished tasks shown by default, newest first. */
const RECENT_FINISHED = 5
/** Environment variable names the host will accept. */
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function isSignalName(value) {
	return typeof value === 'string' && SIGNALS.includes(value)
}

/** `exited (code N)` / `killed (SIGTERM)` / `orphaned`; a signal beats a null code. */
function statusLine(snapshot) {
	if (snapshot.status === 'running') return `running (pid ${String(snapshot.pid ?? '?')})`
	if (snapshot.status === 'stopping') {
		return `stopping (${snapshot.killSignal ?? 'SIGTERM'} sent, pid ${String(snapshot.pid ?? '?')})`
	}
	if (snapshot.status === 'orphaned') {
		return `orphaned${typeof snapshot.signal === 'string' ? ` (${snapshot.signal})` : ''}`
	}
	if (snapshot.status === 'killed') {
		return `killed (${snapshot.signal ?? snapshot.killSignal ?? 'signal'})`
	}
	if (typeof snapshot.signal === 'string' && snapshot.signal.length > 0) {
		return `exited (${snapshot.signal})`
	}
	return `exited (code ${snapshot.exitCode === null || snapshot.exitCode === undefined ? '?' : String(snapshot.exitCode)})`
}

/** The compact form a list row uses, extended with `orphaned`. */
function compactStatus(snapshot) {
	const pid = snapshot.pid === undefined ? '' : ` pid=${String(snapshot.pid)}`
	if (snapshot.status === 'running') return `running${pid}`
	if (snapshot.status === 'stopping') return `stopping (${snapshot.killSignal ?? 'SIGTERM'} sent)${pid}`
	if (snapshot.status === 'orphaned') return `orphaned${pid}`
	if (snapshot.status === 'killed') {
		return `killed (${snapshot.signal ?? snapshot.killSignal ?? 'signal'})${pid}`
	}
	if (typeof snapshot.signal === 'string' && snapshot.signal.length > 0) {
		return `exited (${snapshot.signal})${pid}`
	}
	const code = snapshot.exitCode === null || snapshot.exitCode === undefined ? '?' : String(snapshot.exitCode)
	return `exited (code ${code})${pid}`
}

/** `12s`, `3m`, `2h`, `4d` — one token, monotonic. */
function formatAge(startedAt, now = Date.now()) {
	const ms = Math.max(0, now - startedAt)
	if (ms < 60_000) return `${String(Math.floor(ms / 1000))}s`
	if (ms < 3_600_000) return `${String(Math.floor(ms / 60_000))}m`
	if (ms < 86_400_000) return `${String(Math.floor(ms / 3_600_000))}h`
	return `${String(Math.floor(ms / 86_400_000))}d`
}

/** `512`, `1.2k`, `256k`, `1.1M` — bytes now, which is the cursor's own unit. */
function formatBytes(count) {
	if (!Number.isFinite(count) || count < 0) return '?'
	if (count < 1000) return String(count)
	if (count < 1000 * 1000) return `${(count / 1000).toFixed(count < 100_000 ? 1 : 0)}k`
	return `${(count / 1_000_000).toFixed(1)}M`
}

/**
 * Make arbitrary argv printable on one line.
 *
 * Newlines, tabs, ESC and other control characters become visible escapes, so a
 * `node -e` heredoc or an ANSI-coloured server banner cannot turn one task into
 * forty rows or smuggle terminal control into the transcript.
 */
function escapeOneLine(text, max = MAX_COMMAND_CHARS) {
	let out = ''
	for (const char of text) {
		const code = char.codePointAt(0)
		let piece = char
		if (code === 0x0a) piece = '\\n'
		else if (code === 0x0d) piece = '\\r'
		else if (code === 0x09) piece = '\\t'
		else if (code === 0x1b) piece = '\\e'
		else if (code < 0x20 || code === 0x7f) piece = `\\x${code.toString(16).padStart(2, '0')}`
		else if (code === 0x2028) piece = '\\u2028'
		else if (code === 0x2029) piece = '\\u2029'
		if (out.length + piece.length > max) return `${out}…`
		out += piece
	}
	return out
}

/** `a b` as `"a b"`, so a row can be read back as an argv. */
function quoteArg(arg) {
	return /^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)
}

function commandLine(snapshot, max = MAX_COMMAND_CHARS) {
	const parts = [snapshot.command, ...(snapshot.args ?? [])]
	return escapeOneLine(parts.map(quoteArg).join(' '), max)
}

function exitSummary(snapshot) {
	if (snapshot.status === 'running' || snapshot.status === 'stopping') return 'running'
	return statusLine(snapshot)
}

/** `cwd .` inside the workspace, the display path otherwise. */
function cwdNote(ctx, cwd) {
	return cwd === workspaceRoot(ctx) ? 'cwd .' : `cwd ${displayPath(ctx, cwd)}`
}

/** The reader's own cursor, returned bytes, and the absolute end. */
function rangeNote(snapshot, from) {
	// The range actually served: `next` minus the bytes handed back. For a
	// truncated read that is the retained head, not the caller's cursor, so the
	// arithmetic in the reply can be checked by hand.
	const returned = Buffer.byteLength(snapshot.output ?? '')
	const startsAt = Math.max(0, snapshot.cursor - returned)
	if (snapshot.more === true) {
		return `cursor ${String(startsAt)}→${String(snapshot.cursor)} of ${String(snapshot.size)} bytes · more: call again with {"id":"${snapshot.id}","cursor":${String(snapshot.cursor)}}`
	}
	return `cursor ${String(startsAt)}→${String(snapshot.cursor)} of ${String(snapshot.size)} bytes · end of output`
}

/**
 * Turn a host refusal into the `E_*` line the model must act on.
 *
 * The host's message already carries its code (`E_TOO_MANY …`), because the code
 * is lost across the RPC boundary and the message is the only channel. Every
 * line names the tool, the code, the fact and the next call — a refusal that is
 * a dead end is a bug.
 */
function refuseStart(error) {
	const message = errorMessage(error)
	if (message.startsWith('E_TOO_MANY')) {
		const count = /(\d+)/.exec(message)?.[1] ?? String(MAX_TASKS)
		fail(
			`background.start: E_TOO_MANY ${count} tasks are already running · stop one with background.stop, or read them with background.list`,
		)
	}
	if (message.startsWith('E_NO_SPAWN')) fail(`background.start: ${message}`)
	if (message.startsWith('E_ENV')) fail(`background.start: ${message}`)
	if (message.startsWith('E_ARG')) fail(message.replace(/^E_ARG /, 'background.start: E_ARG '))
	fail(`background.start failed: ${message}`)
}

function refuseTask(tool, error, next) {
	const message = errorMessage(error)
	if (message.startsWith('E_UNKNOWN_ID')) fail(`${tool}: ${message} · ${next}`)
	if (message.startsWith('E_CURSOR')) fail('background.output.cursor must be at least 0')
	if (message.startsWith('E_LIMIT')) fail('background.output.limit must be at least 1')
	if (message.startsWith('E_ARG')) fail(message.replace(/^E_ARG /, `${tool}: E_ARG `))
	fail(`${tool} failed: ${message}`)
}

export async function startTool(ctx, raw) {
	const command = stringArg(raw, 'command', 'background.start')
	// Identical to `shell.args`: a non-string is a caller bug, not something to
	// drop on the floor (dropping it silently changes the command).
	const args = raw['args']
	if (args !== undefined && (!Array.isArray(args) || args.some((entry) => typeof entry !== 'string'))) {
		fail('background.start.args must be an array of strings')
	}
	const env = raw['env']
	if (env !== undefined) {
		if (env === null || typeof env !== 'object' || Array.isArray(env)) {
			fail('background.start.env must be an object of string values')
		}
		for (const [key, value] of Object.entries(env)) {
			if (typeof value !== 'string') fail(`background.start.env.${key} must be a string`)
			if (!ENV_KEY.test(key)) fail(`background.start.env.${key} is not a variable name`)
		}
	}
	// Same containment as every other path a tool accepts, and the default goes
	// through it too: the workspace (real path), never the module dir. A dev
	// server started in the module dir serves the wrong tree.
	let cwd
	try {
		cwd =
			raw['cwd'] === undefined
				? await resolvePath(ctx, '.', 'background.start.cwd')
				: await resolvePath(ctx, raw['cwd'], 'background.start.cwd')
	} catch (error) {
		const message = errorMessage(error)
		if (message.startsWith('path escapes workspace: ')) {
			fail(`background.start: E_PATH ${message} · cwd must be inside the workspace`)
		}
		throw error
	}

	// Warning only: the same command twice is usually a loop, not an intent, but
	// two servers on different ports are legitimate.
	let duplicate
	try {
		const running = await ctx.process.background.list()
		duplicate = running.find(
			(task) =>
				(task.status === 'running' || task.status === 'stopping') &&
				task.command === command &&
				JSON.stringify(task.args ?? []) === JSON.stringify(args ?? []) &&
				(task.cwd === undefined || task.cwd === cwd),
		)
	} catch {
		duplicate = undefined
	}

	let snapshot
	try {
		snapshot = await ctx.process.background.start({
			command,
			args: args ?? [],
			cwd,
			...(env === undefined ? {} : { env }),
		})
	} catch (error) {
		refuseStart(error)
	}

	// A command that cannot start (port taken, missing binary) exits within a few
	// milliseconds; the host waits out that grace (200 ms) so the failure is
	// reported in this one reply instead of after a wasted poll.
	const cwdLine = cwdNote(ctx, cwd)
	const dupNote =
		duplicate === undefined
			? []
			: [
					`note: ${duplicate.id} is already running the same command (pid ${String(duplicate.pid ?? '?')}); read it with background.output {"id":"${duplicate.id}"}`,
				]

	if (snapshot.status !== 'running' && snapshot.status !== 'stopping') {
		const body = String(snapshot.output ?? '').replace(/\n$/, '')
		return [
			`${snapshot.id} — ${statusLine(snapshot)} shortly after start`,
			`${commandLine(snapshot)} · ${cwdLine}`,
			body.length === 0 ? '(no output)' : `---\n${body}`,
			...dupNote,
		].join('\n')
	}

	return [
		`started ${snapshot.id} — ${statusLine(snapshot)}`,
		`${commandLine(snapshot)} · ${cwdLine}`,
		`read it with background.output {"id":"${snapshot.id}"}; stop it with background.stop {"id":"${snapshot.id}"}; all tasks: background.list`,
		...dupNote,
	].join('\n')
}

export async function outputTool(ctx, raw) {
	const id = stringArg(raw, 'id', 'background.output')
	// Integers only: `Number('5')` and `Number(1.5)` would silently read the
	// wrong offset, and a negative cursor would be clamped instead of refused.
	const cursor = optionalInteger(raw, 'cursor', 'background.output', 0, Number.MAX_SAFE_INTEGER)
	const requestedLimit = optionalInteger(raw, 'limit', 'background.output', 1, Number.MAX_SAFE_INTEGER)
	const limit = requestedLimit === undefined ? MAX_OUTPUT_CHUNK : Math.min(requestedLimit, MAX_OUTPUT_LIMIT)

	let snapshot
	try {
		snapshot = await ctx.process.background.output({
			id,
			...(cursor === undefined ? {} : { cursor }),
			...(limit === undefined ? {} : { limit }),
		})
	} catch (error) {
		refuseTask('background.output', error, 'background.list shows the ids')
	}

	const from = cursor ?? 0
	const notes = []
	// Ordered the same way every time: past-the-end, truncated, capped, then
	// the range.
	if (from > snapshot.size) notes.push(`cursor ${String(from)} was past the end (${String(snapshot.size)} bytes)`)
	if (snapshot.truncated === true) {
		notes.push(
			`cursor ${String(from)} was before the retained output; ${String(snapshot.droppedBytes ?? 0)} bytes dropped from the head`,
		)
	}
	if (requestedLimit !== undefined && requestedLimit > MAX_OUTPUT_LIMIT) {
		notes.push(`limit capped at ${String(MAX_OUTPUT_LIMIT)} bytes`)
	}
	if (typeof snapshot.missingBytes === 'number' && snapshot.missingBytes > 0) {
		notes.push(`out.log is shorter than its record; ${String(snapshot.missingBytes)} bytes are missing`)
	}
	notes.push(rangeNote(snapshot))

	const body = String(snapshot.output ?? '')
	return [
		`${snapshot.id} — ${statusLine(snapshot)}`,
		notes.join(' · '),
		'---',
		// Never trim the body: a chunk that ends on a newline would lose a
		// character the cursor has already advanced over.
		body.length === 0 ? '(no new output)' : body,
	].join('\n')
}

export async function stopTool(ctx, raw) {
	const id = stringArg(raw, 'id', 'background.stop')
	const signal = optionalString(raw, 'signal', 'background.stop')
	if (signal !== undefined && !isSignalName(signal)) {
		fail(`background.stop.signal must be one of ${SIGNALS.join(', ')}`)
	}
	let snapshot
	try {
		snapshot = await ctx.process.background.stop({
			id,
			...(signal === undefined ? {} : { signal }),
		})
	} catch (error) {
		refuseTask('background.stop', error, 'background.list shows the ids')
	}

	// A signal is a request, not a death certificate. The host waits 400 ms for
	// the fact before answering, so the common case is one clean line.
	const sent = signal ?? snapshot.killSignal ?? 'SIGTERM'
	if (snapshot.endedAt !== null && snapshot.endedAt !== undefined) {
		if (snapshot.killSignal === null || snapshot.killSignal === undefined) {
			return `${snapshot.id} — already ${exitSummary(snapshot)} before the signal`
		}
		return `${snapshot.id} — ${statusLine(snapshot)}`
	}
	const check = `check with background.output {"id":"${snapshot.id}"}`
	return [
		`${snapshot.id} — stopping (${sent} sent, pid ${String(snapshot.pid ?? '?')})`,
		sent === 'SIGKILL'
			? `SIGKILL delivered; the process has not exited yet — ${check}`
			: `SIGKILL is sent automatically after 2 s if it ignores the signal; ${check}`,
	].join('\n')
}

export async function listTool(ctx, raw) {
	// The row's `cwd=` label is a display path, which needs the workspace's real
	// root; a `background.list` before any path-taking call must not throw just
	// because nothing has resolved it yet.
	await ensureWorkspaceRoot(ctx)
	const all = optionalBoolean(raw ?? {}, 'all', 'background.list') === true
	const limit = optionalInteger(raw ?? {}, 'limit', 'background.list', 1, 200)
	let tasks
	try {
		tasks = await ctx.process.background.list()
	} catch (error) {
		fail(`background.list failed: ${errorMessage(error)}`)
	}
	if (tasks.length === 0) return 'no background tasks'

	const running = tasks.filter((task) => task.status === 'running' || task.status === 'stopping')
	const finished = tasks
		.filter((task) => task.status !== 'running' && task.status !== 'stopping')
		.sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0))
	const keepFinished = limit ?? (all ? undefined : RECENT_FINISHED)
	// `limit` bounds the rows with or without `all`; `all` alone means every
	// finished task. One row per task either way, capped by MAX_ROW_CHARS.
	const shownFinished = keepFinished === undefined ? finished : finished.slice(-keepFinished)
	const omitted = finished.length - shownFinished.length
	const rows = [...running, ...shownFinished]
	const now = Date.now()

	const lines = rows.map((task) => {
		const id = escapeOneLine(task.id, 40)
		const cwd = task.cwd === undefined ? '' : ` cwd=${escapeOneLine(displayPath(ctx, task.cwd), 40)}`
		const age = ` age=${formatAge(task.startedAt, now)}`
		const out = ` out=${formatBytes(task.size ?? 0)}`
		const bin = (task.binaryChunks ?? 0) > 0 ? ` bin=${String(task.binaryChunks)}` : ''
		const row = `${id} ${compactStatus(task)}${age}${out}${bin}${cwd} · ${commandLine(task, MAX_COMMAND_CHARS)}`
		if (row.length <= MAX_ROW_CHARS) return row
		// Cut whole code points only: half of a surrogate pair is not printable.
		let cut = MAX_ROW_CHARS - 1
		const code = row.charCodeAt(cut)
		if (code >= 0xdc00 && code <= 0xdfff) cut -= 1
		return `${row.slice(0, cut)}…`
	})

	if (omitted > 0) {
		lines.push(
			all
				? `… ${String(omitted)} finished task${omitted === 1 ? '' : 's'} omitted (limit ${String(keepFinished)}; pass a larger limit for more)`
				: `… ${String(omitted)} finished task${omitted === 1 ? '' : 's'} omitted (showing the last ${String(keepFinished)}; pass {"all":true} for every task)`,
		)
	}
	const first = running[0]
	if (first !== undefined) {
		lines.push(`stop one with background.stop {"id":"${first.id}"}`)
	}
	return lines.join('\n')
}
