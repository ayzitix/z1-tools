/**
 * The plan tools: patches, guards and rendering.
 *
 * One document per workspace (`.z1/plan.json`), and no tool accepts it whole:
 * `plan.write` creates and appends, `task.update` patches one task,
 * `task.remove` drops one task. What this file pins, in the order of the brief:
 *
 * - a write reports exactly what it did and moves `revision` by exactly one;
 * - every refusal leaves the file byte-identical (sha256 before and after), so
 *   "nothing was written" is a fact and not a promise;
 * - the cycle message is the one the brief fixes word for word;
 * - the stale guard has both forms: an explicit `revision` (E_REVISION) and the
 *   per-process hash (E_STALE), and the explicit one wins;
 * - `plan.read` renders the goal, the fixed-order counts, one glyph row per
 *   task in file order, and the `unblocked:`/`blocked:` lines.
 *
 * Nothing here asserts a POSIX mode or creates a symlink: the suite has to run
 * on a Windows worker too, where `chmod` reports 0666 for everything and a
 * symlink needs a privilege the test process does not have.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { services } from '../index.js'
import { planRead, planWrite, taskRemove, taskUpdate } from '../lib/plan.js'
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

async function readPlan(workspace) {
  return JSON.parse(await readFile(planFile(workspace), 'utf8'))
}

/** sha256 of a file's bytes; the "nothing was written" check. */
async function hashFile(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

// 1. A fresh workspace gets schemaVersion 1, revision 1 and the tasks in order.
test('plan.write creates the document and reports the write', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const result = await planWrite(ctx, {
      goal: 'Ship item 1: tasks and a plan the agent owns',
      tasks: [{ title: 'Read the brief' }, { title: 'Write the plan tools' }],
    })
    assert.equal(result, 'plan: wrote .z1/plan.json · revision 1 · 2 tasks (added 2, goal set)')

    const document = await readPlan(workspace)
    assert.equal(document.schemaVersion, 1)
    assert.equal(document.revision, 1)
    assert.equal(document.goal, 'Ship item 1: tasks and a plan the agent owns')
    assert.equal(document.migratedFrom, undefined)
    assert.deepEqual(
      document.tasks.map((task) => [task.id, task.title, task.status]),
      [
        ['read-the-brief', 'Read the brief', 'pending'],
        ['write-the-plan-tools', 'Write the plan tools', 'pending'],
      ],
    )
    for (const task of document.tasks) {
      assert.deepEqual(task.dependsOn, [])
      assert.equal(task.owner, 'main')
      assert.equal(task.note, null)
      assert.equal(typeof task.createdAt, 'string')
      assert.equal(task.createdAt, task.updatedAt)
    }
    const text = await readFile(planFile(workspace), 'utf8')
    assert.match(text, /^\{\r?\n {2}"schemaVersion": 1,/u)
    assert.match(text, /\r?\n$/u)
  })
})

// 2. A second write appends and replaces the goal; the existing tasks keep their
//    status and their updatedAt.
test('plan.write appends a task and replaces the goal without touching the others', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { goal: 'First job', tasks: [{ title: 'Alpha' }, { title: 'Beta' }] })
    const before = await readPlan(workspace)
    const result = await planWrite(ctx, {
      goal: 'Second job',
      tasks: [{ title: 'Gamma', dependsOn: ['alpha'] }],
    })
    assert.equal(result, 'plan: wrote .z1/plan.json · revision 2 · 3 tasks (added 1, goal set)')

    const after = await readPlan(workspace)
    assert.equal(after.goal, 'Second job')
    assert.deepEqual(after.tasks.map((task) => task.id), ['alpha', 'beta', 'gamma'])
    assert.deepEqual(after.tasks.slice(0, 2), before.tasks)
    assert.deepEqual(after.tasks[2].dependsOn, ['alpha'])
    assert.equal(after.createdAt, before.createdAt)
  })
})

