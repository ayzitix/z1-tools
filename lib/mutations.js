/**
 * `mutations()`: which paths a call is about to change, decided from its
 * arguments alone.
 *
 * The host takes a checkpoint **before** it dispatches a mutating tool call, so
 * it has to know the paths before the tool runs. This module is the answer: a
 * pure table, no filesystem access, no `ctx`, no async — a promise the host can
 * act on without a race. A tool that is not in the table declares nothing, and
 * the host records nothing for it; that is the difference between "not
 * checkpointed" and "checkpointed wrongly".
 *
 * Three rules decide the shape:
 *
 * - `edit` answers `[]` for the cases it can prove are no-ops (identical texts,
 *   a whitespace-only `oldText`, which `edit` refuses anyway), so a call that
 *   changes nothing does not consume a checkpoint number.
 * - `apply_patch` answers one write per target **without capping the list**. The
 *   declaration is a fact about the patch; the 32-file cap is the host's policy,
 *   and it can only report "34 files over the cap" if it is told about 34.
 *   Capping here would silently under-record a large patch.
 * - `shell` and `background.start` declare `opaque`: they may change files and
 *   cannot say which. A rewind reports those entries as not restorable instead
 *   of pretending they had no effect. `background.start` is the one that can
 *   keep changing them after the call that started it has returned. A retired
 *   name declares nothing at all: its call throws `E_RETIRED` before it can
 *   touch a byte, and a checkpoint number allocated before dispatch would be
 *   spent on that refusal.
 *
 * @module z1-tools/mutations
 */

import { readArgs, stringArg } from './args.js'
import { patchTargets } from './patch.js'

/** A call that changes files without being able to name them. */
const OPAQUE = Object.freeze([Object.freeze({ path: '', op: 'opaque' })])

/**
 * Names that never change a file. Listing them is not an optimisation: it is
 * the whole "not checkpointed" claim, and a name missing from it falls through
 * to `unknown tool`, exactly like `call`.
 */
const PURE = new Set([
  'read',
  'list',
  'glob',
  'grep',
  'tree',
  'stat',
  'system.info',
  'image.read',
  'social.search',
  'research.sources',
  'plan.read',
  'background.output',
  'background.stop',
  'background.list',
  // Retired names, still answered for a resumed transcript; they change no file.
  // `process.start` is one of them: the checkpoint is taken before dispatch, so
  // a declaration here would allocate a number for a call that only throws
  // `E_RETIRED`. A retired tool cannot mutate anything.
  'process.start',
  'process.output',
  'process.kill',
  'process.list',
  // z1's own state, not project content: the plan has one writer and one
  // revision guard, and restoring it behind that writer's back would produce a
  // revision the next `task.update` refuses.
  'plan.write',
  'task.update',
  'task.remove',
  // Retired, still answered for resumed transcripts; they write nothing.
  'todo.write',
  'todo.read',
])

/** The first of `keys` that is present, so `edit` accepts both spellings. */
function pick(raw, ...keys) {
  for (const key of keys) {
    const value = raw[key]
    if (value !== undefined) return value
  }
  return undefined
}

/** One write of one path. */
function write(path) {
  return [{ path, op: 'write' }]
}

/**
 * The declared mutations of `name` with `args`.
 *
 * Throws `unknown tool "<name>"` for a name this module does not answer, so a
 * caller never mistakes "I do not know this tool" for "this tool changes
 * nothing". A tool whose arguments are wrong also throws: the host logs one line,
 * records nothing, and the call still runs and fails on its own terms.
 */
export function toolMutations(name, rawArgs) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('tool name must be a non-empty string')
  }
  if (PURE.has(name)) return []
  if (name.startsWith('git.')) return []
  if (name.startsWith('todo.')) return []
  const raw = readArgs(rawArgs, name)

  switch (name) {
    case 'write':
      return write(stringArg(raw, 'path', 'write'))

    case 'edit': {
      const path = stringArg(raw, 'path', 'edit')
      const oldText = pick(raw, 'oldText', 'old_string')
      const newText = pick(raw, 'newText', 'new_string')
      // Only a case this module can prove is a no-op: the texts are the same
      // string, or `oldText` is whitespace-only (which `edit` refuses before it
      // reads the file). Anything else is a write, even if it turns out later
      // that the text was not there.
      if (typeof oldText === 'string' && typeof newText === 'string') {
        if (oldText === newText) return []
        if (oldText.trim() === '') return []
      }
      return write(path)
    }

    case 'apply_patch': {
      const patch = raw['patch']
      if (typeof patch !== 'string' || patch.trim() === '') return []
      let targets
      try {
        targets = patchTargets(patch)
      } catch {
        // A patch that does not parse changes no byte: `applyPatch` throws
        // before it touches a file, so there is nothing to record.
        return []
      }
      return targets.map((path) => ({ path, op: 'write' }))
    }

    case 'mkdir':
      return [{ path: stringArg(raw, 'path', 'mkdir'), op: 'mkdir' }]

    case 'move': {
      const from = stringArg(raw, 'from', 'move')
      const to = stringArg(raw, 'to', 'move')
      return [{ path: from, op: 'move', to }]
    }

    case 'shell':
    case 'background.start':
      return OPAQUE.map((entry) => ({ ...entry }))

    default:
      throw new Error(`unknown tool "${name}"`)
  }
}

/** Every name this module answers, for the README and the tests. */
export const DECLARED_NAMES = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'mkdir',
  'move',
  'shell',
  'background.start',
  ...[...PURE].sort(),
])

