/**
 * The workspace plan: `.z1/plan.json` and the four tools that own it.
 *
 * One document per workspace, because a plan is a property of the work on the
 * files and the only path a worker tool can see is `ctx.workspace`. The file is
 * plain JSON so a person can read, diff and fix it:
 *
 * ```json
 * {
 *   "schemaVersion": 1,
 *   "revision": 3,
 *   "goal": "Ship item 1",
 *   "createdAt": "…",
 *   "updatedAt": "…",
 *   "tasks": [
 *     { "id": "tests", "title": "Unit tests", "status": "in_progress",
 *       "dependsOn": [], "owner": "main", "note": "z1-tools/tests/plan.test.js",
 *       "createdAt": "…", "updatedAt": "…" }
 *   ]
 * }
 * ```
 *
 * **No tool accepts the whole document.** `plan.write` creates the file and
 * appends tasks (it cannot change or remove an existing one), `task.update`
 * patches exactly one task and `task.remove` drops exactly one task, so a
 * status can never be rewritten by resending a list. That is the "no whole-file
 * rewrites" rule enforced by the argument shape, not by a check.
 *
 * **`revision` is the compare-and-set token.** It is `1` on create and moves by
 * exactly one per successful write, never backwards. A caller may pass the
 * revision it read (`E_REVISION` when it does not match); with the field
 * omitted, the per-process read/write guard that `todo.write` used answers
 * `E_STALE` when the bytes changed since this process last read or wrote them.
 * Both live in one `guard()` so the tools cannot disagree.
 *
 * **But a guard alone is check-then-write**, and two processes can pass it in
 * the same instant: both write `revision 2` and one of the two updates is gone
 * while the revision advanced once. So every writer — `plan.write`,
 * `task.update`, `task.remove` and the migration — first takes the exclusive
 * lock file `.z1/plan.lock` (created with `open(path, "wx")` in a helper, since
 * the broker has no exclusive create) and holds it across the whole
 * read-validate-write. It retries every [`LOCK_RETRY_MS`] for at most
 * [`LOCK_WAIT_MS`] (3 s) and then answers `E_BUSY`; a lock already older than
 * [`LOCK_STALE_MS`] (20 s) is presumed abandoned and broken, which no live
 * writer can be, because a waiter gives up long before that. Two sessions in one
 * workspace therefore share one plan and the loser answers `E_REVISION` or
 * `E_BUSY` with nothing written — an update is never lost. A migration is a
 * writer like any other, even one `plan.read` starts: it re-reads the plan
 * inside the lock, so a plan another writer committed in the meantime wins and
 * is never overwritten with `revision 1`.
 *
 * **A failed call leaves the file byte-identical**: arguments are validated
 * first (`E_ARG`), then the path is contained (`E_PATH`), then the lock is taken
 * (`E_BUSY`), then the document is read and validated (`E_IO`, `E_TOO_BIG`,
 * `E_CORRUPT`, `E_VERSION`), then the guard runs (`E_STALE`, `E_REVISION`), and
 * only then is the patch applied in memory and the whole document written
 * through `writeAtomic` (temp file, 0600, rename). The serialized document is
 * measured against `MAX_PLAN_FILE_BYTES` **before** that rename, so a writer can
 * never produce a file every reader then refuses: an oversized result is
 * `E_TOO_BIG` and the previous document survives. Every refusal starts
 * `{tool}: {CODE} ` so a host can match it, and says nothing was written —
 * except after the one migration, which may itself have created `plan.json`
 * during the same call; the refusal says that instead of denying it.
 *
 * **Field-level problems reject the document whole** — an unknown status, a
 * broken id, a missing title — because a task the tools cannot patch is a task
 * that lies. Graph-level problems (a cycle, a dangling `dependsOn`, two
 * `in_progress` tasks) are still *rendered*: a read never blocks, and the next
 * write refuses them with `E_CYCLE` / `E_UNKNOWN_DEPENDENCY` / `E_BUSY` until a
 * person fixes the file. Unknown top-level and unknown task keys are dropped on
 * read, so a read/`plan.write` round trip keeps the declared fields only.
 *
 * **A patch may not strand a dependent.** `in_progress` and `done` need every
 * dependency satisfied (`E_DEPENDENCY_UNMET`), and the same has to hold for
 * tasks the call does not name: reverting a `done` dependency to `pending` would
 * leave a satisfied or running dependent with an unmet edge, a document the
 * contract forbids. That is refused with `E_DEPENDENT_UNMET`, naming the
 * dependent and each dependency it would lose — a code of its own because the
 * two name opposite ends of the edge (this task's dependencies, or another
 * task's dependency on this one) and a model should not answer them the same
 * way. A violation that already existed in a hand-edited file is not re-reported
 * on every later patch: only edges this call breaks are refused.
 *
 * **`.z1/todos.json` is migrated once and never touched again.** Inside every
 * tool, before the plan is used: if `plan.json` exists nothing happens; if it
 * does not and `todos.json` does, the items are imported (one task per item,
 * `dependsOn: []`, `owner: "main"`) into a new plan whose `migratedFrom` records
 * the literal path, the sha256 of the bytes imported, the number of tasks and
 * the timestamp. The legacy file is never written, never deleted and never read
 * again — not even after `plan.write reset`, so a reset cannot resurrect an old
 * list. An unreadable `todos.json` produces an empty plan plus one `!` line,
 * which is the same thing a person would do by hand.
 *
 * Rendering: `plan.read` prints one glyph line per task in **file order** (the
 * model's view is stable across calls; reordering for a human is the console's
 * job), the five counts in a fixed order, then the `unblocked:` and `blocked:`
 * lines. A task's note is part of its row, cut only when the read cap would
 * otherwise be broken and stated in the row when it is. Every value that
 * reaches a result goes through `safe()` from `atomic.js`, so a hand-edited plan
 * cannot drive a terminal, and the whole answer is capped at 64 KiB with an
 * explicit `… (truncated …)` line.
 *
 * @module z1-tools/plan
 */

import { dirname } from 'node:path'

import {
  clip,
  contentHash,
  ensureStateDir,
  hashFileBytes,
  readRaw,
  safe,
  statEntry,
  withLockFile,
  writeAtomic,
} from './atomic.js'
import { errorMessage, fail, isRecord } from './args.js'
import { resolvePath } from './paths.js'
import { byteLength, plural } from './text.js'

/** The plan document, relative to the workspace. */
export const PLAN_PATH = '.z1/plan.json'
/** The lock one writer holds across its read-validate-write; never a document. */
export const PLAN_LOCK_PATH = '.z1/plan.lock'
/** The retired todo list, relative to the workspace; imported once, never touched. */
export const LEGACY_TODO_PATH = '.z1/todos.json'
/** The only document version this build reads or writes. */
export const PLAN_SCHEMA_VERSION = 1

/** Every status a task may hold, in the order the counts are printed. */
export const TASK_STATUSES = ['pending', 'in_progress', 'done', 'blocked', 'cancelled']
/** Starts with a letter, so an id can never be confused with a `/plan` row number. */
export const TASK_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/
/** `main` or `subagent:<name>` by convention; free-form because a tool has no run id. */
export const OWNER_PATTERN = /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/

export const MAX_TASKS = 200
export const MAX_TASK_TITLE = 500
export const MAX_TASK_NOTE = 2000
export const MAX_GOAL = 240
export const MAX_DEPENDS_ON = 32
export const MAX_NEW_TASKS_PER_CALL = 50
export const MAX_PLAN_FILE_BYTES = 256 * 1024
/** Statuses the retired `todo.write` knew; anything else migrates as `pending`. */
export const LEGACY_TODO_STATUSES = ['pending', 'in_progress', 'done']

const DEFAULT_OWNER = 'main'
/** Characters one `plan.read` result may contain. */
const MAX_PLAN_OUTPUT_BYTES = 64 * 1024
/** The legacy list is read with today's file cap, so a huge one is refused, not loaded. */
const MAX_LEGACY_FILE_BYTES = 2 * 1024 * 1024
/** How many ids a refusal or a summary names before it counts the rest. */
const ID_LIMIT = 8
/** How many ids one `plan.read` row names before `…+N`. */
const ROW_DEPENDENCY_LIMIT = 3
/** What to do about a document that would not fit: the refusal's second half. */
const TOO_BIG_WRITE_HINT = 'trim notes or titles so it fits, or finish the open tasks and reset'
/** The same advice for the migration, where the notes come from the legacy list. */
const TOO_BIG_MIGRATION_HINT = `import fewer items: trim ${LEGACY_TODO_PATH}, whose items become notes`
/** The tail every refusal ends with, unless this call wrote something first. */
const NOTHING_WRITTEN_TAIL = ' Nothing was written.'
/** The cycle sentence's own claim, which the brief fixes verbatim. */
const CYCLE_WRITTEN_TAIL = '; nothing was written.'
/** What a refusal says instead when this call's own migration created the plan. */
const MIGRATION_WRITTEN_TAIL = 'The migration created .z1/plan.json just now; nothing else was written.'

