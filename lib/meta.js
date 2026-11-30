/**
 * `system.info`: runtime facts a model asks about, and nothing else.
 *
 * This module used to own the workspace todo list. The plan tools replaced it:
 * `.z1/plan.json` is one document with one owner (`lib/plan.js`), and
 * `todo.write`/`todo.read` are retired names that `index.js` answers with
 * `E_RETIRED` and the replacement, because a resumed transcript still holds
 * calls to them. The escaping this module renders with (`safe`, `clip`) and the
 * atomic write it shared both live in `lib/atomic.js` now.
 *
 * `system.info` stays secret-free: it never reads the environment except the
 * *base name* of `SHELL` / `ComSpec` (for the shell dialect) and reports no
 * user, host, absolute shell path or other variable values.
 *
 * @module z1-tools/meta
 */

import { release as osRelease } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'

import { errorMessage } from './args.js'
import { clip, safe } from './atomic.js'

/* ------------------------------------------------------------------ */
/* system.info                                                         */
/* ------------------------------------------------------------------ */

const PLATFORM_NAMES = {
  aix: 'AIX',
  android: 'Android',
  darwin: 'macOS',
  freebsd: 'FreeBSD',
  linux: 'Linux',
  netbsd: 'NetBSD',
  openbsd: 'OpenBSD',
  sunos: 'SunOS',
  win32: 'Windows',
}

const POSIX_SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'busybox', 'csh', 'tcsh']

/** `bash` -> POSIX, `pwsh` -> PowerShell, `cmd` -> cmd.exe. */
function shellDialect(path) {
  const name = basename(path)
    .toLowerCase()
    .replace(/\.exe$/, '')
  if (name === 'fish') return 'fish'
  if (name === 'pwsh' || name === 'powershell') return 'PowerShell'
  if (name === 'cmd') return 'cmd.exe'
  return POSIX_SHELLS.includes(name) ? 'POSIX' : 'unknown dialect'
}

/**
 * Best effort: the base name of `SHELL` on POSIX (or `ComSpec` on Windows)
 * plus its dialect. The full path is deliberately not printed: it usually
 * carries the user name.
 */
function shellLine() {
  const fallback = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const raw = process.platform === 'win32' ? (process.env.ComSpec ?? process.env.SHELL) : process.env.SHELL
  const value = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
  if (value === null) {
    return `shell ${basename(fallback)} (${shellDialect(fallback)}, assumed)`
  }
  // `basename` is platform-aware, but an inherited POSIX `SHELL` on a Windows
  // host can still use `/`; both separators are accepted here.
  const name = basename(value.replace(/\\/g, '/'))
  return `shell ${clip(safe(name), 80)} (${shellDialect(value)})`
}

function offsetLabel(date) {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes < 0 ? '-' : '+'
  const absolute = Math.abs(minutes)
  const hours = String(Math.floor(absolute / 60)).padStart(2, '0')
  const rest = String(absolute % 60).padStart(2, '0')
  return `UTC${sign}${hours}:${rest}`
}

/** ISO timestamp in UTC plus the wall-clock zone, e.g. `…Z (Europe/Kyiv UTC+02:00)`. */
function nowLine() {
  const now = new Date()
  let zone = ''
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    zone = ''
  }
  const label = zone === '' ? offsetLabel(now) : `${safe(zone)} ${offsetLabel(now)}`
  return `now ${now.toISOString().replace(/\.\d{3}Z$/, 'Z')} (${clip(label, 48)})`
}

/** Variables that could point git at a different repository or index. */
const SCRUBBED_GIT_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]

function gitEnv() {
  const env = { ...process.env }
  for (const key of SCRUBBED_GIT_ENV) delete env[key]
  return env
}

const INFO_TIMEOUT_MS = 2_500

