/**
 * Migration from the retired `.z1/todos.json`.
 *
 * The rule is: eager, idempotent, non-destructive. Eager, because every plan
 * tool migrates before it uses the plan, so a workspace that predates the plan
 * tools is never left with a plan it cannot see. Idempotent, because a plan file
 * means no migration — including after `plan.write reset`, so a reset can never
 * resurrect an old list. Non-destructive, because the tool does not write a file
 * it did not create: `.z1/todos.json` keeps its exact bytes, its sha256 is
 * recorded in `migratedFrom`, and an unreadable legacy file produces an empty
 * plan plus one line rather than an error or a rewrite.
 *
 * Numbered as in the brief (§G, tests 22-28).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { MAX_TASKS, planRead } from '../lib/plan.js'
import { cleanup, exists, makeCtx, makeTemp, writeFile } from './helpers.js'

async function withWorkspace(fn) {
  const workspace = await makeTemp()
  try {
    return await fn(workspace, makeCtx(workspace))
  } finally {
    await cleanup(workspace)
  }
}

function legacyPath(workspace) {
  return join(workspace, '.z1', 'todos.json')
}

function planPath(workspace) {
  return join(workspace, '.z1', 'plan.json')
}

async function readPlan(workspace) {
  return JSON.parse(await readFile(planPath(workspace), 'utf8'))
}

async function hashFile(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** A legacy list as `todo.write` used to produce it. */
function legacyDocument(items) {
  return `${JSON.stringify({ items }, null, 2)}\n`
}

// 22. One task per item, statuses mapped one to one, and the bytes recorded.
test('plan.read imports the legacy list once and records its sha256', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const items = [
      { text: 'Write the tools', status: 'done' },
      { text: 'Test the tools', status: 'in_progress' },
      { text: 'Ship the tools', status: 'pending' },
    ]
    const legacy = legacyDocument(items)
    await writeFile(workspace, '.z1/todos.json', legacy)

    const rendered = await planRead(ctx, {})
    assert.match(
      rendered,
      /^plan: \(no goal\)\r?\nrevision 1 · 3 tasks: 1 done, 1 in_progress, 1 pending, 0 blocked, 0 cancelled\r?\n/u,
    )
    assert.match(rendered, /^\[x\] write-the-tools · Write the tools · main$/mu)

    const document = await readPlan(workspace)
    assert.equal(document.schemaVersion, 1)
    assert.equal(document.revision, 1)
    assert.equal(document.goal, null)
    assert.deepEqual(
      document.tasks.map((task) => [task.id, task.title, task.status]),
      [
        ['write-the-tools', 'Write the tools', 'done'],
        ['test-the-tools', 'Test the tools', 'in_progress'],
        ['ship-the-tools', 'Ship the tools', 'pending'],
      ],
    )
    for (const task of document.tasks) {
      assert.deepEqual(task.dependsOn, [])
      assert.equal(task.owner, 'main')
      assert.equal(task.note, null)
    }
    assert.equal(document.migratedFrom.path, '.z1/todos.json')
    assert.equal(document.migratedFrom.items, 3)
    assert.equal(
      document.migratedFrom.sha256,
      createHash('sha256').update(legacy, 'utf8').digest('hex'),
    )
    assert.equal(typeof document.migratedFrom.at, 'string')
  })
})

// 23. The legacy file is read, never written.
test('the migration leaves .z1/todos.json byte-identical', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text: 'One' }]))
    const before = await hashFile(legacyPath(workspace))
    await planRead(ctx, {})
    assert.equal(await hashFile(legacyPath(workspace)), before)
  })
})

