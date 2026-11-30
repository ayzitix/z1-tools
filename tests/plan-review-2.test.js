/**
 * The plan findings of the second review, one test each.
 *
 * 1. **`plan.read`'s migration wrote without the lock.** It answered a caller
 *    `revision 1` after a concurrent `plan.write` had already committed
 *    `revision 2`, so the file's revision went backwards and the writer's task
 *    was gone. The migration is a writer like any other: it takes
 *    `.z1/plan.lock`, reads the plan again inside it, and answers `E_BUSY` when
 *    another writer holds the lock. The second test pauses the migration at its
 *    hash helper, inside the lock, and starts a real `plan.write` from another
 *    context: nothing may commit until the migration releases the lock, and the
 *    file must end at revision 2 with both tasks.
 * 2. **A patch of an already-running task was refused with `E_BUSY`** when the
 *    file held two `in_progress` tasks. The refusal belongs to a transition
 *    INTO `in_progress`; a note, title or owner patch on a running task is the
 *    documented way to record progress and must be accepted.
 * 3. **`plan.read` never printed a note**, so a note was write-only and a
 *    `E_TOO_BIG` refusal named bytes the model could not see. A note is part of
 *    its row now, one line, cut only when the 64 KiB cap demands it and stated
 *    when it is.
 *
 * Nothing here needs a symlink or a POSIX mode, so the file runs on the Windows
 * worker too.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { planRead, planWrite, taskUpdate } from '../lib/plan.js'
import { cleanup, exists, makeCtx, makeTemp, rejection, writeFile } from './helpers.js'

async function withWorkspace(fn) {
  const workspace = await makeTemp()
  try {
    return await fn(workspace, makeCtx(workspace))
  } finally {
    await cleanup(workspace)
  }
}

function planFile(workspace) {
  return join(workspace, '.z1', 'plan.json')
}

function lockFile(workspace) {
  return join(workspace, '.z1', 'plan.lock')
}

function legacyFile(workspace) {
  return join(workspace, '.z1', 'todos.json')
}

async function readPlan(workspace) {
  return JSON.parse(await readFile(planFile(workspace), 'utf8'))
}

/** A legacy list as `todo.write` used to produce it. */
function legacyDocument(items) {
  return `${JSON.stringify({ items }, null, 2)}\n`
}

/** One task object of a hand-edited document. */
function taskOf(id, status) {
  const at = '2026-01-01T00:00:00.000Z'
  return { id, title: id, status, dependsOn: [], owner: 'main', note: null, createdAt: at, updatedAt: at }
}

/** A plan only a person could have written: two tasks are running at once. */
async function twoRunningTasks(workspace) {
  const at = '2026-01-01T00:00:00.000Z'
  const document = {
    schemaVersion: 1,
    revision: 1,
    goal: null,
    createdAt: at,
    updatedAt: at,
    tasks: [taskOf('a', 'in_progress'), taskOf('b', 'in_progress'), taskOf('c', 'pending')],
  }
  await writeFile(workspace, '.z1/plan.json', `${JSON.stringify(document, null, 2)}\n`)
}

/** Poll `check` until it is true, so a test never depends on one timer tick. */
async function waitFor(check, what) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((done) => setTimeout(done, 10))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** True when `path` exists within `ms`, false when it did not. */
async function fileAppears(path, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await exists(path)) return true
    await new Promise((done) => setTimeout(done, 20))
  }
  return await exists(path)
}

/* ------------------------------------------------------------------ */
/* P1: the migration must take the lock                               */
/* ------------------------------------------------------------------ */

test('plan.read refuses to migrate while another writer holds the plan lock', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text: 'legacy-one' }]))
    // A live lock, as a writer inside its read-validate-write would leave it.
    await writeFile(
      workspace,
      '.z1/plan.lock',
      JSON.stringify({ token: 'held-by-someone-else', pid: process.pid, at: new Date().toISOString() }),
    )

    const error = await rejection(planRead(ctx, {}))
    assert.match(
      error.message,
      /^plan\.read: E_BUSY another writer holds \.z1\/plan\.lock; waited 3000 ms\./u,
    )
    // The migration wrote nothing: no plan, no revision to lose.
    assert.equal(await exists(planFile(workspace)), false)
    assert.equal(await exists(legacyFile(workspace)), true)
  })
})

