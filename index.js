/**
 * `com.z1.tools` — a small, well-behaved tool stack for z1 workers.
 *
 * One worker-mode `tools` service. Every tool takes a JSON object and returns
 * text: numbered lines for reads, `path:line: text` for search hits, and short
 * confirmations for mutations. Failures throw an `Error` whose message says
 * what was wrong and which path it was about.
 *
 * The workspace is `ctx.workspace` (the project folder): relative paths
 * resolve there, absolute paths are used as given, and results display a
 * workspace-relative path whenever the target is inside the workspace.
 *
 * Mutations are written atomically where the platform allows it: `write`,
 * `edit`, `apply_patch`, `plan.write`, `task.update` and `task.remove` prepare a
 * sibling temp file and rename it into place, so a failure leaves the old bytes.
 * `write` additionally
 * refuses to replace a file this process has not read and that has not changed
 * since; a hardlinked target is renamed like any other file, which breaks its
 * other links (they keep the old bytes) and is reported as `broke N hard
 * link(s)` — there is no in-place option. A file whose text contains a NUL or
 * U+FFFD anywhere is binary: `read`/`edit`/`write`/`apply_patch` refuse it and
 * never re-encode it. `edit` also accepts Claude Code's
 * `old_string`/`new_string` aliases.
 *
 * `image.read` does not read bytes itself: it decides what may be read, and the
 * broker (`node-host`) opens the file and stores it by content hash, so this module
 * never holds a picture. It is the only tool that can produce an image part.
 *
 * `services.tools.mutations(name, args)` is the same module answering a second
 * question: which paths a call is about to change. It is pure — arguments only,
 * no I/O — because the host takes a checkpoint *before* dispatch, so a
 * declaration is a promise it snapshots rather than an after-the-fact report.
 * `shell` and `background.start` declare `opaque`: they may change any file and
 * cannot name one, and a rewind says so instead of pretending they had no
 * effect. See `lib/mutations.js` for the table.
 *
 * The plan is one document, `.z1/plan.json`, and one owner: `plan.read`,
 * `plan.write`, `task.update` and `task.remove` patch it a task at a time and
 * never accept it whole, so a status cannot be rewritten by resending a list.
 * `todo.write` and `todo.read` are retired: they answer `E_RETIRED` with the
 * replacement, because a resumed transcript still contains calls to them. See
 * `lib/plan.js` for the document, the migration and the guarantees.
 *
 * v1 asks for no approvals. The manifest's capability grant is the only
 * boundary: `fs /**`, `process ["*"]`, and optional `net`. Do not point this
 * module at a workspace you are not willing to let a model rewrite.
 *
 * @module com.z1.tools
 */

import { join } from 'node:path'

import { causeDetail, readArgs } from './lib/args.js'
import { statEntry } from './lib/atomic.js'
import { editTool, mkdirTool, moveTool, readTool, statTool, writeTool } from './lib/fs.js'
import { gitDiff, gitLog, gitStatus } from './lib/git.js'
import { imageReadTool } from './lib/image.js'
import { systemInfo } from './lib/meta.js'
import { applyPatch } from './lib/patch.js'
import { toolMutations } from './lib/mutations.js'
import { LEGACY_TODO_PATH, PLAN_PATH, planRead, planWrite, taskRemove, taskUpdate } from './lib/plan.js'
import { resolvePath } from './lib/paths.js'
import { researchSchema, researchTool } from './lib/research.js'
import { globTool, grepTool, listTool, treeTool } from './lib/search.js'
import {
  listTool as backgroundListTool,
  outputTool as backgroundOutputTool,
  startTool as backgroundStartTool,
  stopTool as backgroundStopTool,
} from './lib/background.js'
import { shellTool } from './lib/shell.js'

const PATH_DESCRIPTION =
  'Path inside the workspace: relative paths resolve there, absolute paths must land inside it.'

