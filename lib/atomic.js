/**
 * The one atomic write, the one exclusive lock, and the escaping every tool
 * result shares.
 *
 * These used to live in `lib/meta.js` beside `todo.write`; the workspace plan
 * needs exactly the same behaviour, and a copy would be a second implementation
 * of the only atomic write (and the only terminal-safe rendering) in the
 * module. This file owns them:
 *
 * - `writeAtomic` never truncates the target: the broker writes a sibling temp
 *   file, a one-shot helper chmods it to 0600 and renames it over the target,
 *   and a failed rename removes the temp. A crash therefore leaves the previous
 *   document intact instead of a half-written one. `.z1` is created 0700 when
 *   it did not exist.
 * - `withLockFile` is the mutual exclusion the rename cannot give: a lock file
 *   created with the exclusive flag (`open(path, 'wx')`), so two processes that
 *   want to read-validate-write the same document cannot both pass the check.
 *   One-shot helpers cannot hold a lock across a caller's work, so the lock is
 *   a *file*: acquired by one helper invocation, released by another, and
 *   presumed abandoned only when it is old enough that no live writer could
 *   still own it (see `LOCK_STALE_MS`).
 * - `readRaw` turns a missing file into `null` and any other failure into one
 *   line naming the *display* path, so a caller never has to paste a stack.
 * - `hashFileBytes` hashes the bytes on disk, and `contentHash` hashes a
 *   string: a file the broker decoded lossily has bytes no string reproduces,
 *   so a recorded digest must come from the former.
 * - `safe` escapes terminal control characters, C0/C1, the two Unicode line
 *   separators U+2028/U+2029, bidi overrides and zero-width marks (`\u001b`,
 *   `\u202e`), so a hand-edited state file cannot drive the terminal a tool
 *   result is printed to. U+2028/U+2029 are in that class because a JSON
 *   string may carry them raw and plenty of renderers treat them as a newline:
 *   unescaped, a task title could forge whole rows of a rendered document.
 * - `clip` shortens display text and says how much it dropped.
 *
 * Modes: a state file is `0600` and a directory created for it is `0700`.
 *
 * @module z1-tools/atomic
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { causeDetail, errorMessage, fail } from './args.js'
import { runHelper, runHelperResult } from './host.js'

/** Mode of every state file these tools write. */
export const FILE_MODE = 0o600
/** Mode of a `.z1` directory created for that state. */
export const DIR_MODE = 0o700

/**
 * How long a writer waits for a lock file before it gives up.
 *
 * The critical section it is waiting for is a read plus one write of at most
 * `MAX_PLAN_FILE_BYTES` through a handful of child processes, which takes a
 * fraction of a second; three seconds is generous for that and still short
 * enough that a caller is not left hanging.
 */
export const LOCK_WAIT_MS = 3000
/** How long the lock helper sleeps between attempts, in its own process. */
export const LOCK_RETRY_MS = 25
/**
 * A lock file older than this is presumed abandoned and is broken.
 *
 * It is deliberately far longer than `LOCK_WAIT_MS`: a caller only breaks a
 * lock it never saw acquired, so the owner has held it for longer than any
 * healthy write takes (the helpers themselves time out at 15 s). The numbers
 * therefore cannot deadlock a workspace after a crash and cannot steal a lock
 * from a writer that is still working.
 */
export const LOCK_STALE_MS = 20_000

/** Exit code the helper uses for "the lock is live and my budget ran out". */
const LOCK_BUSY_EXIT = 2

/** Characters that would break the one-line format or drive a terminal. */
const UNSAFE_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/gu

