/**
 * `image.read`: attach a raster image to the conversation.
 *
 * The tool decides *what* may be read and never reads it. A path is contained
 * by `paths.js` (the same rules `read`, `write` and `move` use), a path that is
 * genuinely outside the workspace stops at the approval broker, and the bytes
 * are opened by `node-host` because this module called `ctx.artifacts.putFile`
 * on the broker. What comes back is `{ digest, mime, bytes, width, height }`:
 * no byte of the picture ever reaches this process, so no surface that calls
 * this tool can forward or leak one.
 *
 * The answer is `{ image, text }`. `text` is the row every surface prints —
 * `image · shot.png · image/png · 1440×900 · 312 KB` — and it is built here so
 * that the transcript row, the tool result and a reopened session cannot drift
 * apart. When the extension disagrees with the sniffed mime, the row gains one
 * clause (`· extension says .png`), because which of the two the model received
 * is the most useful fact about a mislabelled file.
 *
 * The mime is never taken from the name: the host sniffs the first bytes. This
 * module therefore has no format knowledge at all, and a new mime is a change
 * in one host walk rather than in three places.
 *
 * `formatSize` is a copy of `@z1/node`'s, not an import: a module may not
 * depend on the SDK. Both copies follow one rule (1024-based, one decimal above
 * 1 MiB) and each is pinned by its own test, so a change to either that makes
 * them disagree fails a check.
 *
 * @module z1-tools/image
 */

import { isAbsolute, resolve } from 'node:path'

import { causeDetail, errorMessage, fail, isRecord, stringArg } from './args.js'
import { displayPath, refuseSessionStorePath, resolvePath, toPosix } from './paths.js'

/** Longest display name kept; a longer path is clipped with an ellipsis. */
export const MAX_IMAGE_NAME_CHARS = 120

/** Raster extensions a name may claim, and the mime each one claims. */
const EXTENSION_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
])

/**
 * Bytes at 1024-based units: `812 B`, `312 KB`, `1.2 MB`.
 *
 * Identical to `@z1/node`'s `formatSize`, deliberately: the console prints the
 * total with that one and this row with this one, and a difference of one
 * decimal place between two lines about the same picture is a bug report.
 */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 10) return `${trimZero(kb.toFixed(1))} KB`
  if (kb < 1024) return `${Math.round(kb)} KB`
  return `${trimZero((kb / 1024).toFixed(1))} MB`
}

/** `1.0 MB` reads like a rounding bug; the decimal is only there when it says something. */
function trimZero(value) {
  return value.endsWith('.0') ? value.slice(0, -2) : value
}

/** The last dot-segment of a name, lowercased, or undefined when there is none. */
function extensionOf(name) {
  const match = /\.[A-Za-z0-9]+$/.exec(name)
  return match === null ? undefined : match[0].toLowerCase()
}

/** The one row every surface prints, plus the clause a lying extension earns. */
export function imageRow(part) {
  const name = part.name === undefined ? 'unnamed' : part.name
  const base = `image · ${name} · ${part.mime} · ${part.width}×${part.height} · ${formatSize(part.bytes)}`
  const extension = part.name === undefined ? undefined : extensionOf(part.name)
  if (extension === undefined) return base
  const claimed = EXTENSION_MIMES.get(extension)
  if (claimed === undefined || claimed === part.mime) return base
  return `${base} · extension says ${extension}`
}

/** A display name, clipped to {@link MAX_IMAGE_NAME_CHARS}. */
export function displayImageName(name) {
  const shown = toPosix(name)
  return shown.length <= MAX_IMAGE_NAME_CHARS
    ? shown
    : `${shown.slice(0, MAX_IMAGE_NAME_CHARS - 1)}…`
}

/**
 * Resolve one path into `{ absolute, name, inside }`.
 *
 * A relative path that escapes is refused outright: `..` has no meaning a
 * person can approve, because the string they typed names a different place in
 * every directory. An absolute path that names something outside the workspace
 * is the one case a person can settle, so it comes back marked `inside: false`
 * and the caller asks.
 */
async function resolveImageTarget(ctx, value) {
  try {
    const absolute = await resolvePath(ctx, value, 'image.read.path')
    return { absolute, name: displayImageName(displayPath(ctx, absolute)), inside: true }
  } catch (error) {
    if (!isAbsolute(value)) throw error
    const absolute = resolve(value)
    return { absolute, name: displayImageName(toPosix(absolute)), inside: false }
  }
}