/** Marker per status; exactly these five glyphs. */
const STATUS_MARK = {
  pending: '[ ]',
  in_progress: '[~]',
  done: '[x]',
  blocked: '[!]',
  cancelled: '[-]',
}

/** The order the counts line and the console both use: finished first. */
const COUNTS_ORDER = ['done', 'in_progress', 'pending', 'blocked', 'cancelled']

/**
 * `\r\n`, `\n`, `\t` and the two Unicode line separators become one space; the
 * rest is dropped by `stripUnsafe`.
 *
 * U+2028/U+2029 are line breaks to a reader and are legal raw inside a JSON
 * string, so a title holding one would otherwise render as two plan rows.
 */
const LINE_BREAKS = /[\r\n\t\u2028\u2029]+/gu

/* ------------------------------------------------------------------ */
/* Refusals and small helpers                                          */
/* ------------------------------------------------------------------ */

/**
 * One refusal, in the shape every tool result has to have:
 * `{tool}: {CODE} {detail}` and the plain statement that the file was not
 * touched. A detail that already says it (the cycle message) is left alone.
 */
function refuse(tool, code, detail) {
  const tail = /nothing was written/iu.test(detail) ? '' : ' Nothing was written.'
  fail(`${tool}: ${code} ${detail}${tail}`)
}

function isoNow() {
  return new Date().toISOString()
}

/**
 * A broker or resolver failure, on one escaped line.
 *
 * The detail can carry a path the caller never typed (a symlink target, a
 * broker's own sentence), so it is escaped like every other value that reaches
 * a result and clipped rather than pasted whole.
 */
function failureDetail(error) {
  return clip(safe(errorMessage(error)), 200)
}

/**
 * Drop the characters `safe()` would escape, so storing and rendering agree on
 * one class: whatever `safe` turns into `\uXXXX` is not worth keeping in a
 * title or a note.
 */
function stripUnsafe(text) {
  let kept = ''
  for (const char of String(text)) {
    if (safe(char) === char) kept += char
  }
  return kept
}

/** One line, no control, bidi or zero-width characters. */
function sanitizeLine(text) {
  return stripUnsafe(String(text).replace(LINE_BREAKS, ' ')).trim()
}

/** A short, one-line rendering of whatever an argument or a corrupt file held. */
function scalar(value) {
  if (value === undefined) return '(missing)'
  if (value === null) return 'null'
  if (typeof value === 'string') return `"${clip(safe(value), 40)}"`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return Array.isArray(value) ? 'an array' : 'an object'
}

/**
 * `text` in at most `MAX_TASK_NOTE` characters, ending with how much was
 * dropped.
 *
 * `clip` is for display, where a few characters over the cap do not matter; a
 * stored note has to fit the document contract, or the write produces a file
 * the next read rejects. The dropped count is settled in three passes so the
 * suffix and the kept head agree.
 */
function clipNote(text) {
  if (text.length <= MAX_TASK_NOTE) return text
  let keep = MAX_TASK_NOTE
  for (let pass = 0; pass < 4; pass += 1) {
    const suffix = `… (+${text.length - keep} chars)`
    const room = MAX_TASK_NOTE - suffix.length
    if (room === keep) break
    keep = room
  }
  const suffix = `… (+${text.length - keep} chars)`
  return `${text.slice(0, Math.max(0, keep))}${suffix}`
}

/** `a, b, c` for at most `limit` ids, then `…+N`. */
function idList(ids, limit) {
  const shown = ids.slice(0, limit).map((id) => safe(id)).join(', ')
  const rest = ids.length - limit
  return rest > 0 ? `${shown}…+${rest}` : shown
}

/** `"a", "b"` — for a refusal that names the tasks involved. */
function quotedIds(ids, limit = ID_LIMIT) {
  const shown = ids.slice(0, limit).map((id) => `"${safe(id)}"`)
  const rest = ids.length - limit
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ')
}

/** `Known ids: tests, docs.` — so the next call can be right. */
function knownIds(tasks) {
  if (tasks.length === 0) return 'Known ids: none yet.'
  return `Known ids: ${idList(tasks.map((task) => task.id), ID_LIMIT)}.`
}

/** ` at position 41` (or ` at line 3 column 2`) from a JSON parser message. */
function jsonPosition(message) {
  const at = /at position (\d+)/u.exec(message)
  if (at !== null) return ` at position ${at[1]}`
  const lineColumn = /at line (\d+) column (\d+)/u.exec(message)
  return lineColumn === null ? '' : ` at line ${lineColumn[1]} column ${lineColumn[2]}`
}

/** A settled task no longer blocks anything: the work is done, or will not happen. */
function isSettled(status) {
  return status === 'done' || status === 'cancelled'
}

/** `[{ id, status }]` for every dependency of `task` that is not settled. */
function unmetDependencies(task, tasks) {
  const byId = new Map(tasks.map((other) => [other.id, other]))
  const unmet = []
  for (const id of task.dependsOn) {
    const dependency = byId.get(id)
    if (dependency === undefined) unmet.push({ id, status: 'missing' })
    else if (!isSettled(dependency.status)) unmet.push({ id, status: dependency.status })
  }
  return unmet
}

/** `"tests" (pending), "docs" (blocked)` for at most three dependencies. */
function dependencyList(unmet) {
  const shown = unmet
    .slice(0, 3)
    .map((entry) => `"${safe(entry.id)}" (${entry.status})`)
    .join(', ')
  return unmet.length > 3 ? `${shown} and ${unmet.length - 3} more` : shown
}

/** The `pending` tasks whose every dependency is settled, in file order. */
function unblockedIds(tasks) {
  return tasks
    .filter((task) => task.status === 'pending' && unmetDependencies(task, tasks).length === 0)
    .map((task) => task.id)
}

/**
 * The satisfied or running tasks `after` would leave with a dependency this
 * patch broke, as `[{ task, unmet }]`.
 *
 * A dependency is satisfied by `done` or `cancelled`, so a `done` task that
 * depends on it is stuck the moment it is reverted: the document would claim
 * finished work whose precondition is not met. Only *new* unmet edges are
 * reported (`before` is the same graph unpatched), so a hand-edited file that
 * already breaks the rule can still be repaired task by task instead of every
 * later patch being refused for someone else's damage.
 */
function brokenDependents(before, after) {
  const wasUnmet = new Map(
    before.map((task) => [
      task.id,
      new Set(unmetDependencies(task, before).map((entry) => entry.id)),
    ]),
  )
  const broken = []
  for (const task of after) {
    if (task.status !== 'done' && task.status !== 'in_progress') continue
    const older = wasUnmet.get(task.id)
    const unmet = unmetDependencies(task, after).filter((entry) => !(older?.has(entry.id) ?? false))
    if (unmet.length > 0) broken.push({ task, unmet })
  }
  return broken
}

/**
 * The first cycle in the graph, as `[a, b, a]`, or `null`.
 *
 * One pass in file order, following `dependsOn` in its given order, with a path
 * stack and a finished set. The reported path starts at the repeated id, so the
 * same patch always reports the same cycle. `a → a` is a cycle of length one.
 */
export function findCycle(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const state = new Map()
  const path = []
  const walk = (id) => {
    const task = byId.get(id)
    if (task === undefined) return null
    const mark = state.get(id)
    if (mark === 2) return null
    if (mark === 1) return [...path.slice(path.indexOf(id)), id]
    state.set(id, 1)
    path.push(id)
    for (const dependency of task.dependsOn) {
      const found = walk(dependency)
      if (found !== null) return found
    }
    path.pop()
    state.set(id, 2)
    return null
  }
  for (const task of tasks) {
    const found = walk(task.id)
    if (found !== null) return found
  }
  return null
}

/** The one cycle message the brief fixes word for word. */
function cycleMessage(cycle) {
  const arrow = cycle.map((id) => `"${safe(id)}"`).join(' → ')
  return `${arrow}; nothing was written. Remove one of these dependsOn edges.`
}

/** `lowercase-dashes`, at most 48 characters, starting with a letter. */
export function slugify(title) {
  const base = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  let slug = base.slice(0, 48).replace(/-+$/u, '')
  if (slug === '' || !/^[a-z]/u.test(slug)) {
    slug = `t${slug}`.slice(0, 48).replace(/-+$/u, '')
  }
  return slug === '' ? 'task' : slug
}

