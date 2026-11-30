/**
 * `mutations()` is the promise the host snapshots before it dispatches a call,
 * so these tests check the three things that promise has to be:
 *
 * 1. **complete** — a tool that writes declares the path it writes;
 * 2. **exact** — a provable no-op declares nothing, so a call that changes no
 *    byte does not consume a checkpoint number;
 * 3. **honest** — a tool that may change any file says `opaque`, and a name the
 *    module does not answer throws instead of claiming "writes nothing".
 *
 * The `apply_patch` case is checked against `applyPatch` itself rather than
 * against a hand-written list: the declaration is only worth anything if it
 * names exactly the files the tool then changes.
 *
 * @module z1-tools/tests/mutations
 */

import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { applyPatch } from '../lib/patch.js'
import { toolMutations } from '../lib/mutations.js'
import { cleanup, makeCtx, makeTemp } from './helpers.js'

const THREE_FILE_PATCH = [
  'a.txt',
  '<<<<<<< SEARCH',
  'one',
  '=======',
  'one!',
  '>>>>>>> REPLACE',
  '',
  'b.txt',
  '<<<<<<< SEARCH',
  'two',
  '=======',
  'two!',
  '>>>>>>> REPLACE',
  '',
  'c.txt',
  '<<<<<<< SEARCH',
  'three',
  '=======',
  'three!',
  '>>>>>>> REPLACE',
  '',
].join('\n')

test('write and edit declare their one path, and a provable no-op declares none', () => {
  assert.deepEqual(toolMutations('write', { path: 'src/app.ts', content: 'x' }), [
    { path: 'src/app.ts', op: 'write' },
  ])

  assert.deepEqual(toolMutations('edit', { path: 'src/app.ts', oldText: 'a', newText: 'b' }), [
    { path: 'src/app.ts', op: 'write' },
  ])
  // Claude Code's aliases are the same declaration.
  assert.deepEqual(toolMutations('edit', { path: 'src/app.ts', old_string: 'a', new_string: 'b' }), [
    { path: 'src/app.ts', op: 'write' },
  ])
  // Identical texts, and an `oldText` that is whitespace-only: `edit` writes
  // nothing for the first and refuses the second, so neither is a change.
  assert.deepEqual(toolMutations('edit', { path: 'src/app.ts', oldText: 'a', newText: 'a' }), [])
  assert.deepEqual(toolMutations('edit', { path: 'src/app.ts', oldText: '   ', newText: 'b' }), [])

  // Reads and z1's own state declare nothing; an unknown name is an error.
  assert.deepEqual(toolMutations('read', { path: 'src/app.ts' }), [])
  assert.deepEqual(toolMutations('git.status', {}), [])
  assert.deepEqual(toolMutations('plan.write', { goal: 'x' }), [])
  assert.throws(() => toolMutations('nope', {}), /unknown tool "nope"/)
})

test('apply_patch declares exactly the files applyPatch writes', async (t) => {
  const workspace = await makeTemp()
  t.after(() => cleanup(workspace))
  for (const [name, text] of [
    ['a.txt', 'one\n'],
    ['b.txt', 'two\n'],
    ['c.txt', 'three\n'],
  ]) {
    await writeFile(join(workspace, name), text)
  }

  const declared = toolMutations('apply_patch', { patch: THREE_FILE_PATCH })
  assert.deepEqual(declared, [
    { path: 'a.txt', op: 'write' },
    { path: 'b.txt', op: 'write' },
    { path: 'c.txt', op: 'write' },
  ])

  const result = await applyPatch(makeCtx(workspace), { patch: THREE_FILE_PATCH })
  assert.match(result, /3 files/)

  // Every declared path really changed, and every changed file was declared.
  const texts = await Promise.all(
    ['a.txt', 'b.txt', 'c.txt'].map((name) => readFile(join(workspace, name), 'utf8')),
  )
  assert.deepEqual(texts, ['one!\n', 'two!\n', 'three!\n'])

  // A patch that does not parse changes no byte, so it declares none.
  assert.deepEqual(toolMutations('apply_patch', { patch: 'not a patch at all' }), [])

  // Two hunks over one file stay one declaration.
  const twoHunks = [
    'a.txt',
    '<<<<<<< SEARCH',
    'one!',
    '=======',
    'ONE',
    '>>>>>>> REPLACE',
    '',
    'a.txt',
    '<<<<<<< SEARCH',
    'ONE',
    '=======',
    'one?',
    '>>>>>>> REPLACE',
    '',
  ].join('\n')
  assert.deepEqual(toolMutations('apply_patch', { patch: twoHunks }), [{ path: 'a.txt', op: 'write' }])
})

test('move names both ends, and shell declares opaque', () => {
  assert.deepEqual(toolMutations('move', { from: 'a/b.txt', to: 'c/b.txt' }), [
    { path: 'a/b.txt', op: 'move', to: 'c/b.txt' },
  ])
  assert.deepEqual(toolMutations('mkdir', { path: 'src/new' }), [{ path: 'src/new', op: 'mkdir' }])
  assert.deepEqual(toolMutations('shell', { command: 'rm -rf src' }), [{ path: '', op: 'opaque' }])
  assert.deepEqual(toolMutations('background.start', { command: 'node', args: [] }), [
    { path: '', op: 'opaque' },
  ])
})

test('a retired tool declares nothing, so its refusal consumes no checkpoint', () => {
  // The checkpoint is taken before dispatch: a declaration here would allocate
  // a number for a call whose only effect is `process.start: E_RETIRED …`.
  for (const name of ['process.start', 'process.output', 'process.kill', 'process.list']) {
    assert.deepEqual(toolMutations(name, { command: 'node', args: [] }), [], name)
  }
  // The live tool that really can keep changing files is still opaque.
  assert.deepEqual(toolMutations('background.start', { command: 'node' }), [
    { path: '', op: 'opaque' },
  ])
})

test('the README states the version and the mutation table the module implements', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))

  // A README that advertises a version the manifest does not is a lie a person
  // cannot fix by reading the code: it is the number they will install.
  assert.match(readme, new RegExp(`Current version: \\*\\*${manifest.version.replaceAll('.', '\\.')}\\*\\*`))

  // One row of the table is the whole "retired declares nothing" claim, and
  // `background.start` is the live tool a user will actually hit.
  const opaque = readme.split('\n').filter((line) => line.includes("op: 'opaque'"))
  assert.equal(opaque.length, 1, 'the table must have one opaque row')
  assert.match(opaque[0], /`background\.start`/u)
  assert.doesNotMatch(opaque[0], /process\./)
  const retired = readme.split('\n').find((line) => line.includes('retired `todo.*` and `process.*`'))
  assert.ok(retired !== undefined, 'the retired names are listed as declaring nothing')
  assert.match(retired, /\[\]/u)
})
