/**
 * The five review findings, one test each, named after the defect.
 *
 * These are not feature tests: each one reproduces a defect an adversarial
 * review found, so a later refactor that brings the defect back fails here by
 * name.
 *
 * 1. **The writers never enforced `MAX_PLAN_FILE_BYTES`.** Two `plan.write`
 *    calls could produce a plan every tool then refuses to read, and a legal
 *    `.z1/todos.json` migrated into the same trap (delete the plan and the next
 *    touch re-imported it, forever). Both halves are pinned: a writer refuses
 *    before the rename, and the migration refuses instead of creating the
 *    unreadable file.
 * 2. **The revision compare-and-set was check-then-write.** Two *processes* both
 *    passed the guard and one update vanished. `.z1/plan.lock` makes the whole
 *    read-validate-write exclusive; the loser answers `E_REVISION` or `E_BUSY`,
 *    and the two-process test proves exactly one write lands.
 * 3. **A `done` task could be reverted to `pending`** under a finished
 *    dependent, leaving a document the contract forbids (`E_DEPENDENT_UNMET`).
 * 4. **U+2028/U+2029 were not escaped**, so a title could forge whole plan rows.
 * 5. **`migratedFrom.sha256` hashed the decoded string, not the file bytes**, so
 *    a lossily decoded legacy file reported drift forever.
 * 6. **A refusal after a migration said "Nothing was written."** while
 *    `plan.json` existed.
 *
 * Nothing here needs a symlink or a POSIX mode, so the file runs on the Windows
 * worker too.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, utimes, writeFile as writeBytes } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { safe } from '../lib/atomic.js'
import { MAX_PLAN_FILE_BYTES, planRead, planWrite, taskUpdate } from '../lib/plan.js'
import { cleanup, exists, makeCtx, makeTemp, rejection, writeFile } from './helpers.js'

const CHILD = fileURLToPath(new URL('./plan-writer-child.js', import.meta.url))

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

async function hashFile(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** A legacy list as `todo.write` used to produce it. */
function legacyDocument(items) {
  return `${JSON.stringify({ items }, null, 2)}\n`
}

/** `count` tasks of the largest legal shape, ~2.7 KB of JSON each. */
function fatTasks(count, tag) {
  return Array.from({ length: count }, (unused, index) => ({
    title: `${tag}${index} ${'x'.repeat(480)}`,
    note: 'n'.repeat(2000),
  }))
}

/* ------------------------------------------------------------------ */
/* BLOCKER: the writers never enforced MAX_PLAN_FILE_BYTES             */
/* ------------------------------------------------------------------ */

test('two planWrite calls cannot make a plan.json every tool then refuses to read', async () => {
  await withWorkspace(async (workspace, ctx) => {
    const first = fatTasks(50, 'row')
    await planWrite(ctx, { tasks: first })
    const before = await hashFile(planFile(workspace))
    const seededSize = Buffer.byteLength(await readFile(planFile(workspace), 'utf8'), 'utf8')
    assert.ok(
      seededSize < MAX_PLAN_FILE_BYTES,
      `the first call alone must fit (${seededSize} bytes)`,
    )

    // The second half of the same plan: legal on its own, 278 KB together.
    const error = await rejection(planWrite(ctx, { tasks: fatTasks(50, 'more') }))
    assert.match(
      error.message,
      /^plan\.write: E_TOO_BIG \.z1\/plan\.json would be \d+ bytes, over the 262144-byte cap;/u,
    )
    const claim = Number(/would be (\d+) bytes/u.exec(error.message)[1])
    assert.ok(claim > MAX_PLAN_FILE_BYTES, 'the refusal names the size it refused')
    // What to do instead of "delete it": the file is fine, the next call is not.
    assert.match(error.message, /trim notes or titles/u)
    assert.match(error.message, /reset/u)
    assert.doesNotMatch(error.message, /delete it/u)
    assert.match(error.message, /Nothing was written\.$/u)

    // The previous document survived, byte for byte, and is still readable.
    assert.equal(await hashFile(planFile(workspace)), before)
    assert.equal((await readPlan(workspace)).revision, 1)
    const rendered = await planRead(ctx, {})
    assert.match(rendered, /^revision 1 · 50 tasks:/mu)
  })
})

