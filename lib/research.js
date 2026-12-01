import { errorMessage, fail, isRecord, optionalInteger, stringArg } from './args.js'

const TOOL = 'social.search'
const X_LOOKUP = 'To find X posts by keywords, use web.search with site "x.com", then pass a post URL to social.search.'
const X_POST = `Use an X post URL like https://x.com/account/status/123456 or the numeric post ID. ${X_LOOKUP}`
const ROUTES = {
  hn: { search: '--limit', read: '--comments' },
  appstore: { search: '--limit', read: '--limit' },
  x: { read: null },
  reddit: { read: '--comments' },
}
const LINK_HOSTS = {
  hn: ['news.ycombinator.com'],
  appstore: ['apps.apple.com', 'itunes.apple.com'],
  x: ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com', 'mobile.twitter.com'],
  reddit: ['reddit.com', 'www.reddit.com', 'old.reddit.com', 'redd.it'],
}

export const researchSchema = {
  name: TOOL,
  description: `Social media search and public source lookup. Search Hacker News or the App Store. For X or Reddit, use read with a post URL or ID. X profile pages are not post URLs. ${X_LOOKUP} Reddit threads come from the Arctic Shift archive and may omit recent content. Returns citation URLs. Requires rsrc.`,
  parameters: {
    type: 'object', additionalProperties: false, required: ['source', 'action', 'input'],
    properties: {
      source: { type: 'string', enum: Object.keys(ROUTES), description: 'Public platform to search or read.' },
      action: { type: 'string', enum: ['search', 'read'], description: 'Search hn or appstore, or read an item from any listed source.' },
      input: { type: 'string', description: 'Search query for hn or appstore. For X reads use a /status/<post-id> URL or numeric post ID. For Reddit reads use a thread URL or post ID.' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum search results or number of comments/reviews requested. Defaults to 8.' },
      country: { type: 'string', description: 'App Store only. Two-letter storefront, such as ua or us.' },
    },
  },
}

function readTarget(source, input) {
  if (/^(?:\d+|(?:t3_)?[a-z0-9]{3,12})$/i.test(input) &&
      (source === 'reddit' || /^\d+$/.test(input))) return input

  const url = URL.parse(input)
  if (url === null || !/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
      !LINK_HOSTS[source].includes(url.hostname)) {
    fail(`${TOOL}.input must be a public ${source} item ID or URL.`)
  }
  if (source === 'reddit' && url.hostname !== 'redd.it' && !url.pathname.includes('/comments/')) {
    fail(`${TOOL}.input requires a Reddit /comments/ URL or post ID for an archive lookup.`)
  }
  if (source === 'x' && !/\/status\/\d+(?:\/|$)/i.test(url.pathname)) fail(`${TOOL}: ${X_POST}`)
  return url.href
}

function clip(value, max) {
  if (typeof value !== 'string') return null
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export async function researchTool(ctx, raw) {
  const source = stringArg(raw, 'source', TOOL)
  const action = stringArg(raw, 'action', TOOL)
  if (source === 'x' && action === 'search') fail(`${TOOL}: X supports only post reads. ${X_LOOKUP}`)
  if (source === 'reddit' && action === 'search') fail(`${TOOL}: Reddit supports archive reads. Find a thread with web.search using site "reddit.com", then read its post URL here.`)
  if (!Object.hasOwn(ROUTES, source) || !Object.hasOwn(ROUTES[source], action)) {
    fail(`${TOOL}: use search or read for hn and appstore, or read for x and reddit.`)
  }
  const input = stringArg(raw, 'input', TOOL).trim()
  if (input.length === 0 || input.length > 2048 || /[\x00-\x1f\x7f]/.test(input)) {
    fail(`${TOOL}.input must be a single line of up to 2048 characters.`)
  }
  const limit = optionalInteger(raw, 'limit', TOOL, 1, 20) ?? 8
  const country = raw['country']
  if (country !== undefined && (source !== 'appstore' || typeof country !== 'string' || !/^[a-z]{2}$/i.test(country))) {
    fail(`${TOOL}.country is a two-letter storefront for appstore only.`)
  }

  const args = [source, action]
  const limitFlag = ROUTES[source][action]
  if (limitFlag !== null) args.push(limitFlag, String(limit))
  if (country !== undefined) args.push('--country', country.toLowerCase())
  if (source === 'reddit') args.push('--backend', 'arctic-shift')
  args.push('--', action === 'read' ? readTarget(source, input) : input)

  let result
  try {
    result = await ctx.process.run({
      command: 'rsrc', args, cwd: ctx.workspace, timeoutMs: 25_000, maxOutputBytes: 1024 * 1024,
      env: { RSRC_NO_UPDATE_CHECK: '1', PYTHONUTF8: '1' },
    })
  } catch (error) {
    const detail = errorMessage(error)
    if (/ENOENT|not found/i.test(detail)) fail(`${TOOL}: rsrc is unavailable. Install it with uv tool install research-sources==0.2.1.`)
    fail(`${TOOL}: ${clip(detail, 300)}`)
  }
  if (result.timedOut) fail(`${TOOL}: the source did not respond in time.`)
  if (result.outputLimit || result.truncated) fail(`${TOOL}: source output exceeded the limit. Use a smaller limit.`)
  let response
  try { response = JSON.parse(result.stdout) } catch { fail(`${TOOL}: rsrc returned invalid JSON.`) }
  if (!isRecord(response) || !Array.isArray(response.items) || typeof response.ok !== 'boolean') {
    fail(`${TOOL}: rsrc returned an unexpected result.`)
  }
  if (!response.ok) {
    const error = isRecord(response.error) ? response.error : {}
    fail(`${TOOL}: ${clip(error.code, 60) ?? 'upstream_error'} · ${clip(error.message, 500) ?? 'source lookup failed'}`)
  }
  if (result.code !== 0 && result.code !== 66) fail(`${TOOL}: rsrc exited with code ${result.code}.`)

  const items = response.items.filter(isRecord).slice(0, limit + (limitFlag === '--comments' || (source === 'appstore' && action === 'read') ? 1 : 0))
    .map((item) => ({
      id: clip(typeof item.id === 'number' ? String(item.id) : item.id, 150),
      url: clip(item.url, 2048), title: clip(item.title, 500), author: clip(item.author, 250),
      published_at: clip(item.published_at, 100), text: clip(item.text, 3000), source: clip(item.source, 80),
      ...(isRecord(item.engagement) ? { engagement: item.engagement } : {}),
    }))
  return { source, action, backend: clip(response.backend, 120), items, ...(typeof response.warning === 'string' ? { warning: clip(response.warning, 500) } : {}) }
}
