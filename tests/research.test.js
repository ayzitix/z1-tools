import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HANDLERS, services, TOOL_SCHEMAS } from '../index.js'
import { toolMutations } from '../lib/mutations.js'

const name = 'social.search'
const ctx = (run) => ({ workspace: process.cwd(), process: { run } })
const reply = (body, code = 0) => ({ code, stdout: JSON.stringify(body) })

test('the old name points to the replacement without appearing in discovery', async () => {
  assert.ok(!TOOL_SCHEMAS.some((tool) => tool.name === 'research.sources'))
  await assert.rejects(services.tools(ctx(async () => {})).call('research.sources', {}), /Call social\.search/)
})

test('public Reddit reads use the archive and return citation fields without raw payloads', async () => {
  const handler = HANDLERS[name]
  assert.ok(TOOL_SCHEMAS.some((tool) => tool.name === name))
  assert.deepEqual(toolMutations(name, {}), [])
  const url = 'https://www.reddit.com/r/javascript/comments/1d7i8uz/title/'
  const result = await handler(ctx(async (request) => {
    assert.equal(request.command, 'rsrc')
    assert.deepEqual(request.args, ['reddit', 'read', '--comments', '2', '--backend', 'arctic-shift', '--', url])
    assert.deepEqual(request.env, { RSRC_NO_UPDATE_CHECK: '1', PYTHONUTF8: '1' })
    return reply({ ok: true, backend: 'arctic-shift', items: [{ id: '1d7i8uz', url, title: 'Title', raw: { debug: true } }] })
  }), { source: 'reddit', action: 'read', input: url, limit: 2 })
  assert.equal(result.items[0].url, url)
  assert.equal(result.items[0].title, 'Title')
  assert.equal(Object.hasOwn(result.items[0], 'raw'), false)
})

test('validated queries are single positional arguments and no-results is a valid reply', async () => {
  const result = await HANDLERS[name](ctx(async ({ args }) => {
    assert.deepEqual(args, ['appstore', 'search', '--limit', '8', '--country', 'ua', '--', '--not-a-flag'])
    return reply({ ok: true, backend: 'apple', items: [] }, 66)
  }), { source: 'appstore', action: 'search', input: '--not-a-flag', country: 'UA' })
  assert.deepEqual(result, { source: 'appstore', action: 'search', backend: 'apple', items: [] })
})

test('X post URLs and numeric IDs are handed to the public read route', async () => {
  for (const input of ['https://x.com/example/status/123456?s=20', 'https://x.com/i/web/status/123456', '123456']) {
    await HANDLERS[name](ctx(async ({ args }) => {
      assert.deepEqual(args, ['x', 'read', '--', input])
      return reply({ ok: true, backend: 'fxtwitter', items: [] }, 66)
    }), { source: 'x', action: 'read', input })
  }
})

test('nonpublic routes, invalid URLs, and upstream errors fail clearly', async () => {
  const lookup = (args) => HANDLERS[name](ctx(async () => { throw new Error('Unexpected subprocess') }), args)
  await assert.rejects(lookup({ source: 'x', action: 'search', input: 'query' }), /web\.search with site "x.com"/)
  await assert.rejects(lookup({ source: 'x', action: 'read', input: 'https://x.com/account' }), /\/status\/123456/)
  await assert.rejects(lookup({ source: 'reddit', action: 'search', input: 'query' }), /site "reddit.com"/)
  await assert.rejects(lookup({ source: 'x', action: 'read', input: 'https://example.com/x.com/status/42' }), /public x item/)
  await assert.rejects(lookup({ source: 'reddit', action: 'read', input: 'https://www.reddit.com/r/example/s/share' }), /comments/)
  await assert.rejects(HANDLERS[name](ctx(async () => reply({ ok: false, items: [], error: { code: 'blocked', message: 'Source blocked the request' } }, 1)), {
    source: 'hn', action: 'search', input: 'example',
  }), /blocked · Source blocked/)
})
