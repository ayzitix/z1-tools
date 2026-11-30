/**
 * `image.read`: what it decides, what it prints, and what it never touches.
 *
 * The tool is a formatting and decision layer over one broker call, so every
 * reply shape here is a pure function of what `ctx.artifacts.putFile` answers.
 * That is how these tests pin the row byte for byte without a real image
 * decoder: sniffing, the size cap and the blob write are `z1-sdk`'s suite.
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { formatSize, imageReadTool, imageRow } from '../lib/image.js'
import { cleanup, makeCtx, makeTemp, rejection, writeFile } from './helpers.js'

/** A byte blob of the requested size with a PNG signature on the front. */
function pngBytes(total) {
  const bytes = Buffer.alloc(total)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  return bytes
}

/**
 * A fake broker that stores by content hash, like the journal does.
 *
 * `header` is what the host's walk would have found, so a test says which
 * numbers the tool prints instead of encoding an image format here.
 */
function fakeArtifacts(header, options = {}) {
  const calls = []
  return {
    calls,
    async putFile(request) {
      calls.push(request)
      if (options.refuse !== undefined) throw new Error(options.refuse)
      if (typeof request.data === 'string') {
        const bytes = Buffer.from(request.data, 'base64')
        return {
          digest: createHash('sha256').update(bytes).digest('hex'),
          mime: header.mime,
          bytes: bytes.length,
          width: header.width,
          height: header.height,
        }
      }
      const bytes = await readFile(request.path)
      return {
        digest: createHash('sha256').update(bytes).digest('hex'),
        mime: header.mime,
        bytes: bytes.length,
        width: header.width,
        height: header.height,
      }
    },
  }
}

const SHOT = { mime: 'image/png', width: 1440, height: 900 }

async function workspaceWith(files) {
  const base = await makeTemp('z1-tools-image-')
  const workspace = join(base, 'ws')
  for (const [name, content] of Object.entries(files ?? {})) {
    await writeFile(workspace, name, content)
  }
  return { base, workspace }
}

test('a workspace PNG becomes a part and the row every surface prints', async () => {
  const { base, workspace } = await workspaceWith({ 'shot.png': pngBytes(319488) })
  try {
    const artifacts = fakeArtifacts(SHOT)
    const ctx = makeCtx(workspace, { ctx: { artifacts } })
    const result = await imageReadTool(ctx, { path: 'shot.png' })

    assert.equal(result.text, 'image · shot.png · image/png · 1440×900 · 312 KB')
    assert.deepEqual(result.image, {
      kind: 'image',
      mime: 'image/png',
      digest: createHash('sha256').update(pngBytes(319488)).digest('hex'),
      bytes: 319488,
      width: 1440,
      height: 900,
      name: 'shot.png',
    })
    // The broker was asked for the resolved path, never for bytes.
    assert.deepEqual(artifacts.calls, [{ path: join(workspace, 'shot.png') }])

    // Identical bytes are one digest: content addressing is the whole point.
    const again = await imageReadTool(ctx, { path: 'shot.png' })
    assert.equal(again.image.digest, result.image.digest)
  } finally {
    await cleanup(base)
  }
})

test('a JPEG named .png is reported with the mime the bytes are', async () => {
  const { base, workspace } = await workspaceWith({ 'shot.png': Buffer.alloc(84 * 1024, 1) })
  try {
    const ctx = makeCtx(workspace, {
      ctx: { artifacts: fakeArtifacts({ mime: 'image/jpeg', width: 1200, height: 800 }) },
    })
    const result = await imageReadTool(ctx, { path: 'shot.png' })
    assert.equal(result.image.mime, 'image/jpeg')
    assert.match(result.text, /· extension says \.png$/)
  } finally {
    await cleanup(base)
  }
})

test('a relative path that escapes the workspace is refused before any read', async () => {
  const { base, workspace } = await workspaceWith({ 'shot.png': pngBytes(64) })
  try {
    const artifacts = fakeArtifacts(SHOT)
    const ctx = makeCtx(workspace, { ctx: { artifacts } })
    const error = await rejection(imageReadTool(ctx, { path: '../../../etc/passwd' }))
    assert.match(error.message, /^path escapes workspace: /)
    assert.deepEqual(artifacts.calls, [])
  } finally {
    await cleanup(base)
  }
})

