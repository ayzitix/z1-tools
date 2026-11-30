/**
 * Windows path spellings, and the answer each one gets.
 *
 * `path.resolve` gives three Windows arguments a meaning a workspace cannot
 * have, and every answer used to mislead: `a:b.txt` and `C:probe-relative.txt`
 * were read as that drive's current directory (so one refusal quoted `a:\b.txt`,
 * a path nobody typed, and the other read a file from the process cwd), a
 * `\\?\C:\…` target inside the workspace was refused as outside it because the
 * prefix survives `resolve`, and a `\\server\share` path leaked libuv's
 * `UNKNOWN: unknown error, lstat …` instead of naming the argument.
 *
 * What must not change is the guarantee: nothing outside the workspace is ever
 * reached. These tests pin the refusal (the argument as typed, a next step a
 * person can follow), the containment, and the spellings that worked before.
 *
 * Windows only: on POSIX each of these is an ordinary file name.
 */

import assert from 'node:assert/strict'
import { realpath, writeFile as writeBytes } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { mkdirTool, readTool, statTool } from '../lib/fs.js'
import { cleanup, makeCtx, makeTemp, rejection, writeFile } from './helpers.js'

const SEP = String.fromCharCode(92)
const ONLY_WINDOWS = { skip: process.platform !== 'win32' ? 'Windows path semantics' : false }

async function withWorkspace(fn) {
  const workspace = await makeTemp()
  try {
    await writeFile(workspace, 'sub/one.txt', 'hello\n')
    return await fn(workspace, makeCtx(workspace))
  } finally {
    await cleanup(workspace)
  }
}

/** The four good spellings of one file, plus an absolute inside the workspace. */
test('the ordinary Windows spellings of a workspace path still resolve', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    const real = await realpath(workspace)
    assert.equal(await readTool(ctx, { path: 'sub/one.txt' }), '1| hello')
    assert.equal(await readTool(ctx, { path: `sub${SEP}one.txt` }), '1| hello')
    assert.equal(await readTool(ctx, { path: `.${SEP}sub${SEP}one.txt` }), '1| hello')
    assert.equal(await readTool(ctx, { path: join(real, 'sub', 'one.txt') }), '1| hello')

    // 280 characters of nested directories, ending in a file name: long enough
    // that no lexical shortcut may be taken with it.
    const segments = []
    let length = 0
    for (let index = 0; length < 240; index += 1) {
      const name = `d${String(index).padStart(3, '0')}`
      segments.push(name)
      length += name.length + 1
    }
    segments.push('x'.repeat(280 - length - 'leaf.txt'.length - 1))
    segments.push('leaf.txt')
    const relative = segments.join(SEP)
    assert.equal(relative.length, 280)
    await writeFile(workspace, segments.join('/'), 'deep\n')
    assert.equal(await readTool(ctx, { path: relative }), '1| deep')
  })
})

test('a drive-relative argument is refused with the argument as typed', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    // The file the review measured: NTFS reads `a:b.txt` as a stream of `a`,
    // and `path.resolve` used to read it as `a:\b.txt` instead.
    await writeBytes(join(workspace, 'a:b.txt'), 'stream\n').catch(() => {})

    const fileStream = await rejection(readTool(ctx, { path: 'a:b.txt' }))
    assert.ok(
      fileStream.message.startsWith('path escapes workspace: "a:b.txt"'),
      `the argument must be quoted as typed, got: ${fileStream.message}`,
    )
    assert.match(fileStream.message, /drive-relative/u)
    assert.match(fileStream.message, /Give it relative to the workspace \("b\.txt"\)/u)
    assert.doesNotMatch(fileStream.message, /a:\\b\.txt/u)

    const relative = await rejection(readTool(ctx, { path: 'C:probe-relative.txt' }))
    assert.ok(relative.message.startsWith('path escapes workspace: "C:probe-relative.txt"'))
    assert.match(relative.message, /Give it relative to the workspace \("probe-relative\.txt"\)/u)
    // The workspace still resolves, and its cached root was not replaced by the
    // refused candidate.
    assert.equal(await readTool(ctx, { path: 'sub/one.txt' }), '1| hello')
  })
})

test('stat and mkdir refuse a drive-relative argument too (lexical resolution)', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    const stat = await rejection(statTool(ctx, { path: 'C:probe.txt' }))
    assert.ok(stat.message.startsWith('path escapes workspace: "C:probe.txt"'), stat.message)
    const mkdir = await rejection(mkdirTool(ctx, { path: 'C:probe-dir' }))
    assert.ok(mkdir.message.startsWith('path escapes workspace: "C:probe-dir"'), mkdir.message)
  })
})

test('an extended-length path inside the workspace is read, not refused', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    const real = await realpath(workspace)
    const extended = `${SEP}${SEP}?${SEP}${join(real, 'sub', 'one.txt')}`
    assert.equal(await readTool(ctx, { path: extended }), '1| hello')
    // A device or volume namespace names hardware, not a file in the workspace.
    const device = `${SEP}${SEP}?${SEP}Volume{6f1a2b3c}${SEP}x.txt`
    const error = await rejection(readTool(ctx, { path: device }))
    assert.ok(error.message.startsWith(`path escapes workspace: "${device}"`), error.message)
    assert.match(error.message, /device or volume path/u)
    assert.doesNotMatch(error.message, /UNKNOWN|unknown error|lstat/u)
  })
})

test('a UNC path is refused by name instead of leaking libuv text', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    const unc = `${SEP}${SEP}server${SEP}share${SEP}x.txt`
    const error = await rejection(readTool(ctx, { path: unc }))
    assert.ok(error.message.startsWith(`path escapes workspace: "${unc}"`), error.message)
    assert.match(error.message, /network share \\\\server\\share/u)
    assert.match(error.message, /Give a path inside the workspace/u)
    // The measured leak: the helper's `lstat` error quoted at the model.
    assert.doesNotMatch(error.message, /UNKNOWN|unknown error|lstat/u)
  })
})

test('the containment guarantee is unchanged for the paths that always escaped', ONLY_WINDOWS, async () => {
  await withWorkspace(async (workspace, ctx) => {
    for (const value of [`..${SEP}outside.txt`, '../outside.txt', join(workspace, '..', 'outside.txt')]) {
      const error = await rejection(readTool(ctx, { path: value }))
      assert.match(error.message, /^path escapes workspace: /u)
    }
  })
})