/** Every tool this service exposes, in a stable order. */
export const TOOL_SCHEMAS = [
  {
    name: 'read',
    description:
      'Read a UTF-8 text file as numbered lines (`1| text`); `offset` is 1-based and `limit` defaults to 2000. An answer stops near 100k characters (one line is clipped at 2000) and a cut window names the next `offset`; files over 1 MiB are refused, and so is a binary file — one whose whole text contains a NUL or U+FFFD, scanned end to end and never re-encoded; reading the z1 session store (`z1/` carrying `.z1-sessions`) is allowed, changing it is not.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        offset: { type: 'integer', minimum: 1, description: 'First line to return (1-based).' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Lines to return; defaults to 2000.' },
      },
    },
  },
  {
    name: 'write',
    description:
      'Write a UTF-8 text file: the content goes to a sibling temp file that is renamed into place, parent directories are created and an existing file keeps its mode. Refuses to overwrite a file this process has not read, or that changed since that read; a binary target (a NUL or U+FFFD anywhere in the file) is accepted only when this process\'s `read` refused exactly those bytes, and the result says `replaced a file the tools read as binary` (edit and apply_patch still refuse it); a hardlinked target is renamed too, which breaks its other links (they keep the old bytes) and is reported as `broke N hard link(s)` — there is no in-place option; the z1 session store is refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        content: { type: 'string', description: 'Full file content.' },
      },
    },
  },
  {
    name: 'edit',
    description:
      'Replace exact text in a file: `oldText` must occur once unless `replaceAll` is true. Matching accepts LF or the file\'s own line endings and untouched lines keep their bytes, so a mixed-EOL file is unchanged elsewhere; whitespace-only `oldText` and an identical replacement are handled explicitly (`no change`), a binary file (a NUL or U+FFFD anywhere in it) is refused and never re-encoded, a hardlinked target is renamed, which breaks its other links (reported as `broke N hard link(s)`), and Claude-style `old_string`/`new_string` are accepted aliases; the z1 session store is refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      // `oldText`/`newText` and `old_string`/`new_string` are alternatives; the
      // tool validates which pair was passed, so neither pair is `required`.
      required: ['path'],
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        oldText: { type: 'string', description: 'Exact text to replace; non-empty and not whitespace-only.' },
        newText: { type: 'string', description: 'Replacement text; may be empty.' },
        old_string: { type: 'string', description: 'Alias of `oldText`; pass one pair only.' },
        new_string: { type: 'string', description: 'Alias of `newText`; pass one pair only.' },
        replaceAll: {
          type: 'boolean',
          description: 'Replace every occurrence (default false: the match must be unique).',
        },
      },
    },
  },
  {
    name: 'apply_patch',
    description:
      'Apply SEARCH/REPLACE blocks to existing files. Markers start at column 0, every block is matched against the original file (not text an earlier block inserted) and must match once; all blocks are applied in memory and every changed file is written to a temp file first, so a parse or match failure changes nothing. Each file is then swapped in by one atomic rename; if a later rename fails, files already swapped are restored on a best-effort basis by rewriting their old bytes (that restore can itself fail and does not keep hard links), so an interrupted commit may leave a mix of old and new files. A binary target (a NUL or U+FFFD anywhere in the file) is refused and never re-encoded, a hardlinked target is swapped, which breaks its other links (they keep the old bytes) and is reported as `broke N hard link(s)`, and a target in the z1 session store is refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['patch'],
      properties: {
        patch: {
          type: 'string',
          description:
            'A path line, then `<<<<<<< SEARCH`, the exact text, `=======`, the replacement, `>>>>>>> REPLACE`; a following block without a path continues the same file. `*** Begin Patch`/`*** End Patch` and code fences are optional. Because they are recognised by prefix and not by context, a quoted line that starts with `*** Begin Patch`, `*** End Patch`, `<<<<<<<` or `>>>>>>>` is read as an envelope marker, so text containing one cannot be patched in (use `write`). `*** Add/Delete/Move File` and `@@` hunks are not supported (create files with `write`).',
        },
      },
    },
  },
  {
    name: 'list',
    description:
      'List a directory as `dir p`, `file p (size)`, `link p` or `other p (fifo)`, `(socket)`, `(device)`, `(special)`; a file path returns that one row. Names are relative to `path`, ignored entries are labelled `(ignored)`, the walk is bounded to 8 levels and 5000 entries with the cap reported, and the marked z1 session store (and any symlink alias of it) shows once as `(z1 state, ignored)` without descending. `.gitignore` files from the repository root down to `path` apply, so a listing of `src/` still honours a root `dist/` or `*.log`; `includeIgnored: true` shows ignored entries and noise directories anyway.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        recursive: { type: 'boolean', description: 'Walk subdirectories (default false: one level).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 8, description: 'Levels to walk; implies recursion.' },
        includeIgnored: {
          type: 'boolean',
          description:
            'Show ignored entries and noise directories too (default false). `.gitignore` is not consulted at all, so `node_modules`, `.git`, `.z1/out`, `.z1/lsp` and `.z1/bg` are listed and descended; the marked z1 session store is still pruned and the caps still apply.',
        },
      },
    },
  },
  {
    name: 'glob',
    description:
      'Find files by glob under a root, which defaults to the workspace. `*` and `?` stop at `/` while `**` crosses it, a pattern without `/` matches the basename at any depth, and `{a,b}`/`[...]` work; `.gitignore` (from the repository root down to the search root) and noise directories are skipped (as is the marked z1 session store and its symlink aliases, counted ignored), results are sorted and capped at 1000 paths or 64 KiB, ignored paths are counted in the summary, and absolute or malformed patterns (a bare `/`, an unterminated `[`) are rejected clearly. `includeIgnored: true` searches ignored paths and noise directories as well.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern'],
      properties: {
        pattern: {
          type: 'string',
          description: 'Glob relative to `path`, e.g. `src/**/*.ts` or `*.md`.',
        },
        path: { type: 'string', description: 'Root directory or file; defaults to the workspace.' },
        includeIgnored: {
          type: 'boolean',
          description:
            'Match ignored paths and noise directories too (default false). The marked z1 session store is still skipped; the 1000-path and 64 KiB caps still apply.',
        },
      },
    },
  },
  {
    name: 'grep',
    description:
      'Search file contents with a JavaScript regular expression, case-sensitive by default (`caseSensitive: false` opts in); results are `path:line: text` and context lines `path-line- text`. `.gitignore` (from the repository root down to the search root), noise directories and the marked z1 session store (and its aliases) are skipped, as are binary (NUL) and >1 MiB files (all counted in the summary); `includeIgnored: true` searches ignored paths and noise directories too; a pattern over 512 characters or one whose shape can backtrack catastrophically (nested quantifiers such as `(a+)+` or `(a?){25}a{25}`, ambiguous alternation including `(\\w|\\w\\w)+`, a large backreference) is rejected up front, lines over 16 000 characters are matched on the clipped head only, matching stops after a 5 s budget and each 1 s match slice is terminated (either says `grep: stopped after N ms; narrow the query`). A result path is clipped near 200 characters and its content near 400, and the answer is capped at 64 KiB.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression source (compiled with `u`).' },
        path: { type: 'string', description: 'Directory or single file; defaults to the workspace.' },
        glob: { type: 'string', description: 'Only search files matching this glob (basename if it has no `/`).' },
        caseSensitive: { type: 'boolean', description: 'Default true; pass false to ignore case.' },
        context: { type: 'integer', minimum: 0, maximum: 20, description: 'Lines before and after a hit.' },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum matching lines; defaults to 200.',
        },
        includeIgnored: {
          type: 'boolean',
          description:
            'Search ignored paths and noise directories too (default false). The marked z1 session store and the binary/oversize rules still apply.',
        },
      },
    },
  },
  {
    name: 'tree',
    description:
      'Render a compact directory tree with file sizes and symlink labels; ignored entries appear as `(ignored)` (the marked z1 session store and its aliases as `(z1 state, ignored)`) and depth, entry and byte caps are reported. `.gitignore` applies from the repository root down to `path`; `includeIgnored: true` shows ignored and noise entries instead. Depth defaults to 3.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        path: { type: 'string', description: 'Root directory; defaults to the workspace.' },
        depth: { type: 'integer', minimum: 1, maximum: 7, description: 'Levels to show; defaults to 3.' },
        includeIgnored: {
          type: 'boolean',
          description:
            'Show ignored paths and noise directories without an `(ignored)` marker (default false). The marked z1 session store is still pruned; the depth and size caps still apply.',
        },
      },
    },
  },
  {
    name: 'stat',
    description:
      'Report one entry (`lstat`) as `type size mtime [mode] [nlink=N] path`. A symlink adds `-> target` and `(dangling)` when the target is gone, `(loop)` when the link chain does not terminate, or `(unresolvable: CODE)` for another failure; a FIFO, socket or device is `other`; `mode` is four digits, `nlink` appears only above 1 and mtime is local ISO 8601 with its UTC offset.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: { path: { type: 'string', description: PATH_DESCRIPTION } },
    },
  },
  {
    name: 'mkdir',
    description:
      'Create a directory, with parents unless `recursive: false`. An existing directory reports `exists`; an existing file and the z1 session store are refused. A final symlink is decided by its target: an inside directory is `exists`, an inside file is refused, a dangling link says its target does not exist, and an outside target is `path escapes workspace`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: PATH_DESCRIPTION },
        recursive: {
          type: 'boolean',
          description: 'Create missing parents (default true); false requires the parent to exist.',
        },
        mode: {
          type: 'integer',
          minimum: 0,
          maximum: 4095,
          description: 'Permission bits for a new directory, e.g. 493 for 0755; default is 0777 minus umask.',
        },
      },
    },
  },
  {
    name: 'move',
    description:
      'Move or rename one entry inside the workspace, creating the destination parent; a symlink moves as the link itself and an existing destination needs `overwrite: true`. Same-device moves rename; across devices the entry is copied and the source removed, so an interruption can leave both. The destination parent is re-resolved and its identity verified immediately before the rename, so a parent swapped for a symlink after the first check is refused. Either end in the z1 session store is refused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['from', 'to'],
      properties: {
        from: { type: 'string', description: PATH_DESCRIPTION },
        to: { type: 'string', description: PATH_DESCRIPTION },
        overwrite: {
          type: 'boolean',
          description: 'Replace an existing destination (default false: it is an error).',
        },
      },
    },
  },
  {
    name: 'image.read',
    description:
      'Attach a raster image file to the conversation so you can see it. The bytes are sniffed (PNG, JPEG, GIF or WebP; the extension never decides), their metadata (EXIF and GPS included) is stripped before they are stored once by content hash, and the answer is `image · <name> · <mime> · <w>×<h> · <size>`. A text file named .png, an SVG, a PDF, a file over 4 MiB and an image declaring an impossible size are refused with the reason. A path outside the workspace asks for approval, and a run with no terminal is denied. A model that is not declared vision-capable refuses the turn instead of dropping the image.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      // `path` and `data` are alternatives; the tool validates which one was
      // passed, so neither is `required` — the list is present and empty, which
      // is not the same thing as absent.
      required: [],
      properties: {
        path: {
          type: 'string',
          description:
            PATH_DESCRIPTION + ' A relative path may not escape it (`..` is refused outright); an absolute path outside it asks the user once.',
        },
        data: {
          type: 'string',
          description:
            'Base64 bytes to store instead of a path, for a caller that holds no file; requires `name` and cannot be combined with `path`.',
        },
        name: {
          type: 'string',
          description: 'Display name for `data`; the row prints it, and it is never sent to a provider.',
        },
        mime: {
          type: 'string',
          description: 'Optional declared type; refused when it disagrees with the bytes.',
        },
      },
    },
  },
  {
    name: 'shell',
    description:
      'Run one command as argv (never a shell string) and block until it exits, so use `background.start` for a server or watcher; it returns `exit <code>` or `killed <signal> (timeout after <ms> ms)`, then stdout and stderr in the order they were written. Exceeding `maxOutputBytes` does not kill the child: the excess is read and discarded, the real exit status is kept, and the output ends with `… output capped at N bytes`. Timeout defaults to 30 s; the maximum is 240 s because the host service call is itself capped at 300 s, and a deadline that close to it could never report the kill it caused.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Executable, resolved on PATH.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Argument vector.' },
        cwd: {
          type: 'string',
          description: 'Working directory inside the workspace; defaults to the workspace.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 240000,
          description:
            'Defaults to 30000; the child is killed (process group) at the deadline and the reply says so. At most 240000: the host service call is itself capped at 300 s, so a longer deadline would be reported as a host timeout instead of the kill this tool caused.',
        },
        stdin: {
          type: 'string',
          description: 'Text written to the child stdin once, then closed; stdin is closed when omitted.',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Extra variables merged over the inherited allowlist; they do not replace it.',
        },
        maxOutputBytes: {
          type: 'integer',
          minimum: 1,
          maximum: 5242880,
          description:
            'Combined stdout+stderr bytes kept; defaults to 1048576 (1 MiB). Past the cap the rest is read and discarded, the process runs to completion, and the output ends with `… output capped at N bytes`; the exit status is the real one.',
        },
      },
    },
  },
  {
    name: 'background.start',
    description:
      'Start a managed background task, such as a dev server, watcher or long build, and return its task id immediately. Pass the executable and its arguments. On Windows, Z1 hides the task console. Bind local preview servers to loopback. Output goes to .z1/bg/<id>/out.log. Read it with `background.output`, stop it with `background.stop`, and list tasks with `background.list`. The same process grant as `shell` applies.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: {
          type: 'string',
          description: 'One executable name resolved on PATH, or an absolute path. Never a shell line.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Argument vector; every entry must be a string.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory inside the workspace; defaults to the workspace.',
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Extra variables merged over the inherited allow-list (these win); values must be strings.',
        },
      },
    },
  },
  {
    name: 'background.output',
    description:
      'Read what a task printed, from `cursor` in bytes, at most `limit` bytes (default 65536, max 1048576). The reply always states `size` and the next cursor, so call again with it to follow. A cursor older than the retained window (the newest 4 MiB of a long log) is answered with a note that says how much was dropped. Never blocks: a task still running returns what it has.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Task id returned by background.start.' },
        cursor: {
          type: 'integer',
          minimum: 0,
          description: 'Absolute byte offset from a previous reply; omit for the start.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 1048576,
          description: 'Bytes to return, keeping the head of the range; defaults to 65536.',
        },
      },
    },
  },
  {
    name: 'background.stop',
    description:
      'Stop a task: `signal` (default SIGTERM) goes to the whole process group, so grandchildren die with it, and SIGKILL follows automatically after 2 s. A reply of `stopping` means it had not exited yet — check with `background.output`. Stopping a task that already exited is not an error.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Task id returned by background.start.' },
        signal: {
          type: 'string',
          enum: ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP', 'SIGQUIT'],
          description: 'Defaults to SIGTERM.',
        },
      },
    },
  },
  {
    name: 'background.list',
    description:
      'One row per task: state, pid, age, output size, cwd and argv. Running tasks first, then the last 5 finished ones; `all` shows every finished task and `limit` (1-200) bounds them. The last line names the next call.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        all: { type: 'boolean', description: 'Include every finished task (default false: the last 5).' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description:
            'Finished tasks to show, newest kept; defaults to 5, and applies with `all: true` too (this many of every finished task).',
        },
      },
    },
  },
  {
    name: 'git.status',
    description:
      'Read-only status: a `branch <name> | staged N unstaged N untracked N conflicts N` header, then `XY path` rows with workspace-relative paths and renames as `a -> b`. Untracked directories are expanded and the answer is capped by `maxBytes`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        maxBytes: {
          type: 'integer',
          minimum: 1024,
          maximum: 1048576,
          description: 'Output cap; defaults to 65536.',
        },
      },
    },
  },
  {
    name: 'git.diff',
    description:
      'Read-only diff; `mode` picks `stat` (default), `patch`, `numstat` or `name`. `staged` diffs the index and `ref` diffs against a commit (mutually exclusive); untracked files are listed in their own section since they never appear in a diff.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        path: { type: 'string', description: 'Limit the diff to this path.' },
        mode: {
          type: 'string',
          enum: ['stat', 'patch', 'numstat', 'name'],
          description: 'Defaults to `stat`.',
        },
        staged: { type: 'boolean', description: 'Diff the index (`--staged`).' },
        ref: {
          type: 'string',
          description: 'Commit, branch or tag to diff against; must not start with "-".',
        },
        untracked: {
          type: 'boolean',
          description: 'List untracked files below the diff (default true).',
        },
        maxBytes: {
          type: 'integer',
          minimum: 256,
          maximum: 1048576,
          description: 'Output cap; defaults to 65536.',
        },
      },
    },
  },
  {
    name: 'git.log',
    description:
      'Read-only history, newest first: `hash  ISO date  author  subject` with offset-bearing dates. Filters are `ref`, `author`, `since` and `path`; merges are hidden unless `merges: true`, and an empty repository says so instead of failing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        path: { type: 'string', description: 'Limit history to this path.' },
        maxCount: { type: 'integer', minimum: 1, maximum: 200, description: 'Commits to return; defaults to 20.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Alias of `maxCount`.' },
        ref: { type: 'string', description: 'Commit, branch or tag to start from; must not start with "-".' },
        author: { type: 'string', description: 'Only commits whose author matches.' },
        since: { type: 'string', description: 'Only commits newer than this date (git date syntax).' },
        merges: { type: 'boolean', description: 'Include merge commits (default false).' },
        maxBytes: {
          type: 'integer',
          minimum: 256,
          maximum: 1048576,
          description: 'Output cap; defaults to 65536.',
        },
      },
    },
  },
  {
    name: 'system.info',
    description:
      'Report six lines: os, node, shell base name and dialect (`zsh (POSIX)`), now with its time zone, workspace (with `(missing)` when absent) and the git root/branch. The shell name comes from `$SHELL`/`ComSpec`, but no path, user, host or other environment value is reported.',
    parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
  },
  {
    name: 'plan.read',
    description:
      'Read the workspace plan (`.z1/plan.json`) as text: the goal, `revision N · K tasks: d done, i in_progress, p pending, b blocked, c cancelled`, one line per task in file order (`[~] id · title · ← dependencies · owner · note: <note>`), then `unblocked:` and `blocked:`. A note is printed on its task row, one line; it is cut only when printing it whole would break the 64 KiB answer and the row then says `… (note clipped: N of M characters)`. A missing plan reads `no plan (.z1/plan.json)` and creates nothing; a legacy `.z1/todos.json` is imported once on the first touch (never modified, never deleted) and its `!` notes are appended. The migration takes `.z1/plan.lock` like every other writer, so a concurrent write is answered with E_BUSY instead of being overwritten. Takes no arguments; the only write it can cause is that one migration.',
    parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
  },
  {
    name: 'plan.write',
    description:
      'Create the plan (`.z1/plan.json`, mode 0600, atomic) or patch its header: `goal` replaces the goal, `tasks` are appended in order, `reset: true` drops every task once all of them are done or cancelled. It never changes or removes an existing task — use `task.update` — and it never accepts the whole document, so a status cannot be rewritten by resending a list. A new task may start `pending` or `in_progress`, never `done`/`blocked`/`cancelled`, and ids are generated from the title when omitted. One write moves `revision` by exactly one: pass the `revision` you read, or a file another writer changed is refused (E_STALE) with nothing written. Every writer holds `.z1/plan.lock` across its read-validate-write, so two calls can never both land: the loser answers E_REVISION (a revision moved) or E_BUSY (the lock stayed taken for 3 s) and no update is lost. Caps: 200 tasks in the file, 50 new tasks per call, 500-character titles, 2000-character notes, 240-character goal, 32 dependencies, and a 262144-byte file — a write that would exceed it is refused with E_TOO_BIG before anything is renamed, so the previous plan survives; trim notes or titles, or finish the open tasks and reset.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        goal: {
          type: 'string',
          maxLength: 240,
          description: 'Replaces the plan goal: one line, at most 240 characters. Omit to leave it as it is.',
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description:
            'Tasks to append after the existing ones, in this order (at most 50 per call; the file holds at most 200).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['title'],
            properties: {
              id: {
                type: 'string',
                pattern: '^[a-z][a-z0-9-]{0,47}$',
                description: 'Id to reuse, `^[a-z][a-z0-9-]{0,47}$`; generated from the title when omitted.',
              },
              title: {
                type: 'string',
                minLength: 1,
                maxLength: 500,
                description: 'What the step is, one line: at most 500 characters, always ending in a check you can run.',
              },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress'],
                description:
                  'A new task starts `pending` (default) or `in_progress`; `done`, `blocked` and `cancelled` are refused here — a status changes with `task.update`.',
              },
              dependsOn: {
                type: 'array',
                maxItems: 32,
                uniqueItems: true,
                items: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
                description:
                  'Ids this task cannot start before; each must exist in the plan or in this same call. At most 32.',
              },
              owner: {
                type: 'string',
                pattern: '^[A-Za-z][A-Za-z0-9:_-]{0,63}$',
                description: 'Who is on it: `main` (default) or `subagent:<name>`; `^[A-Za-z][A-Za-z0-9:_-]{0,63}$`.',
              },
              note: {
                type: ['string', 'null'],
                maxLength: 2000,
                description:
                  'A file path or a command, not prose; one line, at most 2000 characters. `null` means the task has no note.',
              },
            },
          },
        },
        reset: {
          type: 'boolean',
          description: 'Drop every task; every existing task must be `done` or `cancelled` first (otherwise E_OPEN_TASKS).',
        },
        revision: {
          type: 'integer',
          minimum: 1,
          description: 'The `revision` this call was built from; omit to use the read/write guard of this process.',
        },
      },
    },
  },
  {
    name: 'task.update',
    description:
      'Patch exactly one task of the plan by `id`: `status`, `title`, `note`, `owner` or the whole `dependsOn` list. Its `updatedAt` moves, every other task keeps its bytes. `in_progress` and `done` need every dependency `done` or `cancelled` (finish it, or set the task `blocked`); starting a task while another is `in_progress` is refused with E_BUSY (a note, title or owner patch on the running task is not a start and is accepted), a `dependsOn` that closes a cycle with E_CYCLE, and re-sending the value a task already holds answers `no change` without a write. A change that would leave a `done` or `in_progress` dependent with an unmet dependency — reverting a finished task to `pending` under one, say — is refused with E_DEPENDENT_UNMET naming that dependent. One write moves `revision` by exactly one, under `.z1/plan.lock`, so a concurrent writer answers E_REVISION or E_BUSY instead of losing an update; a file over the 262144-byte cap is refused with E_TOO_BIG before the rename.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,47}$',
          description: 'The task to patch, `^[a-z][a-z0-9-]{0,47}$`.',
        },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'done', 'blocked', 'cancelled'],
          description: 'The new status; at most one task is `in_progress` in the whole plan.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          description: 'Replaces the title; one line, at most 500 characters.',
        },
        note: {
          type: ['string', 'null'],
          maxLength: 2000,
          description: 'Replaces the note; `null` clears it; one line, at most 2000 characters.',
        },
        owner: {
          type: 'string',
          pattern: '^[A-Za-z][A-Za-z0-9:_-]{0,63}$',
          description: 'Replaces the owner: `main` or `subagent:<name>`.',
        },
        dependsOn: {
          type: 'array',
          maxItems: 32,
          uniqueItems: true,
          items: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,47}$' },
          description: 'Replaces the whole edge list of this task; at most 32 unique ids that exist in the plan.',
        },
        revision: {
          type: 'integer',
          minimum: 1,
          description: 'The `revision` this call was built from; omit to use the read/write guard of this process.',
        },
      },
    },
  },
  {
    name: 'task.remove',
    description:
      'Drop one task by `id`. A task another task depends on is refused with E_HAS_DEPENDENTS naming the dependents, so no edge ever dangles: change those edges first. Removal is for a task that should never have existed — a task that will not be done is `cancelled`, because the plan is also a record of decisions. One write moves `revision` by exactly one, under `.z1/plan.lock`: a concurrent writer answers E_REVISION or E_BUSY, and a document over the 262144-byte cap is refused with E_TOO_BIG, so no update is lost.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,47}$',
          description: 'The task to drop, `^[a-z][a-z0-9-]{0,47}$`.',
        },
        revision: {
          type: 'integer',
          minimum: 1,
          description: 'The `revision` this call was built from; omit to use the read/write guard of this process.',
        },
      },
    },
  },
  researchSchema,
]