/** `base`, `base-2`, `base-3`, … — registered in `taken` as it is handed out. */
function uniqueSlug(title, taken) {
  const base = slugify(title)
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`
    const head = base.slice(0, 48 - tail.length).replace(/-+$/u, '')
    const candidate = `${head === '' ? 'task' : head}${tail}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  }
}

/* ------------------------------------------------------------------ */
/* The document                                                        */
/* ------------------------------------------------------------------ */

/** sha256 of the bytes this process last read or wrote, keyed by real path. */
const seenHashes = new Map()

function corrupt(tool, detail) {
  const sentence = detail.endsWith('.') ? detail : `${detail}.`
  refuse(tool, 'E_CORRUPT', `${PLAN_PATH}: ${sentence} Fix the file by hand.`)
}

/** One task, validated field for field; `seen` collects the ids in the file. */
function parseTask(raw, index, tool, seen) {
  const where = `tasks[${index}]`
  if (!isRecord(raw)) corrupt(tool, `${where} is ${scalar(raw)}; it must be an object`)
  const id = raw['id']
  if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) {
    corrupt(tool, `${where}.id is ${scalar(id)}; it must match ${TASK_ID_PATTERN}`)
  }
  if (seen.has(id)) corrupt(tool, `${where}.id "${safe(id)}" is repeated`)
  seen.add(id)

  const title = raw['title']
  if (typeof title !== 'string' || title.trim() === '' || title.length > MAX_TASK_TITLE) {
    corrupt(
      tool,
      `${where}.title is ${scalar(title)}; it must be a non-empty string of at most ${MAX_TASK_TITLE} characters`,
    )
  }
  const status = raw['status']
  if (!TASK_STATUSES.includes(status)) {
    corrupt(
      tool,
      `${where}.status is ${scalar(status)}; known statuses: ${TASK_STATUSES.join(', ')}.`,
    )
  }
  const rawDepends = raw['dependsOn']
  if (!Array.isArray(rawDepends)) {
    corrupt(tool, `${where}.dependsOn is ${scalar(rawDepends)}; it must be an array of ids`)
  }
  if (rawDepends.length > MAX_DEPENDS_ON) {
    corrupt(tool, `${where}.dependsOn holds ${rawDepends.length} ids, over the ${MAX_DEPENDS_ON}-dependency cap`)
  }
  const depends = new Set()
  for (const dependency of rawDepends) {
    if (typeof dependency !== 'string' || !TASK_ID_PATTERN.test(dependency)) {
      corrupt(tool, `${where}.dependsOn holds ${scalar(dependency)}, which is not a valid id`)
    }
    if (depends.has(dependency)) {
      corrupt(tool, `${where}.dependsOn lists "${safe(dependency)}" twice`)
    }
    depends.add(dependency)
  }
  const owner = raw['owner'] ?? DEFAULT_OWNER
  if (typeof owner !== 'string' || !OWNER_PATTERN.test(owner)) {
    corrupt(tool, `${where}.owner is ${scalar(owner)}; it must match ${OWNER_PATTERN}`)
  }
  const rawNote = raw['note'] ?? null
  if (rawNote !== null && (typeof rawNote !== 'string' || rawNote.length > MAX_TASK_NOTE)) {
    corrupt(
      tool,
      `${where}.note is ${scalar(rawNote)}; it must be a string of at most ${MAX_TASK_NOTE} characters or null`,
    )
  }
  const createdAt = raw['createdAt']
  if (typeof createdAt !== 'string') {
    corrupt(tool, `${where}.createdAt is ${scalar(createdAt)}; it must be an ISO-8601 string`)
  }
  const updatedAt = raw['updatedAt']
  if (typeof updatedAt !== 'string') {
    corrupt(tool, `${where}.updatedAt is ${scalar(updatedAt)}; it must be an ISO-8601 string`)
  }
  return {
    id,
    title,
    status,
    dependsOn: [...rawDepends],
    owner,
    note: rawNote,
    createdAt,
    updatedAt,
  }
}

/** Validate one parsed document; declared keys only, nothing half-rendered. */
function parseDocument(text, size, tool) {
  if (text.trim() === '') {
    refuse(tool, 'E_CORRUPT', `${PLAN_PATH} is not valid JSON (${size} bytes); delete it to start a new plan.`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    // The parser quotes the document in its message; keep only the position,
    // so a malformed 256 KB plan cannot paste itself into a tool result.
    refuse(
      tool,
      'E_CORRUPT',
      `${PLAN_PATH} is not valid JSON (${size} bytes${jsonPosition(errorMessage(error))}); ` +
        'delete it to start a new plan.',
    )
  }
  if (!isRecord(parsed)) corrupt(tool, `it is ${scalar(parsed)}, not a JSON object`)

  const version = parsed['schemaVersion']
  if (version !== PLAN_SCHEMA_VERSION) {
    refuse(
      tool,
      'E_VERSION',
      `${PLAN_PATH} has schemaVersion ${scalar(version)}; this build reads ${PLAN_SCHEMA_VERSION}. ` +
        'Upgrade z1-tools, or fix the file by hand.',
    )
  }

  const revision = parsed['revision']
  if (!Number.isInteger(revision) || revision < 1) {
    corrupt(tool, `revision is ${scalar(revision)}; it must be an integer of at least 1`)
  }
  const rawGoal = parsed['goal'] ?? null
  if (rawGoal !== null && typeof rawGoal !== 'string') {
    corrupt(tool, `goal is ${scalar(rawGoal)}; it must be a string or null`)
  }
  if (typeof rawGoal === 'string' && rawGoal.length > MAX_GOAL) {
    corrupt(tool, `goal is ${rawGoal.length} characters, over the ${MAX_GOAL}-character cap`)
  }
  const createdAt = parsed['createdAt']
  if (typeof createdAt !== 'string') {
    corrupt(tool, `createdAt is ${scalar(createdAt)}; it must be an ISO-8601 string`)
  }
  const updatedAt = parsed['updatedAt']
  if (typeof updatedAt !== 'string') {
    corrupt(tool, `updatedAt is ${scalar(updatedAt)}; it must be an ISO-8601 string`)
  }

  let migratedFrom
  const rawMigrated = parsed['migratedFrom']
  if (rawMigrated !== undefined) {
    if (!isRecord(rawMigrated)) corrupt(tool, `migratedFrom is ${scalar(rawMigrated)}; it must be an object`)
    const legacyPath = rawMigrated['path']
    if (legacyPath !== LEGACY_TODO_PATH) {
      corrupt(tool, `migratedFrom.path is ${scalar(legacyPath)}; it must be "${LEGACY_TODO_PATH}"`)
    }
    const sha256 = rawMigrated['sha256']
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) {
      corrupt(tool, `migratedFrom.sha256 is ${scalar(sha256)}; it must be 64 lowercase hex characters`)
    }
    const items = rawMigrated['items']
    if (!Number.isInteger(items) || items < 0) {
      corrupt(tool, `migratedFrom.items is ${scalar(items)}; it must be an integer of at least 0`)
    }
    const at = rawMigrated['at']
    if (typeof at !== 'string') {
      corrupt(tool, `migratedFrom.at is ${scalar(at)}; it must be an ISO-8601 string`)
    }
    migratedFrom = { path: LEGACY_TODO_PATH, sha256, items, at }
  }

  const rawTasks = parsed['tasks']
  if (!Array.isArray(rawTasks)) corrupt(tool, `tasks is ${scalar(rawTasks)}; it must be an array`)
  if (rawTasks.length > MAX_TASKS) {
    corrupt(tool, `tasks holds ${rawTasks.length} tasks, over the ${MAX_TASKS}-task cap`)
  }
  const seen = new Set()
  const tasks = rawTasks.map((raw, index) => parseTask(raw, index, tool, seen))

  const plan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    revision,
    goal: typeof rawGoal === 'string' ? rawGoal : null,
    createdAt,
    updatedAt,
  }
  if (migratedFrom !== undefined) plan.migratedFrom = migratedFrom
  plan.tasks = tasks
  return plan
}

/** The on-disk envelope: declared keys only, two-space indent, trailing newline. */
function serialize(plan) {
  const document = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    revision: plan.revision,
    goal: plan.goal,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  }
  if (plan.migratedFrom !== undefined) document.migratedFrom = plan.migratedFrom
  document.tasks = plan.tasks.map((task) => ({
    id: task.id,
    title: task.title,
    status: task.status,
    dependsOn: [...task.dependsOn],
    owner: task.owner,
    note: task.note,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }))
  return `${JSON.stringify(document, null, 2)}\n`
}

