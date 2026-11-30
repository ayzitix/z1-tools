/**
 * Test fixture, not a test: one `plan.write` in a process of its own.
 *
 * The lock in `lib/plan.js` exists because two *processes* can pass the revision
 * guard in the same instant; a promise inside one process cannot prove that. So
 * `tests/plan-review.test.js` spawns this file twice with the same start time
 * and compares what comes back.
 *
 * Arguments: `--workspace <dir> --title <text> --revision <n> --start-at <epoch
 * ms>`. It prints one JSON line: `{ ok: true, result }` or `{ ok: false,
 * message }`. Without `--workspace` it does nothing at all, so a runner that
 * collects every `.js` under `tests/` finds an inert file rather than a crash.
 */

import { makeCtx } from './helpers.js'
import { planWrite } from '../lib/plan.js'

function arg(name) {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}

async function main() {
  const workspace = arg('workspace')
  if (workspace === undefined) return
  const ctx = makeCtx(workspace)
  const startAt = Number(arg('start-at'))

  // Both children leave the barrier at the same wall-clock instant, which is
  // what makes the guard race real instead of a coincidence of spawn order.
  while (Date.now() < startAt) await new Promise((done) => setTimeout(done, 5))

  let answer
  try {
    const result = await planWrite(ctx, {
      revision: Number(arg('revision')),
      tasks: [{ title: arg('title') }],
    })
    answer = { ok: true, result }
  } catch (error) {
    answer = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  process.stdout.write(JSON.stringify(answer))
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({ ok: false, message: `fixture failed: ${String(error)}` }))
})