/** The handler behind every advertised name; one entry per `TOOL_SCHEMAS` name. */
export const HANDLERS = {
  read: readTool,
  write: writeTool,
  edit: editTool,
  apply_patch: applyPatch,
  list: listTool,
  glob: globTool,
  grep: grepTool,
  tree: treeTool,
  stat: statTool,
  mkdir: mkdirTool,
  move: moveTool,
  'image.read': imageReadTool,
  shell: shellTool,
  'background.start': backgroundStartTool,
  'background.output': backgroundOutputTool,
  'background.stop': backgroundStopTool,
  'background.list': backgroundListTool,
  'git.status': gitStatus,
  'git.diff': gitDiff,
  'git.log': gitLog,
  'system.info': (ctx) => systemInfo(ctx),
  'plan.read': planRead,
  'plan.write': planWrite,
  'task.update': taskUpdate,
  'task.remove': taskRemove,
  'social.search': researchTool,
}

/**
 * The `todo.write` answer, checked against the filesystem first.
 *
 * The sentence this replaces was a constant: it told every caller that
 * `.z1/todos.json` "was migrated into .z1/plan.json", which was false in a
 * workspace that never had a todo list (and `plan.read` then answered `no
 * plan`). A migration is decided by two files, so the answer looks at them.
 */
