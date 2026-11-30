/**
 * z1's own logs are machinery, not project content.
 *
 * `.z1/out` was already pruned, but `.z1/lsp` (the checker's log) and `.z1/bg`
 * (a background task's `out.log`) were not, so `grep TS5083` in a workspace that
 * ever ran the checker returned z1's log next to the user's own file and `glob
 * checker.log` found it too. A model reading its own diagnostics as project
 * source is worse than noise: it can edit the wrong file.
 *
 * The rule is the one `.z1/out` already had, so these tests also pin the shape
 * of the counters: a pruned path is counted as ignored and nothing else.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { globTool, grepTool, listTool } from '../lib/search.js'
import { cleanup, makeCtx, makeTemp, writeFile } from './helpers.js'

async function workspaceWithLogs() {
  const workspace = await makeTemp()
  await writeFile(workspace, 'user/checker.test.js', 'expect(check()).toBe(true)\n')
  await writeFile(workspace, 'src/error.txt', 'error TS5083: cannot read tsconfig.json\n')
  await writeFile(workspace, '.z1/lsp/checker.log', 'warn cannot read tsconfig.json: error TS5083\n')
  await writeFile(workspace, '.z1/bg/bg_7f3a1c02/out.log', 'error TS5083 while starting\n')
  await writeFile(workspace, '.z1/out/clip.txt', 'error TS5083 spilled by ctx.clip\n')
  return workspace
}

test('grep skips .z1/lsp and .z1/bg and still finds the user file', async () => {
  const workspace = await workspaceWithLogs()
  try {
    const hits = await grepTool(makeCtx(workspace), { pattern: 'TS5083' })
    assert.match(hits, /^src\/error\.txt:1: error TS5083/mu)
    assert.doesNotMatch(hits, /\.z1\/(?:lsp|bg|out)/u)
    // Three machinery paths were skipped, and the counter says so.
    assert.match(hits, /3 ignored paths skipped/u)
  } finally {
    await cleanup(workspace)
  }
})

test('glob does not offer z1 logs as project files', async () => {
  const workspace = await workspaceWithLogs()
  try {
    const matches = await globTool(makeCtx(workspace), { pattern: '**/*.log' })
    assert.doesNotMatch(matches, /checker\.log|out\.log/u)
    // With `includeIgnored` the same walk still sees them: the prune is a
    // default, not a deletion.
    const all = await globTool(makeCtx(workspace), { pattern: '**/*.log', includeIgnored: true })
    assert.match(all, /\.z1\/lsp\/checker\.log/u)
    assert.match(all, /\.z1\/bg\/bg_7f3a1c02\/out\.log/u)
  } finally {
    await cleanup(workspace)
  }
})

test('list marks a machinery directory ignored and never descends into it', async () => {
  const workspace = await workspaceWithLogs()
  try {
    // From the workspace root the rule sees the `.z1/...` name it matches on,
    // which is how `list` already reported `.z1/out`.
    const rows = await listTool(makeCtx(workspace), { path: '.', recursive: true })
    assert.match(rows, /^dir \.z1\/lsp \(ignored\)$/mu)
    assert.match(rows, /^dir \.z1\/bg \(ignored\)$/mu)
    assert.doesNotMatch(rows, /\.log/u)
  } finally {
    await cleanup(workspace)
  }
})