/** Resolve and contain `.z1/plan.json`; a symlinked `.z1` is the `E_PATH` case. */
async function resolvePlanPath(ctx, tool) {
  try {
    return await resolvePath(ctx, PLAN_PATH, `${tool} path`)
  } catch (error) {
    refuse(tool, 'E_PATH', failureDetail(error))
  }
}

/** Resolve and contain `.z1/todos.json`, the retired list. */
async function resolveLegacyPath(ctx, tool) {
  try {
    return await resolvePath(ctx, LEGACY_TODO_PATH, `${tool} path`)
  } catch (error) {
    refuse(tool, 'E_PATH', failureDetail(error))
  }
}

/** Read and validate the plan file at an already-resolved path. */
async function readDocumentAt(ctx, tool, path) {
  let entry
  try {
    entry = await statEntry(ctx, path, PLAN_PATH)
  } catch (error) {
    refuse(tool, 'E_IO', failureDetail(error))
  }
  if (entry === null) return { text: null, size: 0, plan: null }
  if (entry.type !== 'file') {
    refuse(
      tool,
      'E_CORRUPT',
      `${PLAN_PATH} is not a regular file (${entry.type}); delete it to start a new plan.`,
    )
  }
  if (entry.size > MAX_PLAN_FILE_BYTES) {
    refuse(
      tool,
      'E_TOO_BIG',
      `${PLAN_PATH} is ${entry.size} bytes, over the ${MAX_PLAN_FILE_BYTES}-byte cap; ` +
        'trim it by hand (its notes are the bulk), or delete it to start a new plan.',
    )
  }
  let file
  try {
    file = await readRaw(ctx, path, PLAN_PATH, entry)
  } catch (error) {
    refuse(tool, 'E_IO', failureDetail(error))
  }
  if (file === null) return { text: null, size: 0, plan: null }
  return { text: file.text, size: file.size, plan: parseDocument(file.text, file.size, tool) }
}

/* ------------------------------------------------------------------ */
/* Migration from .z1/todos.json                                       */
/* ------------------------------------------------------------------ */

/**
 * One task per legacy item, in file order.
 *
 * `title` is the first 500 characters of `text`; `note` is `null` when the text
 * fits, else the whole text clipped to 2000 characters. Unknown statuses become
 * `pending` and are reported by one-based item number. `taken` keeps the ids
 * unique against the file order, so two identical items cannot collide.
 */
function importLegacyItems(items, now, notes) {
  const tasks = []
  const taken = new Set()
  const skipped = []
  const unknownStatus = []
  for (let index = 0; index < items.length && tasks.length < MAX_TASKS; index += 1) {
    const item = items[index]
    if (!isRecord(item)) {
      skipped.push(index + 1)
      continue
    }
    const text = item['text']
    if (typeof text !== 'string' || text.trim() === '') {
      skipped.push(index + 1)
      continue
    }
    const status = item['status']
    let mapped = 'pending'
    if (typeof status === 'string' && LEGACY_TODO_STATUSES.includes(status)) mapped = status
    else unknownStatus.push(index + 1)
    const title = sanitizeLine(text.slice(0, MAX_TASK_TITLE))
    const note = text.length <= MAX_TASK_TITLE ? null : clipNote(sanitizeLine(text))
    tasks.push({
      id: uniqueSlug(title === '' ? `item-${index + 1}` : title, taken),
      title: title === '' ? `item ${index + 1}` : title,
      status: mapped,
      dependsOn: [],
      owner: DEFAULT_OWNER,
      note,
      createdAt: now,
      updatedAt: now,
    })
  }
  if (skipped.length > 0) {
    notes.push(`! skipped items ${indexList(skipped)} (not an object, or empty text)`)
  }
  if (unknownStatus.length > 0) {
    notes.push(`! unknown status on items ${indexList(unknownStatus)} (read as pending)`)
  }
  if (items.length > tasks.length && tasks.length === MAX_TASKS) {
    notes.push(
      `! ${LEGACY_TODO_PATH} has ${items.length} items, over the ${MAX_TASKS}-task cap; ` +
        `kept the first ${MAX_TASKS}`,
    )
  }
  return tasks
}

/** `1, 2, 3` for at most eight indices, then `…`. */
function indexList(indices, limit = ID_LIMIT) {
  const shown = indices.slice(0, limit).join(', ')
  return indices.length <= limit ? shown : `${shown}, …`
}

/**
 * The legacy file and its stat, or `null` when there is nothing to import.
 *
 * The migration's precondition, checked *before* the lock is taken: a read on a
 * workspace with neither a plan nor a legacy list must create nothing, not even
 * `.z1` or a lock file.
 */
async function legacyFile(ctx, tool) {
  const path = await resolveLegacyPath(ctx, tool)
  let entry
  try {
    entry = await statEntry(ctx, path, LEGACY_TODO_PATH)
  } catch (error) {
    refuse(tool, 'E_IO', failureDetail(error))
  }
  if (entry === null || entry.type !== 'file') return null
  return { path, entry }
}

/**
 * Import `.z1/todos.json` when `.z1/plan.json` does not exist, under the plan
 * lock.
 *
 * Returns `{ plan, text, size, notes }`, or `null` when there is nothing to
 * import. Eager (every tool reaches it), idempotent (a plan file means no
 * migration), and never destructive: the legacy bytes are only read. Callers
 * hold `.z1/plan.lock` and re-read the plan inside it before calling, so only
 * one migration can commit and it cannot land on a plan another writer made.
 */
async function migrateLegacy(ctx, tool, planPath, legacy) {
  const { path: legacyPath, entry } = legacy

  const now = isoNow()
  const notes = []
  let tasks = []
  let migratedFrom

  if (entry.size > MAX_LEGACY_FILE_BYTES) {
    notes.push(
      `! ${LEGACY_TODO_PATH} is ${entry.size} bytes, over the ${MAX_LEGACY_FILE_BYTES}-byte cap; ` +
        'created an empty plan and left the file alone',
    )
  } else {
    let file
    try {
      file = await readRaw(ctx, legacyPath, LEGACY_TODO_PATH, entry)
    } catch (error) {
      refuse(tool, 'E_IO', failureDetail(error))
    }
    if (file === null) return null
    let parsed
    let parseError = null
    try {
      parsed = JSON.parse(file.text)
    } catch (error) {
      parseError = errorMessage(error)
    }
    if (parseError !== null) {
      notes.push(
        `! ${LEGACY_TODO_PATH} is not valid JSON (${file.size} bytes${jsonPosition(parseError)}); ` +
          'created an empty plan and left the file alone',
      )
    } else if (!isRecord(parsed) || !Array.isArray(parsed['items'])) {
      notes.push(
        `! ${LEGACY_TODO_PATH} has no "items" array; created an empty plan and left the file alone`,
      )
    } else {
      tasks = importLegacyItems(parsed['items'], now, notes)
      let sha256
      try {
        // The bytes on disk, not the string the broker decoded: a legacy file
        // with a stray non-UTF-8 byte decodes to U+FFFD, which no re-encoding
        // can turn back into what was read. A digest of the decoded string
        // would therefore stop matching its own file and report drift forever.
        sha256 = await hashFileBytes(ctx, legacyPath, `cannot hash "${LEGACY_TODO_PATH}"`)
      } catch (error) {
        refuse(tool, 'E_IO', failureDetail(error))
      }
      migratedFrom = {
        path: LEGACY_TODO_PATH,
        sha256,
        items: tasks.length,
        at: now,
      }
    }
  }

  const plan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    revision: 1,
    goal: null,
    createdAt: now,
    updatedAt: now,
  }
  if (migratedFrom !== undefined) plan.migratedFrom = migratedFrom
  plan.tasks = tasks
  const content = serialize(plan)
  await writeDocument(ctx, tool, planPath, content, TOO_BIG_MIGRATION_HINT)
  return { plan, text: content, size: byteLength(content), notes }
}

/**
 * The one line `plan.read` adds when the legacy list moved on after the
 * migration. The items are *not* imported again: the plan is the record now.
 */
async function legacyDriftNote(ctx, plan) {
  if (plan.migratedFrom === undefined) return null
  try {
    const legacyPath = await resolveLegacyPath(ctx, 'plan.read')
    const entry = await statEntry(ctx, legacyPath, LEGACY_TODO_PATH)
    if (entry === null || entry.type !== 'file' || entry.size > MAX_LEGACY_FILE_BYTES) return null
    const file = await readRaw(ctx, legacyPath, LEGACY_TODO_PATH, entry)
    if (file === null) return null
    // Compared against the same byte digest the migration recorded, so a file
    // the broker decoded lossily is not reported as changed on every read.
    if ((await hashFileBytes(ctx, legacyPath, `cannot hash "${LEGACY_TODO_PATH}"`)) === plan.migratedFrom.sha256) {
      return null
    }
    return (
      `! ${LEGACY_TODO_PATH} changed since migration (${legacyItemCount(file.text)} items now); ` +
      'its items are not in the plan'
    )
  } catch {
    return null
  }
}