async function retiredTodoWrite(ctx) {
  const head =
    'todo.write: E_RETIRED todo.write is retired; use plan.write (goal, tasks) and ' +
    'task.update (one task). '
  try {
    const state = await resolvePath(ctx, '.z1', 'todo.write path')
    const legacy = await statEntry(ctx, join(state, 'todos.json'), LEGACY_TODO_PATH)
    const plan = await statEntry(ctx, join(state, 'plan.json'), PLAN_PATH)
    const hasLegacy = legacy !== null && legacy.type === 'file'
    const hasPlan = plan !== null && plan.type === 'file'
    if (hasLegacy && hasPlan) {
      return (
        head +
        `${LEGACY_TODO_PATH} is on disk and ${PLAN_PATH} exists; a legacy list is imported only ` +
        'while there is no plan, so nothing is imported now. Call plan.read for the plan.'
      )
    }
    if (hasLegacy) {
      return (
        head +
        `${LEGACY_TODO_PATH} is on disk; the next plan.read or plan.write imports it and reports ` +
        'any item it could not read.'
      )
    }
    if (hasPlan) return `${head}There is no ${LEGACY_TODO_PATH}; ${PLAN_PATH} exists. Call plan.read for it.`
    return `${head}There is no ${LEGACY_TODO_PATH} and no ${PLAN_PATH} in this workspace; call plan.write to create the plan.`
  } catch (error) {
    return `${head}The plan files could not be checked (${causeDetail(error)}); call plan.read.`
  }
}