/**
 * Refuse what the broker's metadata already rules out, before anything is
 * opened or asked: a missing file costs one `stat` and produces the sentence a
 * person expects, and no approval prompt is raised for a path that holds
 * nothing.
 *
 * The size is deliberately not checked here. The host owns the cap, refuses a
 * big file after one `lstat` without reading it, and words that refusal as
 * `${name} is <bytes> bytes, over the <cap>-byte limit`; a second check in this
 * module would be a second sentence about the same number.
 */
async function assertRegularFile(ctx, absolute, shown) {
  let info
  try {
    info = await ctx.fs.stat(absolute)
  } catch (error) {
    fail(`cannot read "${shown}": ${causeDetail(error)}`)
  }
  if (info === null || typeof info !== 'object' || info.type !== 'file') {
    fail(`cannot read "${shown}": not a regular file`)
  }
}

/**
 * Ask the broker to store the bytes, and re-word a refusal about the file.
 *
 * The host writes those refusals as the complement of `` `${name} is ` `` (`is
 * not an image: no PNG, ...`, `is an SVG, ...`, `is 12582912 bytes, over the
 * 4194304-byte limit`) because it never sees a display name. Every other
 * failure is passed through unchanged: it is about the call, not the file.
 */
async function storeImage(ctx, request, shown) {
  if (ctx.artifacts === undefined || typeof ctx.artifacts.putFile !== 'function') {
    fail('image.read: this host has no artifact store; run z1 with a journal-backed runtime')
  }
  let stored
  try {
    stored = await ctx.artifacts.putFile(request)
  } catch (error) {
    const detail = errorMessage(error)
    if (detail.startsWith('is ')) fail(`${shown} ${detail}`)
    const unreadable = 'cannot be read: '
    if (detail.startsWith(unreadable)) {
      fail(`cannot read "${shown}": ${detail.slice(unreadable.length)}`)
    }
    fail(detail)
  }
  if (!isRecord(stored) || typeof stored.digest !== 'string' || typeof stored.mime !== 'string') {
    fail('image.read: the host answered a malformed artifact record')
  }
  return stored
}

/** The `{ image, text }` contract, from what the broker answered. */
function attachment(stored, name) {
  const image = {
    kind: 'image',
    mime: stored.mime,
    digest: stored.digest,
    bytes: typeof stored.bytes === 'number' ? stored.bytes : 0,
    width: typeof stored.width === 'number' ? stored.width : 0,
    height: typeof stored.height === 'number' ? stored.height : 0,
  }
  if (name !== undefined) image.name = name
  return { image, text: imageRow(image) }
}

/** A caller-declared mime, which the host compares against the bytes. */
function optionalMime(raw) {
  const value = raw['mime']
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    fail('image.read.mime must be a non-empty string')
  }
  return value
}

/**
 * Attach one image.
 *
 * Two inputs, one result: `{ path }` reads a file (inside the workspace
 * silently, outside it behind one approval), `{ data, name }` stores bytes a
 * caller already holds — the seam a browser drop zone would use, so a future
 * web surface needs no second read path. `name` is required with `data`
 * because a part nobody can name renders a row nobody can act on.
 */
export async function imageReadTool(ctx, raw) {
  const hasPath = raw['path'] !== undefined
  const hasData = raw['data'] !== undefined
  if (hasPath && hasData) fail('image.read takes either "path" or "data", not both')

  if (hasPath) {
    const target = await resolveImageTarget(ctx, stringArg(raw, 'path', 'image.read'))
    await assertRegularFile(ctx, target.absolute, target.name)
    if (target.inside) {
      // A transcript is z1's own state: an attachment may not be a session
      // file, for the same reason no other tool may write one.
      await refuseSessionStorePath(ctx, target.absolute, 'image.read')
    } else {
      // The exact path, so the person can see what they are allowing. A run
      // with no terminal cannot answer, and then nothing is read.
      const decision = await ctx.approval.request({
        action: 'image.read',
        target: target.absolute,
        reason: 'outside the workspace',
      })
      if (decision !== 'allowed-once') {
        fail(`${target.name} is outside the workspace; approval was denied, so nothing was read`)
      }
    }
    const mime = optionalMime(raw)
    const request = mime === undefined ? { path: target.absolute } : { path: target.absolute, mime }
    return attachment(await storeImage(ctx, request, target.name), target.name)
  }

  if (hasData) {
    const data = stringArg(raw, 'data', 'image.read')
    const name = displayImageName(stringArg(raw, 'name', 'image.read'))
    const mime = optionalMime(raw)
    const request = mime === undefined ? { data, name } : { data, name, mime }
    return attachment(await storeImage(ctx, request, name), name)
  }

  fail('image.read.path must be a non-empty string')
}