// 24. A plan that exists is never migrated into again; drift is reported.
test('a second read does not migrate again and reports the legacy drift', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text: 'One' }]))
    await planRead(ctx, {})
    const first = await readPlan(workspace)

    const edited = legacyDocument([{ text: 'Changed' }, { text: 'Again' }])
    await writeFile(workspace, '.z1/todos.json', edited)

    const rendered = await planRead(ctx, {})
    assert.match(
      rendered,
      /^! \.z1\/todos\.json changed since migration \(2 items now\); its items are not in the plan$/mu,
    )
    const second = await readPlan(workspace)
    assert.deepEqual(second.tasks, first.tasks)
    assert.equal(second.revision, first.revision)
    assert.equal(second.migratedFrom.sha256, first.migratedFrom.sha256)
  })
})

// 25. Long text keeps a 500-character title and the whole text in the note.
test('a 640-character item becomes a 500-character title with the text in note', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const text = 'a'.repeat(640)
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text, status: 'pending' }]))
    await planRead(ctx, {})

    const document = await readPlan(workspace)
    assert.equal(document.tasks[0].title.length, 500)
    assert.equal(document.tasks[0].title, text.slice(0, 500))
    assert.equal(document.tasks[0].note, text)
  })
})

// 26. An unknown status becomes pending and is reported by item number.
test('an unknown legacy status is read as pending and reported', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(
      workspace,
      '.z1/todos.json',
      legacyDocument([
        { text: 'One', status: 'done' },
        { text: 'Two', status: 'doing' },
        { text: 'Three', status: 'pending' },
        { text: 'Four', status: null },
      ]),
    )
    const rendered = await planRead(ctx, {})
    assert.match(rendered, /^! unknown status on items 2, 4 \(read as pending\)$/mu)

    const document = await readPlan(workspace)
    assert.deepEqual(
      document.tasks.map((task) => task.status),
      ['done', 'pending', 'pending', 'pending'],
    )
  })
})

// 27. Broken JSON is a one-line report, an empty plan, and an untouched file.
test('a legacy file that is not JSON creates an empty plan and leaves the file', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const broken = '{"items": [ {"text": "one"}'
    await writeFile(workspace, '.z1/todos.json', broken)

    const rendered = await planRead(ctx, {})
    assert.match(
      rendered,
      /^! \.z1\/todos\.json is not valid JSON \(\d+ bytes at position \d+\); created an empty plan and left the file alone$/mu,
    )
    assert.match(rendered, /^no tasks yet$/mu)

    const document = await readPlan(workspace)
    assert.deepEqual(document.tasks, [])
    assert.equal(document.migratedFrom, undefined)
    assert.equal(document.revision, 1)
    assert.equal(await readFile(legacyPath(workspace), 'utf8'), broken)
    assert.equal(await exists(legacyPath(workspace)), true)
  })
})

// 28a. Two items with the same text keep distinct ids.
test('identical legacy texts migrate to distinct ids', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(
      workspace,
      '.z1/todos.json',
      legacyDocument([{ text: 'Same thing' }, { text: 'Same thing' }, { text: 'Same thing' }]),
    )
    await planRead(ctx, {})
    const ids = (await readPlan(workspace)).tasks.map((task) => task.id)
    assert.deepEqual(ids, ['same-thing', 'same-thing-2', 'same-thing-3'])
    assert.equal(new Set(ids).size, 3)
  })
})

// 28b. Over the task cap, the first 200 are kept and the rest are counted.
test('201 legacy items migrate to 200 tasks plus the cap line', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const items = Array.from({ length: 201 }, (unused, index) => ({ text: `step ${index + 1}` }))
    await writeFile(workspace, '.z1/todos.json', legacyDocument(items))

    const rendered = await planRead(ctx, {})
    assert.match(
      rendered,
      /^! \.z1\/todos\.json has 201 items, over the 200-task cap; kept the first 200$/mu,
    )
    const document = await readPlan(workspace)
    assert.equal(document.tasks.length, MAX_TASKS)
    assert.equal(document.migratedFrom.items, MAX_TASKS)
    assert.equal(document.tasks[0].id, 'step-1')
    assert.equal(document.tasks[MAX_TASKS - 1].id, 'step-200')
  })
})