/**
 * Names this module still answers but no longer advertises.
 *
 * They are not `unknown tool`: a resumed transcript contains calls to them, and
 * a bare unknown-name error leaves the model nothing to do next. Each answer
 * names the tool that replaced it and what happened to the old file; one that
 * cannot be stated without looking at the workspace is a function of `ctx` and
 * is awaited before it is thrown.
 */
export const RETIRED_TOOLS = {
  'research.sources': 'research.sources: E_RETIRED research.sources is now social.search. Call social.search with the same arguments.',
  'todo.write': retiredTodoWrite,
  'todo.read': 'todo.read: E_RETIRED todo.read is retired; call plan.read.',
  // A tool rename is a breaking change to a saved prompt, and a resumed
  // transcript still contains these calls. Not silently forwarded: the cursor
  // unit changed from characters to bytes, and a stale prompt that kept working
  // would let two readers disagree about the number.
  'process.start':
    'process.start: E_RETIRED process.start is now background.start; same arguments, same id. Call background.start.',
  'process.output':
    'process.output: E_RETIRED process.output is now background.output, and its cursor is a byte offset: a number from process.output is a character offset and cannot be reused. Call background.output with no cursor to read from byte 0, then follow the cursor it returns.',
  'process.kill':
    'process.kill: E_RETIRED process.kill is now background.stop; same id and signal. Call background.stop.',
  'process.list':
    'process.list: E_RETIRED process.list is now background.list; same arguments. Call background.list.',
}

export const services = {
  tools: (ctx) => ({
    /** Every tool this service exposes, with its JSON Schema. */
    list() {
      return TOOL_SCHEMAS
    },


    /**
     * Which paths a call is about to change, from its arguments alone.
     *
     * A declaration is a promise the host snapshots before it dispatches the
     * call, so it must be pure and it must be honest: `shell` and
     * `background.start` answer `opaque` because they can change any file and
     * cannot say which, and a name this module does not answer throws rather
     * than claiming the call writes nothing.
     */
    mutations(name, args) {
      return toolMutations(name, args)
    },    /** Run one tool by name. Unknown names, retired names and bad arguments throw. */
    async call(name, args) {
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error('tool name must be a non-empty string')
      }
      const handler = HANDLERS[name]
      if (handler === undefined) {
        const retired = RETIRED_TOOLS[name]
        if (retired !== undefined) {
          throw new Error(typeof retired === 'function' ? await retired(ctx) : retired)
        }
        throw new Error(`unknown tool "${name}"`)
      }
      return await handler(ctx, readArgs(args, name))
    },
  }),
}