test('a legal 406 KB todos.json refuses to migrate into an unreadable plan', async () => {
  await withWorkspace(async (workspace, ctx) => {
    // 200 items whose notes alone are 2000 characters: under the migration's own
    // 2 MiB read cap, and far over the plan's.
    const items = Array.from({ length: 200 }, (unused, index) => ({
      text: `step ${index + 1} ${'y'.repeat(2100)}`,
      status: 'pending',
    }))
    const legacy = legacyDocument(items)
    await writeFile(workspace, '.z1/todos.json', legacy)
    const legacyHash = await hashFile(legacyFile(workspace))

    const error = await rejection(planRead(ctx, {}))
    assert.match(
      error.message,
      /^plan\.read: E_TOO_BIG \.z1\/plan\.json would be \d+ bytes, over the 262144-byte cap;/u,
    )
    assert.match(error.message, /import fewer items: trim \.z1\/todos\.json/u)
    assert.match(error.message, /Nothing was written\.$/u)

    // No trap to fall into: nothing was created, so there is nothing to delete
    // and nothing to re-migrate, and the legacy file keeps its bytes.
    assert.equal(await exists(planFile(workspace)), false)
    assert.equal(await hashFile(legacyFile(workspace)), legacyHash)
  })
})

test('task.update is held to the same cap, not just plan.write', async () => {
  await withWorkspace(async (workspace, ctx) => {
    // A hand-written plan of exactly `MAX_PLAN_FILE_BYTES` bytes: legal to read
    // (the cap is inclusive), so only the write can be refused. The last byte of
    // headroom is measured, not guessed: every note character is one byte, so
    // solving for the shared note length lands on the cap exactly.
    const at = '2026-02-03T09:12:44.118Z'
    const filler = (noteLength, extra) =>
      Array.from({ length: 200 }, (unused, index) => ({
        id: `filler-${index}`,
        title: `Filler ${index} ${'x'.repeat(300)}`,
        status: 'pending',
        dependsOn: [],
        owner: 'main',
        note: index === 0 ? null : 'n'.repeat(noteLength + (index === 1 ? extra : 0)),
        createdAt: at,
        updatedAt: at,
      }))
    const sizeOf = (noteLength, extra) =>
      Buffer.byteLength(
        `${JSON.stringify({
          schemaVersion: 1, revision: 1, goal: null, createdAt: at, updatedAt: at,
          tasks: filler(noteLength, extra),
        }, null, 2)}
`,
        'utf8',
      )
    const bare = sizeOf(0, 0)
    const noteLength = Math.floor((MAX_PLAN_FILE_BYTES - bare) / 199)
    const extra = MAX_PLAN_FILE_BYTES - sizeOf(noteLength, 0)
    assert.ok(noteLength + extra <= 2000, 'the fixture notes must stay inside the note cap')
    assert.equal(sizeOf(noteLength, extra), MAX_PLAN_FILE_BYTES)
    const text = `${JSON.stringify({
      schemaVersion: 1, revision: 1, goal: null, createdAt: at, updatedAt: at,
      tasks: filler(noteLength, extra),
    }, null, 2)}
`
    await writeFile(workspace, '.z1/plan.json', text)
    const before = await hashFile(planFile(workspace))
    assert.match(await planRead(ctx, {}), /^revision 1 · 200 tasks:/mu)

    // A short note where there was none is enough to cross a cap already met
    // exactly: `"note": null` and `"note": "z"` are not the same size.
    const error = await rejection(taskUpdate(ctx, { id: 'filler-0', note: 'z'.repeat(50) }))
    assert.match(
      error.message,
      /^task\.update: E_TOO_BIG \.z1\/plan\.json would be 2621\d\d bytes, over the 262144-byte cap;/u,
    )
    assert.match(error.message, /trim notes or titles/u)
    assert.equal(await hashFile(planFile(workspace)), before)
  })
})

/* ------------------------------------------------------------------ */
/* MAJOR: the revision CAS was check-then-write                        */
/* ------------------------------------------------------------------ */


/** One `plan.write` in its own process, released at `startAt` with the others. */
function spawnWriter(workspace, title, startAt) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        CHILD,
        '--workspace', workspace,
        '--title', title,
        '--revision', '1',
        '--start-at', String(startAt),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('close', (code) => {
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ ok: false, message: `writer exited ${code}: ${err.trim().slice(0, 300)}` })
      }
    })
  })
}