function legacyItemCount(text) {
  try {
    const parsed = JSON.parse(text)
    if (isRecord(parsed) && Array.isArray(parsed['items'])) return parsed['items'].length
  } catch {
    // An unreadable legacy list has no count to report.
  }
  return 0
}

/* ------------------------------------------------------------------ */
/* Opening the plan, and the write guard                               */
/* ------------------------------------------------------------------ */

/**
 * The plan for this call: the file when it exists, otherwise the result of the
 * one migration, otherwise nothing. `notes` are the `!` lines the caller has to
 * show, and `text`/`size` are the bytes that were read (the stale guard needs
 * the hash of exactly those). `migrated` says whether *this* call created the
 * file, which is what a later refusal has to admit.
 *
 * A migration is a write, so it takes `.z1/plan.lock` like every other writer
 * and reads the plan again inside it: a writer that committed between the read
 * above and the lock shows up as a plan, and importing over it would put
 * `revision 1` and the legacy tasks on top of its revision and drop its task.
 * `insideLock` says the caller (`locked()`) already holds the lock, so the
 * write runs there instead of taking it twice. With no plan and no legacy list
 * nothing is written and no lock is taken, so a bare read still creates
 * nothing.
 */
async function openPlan(ctx, tool, insideLock = false) {
  const path = await resolvePlanPath(ctx, tool)
  const current = await readDocumentAt(ctx, tool, path)
  if (current.plan !== null) return { path, ...current, migrated: false, notes: [] }

  const legacy = await legacyFile(ctx, tool)
  if (legacy === null) return { path, ...current, migrated: false, notes: [] }

  const importLegacy = async (document) => {
    const migration = await migrateLegacy(ctx, tool, path, legacy)
    if (migration === null) return { path, ...document, migrated: false, notes: [] }
    return { path, ...migration, migrated: true }
  }
  if (insideLock) return await importLegacy(current)
  return await withPlanLock(ctx, tool, async () => {
    const fresh = await readDocumentAt(ctx, tool, path)
    if (fresh.plan !== null) return { path, ...fresh, migrated: false, notes: [] }
    return await importLegacy(fresh)
  })
}

/** Resolve and contain `.z1/plan.lock`; the lock lives beside the document. */
async function resolveLockPath(ctx, tool) {
  try {
    return await resolvePath(ctx, PLAN_LOCK_PATH, `${tool} path`)
  } catch (error) {
    refuse(tool, 'E_PATH', failureDetail(error))
  }
}

/**
 * A refusal thrown after this call's own migration, told the truth.
 *
 * `refuse()` ends every message with `Nothing was written.`, which is a fact for
 * a pure refusal and a lie when the migration created `.z1/plan.json` before the
 * patch ran. Only that exact tail (and the cycle sentence's `; nothing was
 * written.`, which the brief fixes word for word and which stays legible with
 * one word added) is rewritten, and only when the migration in this call wrote
 * the file, so an unrelated failure keeps its own sentence.
 */
function honestAfterMigration(error, open) {
  if (open === undefined || open.migrated !== true) return error
  const message = errorMessage(error)
  if (message.endsWith(NOTHING_WRITTEN_TAIL)) {
    return new Error(`${message.slice(0, -NOTHING_WRITTEN_TAIL.length)} ${MIGRATION_WRITTEN_TAIL}`)
  }
  if (message.includes(CYCLE_WRITTEN_TAIL)) {
    const honest = message.replace(CYCLE_WRITTEN_TAIL, '; nothing else was written.')
    return new Error(`${honest} The migration created ${PLAN_PATH}.`)
  }
  return error
}

/**
 * Run `body` while this process holds `.z1/plan.lock`.
 *
 * The one place that knows how the lock is acquired, how long a waiter tries
 * and what the loser is told. Every writer uses it, and so does the one
 * migration a reader can trigger: a migration that did not take the lock could
 * commit `revision 1` after a writer's `revision 2` and lose that writer's
 * task.
 */
async function withPlanLock(ctx, tool, body) {
  const lockPath = await resolveLockPath(ctx, tool)
  try {
    await ensureStateDir(ctx, dirname(lockPath), `cannot lock "${PLAN_LOCK_PATH}"`)
  } catch (error) {
    refuse(tool, 'E_IO', failureDetail(error))
  }
  const options = {
    path: lockPath,
    label: `cannot lock "${PLAN_LOCK_PATH}"`,
    onBusy: (waitMs) =>
      refuse(
        tool,
        'E_BUSY',
        `another writer holds ${PLAN_LOCK_PATH}; waited ${waitMs} ms. Call plan.read, then retry.`,
      ),
    onError: (detail) => refuse(tool, 'E_IO', `cannot lock "${PLAN_LOCK_PATH}": ${detail}`),
  }
  return await withLockFile(ctx, options, body)
}

/**
 * Run one writer's whole read-validate-write while `.z1/plan.lock` is held.
 *
 * This is what makes the revision compare-and-set real: `guard()` alone reads
 * and then writes, so two processes could both pass it. Inside the lock the
 * loser reads the winner's revision and is refused with `E_REVISION`, or it
 * never gets the lock and is refused with `E_BUSY`. `body` gets the opened plan
 * and returns the tool's answer; the lock is always released, and a refusal
 * raised after the migration says the plan file was created.
 */
async function locked(ctx, tool, body) {
  return await withPlanLock(ctx, tool, async () => {
    let open
    try {
      open = await openPlan(ctx, tool, true)
      return await body(open)
    } catch (error) {
      throw honestAfterMigration(error, open)
    }
  })
}

/**
 * Refuse a write over bytes this call did not see.
 *
 * An explicit `revision` is the cross-process compare-and-set and wins when it
 * is given; without it, the per-process hash map answers instead, which is the
 * guard `todo.write` used. Both live here so `plan.write`, `task.update` and
 * `task.remove` cannot disagree about what "stale" means, and both run inside
 * `locked()` so neither is a check-then-write any more.
 */
function guard(tool, path, text, plan, revision) {
  if (plan === null) return
  if (revision !== undefined) {
    if (revision !== plan.revision) {
      refuse(
        tool,
        'E_REVISION',
        `revision ${revision} does not match; ${PLAN_PATH} is at revision ${plan.revision}. ` +
          'Call plan.read, then retry.',
      )
    }
    return
  }
  const expected = seenHashes.get(path)
  if (expected !== undefined && contentHash(text) !== expected) {
    refuse(
      tool,
      'E_STALE',
      `${PLAN_PATH} changed since this run read it; it is now at revision ${plan.revision}. ` +
        'Call plan.read, then retry.',
    )
  }
}

/**
 * Refuse a document the read cap would reject, before anything is renamed.
 *
 * The writers are the only place an oversized file can be born, and a file over
 * `MAX_PLAN_FILE_BYTES` is one every tool refuses to read (`E_TOO_BIG`), so
 * writing it would strand the workspace: the model could not read the plan back,
 * `reset` could not fix it (a reset reads first), and after a migration deleting
 * the file would only re-import the same oversized list. Measuring the serialized
 * bytes here, while the previous document is still on disk, turns that into an
 * ordinary refusal that says what to do instead.
 */
function assertFits(tool, content, hint) {
  const size = byteLength(content)
  if (size > MAX_PLAN_FILE_BYTES) {
    refuse(
      tool,
      'E_TOO_BIG',
      `${PLAN_PATH} would be ${size} bytes, over the ${MAX_PLAN_FILE_BYTES}-byte cap; ${hint}.`,
    )
  }
}

/** Swap the document in atomically and remember its bytes, or refuse with `E_IO`. */
async function writeDocument(ctx, tool, path, content, hint = TOO_BIG_WRITE_HINT) {
  assertFits(tool, content, hint)
  try {
    await writeAtomic(ctx, path, content, `cannot write "${PLAN_PATH}"`)
  } catch (error) {
    refuse(tool, 'E_IO', failureDetail(error))
  }
  seenHashes.set(path, contentHash(content))
  return content
}

/* ------------------------------------------------------------------ */
/* Argument validation (E_ARG, before any file is touched)              */
/* ------------------------------------------------------------------ */

function parseRevision(value, tool) {
  if (!Number.isInteger(value) || value < 1) {
    refuse(tool, 'E_ARG', `revision ${scalar(value)} is not an integer of at least 1.`)
  }
  return value
}