// 3. A reused id is refused and the file is byte-identical afterwards.
test('plan.write refuses a duplicate id and writes nothing', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'alpha', title: 'Alpha' }] })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(planWrite(ctx, { tasks: [{ id: 'alpha', title: 'Again' }] }))
    assert.match(error.message, /^plan\.write: E_DUPLICATE_ID /u)
    assert.match(error.message, /"alpha" already exists; use task\.update/u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 4. A dependency nobody declares anywhere is refused, and named.
test('plan.write refuses a dependency that is in neither the file nor the call', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'docs', title: 'Docs' }] })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(
      planWrite(ctx, { tasks: [{ id: 'site', title: 'Site', dependsOn: ['lint'] }] }),
    )
    assert.match(error.message, /^plan\.write: E_UNKNOWN_DEPENDENCY /u)
    assert.match(error.message, /"site" depends on "lint"; no such task/u)
    assert.match(error.message, /Known ids: docs/u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 5. The cycle message, word for word.
test('plan.write reports a cycle with the exact sentence and writes nothing', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'keep', title: 'Keep' }] })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(
      planWrite(ctx, {
        tasks: [
          { id: 't1', title: 'One', dependsOn: ['t2'] },
          { id: 't2', title: 'Two', dependsOn: ['t1'] },
        ],
      }),
    )
    assert.equal(
      error.message,
      'plan.write: E_CYCLE "t1" → "t2" → "t1"; nothing was written. ' +
        'Remove one of these dependsOn edges.',
    )
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 6. A patch that closes an existing chain is the same cycle, reported from the
//    same node.
test('task.update refuses a dependsOn that closes a cycle', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [
        { id: 'a', title: 'A', dependsOn: ['b'] },
        { id: 'b', title: 'B' },
      ],
    })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(taskUpdate(ctx, { id: 'b', dependsOn: ['a'] }))
    assert.match(error.message, /^task\.update: E_CYCLE "a" → "b" → "a"; nothing was written\./u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 7. One status change is one revision, and it disturbs nothing else.
test('task.update moves the revision by exactly one and leaves the other tasks alone', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [{ title: 'One' }, { title: 'Two' }, { title: 'Three' }],
    })
    const before = await readPlan(workspace)
    const result = await taskUpdate(ctx, { id: 'one', status: 'in_progress' })
    const after = await readPlan(workspace)

    assert.equal(result, 'task: one → in_progress · revision 2')
    assert.equal(after.revision, before.revision + 1)
    assert.equal(after.tasks[0].status, 'in_progress')
    assert.deepEqual(after.tasks.slice(1), before.tasks.slice(1))
    assert.equal(after.tasks[1].updatedAt, before.tasks[1].updatedAt)
    assert.equal(after.tasks[2].updatedAt, before.tasks[2].updatedAt)
  })
})

// 8. `done` needs settled dependencies, and the refusal says which one and how
//    to get out of it.
test('task.update refuses done while a dependency is pending', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [{ title: 'Dep' }, { title: 'Main', dependsOn: ['dep'] }],
    })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(taskUpdate(ctx, { id: 'main', status: 'done' }))
    assert.match(error.message, /^task\.update: E_DEPENDENCY_UNMET /u)
    assert.match(error.message, /"main" needs "dep" \(pending\) done first/u)
    assert.match(error.message, /set it blocked, or finish the dependency/u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 9. A settled dependency frees the task, and a cancelled one counts as settled.
test('task.update accepts done once every dependency is done or cancelled', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [
        { title: 'Dep' },
        { title: 'Main', dependsOn: ['dep'] },
        { title: 'Last', dependsOn: ['main'] },
      ],
    })
    await taskUpdate(ctx, { id: 'dep', status: 'done' })
    const released = await taskUpdate(ctx, { id: 'main', status: 'done' })
    assert.equal(released, 'task: main → done · revision 3 · unblocked now: last')

    await planWrite(ctx, { tasks: [{ title: 'Gone' }, { title: 'Later', dependsOn: ['gone'] }] })
    await taskUpdate(ctx, { id: 'gone', status: 'cancelled' })
    const cancelledParent = await taskUpdate(ctx, { id: 'later', status: 'done' })
    assert.match(cancelledParent, /^task: later → done · revision /u)
  })
})