test('an absolute path outside the workspace asks once and reads nothing on denial', async () => {
  const { base, workspace } = await workspaceWith({ 'shot.png': pngBytes(64) })
  try {
    const outside = join(base, 'pictures', 'shot.png')
    await writeFile(join(base, 'pictures'), 'shot.png', pngBytes(4096))
    const asked = []
    const artifacts = fakeArtifacts(SHOT)
    const ctx = makeCtx(workspace, {
      ctx: {
        artifacts,
        approval: {
          async request(request) {
            asked.push(request)
            return 'rejected'
          },
        },
      },
    })

    const error = await rejection(imageReadTool(ctx, { path: outside }))
    assert.equal(asked.length, 1)
    assert.equal(asked[0].action, 'image.read')
    assert.equal(asked[0].target, outside)
    assert.equal(asked[0].reason, 'outside the workspace')
    assert.match(error.message, /is outside the workspace; approval was denied, so nothing was read$/)
    assert.deepEqual(artifacts.calls, [])

    // The same call with a person saying yes reaches the store.
    const allowed = makeCtx(workspace, {
      ctx: { artifacts, approval: { request: async () => 'allowed-once' } },
    })
    const result = await imageReadTool(allowed, { path: outside })
    assert.equal(result.image.bytes, 4096)
    assert.equal(artifacts.calls.length, 1)
    assert.equal(artifacts.calls[0].path, outside)
  } finally {
    await cleanup(base)
  }
})

test('a text file, an SVG and an oversized PNG each keep the refusal and the list unchanged', async () => {
  const { base, workspace } = await workspaceWith({
    'notes.png': 'this is not a picture\n',
    'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'huge.png': pngBytes(1024),
  })
  try {
    const cases = [
      ['notes.png', 'is not an image: no PNG, JPEG, GIF or WebP signature in its first 16 bytes'],
      ['logo.svg', 'is an SVG, not a raster image; convert it to PNG first'],
      ['huge.png', 'is 12582912 bytes, over the 4194304-byte limit'],
    ]
    for (const [path, refusal] of cases) {
      const artifacts = fakeArtifacts(SHOT, { refuse: refusal })
      const ctx = makeCtx(workspace, { ctx: { artifacts } })
      const error = await rejection(imageReadTool(ctx, { path }))
      assert.equal(error.message, `${path} ${refusal}`)
      // The prompt's attachment list is the caller's; a refusal adds nothing to it.
      assert.equal(artifacts.calls.length, 1)
    }
  } finally {
    await cleanup(base)
  }
})

test('base64 bytes are stored by name, and neither input alone is enough', async () => {
  const { base, workspace } = await workspaceWith({})
  try {
    const artifacts = fakeArtifacts(SHOT)
    const ctx = makeCtx(workspace, { ctx: { artifacts } })
    const bytes = pngBytes(2048)
    const result = await imageReadTool(ctx, { data: bytes.toString('base64'), name: 'pasted.png' })
    assert.equal(result.text, 'image · pasted.png · image/png · 1440×900 · 2 KB')
    assert.equal(artifacts.calls[0].data, bytes.toString('base64'))
    assert.equal(artifacts.calls[0].name, 'pasted.png')

    const both = await rejection(
      imageReadTool(ctx, { path: 'shot.png', data: 'AAAA', name: 'x.png' }),
    )
    assert.match(both.message, /either "path" or "data", not both/)

    const nameless = await rejection(imageReadTool(ctx, { data: 'AAAA' }))
    assert.match(nameless.message, /image\.read\.name must be a non-empty string/)

    const empty = await rejection(imageReadTool(ctx, {}))
    assert.match(empty.message, /image\.read\.path must be a non-empty string/)
  } finally {
    await cleanup(base)
  }
})

test('the row and the size format are pinned, so the console and the tool cannot drift', async () => {
  assert.equal(formatSize(812), '812 B')
  assert.equal(formatSize(319488), '312 KB')
  assert.equal(formatSize(1258291), '1.2 MB')
  assert.equal(formatSize(1536), '1.5 KB')
  assert.equal(formatSize(1048576), '1 MB')

  assert.equal(
    imageRow({ kind: 'image', mime: 'image/png', digest: 'a', bytes: 40960, width: 800, height: 600 }),
    'image · unnamed · image/png · 800×600 · 40 KB',
  )
  assert.equal(
    imageRow({
      kind: 'image',
      mime: 'image/png',
      digest: 'a',
      bytes: 40960,
      width: 800,
      height: 600,
      name: 'img/shot.png',
    }),
    'image · img/shot.png · image/png · 800×600 · 40 KB',
  )
})

test('a host without an artifact store is refused instead of answering a digest', async () => {
  const { base, workspace } = await workspaceWith({ 'shot.png': pngBytes(64) })
  try {
    const ctx = makeCtx(workspace)
    const error = await rejection(imageReadTool(ctx, { path: 'shot.png' }))
    assert.match(error.message, /this host has no artifact store/)
  } finally {
    await cleanup(base)
  }
})