function parseTitle(value, where, tool) {
  if (typeof value !== 'string' || value.trim() === '') {
    refuse(tool, 'E_ARG', `${where} must be a non-empty string.`)
  }
  if (value.length > MAX_TASK_TITLE) {
    refuse(
      tool,
      'E_ARG',
      `${where} is ${value.length} characters, over the ${MAX_TASK_TITLE}-character cap.`,
    )
  }
  if (sanitizeLine(value) === '') {
    refuse(tool, 'E_ARG', `${where} is empty once control characters are removed.`)
  }
  return value
}

function parseNote(value, where, tool) {
  if (value === null) return null
  if (typeof value !== 'string') refuse(tool, 'E_ARG', `${where} must be a string or null.`)
  if (value.length > MAX_TASK_NOTE) {
    refuse(
      tool,
      'E_ARG',
      `${where} is ${value.length} characters, over the ${MAX_TASK_NOTE}-character cap.`,
    )
  }
  return value
}

function parseOwner(value, where, tool) {
  if (typeof value !== 'string' || !OWNER_PATTERN.test(value)) {
    refuse(tool, 'E_ARG', `${where} ${scalar(value)} is not a valid owner; it must match ${OWNER_PATTERN}.`)
  }
  return value
}

function parseDependsOn(value, where, tool) {
  if (!Array.isArray(value)) refuse(tool, 'E_ARG', `${where} must be an array of ids.`)
  if (value.length > MAX_DEPENDS_ON) {
    refuse(
      tool,
      'E_ARG',
      `${where} has ${value.length} entries, over the ${MAX_DEPENDS_ON}-dependency cap.`,
    )
  }
  const seen = new Set()
  for (const id of value) {
    if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) {
      refuse(tool, 'E_ARG', `${where} holds ${scalar(id)}, which is not a valid id; it must match ${TASK_ID_PATTERN}.`)
    }
    if (seen.has(id)) refuse(tool, 'E_ARG', `${where} lists "${safe(id)}" twice.`)
    seen.add(id)
  }
  return [...value]
}

function parseNewTasks(value, tool) {
  if (!Array.isArray(value)) refuse(tool, 'E_ARG', 'tasks must be an array.')
  if (value.length === 0) refuse(tool, 'E_ARG', 'tasks is empty; give at least one task.')
  if (value.length > MAX_NEW_TASKS_PER_CALL) {
    refuse(
      tool,
      'E_ARG',
      `tasks has ${value.length} entries, over the ${MAX_NEW_TASKS_PER_CALL}-task-per-call cap.`,
    )
  }
  return value.map((item, index) => {
    const where = `tasks[${index}]`
    if (!isRecord(item)) refuse(tool, 'E_ARG', `${where} must be an object.`)
    const rawId = item['id']
    if (rawId !== undefined && (typeof rawId !== 'string' || !TASK_ID_PATTERN.test(rawId))) {
      refuse(tool, 'E_ARG', `${where}.id ${scalar(rawId)} is not a valid id; it must match ${TASK_ID_PATTERN}.`)
    }
    const title = parseTitle(item['title'], `${where}.title`, tool)
    const status = item['status'] ?? 'pending'
    if (status !== 'pending' && status !== 'in_progress') {
      refuse(
        tool,
        'E_ARG',
        `${where}.status is ${scalar(status)}; a new task starts pending or in_progress.`,
      )
    }
    const dependsOn = item['dependsOn'] === undefined ? [] : parseDependsOn(item['dependsOn'], `${where}.dependsOn`, tool)
    const owner = item['owner'] === undefined ? DEFAULT_OWNER : parseOwner(item['owner'], `${where}.owner`, tool)
    const note = item['note'] === undefined ? null : parseNote(item['note'], `${where}.note`, tool)
    return { id: rawId, title, status, dependsOn, owner, note }
  })
}

function parsePlanWriteArgs(raw, tool) {
  const args = raw === undefined || raw === null ? {} : raw
  if (!isRecord(args)) refuse(tool, 'E_ARG', 'expects an object of arguments.')
  const parsed = {}
  if (args['goal'] !== undefined) {
    const goal = args['goal']
    if (typeof goal !== 'string') refuse(tool, 'E_ARG', 'goal must be a string.')
    if (goal.length > MAX_GOAL) {
      refuse(tool, 'E_ARG', `goal is ${goal.length} characters, over the ${MAX_GOAL}-character cap.`)
    }
    if (sanitizeLine(goal) === '') {
      refuse(tool, 'E_ARG', 'goal is empty once control characters are removed.')
    }
    parsed.goal = goal
  }
  if (args['tasks'] !== undefined) parsed.tasks = parseNewTasks(args['tasks'], tool)
  if (args['reset'] !== undefined) {
    if (typeof args['reset'] !== 'boolean') refuse(tool, 'E_ARG', 'reset must be a boolean.')
    parsed.reset = args['reset']
  }
  if (args['revision'] !== undefined) parsed.revision = parseRevision(args['revision'], tool)
  if (parsed.reset !== true && parsed.goal === undefined && parsed.tasks === undefined) {
    refuse(tool, 'E_ARG', 'needs goal, tasks or reset.')
  }
  return parsed
}

function parseTaskUpdateArgs(raw, tool) {
  const args = raw === undefined || raw === null ? {} : raw
  if (!isRecord(args)) refuse(tool, 'E_ARG', 'expects an object of arguments.')
  const id = args['id']
  if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) {
    refuse(tool, 'E_ARG', `id ${scalar(id)} is not a valid id; it must match ${TASK_ID_PATTERN}.`)
  }
  const parsed = { id }
  if (args['status'] !== undefined) {
    const status = args['status']
    if (!TASK_STATUSES.includes(status)) {
      refuse(tool, 'E_ARG', `status ${scalar(status)} is not one of ${TASK_STATUSES.join(', ')}.`)
    }
    parsed.status = status
  }
  if (args['title'] !== undefined) parsed.title = parseTitle(args['title'], 'title', tool)
  if (args['note'] !== undefined) parsed.note = parseNote(args['note'], 'note', tool)
  if (args['owner'] !== undefined) parsed.owner = parseOwner(args['owner'], 'owner', tool)
  if (args['dependsOn'] !== undefined) {
    parsed.dependsOn = parseDependsOn(args['dependsOn'], 'dependsOn', tool)
  }
  if (args['revision'] !== undefined) parsed.revision = parseRevision(args['revision'], tool)
  const changes = ['status', 'title', 'note', 'owner', 'dependsOn'].filter(
    (key) => parsed[key] !== undefined,
  )
  if (changes.length === 0) {
    refuse(tool, 'E_ARG', 'needs at least one of status, title, note, owner, dependsOn.')
  }
  return parsed
}

function parseTaskRemoveArgs(raw, tool) {
  const args = raw === undefined || raw === null ? {} : raw
  if (!isRecord(args)) refuse(tool, 'E_ARG', 'expects an object of arguments.')
  const id = args['id']
  if (typeof id !== 'string' || !TASK_ID_PATTERN.test(id)) {
    refuse(tool, 'E_ARG', `id ${scalar(id)} is not a valid id; it must match ${TASK_ID_PATTERN}.`)
  }
  const parsed = { id }
  if (args['revision'] !== undefined) parsed.revision = parseRevision(args['revision'], tool)
  return parsed
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

/** What a row puts before its note. */
const NOTE_PREFIX = ' · note: '
/** What a row says when the read cap cut its note short. */
function noteClipped(shown, total) {
  return `… (note clipped: ${shown} of ${total} characters)`
}

/**
 * The note as one row line can carry it, or `''`.
 *
 * A note is written as one line by `sanitizeLine`, but the file can be
 * hand-edited, so it is escaped like every other rendered value: a raw newline
 * in a note would otherwise forge a second plan row.
 */
function noteText(note) {
  return typeof note === 'string' && note !== '' ? safe(note) : ''
}

/** The prefix of `text` that fits in `budget` bytes, cut between code points. */
function clipToBytes(text, budget) {
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = byteLength(char)
    if (bytes + size > budget) break
    bytes += size
    end += char.length
  }
  return text.slice(0, end)
}

/** One row: `[~] id · title · ← deps · owner · note: <note>`. */
function taskRow(task, note = '') {
  const dependencies =
    task.dependsOn.length === 0 ? '' : ` · ← ${idList(task.dependsOn, ROW_DEPENDENCY_LIMIT)}`
  const suffix = note === '' ? '' : `${NOTE_PREFIX}${note}`
  return (
    `${STATUS_MARK[task.status]} ${safe(task.id)} · ` +
    `${clip(safe(task.title), MAX_TASK_TITLE)}${dependencies} · ${safe(task.owner)}${suffix}`
  )
}