/** One-line, terminal-safe rendering of any string. */
export function safe(text) {
  return String(text).replace(
    UNSAFE_CHARS,
    (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`,
  )
}

/** Clip display text, saying how much was dropped. */
export function clip(text, maximum) {
  return text.length <= maximum ? text : `${text.slice(0, maximum)}… (+${text.length - maximum} chars)`
}

/** sha256 of `text` as UTF-8, lowercase hex. */
export function contentHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * `{ size, type }` for `path`, or `null` when it does not exist.
 *
 * The broker's own `cannot stat "<path>": ` prefix is dropped, so the caller
 * can write `cannot stat "<display path>": ENOENT` with the path a model can
 * use. A failure that is not ENOENT still throws: it is the caller's business
 * to decide whether that is a refusal or a fallback.
 */
export async function statEntry(ctx, path, shown = path) {
  let info
  try {
    info = await ctx.fs.stat(path)
  } catch (error) {
    if (errorMessage(error).includes('ENOENT')) return null
    fail(`cannot stat "${shown}": ${causeDetail(error)}`)
  }
  const size = typeof info.size === 'number' ? info.size : 0
  return { size, type: typeof info.type === 'string' ? info.type : 'unknown' }
}

/**
 * The raw document, or `null` when it does not exist (or vanished between the
 * stat and the read).
 *
 * `known` is the `statEntry` result the caller already has, so a read costs one
 * broker call instead of two. A path that is not a regular file is refused
 * rather than read: a directory, FIFO or socket has no bytes to parse.
 */
export async function readRaw(ctx, path, shown = path, known = undefined) {
  const entry = known ?? (await statEntry(ctx, path, shown))
  if (entry === null) return null
  if (entry.type !== 'file') {
    fail(`"${shown}" is not a regular file (${entry.type})`)
  }
  try {
    const text = await ctx.fs.read(path)
    return { text: typeof text === 'string' ? text : String(text), size: entry.size }
  } catch (error) {
    if (errorMessage(error).includes('ENOENT')) return null
    fail(`cannot read "${shown}": ${causeDetail(error)}`)
  }
}

/**
 * The one state-file helper, and the only place anything the broker cannot do
 * happens.
 *
 * Verbs, each one argv-only (no shell string, no dependency):
 *
 * - `commit <temp> <target>`: chmod the temp to 0600, then rename it over the
 *   target. A failed rename removes the temp and leaves the old file intact.
 * - `abort <temp>`: remove a temp the broker created but never committed.
 * - `harden <dir>`: chmod a freshly created `.z1` to 0700 (best effort).
 * - `hash <file>`: print the sha256 of the file's **bytes**, which the broker's
 *   decoded string cannot stand in for.
 * - `lock <file> <token> <waitMs> <staleMs>`: create the lock file exclusively
 *   and write `{token, pid, at}`; retry every `LOCK_RETRY_MS` until the wait
 *   budget runs out (exit 2, "busy"), breaking a lock older than `staleMs`.
 *   Prints nothing on success.
 * - `unlock <file> <token>`: remove the lock only when it still carries this
 *   call's token, so a lock that was broken as stale and taken over is left to
 *   its new owner.
 *
 * Rename within one directory is atomic on POSIX. On Windows a rename onto an
 * existing file is refused, so `EEXIST`/`EPERM` fall back to remove-then-rename:
 * the file is still never truncated in place.
 */
const STATE_HELPER_SCRIPT = [
  "const fs = require('node:fs/promises')",
  "const { createHash } = require('node:crypto')",
  'async function main() {',
  '  const verb = process.argv[1]',
  '  if (verb === "commit") {',
  '    const temp = process.argv[2]',
  '    const target = process.argv[3]',
  '    try {',
  `      await fs.chmod(temp, ${FILE_MODE})`,
  '      try {',
  '        await fs.rename(temp, target)',
  '      } catch (error) {',
  '        const code = error === null || typeof error !== "object" ? undefined : error.code',
  '        if (code !== "EEXIST" && code !== "EPERM") throw error',
  '        await fs.rm(target, { force: true })',
  '        await fs.rename(temp, target)',
  '      }',
  '    } catch (error) {',
  '      await fs.rm(temp, { force: true }).catch(() => {})',
  '      throw error',
  '    }',
  '    return',
  '  }',
  '  if (verb === "abort") {',
  '    await fs.rm(process.argv[2], { force: true })',
  '    return',
  '  }',
  '  if (verb === "harden") {',
  `    await fs.chmod(process.argv[2], ${DIR_MODE})`,
  '    return',
  '  }',
  '  if (verb === "hash") {',
  '    const bytes = await fs.readFile(process.argv[2])',
  '    process.stdout.write(createHash("sha256").update(bytes).digest("hex"))',
  '    return',
  '  }',
  '  if (verb === "lock") {',
  '    const target = process.argv[2]',
  '    const token = process.argv[3]',
  '    const waitMs = Number(process.argv[4])',
  '    const staleMs = Number(process.argv[5])',
  '    const deadline = Date.now() + waitMs',
  '    const payload = JSON.stringify({ token: token, pid: process.pid, at: new Date().toISOString() })',
  '    for (;;) {',
  '      try {',
  '        const handle = await fs.open(target, "wx")',
  '        try {',
  '          await handle.writeFile(payload)',
  '        } finally {',
  '          await handle.close()',
  '        }',
  '        return',
  '      } catch (error) {',
  '        const code = error === null || typeof error !== "object" ? undefined : error.code',
  '        if (code !== "EEXIST") throw error',
  '      }',
  '      let age = 0',
  '      try {',
  '        age = Date.now() - (await fs.stat(target)).mtimeMs',
  '      } catch (error) {',
  '        const code = error === null || typeof error !== "object" ? undefined : error.code',
  '        if (code !== "ENOENT") throw error',
  '        continue',
  '      }',
  '      if (age > staleMs) {',
  '        await fs.rm(target, { force: true })',
  '        continue',
  '      }',
  '      if (Date.now() >= deadline) {',
  '        process.stderr.write("busy")',
  '        process.exitCode = 2',
  '        return',
  '      }',
  `      await new Promise((done) => setTimeout(done, ${LOCK_RETRY_MS}))`,
  '    }',
  '  }',
  '  if (verb === "unlock") {',
  '    const target = process.argv[2]',
  '    const token = process.argv[3]',
  '    let text = ""',
  '    try {',
  '      text = await fs.readFile(target, "utf8")',
  '    } catch (error) {',
  '      const code = error === null || typeof error !== "object" ? undefined : error.code',
  '      if (code === "ENOENT") return',
  '      throw error',
  '    }',
  '    if (!text.includes(token)) return',
  '    await fs.rm(target, { force: true })',
  '    return',
  '  }',
  '  throw new Error("unknown state-file helper verb " + verb)',
  '}',
  'main().catch((error) => {',
  '  const detail = error && error.message ? error.message : String(error)',
  '  process.stderr.write(detail)',
  '  process.exit(1)',
  '})',
].join('\n')

async function abortTemp(ctx, temp, label) {
  try {
    await runHelper(ctx, STATE_HELPER_SCRIPT, ['abort', temp], label)
  } catch {
    // The temp name is unique per call; a leftover never shadows the target.
  }
}

/**
 * Make `directory` exist, with the mode a state directory has.
 *
 * `.z1` is created 0700 when it did not exist, and the `harden` helper is only
 * spent on a directory this call created (a broker `mkdir` cannot set a mode on
 * Windows, so the chmod is a hardening step and its failure is not fatal).
 */
export async function ensureStateDir(ctx, directory, label) {
  let directoryExists = true
  try {
    await ctx.fs.stat(directory)
  } catch {
    directoryExists = false
  }
  try {
    await mkdir(directory, { recursive: true, mode: DIR_MODE })
  } catch (error) {
    fail(`${label}: ${causeDetail(error)}`)
  }
  if (!directoryExists) {
    try {
      await runHelper(ctx, STATE_HELPER_SCRIPT, ['harden', directory], label)
    } catch {
      // Mode is a hardening step; a failure here must not cost the write.
    }
  }
}

/**
 * Replace `path` without ever truncating it: sibling temp through the broker,
 * chmod 0600 + rename through the helper, temp removed on failure. The parent
 * directory is created 0700 when it did not exist.
 *
 * `label` prefixes every failure (`cannot write ".z1/plan.json"`), so the
 * caller can add its own code and keep one sentence a model can act on.
 */
export async function writeAtomic(ctx, path, content, label) {
  const directory = dirname(path)
  await ensureStateDir(ctx, directory, label)

  const temp = join(
    directory,
    `${basename(path)}.z1-tmp-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}`,
  )
  try {
    await ctx.fs.write(temp, content)
  } catch (error) {
    await abortTemp(ctx, temp, label)
    fail(`${label}: ${causeDetail(error)}`)
  }
  try {
    await runHelper(ctx, STATE_HELPER_SCRIPT, ['commit', temp, path], label)
  } catch (error) {
    await abortTemp(ctx, temp, label)
    throw error
  }
}

/** sha256 of the bytes of the file at `path`, lowercase hex. */
export async function hashFileBytes(ctx, path, label) {
  const hex = (await runHelper(ctx, STATE_HELPER_SCRIPT, ['hash', path], label)).trim()
  if (!/^[0-9a-f]{64}$/u.test(hex)) fail(`${label}: the helper printed no sha256`)
  return hex
}

/** The first non-empty line of a helper's stderr, for a refusal. */
function helperLine(result) {
  const line = String(result.stderr ?? '')
    .split('\n')
    .map((entry) => entry.trim())
    .find((entry) => entry !== '')
  return line === undefined ? `exit ${result.code}` : clip(line, 200)
}

/**
 * Run `body` while holding an exclusive lock file at `path`.
 *
 * The lock exists because a rename is atomic but a check-then-write is not:
 * two processes that read `revision 1` and then both write would each lose the
 * other's change while the file stays syntactically valid. The lock file is
 * created with the exclusive flag inside a child process (the broker has no
 * exclusive create), so exactly one caller can hold it.
 *
 * - `onBusy(waitMs)` is called when the lock stayed taken for the whole budget
 *   (`LOCK_WAIT_MS`); the caller turns that into its own refusal.
 * - `onError(detail)` is called when the helper itself failed (a broken path, a
 *   spawn failure); the caller turns that into its own refusal.
 * - The lock is released in a `finally`, and only when it still carries this
 *   call's token, so a crash costs at most `LOCK_STALE_MS` and a lock broken as
 *   stale is never deleted from under the writer that took it over.
 *
 * `body` throwing releases the lock and rethrows unchanged.
 */
export async function withLockFile(ctx, options, body) {
  const { path, label, onBusy, onError } = options
  const token = randomBytes(8).toString('hex')
  let result
  try {
    result = await runHelperResult(
      ctx,
      STATE_HELPER_SCRIPT,
      ['lock', path, token, String(LOCK_WAIT_MS), String(LOCK_STALE_MS)],
      label,
    )
  } catch (error) {
    return onError(errorMessage(error))
  }
  if (result.code === LOCK_BUSY_EXIT) return onBusy(LOCK_WAIT_MS)
  if (result.code !== 0) return onError(helperLine(result))
  try {
    return await body()
  } finally {
    try {
      await runHelper(ctx, STATE_HELPER_SCRIPT, ['unlock', path, token], label)
    } catch {
      // An unlock that fails costs at most `LOCK_STALE_MS`; it must not turn a
      // successful write into an error.
    }
  }
}