// 10. At most one task is in progress, and the refusal names the other one.
test('task.update refuses a second in_progress task', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ title: 'Running' }, { title: 'Waiting' }] })
    await taskUpdate(ctx, { id: 'running', status: 'in_progress' })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(taskUpdate(ctx, { id: 'waiting', status: 'in_progress' }))
    assert.match(error.message, /^task\.update: E_BUSY /u)
    assert.match(
      error.message,
      /"running" is already in_progress; set it back to pending or done before starting "waiting"/u,
    )
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 11. An unknown id lists at most eight known ones, so the next call can be right.
test('task.update names an unknown id and caps the known ids at eight', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const tasks = Array.from({ length: 10 }, (unused, index) => ({ title: `Step ${index + 1}` }))
    await planWrite(ctx, { tasks })
    const error = await rejection(taskUpdate(ctx, { id: 'tets', status: 'pending' }))
    assert.match(error.message, /^task\.update: E_UNKNOWN_ID no task "tets"\. /u)
    assert.match(error.message, /Known ids: step-1, step-2, step-3, step-4, step-5, step-6, step-7, step-8…\+2\./u)
    assert.equal(error.message.includes('step-9'), false)
  })
})

// 12. Repeating a value costs nothing: no write, no revision bump.
test('task.update answers no change when the value is the one the task holds', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ title: 'Task' }] })
    await taskUpdate(ctx, { id: 'task', status: 'in_progress' })
    const before = await hashFile(planFile(workspace))
    const result = await taskUpdate(ctx, { id: 'task', status: 'in_progress' })
    assert.equal(result, 'task: task → in_progress · no change (revision 2)')
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 13. A task with dependents stays; a leaf goes and the count is reported.
test('task.remove refuses a task with dependents and drops a leaf', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [
        { title: 'Base' },
        { title: 'Middle', dependsOn: ['base'] },
        { title: 'Leaf' },
      ],
    })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(taskRemove(ctx, { id: 'base' }))
    assert.match(error.message, /^task\.remove: E_HAS_DEPENDENTS /u)
    assert.match(error.message, /"base" is needed by "middle"; remove those edges first/u)
    assert.equal(await hashFile(planFile(workspace)), before)

    const result = await taskRemove(ctx, { id: 'leaf' })
    assert.equal(result, 'task: dropped leaf · revision 2 · 2 tasks left')
    assert.deepEqual(
      (await readPlan(workspace)).tasks.map((task) => task.id),
      ['base', 'middle'],
    )
  })
})

// 14. The whole read: goal, counts, one glyph row per task in file order, then
//     what can start and what cannot.
test('plan.read renders the goal, the counts, one row per task and the edges', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      goal: 'Ship item 1: tasks and a plan the agent owns',
      tasks: [
        { id: 'read-meta-js', title: 'Read z1-tools/lib/meta.js' },
        {
          id: 'write-plan-tools',
          title: 'Add plan.read, plan.write and task.update',
          dependsOn: ['read-meta-js'],
        },
        { id: 'tests', title: 'Unit tests for the plan tools', dependsOn: ['write-plan-tools'] },
        { id: 'prompt', title: 'Add the core.plan section' },
        { id: 'live-run', title: 'One live model run through z1', dependsOn: ['tests'] },
      ],
    })
    await taskUpdate(ctx, { id: 'read-meta-js', status: 'done' })
    await taskUpdate(ctx, { id: 'write-plan-tools', status: 'in_progress' })
    await taskUpdate(ctx, { id: 'live-run', status: 'blocked' })

    const rendered = await planRead(ctx, {})
    assert.equal(
      rendered,
      [
        'plan: Ship item 1: tasks and a plan the agent owns',
        'revision 4 · 5 tasks: 1 done, 1 in_progress, 2 pending, 1 blocked, 0 cancelled',
        '[x] read-meta-js · Read z1-tools/lib/meta.js · main',
        '[~] write-plan-tools · Add plan.read, plan.write and task.update · ← read-meta-js · main',
        '[ ] tests · Unit tests for the plan tools · ← write-plan-tools · main',
        '[ ] prompt · Add the core.plan section · main',
        '[!] live-run · One live model run through z1 · ← tests · main',
        'unblocked: prompt',
        'blocked: tests ← write-plan-tools (in_progress)',
      ].join('\n'),
    )
  })
})

