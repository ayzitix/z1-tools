/**
 * `background.*`: the reply shapes, byte for byte, and the refusals.
 *
 * The tools are a formatting layer over four host RPCs, so every assertion here
 * is about text a model reads — the header, the notes line, the body, the next
 * call — driven by a fake `ctx.process.background`. Nothing spawns a child: the
 * behaviour behind the RPCs (spawn, compaction, a group kill that reaches a
 * grandchild) is `z1-sdk/packages/node-host`'s suite.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HANDLERS, RETIRED_TOOLS, TOOL_SCHEMAS } from '../index.js'
import {
  MAX_OUTPUT_CHUNK,
  MAX_OUTPUT_LIMIT,
  listTool,
  outputTool,
  startTool,
  stopTool,
} from '../lib/background.js'
import { backgroundSnapshot, cleanup, fakeBackground, makeCtx, makeTemp } from './helpers.js'

const CWD = '.z1/bg/bg_7f3a1c02/out.log'

async function workspace(t, options = {}) {
  const root = await makeTemp()
  t.after(async () => {
    await cleanup(root)
  })
  const ctx = makeCtx(root, options)
  return { ctx, root }
}

test('the four names are advertised where process.* used to be, and process.* is retired', async (t) => {
  const names = TOOL_SCHEMAS.map((schema) => schema.name)
  const start = names.indexOf('background.start')
  assert.ok(start > 0)
  assert.deepEqual(names.slice(start, start + 4), [
    'background.start',
    'background.output',
    'background.stop',
    'background.list',
  ])
  // A stable list is part of the contract: the tool hash in a prompt and
  // `/tools`' numbering both read it.
  assert.equal(names.includes('process.start'), false)
  assert.equal(names.includes('process.output'), false)
  assert.equal(names.includes('process.kill'), false)
  assert.equal(names.includes('process.list'), false)

  for (const name of ['process.start', 'process.output', 'process.kill', 'process.list']) {
    assert.ok(RETIRED_TOOLS[name].startsWith(`${name}: E_RETIRED `))
    assert.ok(RETIRED_TOOLS[name].includes('background.'))
    // No handler: the name exists only in RETIRED_TOOLS, so `call` answers the
    // retirement line instead of silently forwarding the call.
    assert.equal(HANDLERS[name], undefined)
  }
  // The retired line names the replacement call, which is the whole point, and
  // the byte cursor it must not be handed a character offset for.
  assert.match(RETIRED_TOOLS['process.output'], /Call background\.output with no cursor/u)
  assert.match(RETIRED_TOOLS['process.output'], /byte offset/u)
  assert.doesNotMatch(RETIRED_TOOLS['process.output'], /same cursor/u)
  assert.match(RETIRED_TOOLS['process.kill'], /Call background\.stop\.$/)
})

test('start: the normal reply names the id, the pid and the two calls that follow', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      start: (request) =>
        backgroundSnapshot({
          command: request.command,
          args: request.args,
          cwd: request.cwd,
          pid: 4242,
        }),
    }),
  })
  const reply = await startTool(ctx, { command: 'node', args: ['scripts/build.mjs', '--watch'] })
  assert.equal(
    reply,
    [
      'started bg_7f3a1c02 — running (pid 4242)',
      'node scripts/build.mjs --watch · cwd .',
      'read it with background.output {"id":"bg_7f3a1c02"}; stop it with background.stop {"id":"bg_7f3a1c02"}; all tasks: background.list',
    ].join('\n'),
  )
})

test('start: a command that exits within the grace is reported with its output, not as running', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      start: (request) =>
        backgroundSnapshot({
          command: request.command,
          args: request.args,
          cwd: request.cwd,
          pid: 3110,
          status: 'exited',
          exitCode: 1,
          endedAt: Date.now(),
          size: 37,
          cursor: 37,
          output: "Error: Cannot find module './config.mjs'\n",
        }),
    }),
  })
  const reply = await startTool(ctx, { command: 'node', args: ['scripts/build.mjs', '--watch'] })
  assert.equal(
    reply,
    [
      'bg_7f3a1c02 — exited (code 1) shortly after start',
      'node scripts/build.mjs --watch · cwd .',
      '---',
      "Error: Cannot find module './config.mjs'",
    ].join('\n'),
  )
})

test('start: a duplicate of a running command is a note, not a refusal', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      start: (request) =>
        backgroundSnapshot({ command: request.command, args: request.args, cwd: request.cwd, pid: 4242 }),
      list: [
        backgroundSnapshot({
          id: 'bg_1c02aa91',
          pid: 3110,
          command: 'node',
          args: ['scripts/build.mjs', '--watch'],
          startedAt: Date.now() - 60_000,
        }),
      ],
    }),
  })
  const reply = await startTool(ctx, { command: 'node', args: ['scripts/build.mjs', '--watch'] })
  const lines = reply.split('\n')
  assert.equal(lines.length, 4)
  assert.equal(
    lines[3],
    'note: bg_1c02aa91 is already running the same command (pid 3110); read it with background.output {"id":"bg_1c02aa91"}',
  )
})

test('output: more available, at the end, nothing new', async (t) => {
  const body = 'x'.repeat(MAX_OUTPUT_CHUNK)
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      output: (request) => {
        if (request.cursor === undefined) {
          return backgroundSnapshot({
            status: 'running',
            pid: 4242,
            size: 184_320,
            cursor: MAX_OUTPUT_CHUNK,
            more: true,
            output: body,
          })
        }
        if (request.cursor === 163_840) {
          return backgroundSnapshot({
            status: 'exited',
            exitCode: 0,
            endedAt: Date.now(),
            size: 184_320,
            cursor: 184_320,
            more: false,
            output: 'y'.repeat(20_480),
          })
        }
        return backgroundSnapshot({
          status: 'running',
          pid: 4242,
          size: 184_320,
          cursor: 184_320,
          more: false,
          output: '',
        })
      },
    }),
  })

  assert.equal(
    await outputTool(ctx, { id: 'bg_7f3a1c02' }),
    [
      'bg_7f3a1c02 — running (pid 4242)',
      'cursor 0→65536 of 184320 bytes · more: call again with {"id":"bg_7f3a1c02","cursor":65536}',
      '---',
      body,
    ].join('\n'),
  )

  assert.equal(
    await outputTool(ctx, { id: 'bg_7f3a1c02', cursor: 163_840 }),
    [
      'bg_7f3a1c02 — exited (code 0)',
      'cursor 163840→184320 of 184320 bytes · end of output',
      '---',
      'y'.repeat(20_480),
    ].join('\n'),
  )

  assert.equal(
    await outputTool(ctx, { id: 'bg_7f3a1c02', cursor: 184_320 }),
    [
      'bg_7f3a1c02 — running (pid 4242)',
      'cursor 184320→184320 of 184320 bytes · end of output',
      '---',
      '(no new output)',
    ].join('\n'),
  )
})

test('output: a cursor before the retained window says so and still succeeds', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      output: () =>
        backgroundSnapshot({
          status: 'exited',
          exitCode: 0,
          endedAt: Date.now(),
          size: 10_485_760,
          droppedBytes: 4_194_304,
          cursor: 4_259_840,
          more: true,
          truncated: true,
          capped: true,
          output: 'z'.repeat(65_536),
        }),
    }),
  })
  const reply = await outputTool(ctx, { id: 'bg_7f3a1c02', cursor: 0 })
  const [header, notes, rule, body] = reply.split('\n')
  assert.equal(header, 'bg_7f3a1c02 — exited (code 0)')
  assert.equal(
    notes,
    'cursor 0 was before the retained output; 4194304 bytes dropped from the head · cursor 4194304→4259840 of 10485760 bytes · more: call again with {"id":"bg_7f3a1c02","cursor":4259840}',
  )
  assert.equal(rule, '---')
  assert.equal(body.length, 65_536)
})

test('output: a cursor past the end is reported, not clamped into a lie', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      output: () =>
        backgroundSnapshot({
          status: 'exited',
          exitCode: 0,
          endedAt: Date.now(),
          size: 10_485_760,
          cursor: 10_485_760,
          more: false,
          output: '',
        }),
    }),
  })
  const reply = await outputTool(ctx, { id: 'bg_7f3a1c02', cursor: 12_000_000 })
  assert.equal(
    reply.split('\n')[1],
    'cursor 12000000 was past the end (10485760 bytes) · cursor 10485760→10485760 of 10485760 bytes · end of output',
  )
})

test('output: a limit over the cap is clamped to 1 MiB, with one note', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      output: (request) => {
        assert.equal(request.limit, MAX_OUTPUT_LIMIT)
        return backgroundSnapshot({
          status: 'running',
          pid: 4242,
          size: 4_194_304,
          cursor: MAX_OUTPUT_LIMIT,
          more: true,
          output: 'q'.repeat(MAX_OUTPUT_LIMIT),
        })
      },
    }),
  })
  const reply = await outputTool(ctx, { id: 'bg_7f3a1c02', limit: 10_000_000 })
  assert.equal(
    reply.split('\n')[1],
    'limit capped at 1048576 bytes · cursor 0→1048576 of 4194304 bytes · more: call again with {"id":"bg_7f3a1c02","cursor":1048576}',
  )
})

test('output: cursor and limit are integers, never coerced', async (t) => {
  const { ctx } = await workspace(t, { background: fakeBackground({}) })
  await assert.rejects(async () => await outputTool(ctx, { id: 'bg_1', cursor: '5' }), /background\.output\.cursor must be an integer/)
  await assert.rejects(async () => await outputTool(ctx, { id: 'bg_1', cursor: 1.5 }), /must be an integer/)
  await assert.rejects(async () => await outputTool(ctx, { id: 'bg_1', cursor: -1 }), /must be at least 0/)
  await assert.rejects(async () => await outputTool(ctx, { id: 'bg_1', limit: 0 }), /must be at least 1/)
})

test('output: an unknown id is E_UNKNOWN_ID naming background.list', async (t) => {
  const { ctx } = await workspace(t, {
    background: fakeBackground({
      output: () => {
        throw new Error('E_UNKNOWN_ID no task "bg_deadbeef"')
      },
    }),
  })
  await assert.rejects(
    async () => await outputTool(ctx, { id: 'bg_deadbeef' }),
    /background\.output: E_UNKNOWN_ID no task "bg_deadbeef" · background\.list shows the ids/,
  )
})

test('stop: killed, already exited, and stopping with the escalation sentence', async (t) => {
  const killed = await workspace(t, {
    background: fakeBackground({
      stop: async (request) => {
        assert.equal(request.signal, undefined)
        return backgroundSnapshot({ status: 'killed', killSignal: 'SIGTERM', signal: 'SIGTERM', endedAt: Date.now() })
      },
    }),
  })
  assert.equal(await stopTool(killed.ctx, { id: 'bg_7f3a1c02' }), 'bg_7f3a1c02 — killed (SIGTERM)')

  const exited = await workspace(t, {
    background: fakeBackground({
      stop: () =>
        backgroundSnapshot({ status: 'exited', exitCode: 0, endedAt: Date.now(), killSignal: null }),
    }),
  })
  assert.equal(
    await stopTool(exited.ctx, { id: 'bg_7f3a1c02' }),
    'bg_7f3a1c02 — already exited (code 0) before the signal',
  )

  const stopping = await workspace(t, {
    background: fakeBackground({
      stop: () =>
        backgroundSnapshot({ status: 'stopping', pid: 4242, killSignal: 'SIGTERM' }),
    }),
  })
  assert.equal(
    await stopTool(stopping.ctx, { id: 'bg_7f3a1c02' }),
    [
      'bg_7f3a1c02 — stopping (SIGTERM sent, pid 4242)',
      'SIGKILL is sent automatically after 2 s if it ignores the signal; check with background.output {"id":"bg_7f3a1c02"}',
    ].join('\n'),
  )

  const force = await workspace(t, {
    background: fakeBackground({
      stop: (request) => {
        assert.equal(request.signal, 'SIGKILL')
        return backgroundSnapshot({ status: 'stopping', pid: 4242, killSignal: 'SIGKILL' })
      },
    }),
  })
  assert.equal(
    await stopTool(force.ctx, { id: 'bg_7f3a1c02', signal: 'SIGKILL' }),
    [
      'bg_7f3a1c02 — stopping (SIGKILL sent, pid 4242)',
      'SIGKILL delivered; the process has not exited yet — check with background.output {"id":"bg_7f3a1c02"}',
    ].join('\n'),
  )
})

test('stop: an unsupported signal is refused before the host is called', async (t) => {
  const background = fakeBackground({})
  const { ctx } = await workspace(t, { background })
  await assert.rejects(
    async () => await stopTool(ctx, { id: 'bg_1', signal: 'SIGUSR1' }),
    /background\.stop\.signal must be one of SIGTERM, SIGKILL, SIGINT, SIGHUP, SIGQUIT/,
  )
  assert.deepEqual(background.calls, [])
})

test('list: no tasks is one line, and rows carry state, age, bytes and argv', async (t) => {
  const empty = await workspace(t, { background: fakeBackground({ list: [] }) })
  assert.equal(await listTool(empty.ctx, {}), 'no background tasks')

  const now = Date.now()
  const { ctx, root } = await workspace(t)
  const rows = [
    backgroundSnapshot({ id: 'bg_7f3a1c02', status: 'running', pid: 4242, startedAt: now - 120_000, size: 18_432, cwd: root, command: 'node', args: ['scripts/build.mjs', '--watch'] }),
    backgroundSnapshot({ id: 'bg_1c02aa91', status: 'exited', exitCode: 0, pid: 3110, startedAt: now - 552_000, endedAt: now, size: 1_200, cwd: root, command: 'npx', args: ['tsc', '-b', 'z1'] }),
    backgroundSnapshot({ id: 'bg_9a71be04', status: 'killed', killSignal: 'SIGTERM', signal: 'SIGTERM', pid: 2711, startedAt: now - 3_780_000, endedAt: now, size: 512, cwd: root, command: 'python', args: ['-m', 'http.server', '8000'] }),
  ]
  ctx.process.background = fakeBackground({ list: rows })
  const reply = await listTool(ctx, {})
  const lines = reply.split('\n')
  assert.equal(
    lines[0],
    'bg_7f3a1c02 running pid=4242 age=2m out=18.4k cwd=. · node scripts/build.mjs --watch',
  )
  assert.equal(
    lines[1],
    'bg_1c02aa91 exited (code 0) pid=3110 age=9m out=1.2k cwd=. · npx tsc -b z1',
  )
  assert.equal(
    lines[2],
    'bg_9a71be04 killed (SIGTERM) pid=2711 age=1h out=512 cwd=. · python -m http.server 8000',
  )
  assert.equal(lines[3], 'stop one with background.stop {"id":"bg_7f3a1c02"}')
})

test('list: finished rows are bounded, and the omitted line names the way out', async (t) => {
  const now = Date.now()
  const rows = []
  for (let index = 0; index < 8; index += 1) {
    rows.push(
      backgroundSnapshot({
        id: `bg_0000000${index}`,
        status: 'exited',
        exitCode: 0,
        pid: 1000 + index,
        startedAt: now - 600_000 + index,
        endedAt: now - 500_000 + index,
        size: 10,
        command: 'node',
        args: ['-e', '0'],
      }),
    )
  }
  const { ctx } = await workspace(t, { background: fakeBackground({ list: rows }) })
  const lines = (await listTool(ctx, {})).split('\n')
  assert.equal(lines.length, 6)
  assert.equal(
    lines[5],
    '… 3 finished tasks omitted (showing the last 5; pass {"all":true} for every task)',
  )
  // `all` shows every finished task; the newest is last.
  const all = (await listTool(ctx, { all: true })).split('\n')
  assert.equal(all.length, 8)
  assert.match(all[7], /^bg_00000007 /)
})

test('list: a task that produced binary markers says so', async (t) => {
  const now = Date.now()
  const { ctx, root } = await workspace(t)
  ctx.process.background = fakeBackground({
    list: [
      backgroundSnapshot({
        id: 'bg_7f3a1c02',
        status: 'exited',
        exitCode: 0,
        pid: 4242,
        startedAt: now - 5_000,
        endedAt: now,
        size: 100,
        cwd: root,
        binaryChunks: 2,
        command: 'node',
        args: ['-e', '0'],
      }),
    ],
  })
  const [row] = (await listTool(ctx, {})).split('\n')
  assert.match(row, / out=100 bin=2 cwd=\. /)
})

test('start: argument shape, env shape and env names are refused before the host', async (t) => {
  const background = fakeBackground({})
  const { ctx } = await workspace(t, { background })
  await assert.rejects(async () => await startTool(ctx, { command: 'node', args: ['a', null] }), /background\.start\.args must be an array of strings/)
  await assert.rejects(async () => await startTool(ctx, { command: 'node', env: { PORT: 3000 } }), /background\.start\.env\.PORT must be a string/)
  await assert.rejects(async () => await startTool(ctx, { command: 'node', env: { 'A=B': 'x' } }), /background\.start\.env\.A=B is not a variable name/)
  await assert.rejects(async () => await startTool(ctx, { command: '' }), /background\.start\.command must be a non-empty string/)
  assert.deepEqual(background.calls, [])
})

test('start: a cwd outside the workspace is E_PATH, and the workspace default is resolved', async (t) => {
  const background = fakeBackground({})
  const { ctx } = await workspace(t, { background })
  await assert.rejects(
    async () => await startTool(ctx, { command: 'node', cwd: '../..' }),
    /background\.start: E_PATH path escapes workspace: .+ · cwd must be inside the workspace/,
  )
  await startTool(ctx, { command: 'node' })
  const started = background.calls.find((call) => call[0] === 'start')
  assert.equal(started[1].cwd, ctx.workspace)
})

test('start: the host refusals keep their codes and name the next call', async (t) => {
  const tooMany = await workspace(t, {
    background: fakeBackground({
      start: () => {
        throw new Error('E_TOO_MANY 16 tasks are already running')
      },
    }),
  })
  await assert.rejects(
    async () => await startTool(tooMany.ctx, { command: 'node' }),
    /background\.start: E_TOO_MANY 16 tasks are already running · stop one with background\.stop, or read them with background\.list/,
  )

  const noSpawn = await workspace(t, {
    background: fakeBackground({
      start: () => {
        throw new Error(
          'E_NO_SPAWN ENOENT — no executable named "npx" was found on PATH (/usr/bin). "npx build" contains a space, but a command is one executable name, not a shell line — pass arguments in "args". Check the name with `which npx`, or pass an absolute path.',
        )
      },
    }),
  })
  await assert.rejects(
    async () => await startTool(noSpawn.ctx, { command: 'npx build' }),
    /^Error: background\.start: E_NO_SPAWN ENOENT — no executable named "npx"/,
  )
})

test('start: the reply is text, never the { status, runId } handoff shape', async (t) => {
  const { ctx } = await workspace(t, { background: fakeBackground({}) })
  const reply = await startTool(ctx, { command: 'node' })
  assert.equal(typeof reply, 'string')
  // `z1.tool.background` closes the turn when every result parses to this; a
  // task's work is not handed off, so the reply must not look like one.
  assert.throws(() => JSON.parse(reply))
  assert.equal(reply.includes('"runId"'), false)
})