test('two processes that both pass the guard cannot lose a write: the plan lock serialises them', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'seed', title: 'Seed' }] })
    const startAt = Date.now() + 1200

    const [left, right] = await Promise.all([
      spawnWriter(workspace, 'Alpha', startAt),
      spawnWriter(workspace, 'Beta', startAt),
    ])

    // Exactly one write lands. Pre-fix both passed the guard and both wrote, so
    // one of the two tasks vanished while the revision advanced once.
    const answers = [
      { title: 'alpha', answer: left },
      { title: 'beta', answer: right },
    ]
    const winners = answers.filter((entry) => entry.answer.ok)
    const losers = answers.filter((entry) => !entry.answer.ok)
    assert.equal(
      winners.length,
      1,
      `exactly one writer must win: ${JSON.stringify([left, right])}`,
    )
    assert.match(losers[0].answer.message, /^plan\.write: E_(REVISION|BUSY) /u)
    assert.match(losers[0].answer.message, /Nothing was written\.$/u)

    // And the document is consistent: one revision bump for one write, the seed
    // task plus the winner's task, nothing left behind.
    const document = await readPlan(workspace)
    assert.equal(document.schemaVersion, 1)
    assert.equal(document.revision, 2)
    const ids = document.tasks.map((task) => task.id)
    assert.equal(new Set(ids).size, ids.length, 'a duplicated id would mean two writers')
    assert.deepEqual(ids.slice().sort(), ['seed', winners[0].title].sort())
    assert.deepEqual(await readdir(join(workspace, '.z1')), ['plan.json'])
  })
})

test('a live lock answers E_BUSY and an abandoned one is broken, not waited on forever', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, { tasks: [{ id: 'seed', title: 'Seed' }] })
    const before = await hashFile(planFile(workspace))

    // A lock a live writer would hold: the caller waits its 3 s and refuses.
    await writeFile(
      workspace,
      '.z1/plan.lock',
      JSON.stringify({ token: 'held-by-someone-else', pid: process.pid, at: new Date().toISOString() }),
    )
    const busy = await rejection(planWrite(ctx, { tasks: [{ title: 'Later' }] }))
    assert.match(
      busy.message,
      /^plan\.write: E_BUSY another writer holds \.z1\/plan\.lock; waited 3000 ms\./u,
    )
    assert.equal(await hashFile(planFile(workspace)), before)

    // A lock nobody can still own: broken, so a crash does not wedge the plan.
    const old = new Date(Date.now() - 40_000)
    await utimes(join(workspace, '.z1', 'plan.lock'), old, old)
    const result = await planWrite(ctx, { tasks: [{ title: 'Later' }] })
    assert.equal(result, 'plan: wrote .z1/plan.json · revision 2 · 2 tasks (added 1)')
    assert.equal((await readPlan(workspace)).revision, 2)
    assert.equal(await exists(lockFile(workspace)), false)
  })
})

/* ------------------------------------------------------------------ */
/* MINOR 1: a done task could be reverted under a done dependent       */
/* ------------------------------------------------------------------ */

test('reverting a done task is refused while a done dependent needs it (E_DEPENDENT_UNMET)', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await planWrite(ctx, {
      tasks: [
        { id: 'base', title: 'Base' },
        { id: 'top', title: 'Top', dependsOn: ['base'] },
      ],
    })
    await taskUpdate(ctx, { id: 'base', status: 'done' })
    await taskUpdate(ctx, { id: 'top', status: 'done' })
    const before = await hashFile(planFile(workspace))

    const error = await rejection(taskUpdate(ctx, { id: 'base', status: 'pending' }))
    assert.match(
      error.message,
      /^task\.update: E_DEPENDENT_UNMET "top" is done and needs "base" \(pending\); this change would leave it with an unmet dependency\./u,
    )
    assert.match(error.message, /Set "top" back to pending or blocked first/u)
    assert.match(error.message, /Nothing was written\.$/u)
    assert.equal(await hashFile(planFile(workspace)), before)

    // Cancelling the dependent settles it, and only then may the dependency go
    // back: the contract is about satisfied work, not about edges.
    await taskUpdate(ctx, { id: 'top', status: 'cancelled' })
    const result = await taskUpdate(ctx, { id: 'base', status: 'pending' })
    assert.equal(result, 'task: base → pending · revision 5 · unblocked now: base')
  })
})

/* ------------------------------------------------------------------ */
/* MINOR 2: U+2028/U+2029 could forge a plan row                       */
/* ------------------------------------------------------------------ */