// 15. No file, no plan, and nothing created by asking.
test('plan.read reports a missing plan and creates nothing', async () => {
  await withWorkspace(async (workspace, ctx) => {
    assert.equal(await planRead(ctx, {}), 'no plan (.z1/plan.json)')
    assert.equal(await exists(join(workspace, '.z1')), false)
  })
})

// 16. A broken document is one line naming its size, never a dump of it.
test('plan.read refuses invalid JSON without quoting it', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const text = '{"schemaVersion": 1, "goal": "hunter2", "secret": "hunter2",'
    await writeFile(workspace, '.z1/plan.json', text)
    const error = await rejection(planRead(ctx, {}))
    assert.match(error.message, /^plan\.read: E_CORRUPT /u)
    assert.match(error.message, new RegExp(`${Buffer.byteLength(text)} bytes at position \\d+`, 'u'))
    assert.equal(error.message.includes('hunter2'), false)
    assert.equal(error.message.includes('secret'), false)
  })
})

// 17. A version this build does not read is refused before anything else.
test('plan.read refuses an unknown schemaVersion and leaves the file alone', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const text = '{"schemaVersion": 2, "revision": 1, "goal": null, "tasks": []}\n'
    await writeFile(workspace, '.z1/plan.json', text)
    const error = await rejection(planRead(ctx, {}))
    assert.match(
      error.message,
      /^plan\.read: E_VERSION \.z1\/plan\.json has schemaVersion 2; this build reads 1\./u,
    )
    assert.equal(await readFile(planFile(workspace), 'utf8'), text)
  })
})

// 18. The two forms of the guard: an explicit revision, and the process's hash.
test('a stale revision is E_REVISION, and an unseen rewrite is E_STALE', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ title: 'Task' }] })
    const before = await hashFile(planFile(workspace))

    const revisionError = await rejection(taskUpdate(ctx, { id: 'task', status: 'done', revision: 7 }))
    assert.match(
      revisionError.message,
      /^task\.update: E_REVISION revision 7 does not match; \.z1\/plan\.json is at revision 1\./u,
    )
    assert.match(revisionError.message, /Call plan\.read, then retry/u)
    assert.equal(await hashFile(planFile(workspace)), before)

    // Another writer replaces the document: the hash this process recorded no
    // longer matches, so the write is refused until it reads again.
    const replaced = JSON.parse(await readFile(planFile(workspace), 'utf8'))
    replaced.revision = 5
    await writeFile(workspace, '.z1/plan.json', `${JSON.stringify(replaced, null, 2)}\n`)
    const staleError = await rejection(taskUpdate(ctx, { id: 'task', status: 'done' }))
    assert.match(
      staleError.message,
      /^task\.update: E_STALE \.z1\/plan\.json changed since this run read it; it is now at revision 5\./u,
    )

    // After a fresh read the same call goes through.
    await planRead(ctx, {})
    const result = await taskUpdate(ctx, { id: 'task', status: 'done' })
    assert.equal(result, 'task: task → done · revision 6')
  })
})

// 19. reset is the only way to empty a plan, and it is gated on finished work.
test('plan.write reset drops finished tasks and refuses open ones', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { goal: 'First job', tasks: [{ title: 'One' }, { title: 'Two' }] })
    const first = await readPlan(workspace)
    await taskUpdate(ctx, { id: 'one', status: 'done' })
    await taskUpdate(ctx, { id: 'two', status: 'cancelled' })

    const result = await planWrite(ctx, { reset: true })
    assert.equal(result, 'plan: reset .z1/plan.json · revision 4 · 0 tasks (dropped 2 finished)')
    const after = await readPlan(workspace)
    assert.deepEqual(after.tasks, [])
    assert.equal(after.goal, 'First job')
    assert.equal(after.createdAt, first.createdAt)

    await planWrite(ctx, { tasks: [{ title: 'Open' }] })
    const before = await hashFile(planFile(workspace))
    const error = await rejection(planWrite(ctx, { reset: true }))
    assert.match(
      error.message,
      /^plan\.write: E_OPEN_TASKS reset needs every task done or cancelled; "open" is pending\./u,
    )
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// 20. Text is stored on one line, and a title over the cap is an argument error.
test('a newline in a title is stored as a space and a 501-character title is E_ARG', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ title: 'First line\nsecond\tline' }] })
    const document = await readPlan(workspace)
    assert.equal(document.tasks[0].title, 'First line second line')

    const error = await rejection(planWrite(ctx, { tasks: [{ title: 'x'.repeat(501) }] }))
    assert.match(
      error.message,
      /^plan\.write: E_ARG tasks\[0\]\.title is 501 characters, over the 500-character cap\./u,
    )
  })
})