test('a migration cannot land on a plan a writer committed after it read', async () => {
  await withWorkspace(async (workspace) => {
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text: 'legacy-one' }]))

    // The reader is paused inside its own migration, at the hash helper: it has
    // already seen "no plan" and is about to decide what to write. Pre-fix it
    // held no lock at that point, so the writer below could commit first.
    const readerContext = makeCtx(workspace)
    const run = readerContext.process.run
    let paused = false
    let release = () => {}
    const gate = new Promise((done) => {
      release = done
    })
    const gated = {
      ...readerContext,
      process: {
        ...readerContext.process,
        async run(request) {
          if (!paused && Array.isArray(request.args) && request.args[2] === 'hash') {
            paused = true
            await gate
          }
          return await run(request)
        },
      },
    }

    const reading = planRead(gated, {})
    let writeAnswer
    try {
      await waitFor(() => paused, 'the migration to reach its hash step')
      // The pause must be inside a locked migration, not on the drift hash a
      // later read makes; without the lock the whole test proves nothing.
      assert.equal(await exists(lockFile(workspace)), true, 'the migration holds no lock')
      // A second context, the one the review used: a real writer, not a stub.
      const writing = planWrite(makeCtx(workspace), { tasks: [{ title: 'second' }] })
      // While this migration is open no other writer may commit. Pre-fix there
      // was no lock here, so the writer's revision 2 appeared within a few
      // helper calls and the migration below wrote revision 1 over it.
      const committedFirst = await fileAppears(planFile(workspace), 1200)
      assert.equal(
        committedFirst,
        false,
        'a writer committed while the migration was still deciding what to write',
      )
      release()
      const [readAnswer, settledWrite] = await Promise.allSettled([reading, writing])
      writeAnswer = settledWrite
      assert.equal(readAnswer.status, 'fulfilled', `plan.read failed: ${readAnswer.reason}`)
    } finally {
      release()
      await reading.catch(() => {})
    }

    // Whatever the writer did, it did it under the lock: either it appended to
    // the migration's revision 1, or it lost the lock and said so. What must
    // never happen is the file saying revision 1 while a caller was told
    // revision 2 — the review's measured lost update.
    const document = await readPlan(workspace)
    if (writeAnswer.status === 'fulfilled') {
      assert.equal(document.revision, 2)
      assert.deepEqual(document.tasks.map((task) => task.id).sort(), ['legacy-one', 'second'])
      assert.equal(document.migratedFrom.items, 1)
    } else {
      assert.match(writeAnswer.reason.message, /^plan\.write: E_(BUSY|REVISION) /u)
      assert.equal(document.revision, 1)
      assert.deepEqual(document.tasks.map((task) => task.id), ['legacy-one'])
    }
  })
})

/* ------------------------------------------------------------------ */
/* P2: only a transition into in_progress competes with the runner     */
/* ------------------------------------------------------------------ */

test('a running task accepts a note, title or owner patch while another runs', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await twoRunningTasks(workspace)

    const noted = await taskUpdate(ctx, { id: 'a', note: 'node --test "tests/plan*.test.js"' })
    assert.equal(noted, 'task: a → in_progress · revision 2')
    const retitled = await taskUpdate(ctx, { id: 'a', title: 'First running task' })
    assert.equal(retitled, 'task: a → in_progress · revision 3')

    const document = await readPlan(workspace)
    assert.equal(document.tasks[0].note, 'node --test "tests/plan*.test.js"')
    assert.equal(document.tasks[0].title, 'First running task')
    assert.equal(document.tasks[0].status, 'in_progress')
    assert.equal(document.tasks[1].status, 'in_progress')

    // Re-sending the status it already holds is a patch too, not a start.
    assert.equal(
      await taskUpdate(ctx, { id: 'b', status: 'in_progress' }),
      'task: b → in_progress · no change (revision 3)',
    )
  })
})

test('starting a third task while two run is still refused with E_BUSY', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await twoRunningTasks(workspace)
    const before = await readFile(planFile(workspace), 'utf8')

    const error = await rejection(taskUpdate(ctx, { id: 'c', status: 'in_progress' }))
    assert.match(
      error.message,
      /^task\.update: E_BUSY "a" is already in_progress; set it back to pending or done before starting "c"\./u,
    )
    assert.match(error.message, /Nothing was written\.$/u)
    assert.equal(await readFile(planFile(workspace), 'utf8'), before)
  })
})

/* ------------------------------------------------------------------ */
/* P2: a note has to be readable                                      */
/* ------------------------------------------------------------------ */

test('plan.read renders the note on the task row', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [{ id: 'tests', title: 'Unit tests', note: 'node --test "tests/plan*.test.js"' }],
    })
    const rendered = await planRead(ctx, {})
    assert.match(rendered, /^\[ \] tests · Unit tests · main · note: node --test "tests\/plan\*\.test\.js"$/mu)
  })
})

test('a note is one row line even when a hand-edited file carries a newline', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'one', title: 'One' }] })
    const document = await readPlan(workspace)
    document.tasks[0].note = 'first line\nsecond line'
    await writeFile(workspace, '.z1/plan.json', `${JSON.stringify(document, null, 2)}\n`)

    const rendered = await planRead(ctx, {})
    assert.match(rendered, /· note: first line\\u000asecond line$/mu)
    assert.equal(rendered.split('\n').filter((line) => line.startsWith('[ ]')).length, 1)
  })
})

test('a note is clipped to the read cap and the row says so', async () => {
  await withWorkspace(async (workspace, ctx) => {
    // 60 tasks with the largest legal note: ~2 KB per row against a 64 KiB cap.
    // Two calls, because one call may add at most 50 tasks.
    const tasksFrom = (from, count) =>
      Array.from({ length: count }, (unused, index) => ({
        title: `row ${from + index}`,
        note: 'n'.repeat(2000),
      }))
    await planWrite(ctx, { tasks: tasksFrom(1, 30) })
    await planWrite(ctx, { tasks: tasksFrom(31, 30) })

    const rendered = await planRead(ctx, {})
    assert.match(rendered, /· note: n+… \(note clipped: \d+ of 2000 characters\)$/mu)
    // The clipping is a note-level cut, not a silently shortened note: the row
    // is still there, and the plan-level truncation line says the rest is not.
    assert.match(rendered, /^… \(truncated: tasks 1-\d+ of 60; output capped at 64 KiB\)$/mu)
    assert.ok(
      Buffer.byteLength(rendered, 'utf8') <= 64 * 1024 + 128,
      `the answer must stay inside the cap, got ${Buffer.byteLength(rendered, 'utf8')} bytes`,
    )
    // One line per shown task, and no note forged a row of its own.
    const rows = rendered.split('\n').filter((line) => line.startsWith('[ ]'))
    assert.ok(rows.length > 0)
    for (const row of rows) assert.match(row, /· note: n+/u)
  })
})