/**
 * The row for a task whose note does not fit in `room` bytes, with the note cut
 * to what is left, or `null` when even the row without it does not fit.
 *
 * The note is the one field that gives way: the id, title, owner and edges are
 * what a model acts on, and a note is the bulk of a large plan. The cut is
 * stated in the row itself, because a silently shortened note is a note a model
 * would overwrite blind.
 */
function clippedRow(task, note, room) {
  const bare = taskRow(task)
  // Sized with both numbers equal, so the marker of the real row (whose shown
  // count has no more digits) can never make the line longer than `room`.
  const widest = noteClipped(note.length, note.length)
  const budget = room - byteLength(bare) - byteLength(NOTE_PREFIX) - byteLength(widest)
  if (budget <= 0) return null
  const cut = clipToBytes(note, budget)
  if (cut === '') return null
  return `${bare}${NOTE_PREFIX}${cut}${noteClipped(cut.length, note.length)}`
}

/** The `blocked:` body: `tests ← write-plan-tools (in_progress)`, tasks joined by `; `. */
function blockedLine(tasks) {
  const parts = []
  for (const task of tasks) {
    if (task.status !== 'pending') continue
    const unmet = unmetDependencies(task, tasks)
    if (unmet.length === 0) continue
    const shown = unmet
      .slice(0, ROW_DEPENDENCY_LIMIT)
      .map((entry) => `${safe(entry.id)} (${entry.status})`)
      .join(', ')
    const rest = unmet.length > ROW_DEPENDENCY_LIMIT ? `…+${unmet.length - ROW_DEPENDENCY_LIMIT}` : ''
    parts.push(`${safe(task.id)} ← ${shown}${rest}`)
  }
  return parts.length === 0 ? '(none)' : parts.join('; ')
}

/**
 * The whole `plan.read` answer: the goal, the fixed-order counts, one line per
 * task in file order, then what can start and what cannot.
 *
 * A task's note is printed on its row, because a note the model cannot read is
 * a note it can only overwrite blind. Rows keep one line each: a note is cut
 * only when printing it whole would break the read cap, and the cut is stated
 * in the row (`… (note clipped: 120 of 2000 characters)`). A row whose note is
 * empty is byte-identical to what this tool printed before notes were shown.
 */