// 21. The retired pair answers with the replacement, not with "unknown tool".
test('todo.write and todo.read answer E_RETIRED and name what replaced them', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const service = services.tools(ctx)

    const write = await rejection(service.call('todo.write', { items: [{ text: 'x' }] }))
    assert.match(write.message, /^todo\.write: E_RETIRED todo\.write is retired; /u)
    assert.match(write.message, /use plan\.write \(goal, tasks\) and task\.update \(one task\)/u)
    // The answer is checked against the workspace, not pasted from a constant:
    // there is no legacy list here, so it must not claim a migration happened.
    assert.doesNotMatch(write.message, /was migrated into/u)
    assert.match(
      write.message,
      /\.z1\/todos\.json and no \.z1\/plan\.json in this workspace; call plan\.write to create the plan\.$/u,
    )

    const read = await rejection(service.call('todo.read', {}))
    assert.match(read.message, /^todo\.read: E_RETIRED todo\.read is retired; call plan\.read\.$/u)

    assert.equal(await exists(planFile(workspace)), false)
  })
})

test('the retired todo.write names the file it found, and process.output a fresh cursor', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(workspace, '.z1/todos.json', `${JSON.stringify({ items: [] })}
`)
    const withLegacy = await rejection(services.tools(ctx).call('todo.write', {}))
    assert.match(withLegacy.message, /\.z1\/todos\.json is on disk; the next plan\.read or plan\.write imports it/u)
    assert.doesNotMatch(withLegacy.message, /was migrated into/u)

    await planWrite(ctx, { goal: 'Ship it' })
    const withPlan = await rejection(services.tools(ctx).call('todo.write', {}))
    assert.match(
      withPlan.message,
      /\.z1\/todos\.json is on disk and \.z1\/plan\.json exists; a legacy list is imported only while there is no plan, so nothing is imported now\./u,
    )

    // `process.output` counted characters; handing that number back as a byte
    // cursor is the one thing the replaced message must not invite.
    const retired = await rejection(services.tools(ctx).call('process.output', {}))
    assert.doesNotMatch(retired.message, /same cursor/u)
    assert.match(retired.message, /byte offset/u)
    assert.match(retired.message, /no cursor to read from byte 0/u)
  })
})

// Beyond the brief's list, because "never truncated" has to be proven: a broker
// write that fails leaves the previous document and no temp file behind.
test('a failed write leaves the previous document byte-identical', async () => {
  await withWorkspace(async (workspace, inner) => {
    await planWrite(inner, { goal: 'Keep me', tasks: [{ title: 'First' }] })
    const before = await hashFile(planFile(workspace))
    const failing = {
      ...inner,
      fs: {
        ...inner.fs,
        write: async () => {
          throw new Error('cannot write "plan.json": EACCES')
        },
      },
    }
    const error = await rejection(planWrite(failing, { tasks: [{ title: 'Second' }] }))
    assert.match(error.message, /^plan\.write: E_IO cannot write "\.z1\/plan\.json": EACCES /u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

// The answer is bounded: 200 tasks with full titles do not fit in 64 KiB.
test('plan.read caps a long plan and says how much it dropped', async () => {
  await withWorkspace(async (workspace, ctx) => {
    for (let call = 0; call < 4; call += 1) {
      const tasks = Array.from({ length: 50 }, () => ({ title: 'row '.repeat(125) }))
      await planWrite(ctx, { tasks })
    }
    const rendered = await planRead(ctx, {})
    assert.match(rendered, /… \(truncated: tasks 1-\d+ of 200; output capped at 64 KiB\)$/mu)
    assert.ok(Buffer.byteLength(rendered, 'utf8') < 64 * 1024 + 1024)
  })
})
