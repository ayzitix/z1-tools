/**
 * `shell.timeoutMs` has to be a deadline the call can still report on.
 *
 * A `tools.call` is one service call, and the host bounds it with its own timer
 * (`manifest.json` -> `limits.timeoutMs`, 300 000 ms) that starts before this
 * module resolves `cwd` and spawns the child. While the tool advertised
 * 300 000 the two timers fired in the same instant and the host's won: the
 * caller got a host timeout instead of the documented
 * `killed SIGTERM (timeout after N ms)`. These tests pin the relationship, not
 * the number: the published maximum must be the enforced one, and it must leave
 * the call enough room to spawn, kill and answer.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { TOOL_SCHEMAS } from '../index.js'
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, shellTool } from '../lib/shell.js'
import { cleanup, makeCtx, makeTemp, rejection } from './helpers.js'

const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
const schema = TOOL_SCHEMAS.find((tool) => tool.name === 'shell').parameters.properties.timeoutMs

test('the shell maximum leaves room under the host call timer', () => {
  const hostLimit = manifest.limits.timeoutMs
  assert.equal(hostLimit, 300_000, 'the documented host limit')
  assert.equal(DEFAULT_TIMEOUT_MS, 30_000)
  assert.ok(MAX_TIMEOUT_MS > DEFAULT_TIMEOUT_MS, 'a longer run than the default must be askable')
  assert.ok(
    MAX_TIMEOUT_MS < hostLimit,
    `the maximum (${MAX_TIMEOUT_MS} ms) must be below the host timer (${hostLimit} ms)`,
  )
  // Spawning the child, killing the group and writing the answer all happen
  // after the child stops; a minute is the smallest honest margin.
  assert.ok(
    hostLimit - MAX_TIMEOUT_MS >= 60_000,
    `only ${hostLimit - MAX_TIMEOUT_MS} ms to spawn and report the kill`,
  )

  // The schema a model reads publishes exactly what `shellTool` enforces, and
  // says why it stops there.
  assert.equal(schema.maximum, MAX_TIMEOUT_MS)
  assert.match(schema.description, /300 s/u)
  assert.match(schema.description, /host timeout/u)
})

test('a deadline past the maximum is refused instead of racing the host timer', async () => {
  const workspace = await makeTemp()
  try {
    // A command that does not exist: reaching the spawner would answer
    // `shell: cannot run …`, so this test fails loudly if the cap is not
    // checked first.
    const ctx = makeCtx(workspace)
    const error = await rejection(
      shellTool(ctx, { command: 'z1-no-such-command', timeoutMs: 300_000 }),
    )
    assert.match(error.message, /shell\.timeoutMs must be at most 240000/u)
  } finally {
    await cleanup(workspace)
  }
})

test('the maximum deadline is accepted and a real command still runs', async () => {
  const workspace = await makeTemp()
  try {
    const ctx = makeCtx(workspace)
    const answer = await shellTool(ctx, {
      command: process.execPath,
      args: ['-p', '6 * 7'],
      timeoutMs: MAX_TIMEOUT_MS,
    })
    assert.equal(answer, 'exit 0\n--- stdout ---\n42')
  } finally {
    await cleanup(workspace)
  }
})

test('a plain command runs at the default deadline', async () => {
  const workspace = await makeTemp()
  try {
    const ctx = makeCtx(workspace)
    assert.equal(
      await shellTool(ctx, { command: process.execPath, args: ['-p', '1 + 1'] }),
      'exit 0\n--- stdout ---\n2',
    )
  } finally {
    await cleanup(workspace)
  }
})