/** One git argv; retried without `env` for brokers that reject unknown fields. */
async function runGitInfo(ctx, workspace, args) {
  const request = {
    command: 'git',
    args: ['-C', workspace, '--no-optional-locks', ...args],
    cwd: workspace,
    timeoutMs: INFO_TIMEOUT_MS,
  }
  try {
    return await ctx.process.run({ ...request, env: gitEnv() })
  } catch (error) {
    if (!/\benv\b/i.test(errorMessage(error))) throw error
    return ctx.process.run(request)
  }
}

function stdoutLines(result) {
  const text = typeof result.stdout === 'string' ? result.stdout : ''
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** First non-empty stderr line, never a multi-line usage dump. */
function firstLine(result) {
  const text = typeof result.stderr === 'string' ? result.stderr : ''
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/** `git main`, `git main @ /repo/root`, `git detached @ /repo/root`, `git (not a repo)`. */
async function gitLine(ctx, workspace) {
  if (ctx.process === undefined || ctx.process === null || typeof ctx.process.run !== 'function') {
    return 'git (unavailable)'
  }
  try {
    const result = await runGitInfo(ctx, workspace, [
      'rev-parse',
      '--show-toplevel',
      '--abbrev-ref',
      'HEAD',
    ])
    const lines = stdoutLines(result)
    const root = lines.length > 0 && isAbsolute(lines[0]) ? lines[0] : null
    if (root === null) {
      const detail = firstLine(result)
      if (/not a git repository/i.test(detail)) return 'git (not a repo)'
      if (detail === '') {
        const status = result.signal
          ? `killed ${result.signal}`
          : `exit ${result.code === null ? 'null' : result.code}`
        return `git (${status})`
      }
      if (/ENOENT|not found/i.test(detail)) return 'git (unavailable)'
      return `git (${clip(safe(detail), 60)})`
    }

    let branch = result.code === 0 && lines.length > 1 ? lines[1] : null
    if (branch === null) {
      // No commit yet: `rev-parse HEAD` fails, `symbolic-ref` still knows the branch.
      const symbolic = await runGitInfo(ctx, workspace, ['symbolic-ref', '--short', '-q', 'HEAD'])
      const value = stdoutLines(symbolic).join('')
      if (symbolic.code === 0 && value !== '') branch = value
    }
    const label = branch === null ? 'detached' : branch === 'HEAD' ? 'detached' : safe(clip(branch, 60))
    const rootIsWorkspace = resolve(root) === resolve(workspace)
    return rootIsWorkspace ? `git ${label}` : `git ${label} @ ${clip(safe(root), 80)}`
  } catch (error) {
    const detail = errorMessage(error)
    if (/ENOENT|not found/i.test(detail)) return 'git (unavailable)'
    return `git (${clip(safe(detail), 60)})`
  }
}

/** `" (missing)"` when the brokered stat says the workspace is gone. */
async function missingNote(ctx, workspace) {
  if (ctx.fs === undefined || ctx.fs === null || typeof ctx.fs.stat !== 'function') return ''
  try {
    await ctx.fs.stat(workspace)
    return ''
  } catch (error) {
    return errorMessage(error).includes('ENOENT') ? ' (missing)' : ''
  }
}

/**
 * Runtime facts a model asks about, one flat `key value` line each, under 300
 * characters: OS, Node, shell dialect, timestamp with zone, workspace and the
 * git root/branch when there is one. Never user, host or environment values.
 */
export async function systemInfo(ctx) {
  const workspace =
    ctx !== null && typeof ctx === 'object' && typeof ctx.workspace === 'string' && ctx.workspace !== ''
      ? resolve(ctx.workspace)
      : null

  const lines = [
    `os ${PLATFORM_NAMES[process.platform] ?? process.platform} ${osRelease()} (${process.arch})`,
    `node ${process.version}`,
    shellLine(),
    nowLine(),
  ]
  if (workspace === null) {
    lines.push('workspace (unset)')
    return lines.join('\n')
  }
  lines.push(`workspace ${clip(safe(workspace), 120)}${await missingNote(ctx, workspace)}`)
  lines.push(await gitLine(ctx, workspace))
  return lines.join('\n')
}