function renderPlan(plan, notes) {
  const counts = new Map(COUNTS_ORDER.map((status) => [status, 0]))
  for (const task of plan.tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1)
  const total = plan.tasks.length
  const lines = [
    plan.goal === null ? 'plan: (no goal)' : `plan: ${clip(safe(plan.goal), MAX_GOAL)}`,
    `revision ${plan.revision} · ${plural(total, 'task')}: ` +
      COUNTS_ORDER.map((status) => `${counts.get(status)} ${status}`).join(', '),
  ]
  if (total === 0) {
    lines.push('no tasks yet', ...notes)
    return lines.join('\n')
  }

  let used = byteLength(lines.join('\n'))
  let shown = 0
  for (; shown < total; shown += 1) {
    const task = plan.tasks[shown]
    const note = noteText(task.note)
    const line = taskRow(task, note)
    const size = byteLength(line) + 1
    if (shown > 0 && used + size > MAX_PLAN_OUTPUT_BYTES) {
      const clipped = clippedRow(task, note, MAX_PLAN_OUTPUT_BYTES - used - 1)
      if (clipped === null) break
      lines.push(clipped)
      used += byteLength(clipped) + 1
      continue
    }
    lines.push(line)
    used += size
  }
  if (shown < total) {
    const why = `output capped at ${Math.round(MAX_PLAN_OUTPUT_BYTES / 1024)} KiB`
    lines.push(`… (truncated: tasks 1-${shown} of ${total}; ${why})`)
    lines.push(...notes)
    return lines.join('\n')
  }

  const unblocked = unblockedIds(plan.tasks)
  lines.push(`unblocked: ${unblocked.length === 0 ? '(none)' : idList(unblocked, ID_LIMIT)}`)
  lines.push(`blocked: ${blockedLine(plan.tasks)}`)
  lines.push(...notes)
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* plan.read                                                           */
/* ------------------------------------------------------------------ */

/**
 * The plan as text: glyph rows in file order, counts in a fixed order, then
 * `unblocked:` and `blocked:`. Reads only — the one write it can cause is the
 * one-time migration.
 */
export async function planRead(ctx, raw) {
  const tool = 'plan.read'
  const args = raw === undefined || raw === null ? {} : raw
  if (!isRecord(args)) refuse(tool, 'E_ARG', 'expects an object of arguments.')
  const extra = Object.keys(args)
  if (extra.length > 0) {
    refuse(tool, 'E_ARG', `takes no arguments; got ${extra.map((key) => `"${safe(key)}"`).join(', ')}.`)
  }

  const open = await openPlan(ctx, tool)
  if (open.plan === null) return `no plan (${PLAN_PATH})`

  seenHashes.set(open.path, contentHash(open.text))
  const notes = [...open.notes]
  const drift = await legacyDriftNote(ctx, open.plan)
  if (drift !== null) notes.push(drift)
  return renderPlan(open.plan, notes)
}

/* ------------------------------------------------------------------ */
/* plan.write                                                          */
/* ------------------------------------------------------------------ */

/**
 * Create the plan, set its goal, append tasks, or reset it.
 *
 * Appending is the only way a task enters the file and `reset` (gated on every
 * task being `done` or `cancelled`) the only way one leaves, so this tool can
 * never rewrite a status: that is `task.update`, one task at a time.
 */
export async function planWrite(ctx, raw) {
  const tool = 'plan.write'
  const args = parsePlanWriteArgs(raw, tool)
  return await locked(ctx, tool, async (open) => {
    const existing = open.plan
    guard(tool, open.path, open.text, existing, args.revision)

    const now = isoNow()
    const tasks = existing === null ? [] : existing.tasks.map((task) => ({ ...task, dependsOn: [...task.dependsOn] }))
    let goal = existing === null ? null : existing.goal
    let goalChanged = false
    if (args.goal !== undefined) {
      const requested = sanitizeLine(args.goal)
      if (requested !== goal) {
        goal = requested
        goalChanged = true
      }
    }

    let dropped = 0
    if (args.reset === true && existing !== null) {
      const openTasks = tasks.filter((task) => !isSettled(task.status))
      if (openTasks.length > 0) {
        const named = openTasks
          .slice(0, ROW_DEPENDENCY_LIMIT)
          .map((task) => `"${safe(task.id)}" is ${task.status}`)
          .join(', ')
        refuse(tool, 'E_OPEN_TASKS', `reset needs every task done or cancelled; ${named}.`)
      }
      dropped = tasks.length
      tasks.length = 0
    }

    const added = []
    const taken = new Set(tasks.map((task) => task.id))
    for (const item of args.tasks === undefined ? [] : args.tasks) {
      const title = sanitizeLine(item.title)
      let id
      if (item.id === undefined) {
        id = uniqueSlug(title, taken)
      } else {
        if (taken.has(item.id)) {
          refuse(tool, 'E_DUPLICATE_ID', `a task "${safe(item.id)}" already exists; use task.update to change it.`)
        }
        id = item.id
        taken.add(id)
      }
      const note = item.note === null ? null : sanitizeLine(item.note)
      added.push({
        id,
        title,
        status: item.status,
        dependsOn: item.dependsOn,
        owner: item.owner,
        note: note === '' ? null : note,
        createdAt: now,
        updatedAt: now,
      })
    }

    const nextTasks = [...tasks, ...added]
    for (const task of added) {
      for (const id of task.dependsOn) {
        if (!nextTasks.some((other) => other.id === id)) {
          refuse(
            tool,
            'E_UNKNOWN_DEPENDENCY',
            `"${safe(task.id)}" depends on "${safe(id)}"; no such task. ${knownIds(nextTasks)}`,
          )
        }
      }
    }
    if (nextTasks.length > MAX_TASKS) {
      refuse(
        tool,
        'E_ARG',
        `the plan would hold ${nextTasks.length} tasks, over the ${MAX_TASKS}-task cap; ` +
          'reset it or finish the open tasks first.',
      )
    }
    const cycle = findCycle(nextTasks)
    if (cycle !== null) refuse(tool, 'E_CYCLE', cycleMessage(cycle))

    const started = added.filter((task) => task.status === 'in_progress')
    if (started.length > 1) {
      refuse(
        tool,
        'E_BUSY',
        `"${safe(started[0].id)}" is already in_progress; set it back to pending or done ` +
          `before starting "${safe(started[1].id)}".`,
      )
    }
    if (started.length === 1) {
      const running = tasks.find((task) => task.status === 'in_progress')
      if (running !== undefined) {
        refuse(
          tool,
          'E_BUSY',
          `"${safe(running.id)}" is already in_progress; set it back to pending or done ` +
            `before starting "${safe(started[0].id)}".`,
        )
      }
      const unmet = unmetDependencies(started[0], nextTasks)
      if (unmet.length > 0) {
        refuse(
          tool,
          'E_DEPENDENCY_UNMET',
          `"${safe(started[0].id)}" needs ${dependencyList(unmet)} done first; ` +
            'add it as pending, or finish the dependency.',
        )
      }
    }

    const addedCount = added.length
    if (existing !== null && dropped === 0 && addedCount === 0 && !goalChanged) {
      return `plan: no change (revision ${existing.revision})`
    }

    const revision = existing === null ? 1 : existing.revision + 1
    const nextPlan = {
      schemaVersion: PLAN_SCHEMA_VERSION,
      revision,
      goal,
      createdAt: existing === null ? now : existing.createdAt,
      updatedAt: now,
    }
    if (existing !== null && existing.migratedFrom !== undefined) {
      nextPlan.migratedFrom = existing.migratedFrom
    }
    nextPlan.tasks = nextTasks
    await writeDocument(ctx, tool, open.path, serialize(nextPlan))

    const parts = []
    if (dropped > 0) parts.push(`dropped ${dropped} finished`)
    if (addedCount > 0) parts.push(`added ${addedCount}`)
    if (goalChanged) parts.push('goal set')
    const verb = args.reset === true ? 'reset' : 'wrote'
    const summary = `plan: ${verb} ${PLAN_PATH} · revision ${revision} · ${plural(nextTasks.length, 'task')}` +
      `${parts.length === 0 ? '' : ` (${parts.join(', ')})`}`
    return [summary, ...open.notes].join('\n')
  })
}

/* ------------------------------------------------------------------ */
/* task.update                                                         */
/* ------------------------------------------------------------------ */

/**
 * Patch exactly one task: its status, title, note, owner or whole edge list.
 * Re-sending a value a task already holds writes nothing and answers
 * `no change`, so a model that repeats itself costs nothing.
 */
export async function taskUpdate(ctx, raw) {
  const tool = 'task.update'
  const args = parseTaskUpdateArgs(raw, tool)
  return await locked(ctx, tool, async (open) => {
    if (open.plan === null) {
      refuse(tool, 'E_NO_PLAN', `there is no ${PLAN_PATH} in this workspace. Call plan.write first.`)
    }
    const plan = open.plan
    guard(tool, open.path, open.text, plan, args.revision)

    const index = plan.tasks.findIndex((task) => task.id === args.id)
    if (index === -1) refuse(tool, 'E_UNKNOWN_ID', `no task "${safe(args.id)}". ${knownIds(plan.tasks)}`)
    const current = plan.tasks[index]
    const byId = new Map(plan.tasks.map((task) => [task.id, task]))
    const dependsOn = args.dependsOn === undefined ? [...current.dependsOn] : [...args.dependsOn]
    for (const id of dependsOn) {
      if (!byId.has(id)) {
        refuse(
          tool,
          'E_UNKNOWN_DEPENDENCY',
          `"${safe(args.id)}" depends on "${safe(id)}"; no such task. ${knownIds(plan.tasks)}`,
        )
      }
    }

    const title = args.title === undefined ? current.title : sanitizeLine(args.title)
    const note =
      args.note === undefined
        ? current.note
        : args.note === null
          ? null
          : sanitizeLine(args.note) || null
    const owner = args.owner === undefined ? current.owner : args.owner
    const status = args.status === undefined ? current.status : args.status
    const candidate = { ...current, title, note, owner, status, dependsOn }

    const patched = plan.tasks.map((task, at) => (at === index ? candidate : task))
    const cycle = findCycle(patched)
    if (cycle !== null) refuse(tool, 'E_CYCLE', cycleMessage(cycle))

    if (status === 'in_progress' || status === 'done') {
      const unmet = unmetDependencies(candidate, patched)
      if (unmet.length > 0) {
        refuse(
          tool,
          'E_DEPENDENCY_UNMET',
          `"${safe(args.id)}" needs ${dependencyList(unmet)} done first; ` +
            'set it blocked, or finish the dependency.',
        )
      }
    }
    // The rule is about a call that starts work, not about the status field: a
    // task already running in a file that holds two of them (hand-edited, or
    // migrated from a legacy list with several `in_progress` items) must still
    // accept a note, title or owner patch. Only a transition INTO
    // `in_progress` competes with the task that runs.
    if (status === 'in_progress' && current.status !== 'in_progress') {
      const running = plan.tasks.find((task) => task.id !== args.id && task.status === 'in_progress')
      if (running !== undefined) {
        refuse(
          tool,
          'E_BUSY',
          `"${safe(running.id)}" is already in_progress; set it back to pending or done ` +
            `before starting "${safe(args.id)}".`,
        )
      }
    }

    // The other end of the same rule: this patch is allowed to un-finish what it
    // names, but not to leave a finished or running task holding a dependency
    // that is no longer satisfied.
    const broken = brokenDependents(plan.tasks, patched)
    if (broken.length > 0) {
      const first = broken[0]
      const rest = broken.length === 1 ? '' : ` (and ${broken.length - 1} more)`
      refuse(
        tool,
        'E_DEPENDENT_UNMET',
        `"${safe(first.task.id)}" is ${first.task.status} and needs ${dependencyList(first.unmet)}; ` +
          `this change would leave it with an unmet dependency${rest}. ` +
          `Set "${safe(first.task.id)}" back to pending or blocked first.`,
      )
    }

    const unchanged =
      title === current.title &&
      note === current.note &&
      owner === current.owner &&
      status === current.status &&
      dependsOn.length === current.dependsOn.length &&
      dependsOn.every((id, at) => id === current.dependsOn[at])
    if (unchanged) return `task: ${safe(args.id)} → ${current.status} · no change (revision ${plan.revision})`

    const now = isoNow()
    const updated = { ...current, title, note, owner, status, dependsOn, updatedAt: now }
    const nextTasks = plan.tasks.map((task, at) => (at === index ? updated : task))
    const before = new Set(unblockedIds(plan.tasks))
    const released = unblockedIds(nextTasks).filter((id) => !before.has(id))
    const revision = plan.revision + 1
    const nextPlan = { ...plan, revision, updatedAt: now, tasks: nextTasks }
    await writeDocument(ctx, tool, open.path, serialize(nextPlan))

    const tail = released.length === 0 ? '' : ` · unblocked now: ${idList(released, ID_LIMIT)}`
    const summary = `task: ${safe(args.id)} → ${status} · revision ${revision}${tail}`
    return [summary, ...open.notes].join('\n')
  })
}

/* ------------------------------------------------------------------ */
/* task.remove                                                         */
/* ------------------------------------------------------------------ */

/**
 * Drop one task, for a task that should never have existed. A task with
 * dependents is refused (`E_HAS_DEPENDENTS`), so no edge ever dangles: the model
 * removes those edges first. Work that will not happen is `cancelled` instead.
 */
export async function taskRemove(ctx, raw) {
  const tool = 'task.remove'
  const args = parseTaskRemoveArgs(raw, tool)
  return await locked(ctx, tool, async (open) => {
    if (open.plan === null) {
      refuse(tool, 'E_NO_PLAN', `there is no ${PLAN_PATH} in this workspace. Call plan.write first.`)
    }
    const plan = open.plan
    guard(tool, open.path, open.text, plan, args.revision)

    if (!plan.tasks.some((task) => task.id === args.id)) {
      refuse(tool, 'E_UNKNOWN_ID', `no task "${safe(args.id)}". ${knownIds(plan.tasks)}`)
    }
    const dependents = plan.tasks.filter((task) => task.dependsOn.includes(args.id))
    if (dependents.length > 0) {
      refuse(
        tool,
        'E_HAS_DEPENDENTS',
        `"${safe(args.id)}" is needed by ${quotedIds(dependents.map((task) => task.id))}; ` +
          'remove those edges first.',
      )
    }

    const now = isoNow()
    const nextTasks = plan.tasks.filter((task) => task.id !== args.id)
    const revision = plan.revision + 1
    const nextPlan = { ...plan, revision, updatedAt: now, tasks: nextTasks }
    await writeDocument(ctx, tool, open.path, serialize(nextPlan))

    const summary = `task: dropped ${safe(args.id)} · revision ${revision} · ${plural(nextTasks.length, 'task')} left`
    return [summary, ...open.notes].join('\n')
  })
}