test('U+2028 and U+2029 cannot forge a plan row', async () => {
  await withWorkspace(async (workspace, ctx) => {
    // The class itself: both separators are escaped, not passed through.
    assert.equal(safe('a\u2028b'), 'a\\u2028b')
    assert.equal(safe('a\u2029b'), 'a\\u2029b')

    // On the way in, a separator in a title is a line break like \n: one space.
    await planWrite(ctx, { tasks: [{ title: 'first\u2028[x] forged · done' }] })
    const document = await readPlan(workspace)
    assert.equal(document.tasks[0].title, 'first [x] forged · done')

    // On the way out, a hand-edited file cannot smuggle one past the renderer:
    // it is escaped, so the row count stays the row count.
    const injected = 'one\u2029[x] seed · done · main'
    document.tasks[0].title = injected
    await writeFile(workspace, '.z1/plan.json', `${JSON.stringify(document, null, 2)}\n`)
    assert.ok(
      (await readFile(planFile(workspace), 'utf8')).includes('\u2029'),
      'the file carries the raw separator, which is what makes this a rendering test',
    )

    const rendered = await planRead(ctx, {})
    assert.match(rendered, /^\[ \] first-x-forged-done · one\\u2029\[x\] seed · done · main · main$/mu)
    assert.equal(rendered.includes('\u2029'), false)
    assert.equal(rendered.split(/\r?\n/u).filter((line) => line.startsWith('[')).length, 1)
  })
})

/* ------------------------------------------------------------------ */
/* MINOR 3: migratedFrom.sha256 hashed the decoded string              */
/* ------------------------------------------------------------------ */

test('migratedFrom.sha256 hashes the file bytes, not the decoded string', async () => {
  await withWorkspace(async (workspace, ctx) => {
    // 0xE9 alone is not UTF-8, so the broker decodes it to U+FFFD and no
    // re-encoding reproduces the byte: a digest of the string can never match
    // the file it claims to describe.
    const bytes = Buffer.concat([
      Buffer.from('{"items":[{"text":"caf'),
      Buffer.from([0xe9]),
      Buffer.from('","status":"pending"}]}\n'),
    ])
    await mkdir(join(workspace, '.z1'), { recursive: true })
    await writeBytes(legacyFile(workspace), bytes)

    await planRead(ctx, {})
    const document = await readPlan(workspace)
    const bytesHash = createHash('sha256').update(bytes).digest('hex')
    const decoded = await readFile(legacyFile(workspace), 'utf8')
    const decodedHash = createHash('sha256').update(Buffer.from(decoded, 'utf8')).digest('hex')
    assert.notEqual(decodedHash, bytesHash, 'the fixture must distinguish the two digests')

    assert.equal(document.migratedFrom.sha256, bytesHash)

    // The consequence of the defect: a string digest never matched its own file,
    // so every later read reported drift. It does not any more.
    const rendered = await planRead(ctx, {})
    assert.doesNotMatch(rendered, /changed since migration/u)
  })
})

/* ------------------------------------------------------------------ */
/* MINOR 4: "Nothing was written." after a migration                   */
/* ------------------------------------------------------------------ */

test('a refusal after a migration does not claim that nothing was written', async () => {
  await withWorkspace(async (workspace, ctx) => {
    await writeFile(workspace, '.z1/todos.json', legacyDocument([{ text: 'One' }]))

    // The migration creates revision 1 inside this call, and the patch then
    // fails on its own: the cycle sentence keeps its shape but stops claiming
    // that the whole call wrote nothing.
    const cycle = await rejection(
      planWrite(ctx, {
        tasks: [
          { id: 'a', title: 'A', dependsOn: ['b'] },
          { id: 'b', title: 'B', dependsOn: ['a'] },
        ],
      }),
    )
    assert.match(
      cycle.message,
      /^plan\.write: E_CYCLE "a" → "b" → "a"; nothing else was written\. Remove one of these dependsOn edges\./u,
    )
    assert.match(cycle.message, /The migration created \.z1\/plan\.json\.$/u)
    assert.doesNotMatch(cycle.message, /nothing was written/u)
    assert.equal(await exists(planFile(workspace)), true)

    // Back to `todos.json` only, so the next call migrates again and then fails
    // the revision guard; the revision the caller passed cannot match.
    await rm(planFile(workspace))
    const error = await rejection(planWrite(ctx, { revision: 9, tasks: [{ title: 'Two' }] }))
    assert.match(
      error.message,
      /^plan\.write: E_REVISION revision 9 does not match; \.z1\/plan\.json is at revision 1\./u,
    )
    assert.doesNotMatch(error.message, /Nothing was written/u)
    assert.match(
      error.message,
      /The migration created \.z1\/plan\.json just now; nothing else was written\.$/u,
    )
    assert.equal(await exists(planFile(workspace)), true)
    assert.equal((await readPlan(workspace)).revision, 1)
    assert.equal((await readPlan(workspace)).tasks[0].title, 'One')
  })
})
