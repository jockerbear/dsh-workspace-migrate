import { promises as fsp, createReadStream, createWriteStream } from 'node:fs'
import { join, resolve, basename, dirname, sep } from 'node:path'
import { homedir, hostname, platform, tmpdir } from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { zipDirectory, zipExtract, zipReadEntry, zipCountEntries } from './zipfs.js'

const execFileAsync = promisify(execFile)

/**
 * Host half of the migration plugin: exports the three durable layers of a
 * Harness install (workspace registry, session logs, project files) into one
 * portable folder, and replays that folder on another machine through the
 * public `sessionPersistence` / `workspaceRegistry` services.
 */

const ROUTE_PREFIX = '/api/dsh-migrate'
// 0.9.9 · upstream 0.10.13: no default 4 GiB envelope — this ceiling applies
// only when the operator opts out of packing oversized files (FAT32 compat).
const FAT32_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024 - 1
const BUNDLE_SCHEMA = 1
const BUNDLE_KIND = 'dsh-migration-bundle'
const DEFAULT_EXCLUDES = ['node_modules', '.git', '.venv', 'venv', '__pycache__', '.cache', '.pnpm-store', 'dist', '.next']
const MAX_TASKS = 20

// Credential-bearing files must never cross machines, even when they happen to
// sit inside a project directory: the README only promises `~/.dsh/.credentials.yaml`
// is not exported, so a project-local copy or a rotated backup would otherwise
// ride along as an ordinary "project file". Match exactly the DSH credential
// file and its backup variants — `.env` and ordinary `*.bak` files are NOT
// credentials and stay in scope.
const CREDENTIAL_FILE = /^\.credentials\.ya?ml(\..+)?$/i

function isCredentialFile(name) {
  return CREDENTIAL_FILE.test(String(name))
}

// ── event accounting & log hygiene (0.9.0) ─────────────────────────────────
// "Accounting" events record bookkeeping — model routing, inbox splices,
// delivery markers, placeholder system heads — not conversation content. Two
// logs that differ only in accounting events are the same lineage: upstream
// 0.10.5 (#7) learned the hard way that counting them (and `time`) produced
// phantom forks on every round trip.
const ACCOUNTING_EVENT_TYPES = new Set([
  'model/selection',
  'agent/inbox/spliced',
  'session-log-deepseek/delivery-accepted',
  // 0.9.6 · environment/change is THIS machine's local state once a full
  // import has retargeted it (upstream 0.10.13): the bundle's copy names the
  // source machine's environment. It never decides lineage, never travels in
  // an append tail — a session without a record gets one from DSH itself at
  // its next turn start.
  'environment/change',
])

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function deepEqual(a, b) {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!deepEqual(a[key], b[key])) return false
  }
  return true
}

function isPlaceholderSystemHead(event) {
  if (event?.type !== 'system/message') return false
  const source = event?.data?.message?.source
  return source?.placeholder === true || source?.kind === 'system-prompt-placeholder'
}

function isAccountingEvent(event) {
  return ACCOUNTING_EVENT_TYPES.has(event?.type) || isPlaceholderSystemHead(event)
}

/**
 * Upstream 0.10.7 (#9/#10): older logs and bundles carry a placeholder system
 * head spelled `source.kind = "system-prompt-placeholder"`, which DSH v4
 * refuses to read at all — the whole session lands in the trash. Normalize it
 * to the legal shape on every bundle-read path; the placeholder flag keeps it
 * recognizable as bookkeeping.
 */
function normalizeSessionDocument(document) {
  let normalized = 0
  for (const event of document?.events ?? []) {
    if (event?.type !== 'system/message') continue
    const source = event?.data?.message?.source
    if (source && typeof source === 'object' && source.kind === 'system-prompt-placeholder') {
      event.data.message.source = { ...source, kind: 'system-prompt', placeholder: true }
      normalized += 1
    }
  }
  return normalized
}

/**
 * Upstream 0.10.4 (#5): `developer/message` events carry `headerSeq`, which
 * DSH v4 requires to reference an earlier `request/header`. A dangling value
 * (after trimming or renumbering) poisons the entire session at read time, so
 * drop just the field and keep the message. Returns the number cleared.
 */
function repairDanglingHeaderSeq(events) {
  const headerSeqs = new Set()
  for (const event of events ?? []) {
    if (event?.type === 'request/header' && typeof event.seq === 'number') headerSeqs.add(event.seq)
  }
  let cleared = 0
  for (const event of events ?? []) {
    if (event?.type !== 'developer/message') continue
    const data = event.data
    if (!data || typeof data !== 'object' || !('headerSeq' in data)) continue
    const headerSeq = data.headerSeq
    const valid = typeof headerSeq === 'number' && typeof event.seq === 'number' && headerSeq < event.seq && headerSeqs.has(headerSeq)
    if (!valid) {
      delete data.headerSeq
      cleared += 1
    }
  }
  return cleared
}

// Event-level seq references that must move with renumbered events (upstream
// 0.10.8 #13). A field-name whitelist alone missed `image/offload` targets and
// surface-op ranges, which then pointed at nonexistent surface nodes and left
// the session untitled/unreadable.
const SEQ_REF_KEYS = new Set(['throughSeq', 'headerSeq', 'startSeq', 'endSeq', 'sourceSeq', 'firstSeq', 'lastSeq'])
const SEQ_REF_LIST_KEYS = new Set(['messageSeqs', 'sourceEventSeqs', 'seqs'])

function shiftEventSeqRefs(value, delta, minSeq, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) shiftEventSeqRefs(item, delta, minSeq, depth + 1)
    return
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'targets' && Array.isArray(item)) {
      // image/offload `targets[].seq`: surface references whose key name is
      // just `seq`, which a field-name whitelist misses (upstream #13).
      for (const target of item) {
        if (target && typeof target === 'object' && typeof target.seq === 'number' && target.seq >= minSeq) {
          target.seq += delta
        }
        shiftEventSeqRefs(target, delta, minSeq, depth + 1)
      }
    } else if (SEQ_REF_KEYS.has(key) && typeof item === 'number' && item >= minSeq) {
      value[key] = item + delta
    } else if (SEQ_REF_LIST_KEYS.has(key) && Array.isArray(item)) {
      value[key] = item.map((entry) => (typeof entry === 'number' && entry >= minSeq ? entry + delta : entry))
    } else {
      shiftEventSeqRefs(item, delta, minSeq, depth + 1)
    }
  }
}

/** Move a tail batch onto its new seq base, dragging its internal refs along. */
function renumberTail(tail, startSeq, delta) {
  // Accounting events drop out of every tail, so a retained batch can be
  // internally gapped even when delta is 0 (0.9.6: `environment/change` left
  // the tail). Renumber unless the batch already sits contiguous on its base;
  // the seq assignment is index-based so filtered holes close either way.
  const contiguous = tail.every((event, index) => Number(event?.seq) === startSeq + index)
  if (delta === 0 && contiguous) return
  for (let index = 0; index < tail.length; index += 1) {
    const event = tail[index]
    if (event && typeof event === 'object') {
      event.seq = startSeq + delta + index
      // Envelope-level refs (e.g. `sourceEventSeqs`) plus payload refs. The
      // envelope `seq` itself is already moved and must not be touched again.
      if (Array.isArray(event.sourceEventSeqs)) {
        event.sourceEventSeqs = event.sourceEventSeqs.map((entry) =>
          typeof entry === 'number' && entry >= startSeq ? entry + delta : entry,
        )
      }
      shiftEventSeqRefs(event.data, delta, startSeq)
    }
  }
}

export const name = 'dsh-migrate'
export const inject = ['sessionPersistence', 'workspaceRegistry', 'webServer', 'tools']

export function apply(ctx, config = {}) {
  const excludes = new Set(
    (Array.isArray(config.excludeDirs) && config.excludeDirs.length ? config.excludeDirs : DEFAULT_EXCLUDES)
      .map((entry) => String(entry).toLowerCase()),
  )
  // Fork patch P3: profile-configured default export root, so both machines
  // agree on the sync-drive destination without hand-filling the UI field.
  // Falls back to ~/.dsh/migrations exactly as upstream did.
  const defaultOutDir =
    typeof config.defaultOutDir === 'string' && config.defaultOutDir.trim()
      ? resolve(config.defaultOutDir.trim())
      : null
  // 0.9.9 · upstream 0.10.13: no default 4 GiB envelope — oversized project
  // files ride in the ZIP64 archive. An explicit maxFileBytes/maxBundleBytes
  // config keeps the old staging/warning at that ceiling, and the per-export
  // `oversizedOutside` option (FAT32 compat) restores the 4 GiB-1 staging
  // without any config (upstream 0.10.2 `.large/` mechanism kept as fallback).
  const explicitMaxFileBytes =
    typeof config.maxFileBytes === 'number' && config.maxFileBytes > 0 ? Math.floor(config.maxFileBytes) : null
  const explicitMaxBundleBytes =
    typeof config.maxBundleBytes === 'number' && config.maxBundleBytes > 0 ? Math.floor(config.maxBundleBytes) : null
  const tasks = new Map()
  // Rollback may only remove what THIS process created, so a stray or forged
  // request can never delete an unrelated session or project registration.
  const createdWorkspaces = new Set()
  const createdSessions = new Set()

  // ── small helpers ────────────────────────────────────────────────────────

  function dshHome() {
    const fromEnv = process.env.DSH_HOME
    if (fromEnv && fromEnv.trim().length > 0) return resolve(fromEnv)
    return join(homedir(), '.dsh')
  }

  async function pathExists(path) {
    try {
      await fsp.access(path)
      return true
    } catch {
      return false
    }
  }

  /**
   * Distinguish a definitely absent path from one we merely cannot inspect
   * (disconnected network drive, EACCES, transient EBUSY/EIO). Destructive
   * cleanup may only act on the former.
   */
  async function pathPresence(path) {
    try {
      await fsp.access(path)
      return 'present'
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : null
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unknown'
    }
  }

  /**
   * Resolve a bundle path the way the operator pasted it (0.9.6 · upstream
   * 0.10.11): Windows "Copy as path" can carry invisible bidi/zero-width
   * controls that make the path miss. The original wins whenever it exists —
   * a real file name may legitimately contain such characters — and only a
   * missing original falls back to the quote-stripped, control-free form.
   */
  async function resolveBundlePath(raw) {
    const original = typeof raw === 'string' ? raw.trim() : ''
    if (!original) return ''
    if (await pathExists(original)) return original
    // Strip the invisible controls first: a pasted `"…"` usually sits OUTSIDE
    // the bidi prefix, so unquoting has to happen after they are gone.
    const cleaned = original
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
      .trim()
      .replace(/^["'](.*)["']$/s, '$1')
      .trim()
    if (cleaned && cleaned !== original && (await pathExists(cleaned))) return cleaned
    return original
  }

  /**
   * Resolve a live workspace's project directory across DSH storage versions.
   * DSH 0.4 removed Workspace.path; the owning environment is authoritative
   * there. Older releases keep path and have no environments registry, so
   * fall back to that legacy field. Never invent a directory: callers must
   * refuse destructive work when this returns null.
   */
  function workspaceDirectory(workspace) {
    const environmentId = workspace?.defaultEnvironmentId
    const environments = ctx.workspaceRegistry?.environments
    if (environmentId != null && environments && typeof environments.mainDirectory === 'function') {
      try {
        const directory = environments.mainDirectory(environmentId)
        if (typeof directory === 'string' && directory.trim()) return directory
      } catch {
        /* environment unavailable; a legacy workspace.path can still be valid */
      }
    }
    if (typeof workspace?.path === 'string' && workspace.path.trim()) return workspace.path
    return null
  }

  /** Normalize the source path recorded in a bundle (0.9.1 on DSH 0.4 omitted it). */
  function bundledWorkspacePath(workspace) {
    return workspace && typeof workspace.path === 'string' ? workspace.path.trim() : ''
  }

  /**
   * Every directory a live workspace owns (0.9.7 · upstream 0.10.13): DSH 0.4
   * keeps them in the environment's resources, 0.3 and test fakes in .path.
   */
  function workspaceDirectories(workspace) {
    if (!workspace) return []
    const environmentId = workspace?.defaultEnvironmentId
    if (environmentId != null) {
      try {
        const environment = ctx.workspaceRegistry.environments?.get?.(environmentId)
        const resources = environment && Array.isArray(environment.resources) ? environment.resources : null
        if (resources) {
          const directories = resources.filter((resource) => resource && resource.kind === 'dir' && resource.path).map((resource) => String(resource.path))
          if (directories.length > 0) return directories
        }
        const main = ctx.workspaceRegistry.environments?.mainDirectory?.(environmentId)
        if (main) return [String(main)]
      } catch {
        /* fall through to the pre-0.4 shape */
      }
    }
    const legacy = workspaceDirectory(workspace)
    return legacy ? [legacy] : []
  }

  /**
   * Directory list carried by a bundle's workspaces.json: `path`/`folder`
   * first (every historical bundle), then `directories: [{path, folder}]`.
   */
  function bundleWorkspaceDirectories(workspace) {
    const result = []
    const seen = new Set()
    const add = (value, folder, carried) => {
      const directoryPath = String(value ?? '')
      if (!directoryPath) return
      const key = normalKey(directoryPath)
      if (seen.has(key)) return
      seen.add(key)
      // 0.10.0: `carried` records whether the export copied this directory's
      // files; absent (legacy bundles) means carried, and index 0 always is.
      result.push({ path: directoryPath, folder: folder == null ? null : String(folder), carried: carried !== false })
    }
    add(workspace?.path, workspace?.folder, true)
    if (Array.isArray(workspace?.directories)) {
      for (const directory of workspace.directories) {
        if (directory && typeof directory === 'object') add(directory.path, directory.folder, directory.carried)
        else add(directory, null, true)
      }
    }
    return result
  }

  /** Folder inside files/ for one bundled directory (explicit → legacy → id-based). */
  function bundleDirectoryFolder(workspace, folder, index) {
    if (folder) return String(folder)
    if (index === 0) {
      if (workspace?.folder) return String(workspace.folder)
      return safeName(workspace?.id)
    }
    return `${safeName(workspace?.id)}--${index}`
  }

  function unresolvedWorkspaceWarning(workspace) {
    const label = workspace.title || String(workspace.id || '未命名')
    return `无法解析工作区「${label}」的项目目录；该项目不会写入源路径，项目文件也无法导出`
  }

  /**
   * Retry a filesystem op briefly: sync-drive clients and antivirus scanners
   * routinely hold just-written files for a moment (EBUSY/EPERM/EIO), which
   * must not fail a finished export. Non-transient errors still throw fast.
   */
  async function retryFs(operation, label, attempts = 4) {
    let lastError
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        lastError = error
        const code = error && typeof error === 'object' ? error.code : null
        const transient = code === 'EBUSY' || code === 'EPERM' || code === 'EIO' || code === 'ENOTEMPTY' || code === 'EMFILE'
        if (!transient || attempt === attempts - 1) throw error
        await new Promise((resolveWait) => setTimeout(resolveWait, 200 * (attempt + 1)))
      }
    }
    throw lastError
  }

  // ── zip transport envelope (P5) ──────────────────────────────────────────
  // The bundle format is unchanged; a packed bundle simply travels as one
  // .zip on the sync drive instead of a tree of small files.

  function isZipPath(path) {
    // 0.10.11/0.10.13: upstream's single-file bundle uses .dshmig — the same
    // zip envelope — so listing, preview and import treat it like a .zip.
    return /\.(zip|dshmig)$/i.test(String(path ?? '').trim())
  }

  /** Unique local staging dir (always on the local disk, never the sync drive). */
  function newStaging(prefix) {
    return join(tmpdir(), `dsh-migrate-${prefix}`, `${stamp()}-${randomUUID().slice(0, 8)}`)
  }

  async function dropStaging(staging) {
    try {
      await retryFs(() => fsp.rm(staging, { recursive: true, force: true }), 'staging')
    } catch {
      /* staging cleanup is best effort; TEMP is self-healing */
    }
  }

  /**
   * Run `fn(dir)` against a folder bundle as-is, or against a .zip envelope
   * extracted to a local sandbox that is cleaned afterwards. Zip entry paths
   * are contained by zipfs (zip-slip refused) before anything is written.
   */
  async function withBundleDir(bundlePath, fn) {
    const resolved = resolve(String(bundlePath))
    if (!isZipPath(resolved)) return fn(resolved)
    const staging = newStaging('unpack')
    await fsp.mkdir(staging, { recursive: true })
    try {
      await zipExtract(resolved, staging)
      return await fn(staging)
    } finally {
      await dropStaging(staging)
    }
  }

  /** Node's built-in Zstandard, when this runtime has it. */
  async function loadZstd() {
    try {
      const zlib = await import('node:zlib')
      if (typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function') return zlib
    } catch {
      /* older runtime: session files stay plain JSON */
    }
    return null
  }

  function safeName(id) {
    return String(id).replace(/[^A-Za-z0-9._-]+/g, '_')
  }

  // Fork audit fix: bundle-supplied ids and relative keys must never steer a
  // filesystem operation outside its base directory (SEC-01/03/05).
  function isSafePathSegment(value) {
    const text = String(value)
    return /^[A-Za-z0-9._-]{1,120}$/.test(text) && text !== '.' && text !== '..'
  }

  /** Validate a bundle-supplied relative path (nested allowed); reject traversal. */
  function safeRelPath(relative) {
    const rel = String(relative)
    if (!rel || rel.includes('\0')) throw new Error(`非法相对路径：${rel}`)
    if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) throw new Error(`非法相对路径：${rel}`)
    const segments = rel.split(/[\\/]/)
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`非法相对路径：${rel}`)
    }
    return segments.join('/')
  }

  /** Join a bundle-supplied relative path under base and assert containment. */
  function safeJoinUnder(base, relative) {
    const root = resolve(base)
    const target = resolve(root, safeRelPath(relative))
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`路径越界：${relative}`)
    return target
  }

  /** Existence probe for a bundle-supplied relative path; false when invalid. */
  async function safePathExists(base, relative) {
    try {
      return await pathExists(safeJoinUnder(base, relative))
    } catch {
      return false
    }
  }

  function stamp() {
    // Local wall-clock (what the operator sees) + seconds + random suffix, so
    // two exports in the same minute can never collide on one directory.
    const now = new Date()
    const pad = (value) => String(value).padStart(2, '0')
    const local = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    return `${local}-${randomUUID().slice(0, 4)}`
  }

  function normalKey(path) {
    const text = String(path)
    return process.platform === 'win32' ? text.toLowerCase().replace(/\//g, '\\') : text
  }

  function trimSep(path) {
    return String(path).replace(/[\\/]+$/, '')
  }

  function mapPath(path, pairs) {
    if (!path) return path
    const key = normalKey(path)
    for (const pair of pairs) {
      const fromKey = normalKey(trimSep(pair.from))
      const toKey = trimSep(pair.to)
      if (key === fromKey) return toKey
      if (key.startsWith(fromKey + '\\') || key.startsWith(fromKey + '/')) {
        return toKey + String(path).slice(trimSep(pair.from).length)
      }
    }
    return path
  }

  async function dirSize(path) {
    let total = 0
    let stack = [path]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = await fsp.readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) stack.push(full)
        else if (entry.isFile()) {
          try {
            total += (await fsp.stat(full)).size
          } catch {
            /* unreadable entry does not fail the report */
          }
        }
      }
    }
    return total
  }

  /**
   * Snapshot a directory tree as `relative/path -> [size, mtimeMs]`, skipping
   * the rebuildable directories in `skipNames`. Keys use forward slashes so a
   * bundle written on Windows can be updated from the same relative spelling.
   * Credential-bearing files are never part of the snapshot (nor of a bundle):
   * `onCredential(relative)` lets the caller report what was withheld.
   * Cloud placeholder files are withheld the same way when the caller passes
   * the `offline` set from `listOfflineFiles`: only metadata sits on this
   * machine, so they must not enter the packing pool (`onOffline(relative)`).
   */
  async function walkFiles(root, skipNames, onCredential, offline, onOffline) {
    const result = new Map()
    const stack = ['']
    while (stack.length > 0) {
      const relative = stack.pop()
      const absolute = relative ? join(root, relative) : root
      let entries
      try {
        entries = await fsp.readdir(absolute, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const child = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (skipNames.has(entry.name.toLowerCase())) continue
          stack.push(child)
          continue
        }
        if (!entry.isFile()) continue
        if (isCredentialFile(entry.name)) {
          if (onCredential) onCredential(child)
          continue
        }
        if (offline && offline.has(child)) {
          if (onOffline) onOffline(child)
          continue
        }
        try {
          const info = await fsp.stat(join(root, child))
          result.set(child, [info.size, Math.round(info.mtimeMs)])
        } catch {
          /* an unreadable file is left out of the state and copied again next time */
        }
      }
    }
    return result
  }

  // ── cloud placeholder files (0.9.2-local.1) ───────────────────────────────
  // A sync-drive placeholder (FILE_ATTRIBUTE_OFFLINE / RECALL_ON_*) stores
  // only metadata on this machine — the bytes live in the cloud and may have
  // been written by the other machine's DSH. Copying one either hydrates it
  // (an unwanted download the operator never asked for) or fails outright
  // with "UNKNOWN: unknown error, copyfile" while the cloud file provider is
  // not running. Exports therefore pack local files only: placeholders are
  // skipped like credential files and reported in warnings, never silently.
  const OFFLINE_ATTR_MASK = 0x441000 // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS

  /**
   * Probe `root` for placeholder files, pruning every directory exports never
   * pack (`excludes`: node_modules, .git, dist, ...) - a flat -Recurse would
   * enumerate them all and, past the timeout, silently lose the whole skip
   * capability for the cost of one huge tree.
   *
   * PowerShell prints an `@@ROOT@@<path>` marker first (the resolved root it
   * enumerated), then one full path per hit; attributes are all that is read -
   * reading attributes never hydrates a placeholder, only reading bytes does.
   * Relative keys are built by stripping that resolved prefix
   * case-insensitively, and any line that does not start with it is counted
   * and reported instead of silently mismatching (an 8.3 short name in the
   * source path would otherwise fail open: neither skip nor warn).
   *
   * Returns `{ files: Set<relative>, warnings: string[] }`. `files` is empty
   * when the probe cannot run; `warnings` says why (timeout, non-zero exit,
   * stderr from a partially unreadable tree, unalignable paths) so the export
   * can tell the operator the skip capability is degraded - PowerShell also
   * reports non-terminating errors on stderr while exiting 0, so a "successful"
   * run with stderr is a partial listing, not a full one.
   */
  async function listOfflineFiles(root, excludes) {
    const warnings = []
    if (platform() !== 'win32') return { files: new Set(), warnings }
    const psPath = String(root).replace(/'/g, "''")
    const skipList = [...excludes].map((name) => `'${String(name).replace(/'/g, "''")}'`).join(',')
    const command = [
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      `$root=(Resolve-Path -LiteralPath '${psPath}').Path`,
      `$skip=@(${skipList})`,
      `$mask=${OFFLINE_ATTR_MASK}`,
      'function Walk([string]$dir) {',
      '  $items = Get-ChildItem -LiteralPath $dir -Force -ErrorAction Continue',
      '  foreach ($it in $items) {',
      '    if ($it.PSIsContainer) { if ($skip -notcontains $it.Name) { Walk $it.FullName } }',
      '    elseif (([int]$it.Attributes -band $mask) -ne 0) { $it.FullName }',
      '  }',
      '}',
      'Write-Output ("@@ROOT@@" + $root)',
      'Walk $root',
    ].join('\n')
    let stdout = ''
    let stderr = ''
    try {
      const result = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
      stdout = String(result.stdout ?? '')
      stderr = String(result.stderr ?? '')
    } catch (error) {
      const reason = error && error.killed ? '超过 120 秒超时' : String(error?.message ?? error).slice(0, 200)
      warnings.push(`云占位探测失败（${reason}），该项目本次未跳过云占位文件；若目录里确有占位件，复制可能仍会报错`)
      return { files: new Set(), warnings }
    }
    if (stderr.trim()) {
      const first = stderr.trim().split(/\r?\n/)[0].slice(0, 160)
      warnings.push(`云占位探测部分失败（${first}），未扫到的子目录不会被跳过`)
    }
    const lines = stdout.split(/\r?\n/).map((line) => (line.charCodeAt(0) === 0xfeff ? line.slice(1) : line))
    const marker = lines.find((line) => line.startsWith('@@ROOT@@'))
    const resolvedRoot = marker ? marker.slice('@@ROOT@@'.length).replace(/[\\/]+$/, '') : null
    const prefixLower = resolvedRoot ? resolvedRoot.toLowerCase() : null
    const files = new Set()
    let misaligned = 0
    for (const line of lines) {
      if (!line || line.startsWith('@@ROOT@@')) continue
      if (!prefixLower || !line.toLowerCase().startsWith(prefixLower)) {
        misaligned += 1
        continue
      }
      const relative = line.slice(resolvedRoot.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
      if (relative) files.add(relative)
    }
    if (!resolvedRoot) {
      warnings.push('云占位探测未返回根路径标记，结果不可对齐，本次未跳过云占位文件')
    } else if (misaligned > 0) {
      warnings.push(`${misaligned} 个占位路径与项目根对齐失败（疑似 8.3 短名差异），这些文件未参与跳过`)
    }
    return { files, warnings }
  }
  /** A filesystem-safe single path segment derived from a project title. */
  function safeSegment(value, fallback) {
    const clean = (input) =>
      String(input ?? '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '')
    const preferred = clean(value).slice(0, 80)
    if (preferred.length > 0 && preferred !== '.' && preferred !== '..') return preferred
    // The fallback (often a bundle-supplied workspace id) is untrusted too:
    // sanitize it with the same rules instead of passing it through verbatim.
    const backup = clean(fallback).slice(0, 80)
    return backup.length > 0 && backup !== '.' && backup !== '..' ? backup : 'workspace'
  }

  /**
   * Normalize a user-supplied target path by its own style, so a POSIX root
   * such as `/home/evan` never keeps Windows separators pasted from a bundle
   * that came from Windows (and a `D:\...` root keeps backslashes on Windows).
   */
  function normalizeTargetPath(value) {
    const text = String(value ?? '').trim()
    if (text.startsWith('/')) return text.replace(/\\/g, '/')
    if (/^[A-Za-z]:[\\/]/.test(text)) return text.replace(/\//g, '\\')
    return text
  }

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  /**
   * Rewrite absolute paths of the remapped roots inside one JSON value, in
   * place. This is what keeps a restored conversation usable: tool calls and
   * results still name the old machine's paths, and the model would chase
   * files that no longer exist there.
   */
  function rewritePaths(value, pairs, stats, depth = 0) {
    if (depth > 12) return value
    if (typeof value === 'string') {
      let text = value
      for (const pair of pairs) {
        if (pair.from === pair.to) continue
        const variants = [
          [pair.from, pair.to],
          [String(pair.from).replace(/\\/g, '/'), String(pair.to).replace(/\\/g, '/')],
        ]
        for (const [from, to] of variants) {
          if (!from || from.length < 4) continue
          const pattern = new RegExp(escapeRegExp(from), 'gi')
          text = text.replace(pattern, () => {
            stats.count += 1
            return to
          })
        }
      }
      return text
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) value[index] = rewritePaths(value[index], pairs, stats, depth + 1)
      return value
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = rewritePaths(value[key], pairs, stats, depth + 1)
      return value
    }
    return value
  }

  function isUnderTargets(path, targets) {
    if (!path) return false
    let absolute
    try {
      absolute = resolve(String(path))
    } catch {
      return false
    }
    const key = normalKey(absolute)
    return targets.some((entry) => {
      // 0.9.7 · a session may start in ANY directory of its workspace's
      // environment, so the extra directory targets count as import roots too.
      const roots = [entry.target, ...(Array.isArray(entry.directories) ? entry.directories.map((directory) => directory.target) : [])]
      return roots.some((root) => {
        let rootKey
        try {
          rootKey = normalKey(resolve(String(root)))
        } catch {
          return false
        }
        const prefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep
        return key === rootKey || key.startsWith(prefix)
      })
    })
  }

  // ── model routing (0.9.0 · upstream 0.10.7 #11) ─────────────────────────
  // A migrated session keeps the old machine's model route, so continuing the
  // conversation tries to authenticate against a provider that may not exist
  // here. Land the route on this machine's default model by appending one
  // `model/selection` accounting event; `modelRoute: 'keep'` preserves the
  // bundled route verbatim. The host without `agentDefaultModel` is never
  // guessed at.
  function currentModelSelection() {
    const service = ctx.get('agentDefaultModel')
    if (!service || typeof service.currentSelection !== 'function') return null
    try {
      const selection = service.currentSelection()
      if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string') {
        const result = { provider: selection.provider, model: selection.model }
        if (typeof selection.reasoningEffort === 'string') result.reasoningEffort = selection.reasoningEffort
        return result
      }
    } catch {
      /* the service is optional; a broken one must not break an import */
    }
    return null
  }

  function modelSelectionEqual(a, b) {
    return (
      a &&
      b &&
      a.provider === b.provider &&
      a.model === b.model &&
      (a.reasoningEffort ?? null) === (b.reasoningEffort ?? null)
    )
  }

  function lastModelSelection(events) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'model/selection' && event.data && typeof event.data === 'object') return event.data
    }
    return null
  }

  function buildModelRouteEvent(selection, seq, time) {
    return { type: 'model/selection', seq, time, data: { ...selection } }
  }

  /** Append the local route to `events` when it differs from the last one. */
  function ensureModelRoute(events, selection) {
    if (!selection) return false
    const last = lastModelSelection(events)
    if (modelSelectionEqual(last, selection)) return false
    const lastSeq = events.length > 0 ? Number(events[events.length - 1]?.seq) : -1
    events.push(buildModelRouteEvent(selection, Number.isFinite(lastSeq) ? lastSeq + 1 : events.length, Date.now()))
    return true
  }

  // ── lineage alignment (0.9.0) ───────────────────────────────────────────
  // Same lineage = the CONTENT events match pairwise once this import's path
  // mapping is applied to the bundle side. `time` and accounting events never
  // decide lineage (upstream 0.10.5 #7: "merely opened" markers and our own
  // model-route events used to read as forks). A local-only content event
  // means this machine moved on alone; a bundle-only tail is the fast-forward.
  function alignContentLineage(localEvents, bundleEvents, pairs) {
    let i = 0
    let j = 0
    while (i < localEvents.length && j < bundleEvents.length) {
      const local = localEvents[i]
      const bundled = bundleEvents[j]
      if (isAccountingEvent(local)) {
        i += 1
        continue
      }
      if (isAccountingEvent(bundled)) {
        j += 1
        continue
      }
      if (local?.type !== bundled?.type) return { divergedAt: { localIndex: i, bundleIndex: j } }
      const mapped = pairs.length > 0 ? rewritePaths(cloneJson(bundled.data), pairs, { count: 0 }) : bundled.data
      if (!deepEqual(local.data, mapped)) return { divergedAt: { localIndex: i, bundleIndex: j } }
      i += 1
      j += 1
    }
    for (let k = i; k < localEvents.length; k += 1) {
      if (!isAccountingEvent(localEvents[k])) return { localExtra: true, localIndex: k }
    }
    return { bundleTailStart: j }
  }

  /** Read the registry's global archive/pin sets from the durable unit file. */
  async function readRegistrySets(home) {
    try {
      const text = await fsp.readFile(join(home, 'storages', 'workspace.json'), 'utf8')
      const parsed = JSON.parse(text)
      const global = parsed.global ?? {}
      return {
        archived: Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds.map(String) : [],
        pinned: Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds.map(String) : [],
        order: Array.isArray(global.workspaceIds) ? global.workspaceIds.map(String) : [],
      }
    } catch {
      return { archived: [], pinned: [], order: [] }
    }
  }

  // ── remembered operator choices (operator data, never bundle data) ────────
  // The desktop Web UI serves a fresh port on every launch, so browser storage
  // keyed by origin would be lost; remembering the last operator-chosen import
  // root and export destination on the local disk keeps repeated runs to one
  // pick. Only the operator writes these values — the browser routes, never
  // the model tool — so pre-filling SEC-02's required explicit target from
  // them never lets a bundle (or an agent) choose a destination.
  function prefsPath() {
    return join(dshHome(), 'migrations-prefs.json')
  }

  async function readPrefs() {
    try {
      const parsed = JSON.parse(await fsp.readFile(prefsPath(), 'utf8'))
      return {
        lastImportRootDir: typeof parsed.lastImportRootDir === 'string' ? parsed.lastImportRootDir : '',
        lastBundlePath: typeof parsed.lastBundlePath === 'string' ? parsed.lastBundlePath : '',
        lastOutDir: typeof parsed.lastOutDir === 'string' ? parsed.lastOutDir : '',
      }
    } catch {
      return { lastImportRootDir: '', lastBundlePath: '', lastOutDir: '' }
    }
  }

  async function savePrefs(patch) {
    try {
      const current = await readPrefs()
      const next = {
        lastImportRootDir:
          typeof patch.lastImportRootDir === 'string' && patch.lastImportRootDir.trim()
            ? patch.lastImportRootDir.trim()
            : current.lastImportRootDir,
        lastBundlePath:
          typeof patch.lastBundlePath === 'string' && patch.lastBundlePath.trim()
            ? patch.lastBundlePath.trim()
            : current.lastBundlePath,
        // Unlike the import fields, an explicit empty string is meaningful for
        // lastOutDir: a blank export box means "follow config.defaultOutDir",
        // and remembering that choice must be able to clear a stale path.
        // The raw box value is stored (not the resolved path) so a later
        // config change still applies when the box stays blank.
        lastOutDir:
          typeof patch.lastOutDir === 'string' ? patch.lastOutDir.trim() : current.lastOutDir,
      }
      await retryFs(() => fsp.writeFile(prefsPath(), JSON.stringify(next, null, 2), 'utf8'), 'prefs')
    } catch {
      /* remembering is best effort; never fail the operator's action for it */
    }
  }

  // ── browser bundle upload (the Web UI cannot read a host path) ───────────
  // The UI can open its own file dialog but only receives bytes, not a path,
  // so the chosen .zip streams to this Host once and the import runs from that
  // local copy. Copies live under ~/.dsh (never the sync drive) and only the
  // newest few are kept.
  const MAX_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024
  const UPLOAD_KEEP = 8

  function uploadsDir() {
    return join(dshHome(), 'migrations-uploads')
  }

  function decodeUploadName(headerValue) {
    const raw = String(headerValue ?? '')
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }

  async function pruneUploads(dir) {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true })
      const files = []
      for (const entry of entries) {
        if (!entry.isFile() || !isZipPath(entry.name)) continue
        const path = join(dir, entry.name)
        const stat = await fsp.stat(path)
        files.push({ path, mtime: stat.mtimeMs })
      }
      files.sort((left, right) => right.mtime - left.mtime)
      for (const file of files.slice(UPLOAD_KEEP)) await fsp.rm(file.path, { force: true })
    } catch {
      /* pruning is best effort; a stale copy is harmless */
    }
  }

  async function receiveBundleUpload(req) {
    const requested = decodeUploadName(req.headers['x-bundle-name'])
    let base = safeName(basename(requested || `bundle-${stamp()}.zip`)).replace(/^_+/, '')
    if (!base || base === '.zip') base = `bundle-${stamp()}.zip`
    if (!/\.zip$/i.test(base)) throw new Error('只支持 .zip 迁移包；文件夹形态请用「选择文件夹」')
    const dir = uploadsDir()
    await fsp.mkdir(dir, { recursive: true })
    const target = join(dir, base)
    const temp = `${target}.partial`
    let size = 0
    await new Promise((resolveDone, rejectDone) => {
      const out = createWriteStream(temp)
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        out.destroy()
        if (typeof req.unpipe === 'function') req.unpipe(out)
        fsp
          .rm(temp, { force: true })
          .catch(() => {})
          .finally(() => rejectDone(error))
      }
      out.on('error', fail)
      req.on('error', fail)
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_UPLOAD_BYTES) {
          fail(new Error('迁移包超过 4 GiB 上传上限；请改用「填路径」方式导入该包（读取端已支持 zip64），或缩小包体'))
        }
      })
      out.on('finish', () => {
        if (settled) return
        settled = true
        resolveDone()
      })
      req.pipe(out)
    })
    if (size === 0) {
      await fsp.rm(temp, { force: true })
      throw new Error('上传的迁移包为空')
    }
    await retryFs(async () => {
      await fsp.rm(target, { force: true })
      await fsp.rename(temp, target)
    }, 'bundle upload')
    await pruneUploads(dir)
    return { path: target, name: base, bytes: size }
  }

  async function listBundles() {    // Fork patch P3: scan the configured default export root too, so status
    // reflects bundles living on the sync drive, not only ~/.dsh/migrations.
    const roots = []
    if (defaultOutDir) roots.push(defaultOutDir)
    roots.push(join(dshHome(), 'migrations'))
    const bundles = []
    const seen = new Set()
    for (const root of roots) {
      const rootKey = normalKey(root)
      if (seen.has(rootKey)) continue
      seen.add(rootKey)
      let entries
      try {
        entries = await fsp.readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        // P5: packed bundles travel as one .zip; read its manifest from the
        // central directory without extracting.
        if (entry.isFile() && isZipPath(entry.name)) {
          const path = join(root, entry.name)
          if (seen.has(normalKey(path))) continue
          seen.add(normalKey(path))
          try {
            const text = await zipReadEntry(path, 'manifest.json')
            if (!text) continue
            const manifest = JSON.parse(text.toString('utf8'))
            if (manifest.kind !== BUNDLE_KIND) continue
            bundles.push({
              path,
              name: entry.name,
              packed: true,
              createdAt: manifest.createdAt ?? null,
              formatVersion: manifest.formatVersion ?? null,
              workspaces: Array.isArray(manifest.workspaces) ? manifest.workspaces.length : 0,
              sessions: Array.isArray(manifest.sessions) ? manifest.sessions.length : 0,
              sourceHost: manifest.source?.host ?? null,
              bytes: manifest.bytes ?? null,
            })
          } catch {
            continue
          }
          continue
        }
        if (!entry.isDirectory()) continue
        const path = join(root, entry.name)
        if (seen.has(normalKey(path))) continue
        seen.add(normalKey(path))
        try {
          const manifest = JSON.parse(await fsp.readFile(join(path, 'manifest.json'), 'utf8'))
          if (manifest.kind !== BUNDLE_KIND) continue
          bundles.push({
            path,
            name: entry.name,
            createdAt: manifest.createdAt ?? null,
            formatVersion: manifest.formatVersion ?? null,
            workspaces: Array.isArray(manifest.workspaces) ? manifest.workspaces.length : 0,
            sessions: Array.isArray(manifest.sessions) ? manifest.sessions.length : 0,
            sourceHost: manifest.source?.host ?? null,
            bytes: manifest.bytes ?? null,
          })
        } catch {
          // Fork audit fix (SEC-09): an interrupted export leaves a bundle
          // directory without a manifest (often with a .partial marker).
          // Surface it as incomplete instead of hiding it from the operator.
          if (await pathExists(join(path, '.partial'))) {
            bundles.push({ path, name: entry.name, incomplete: true, createdAt: null, sessions: 0, workspaces: 0 })
          }
          continue
        }
      }
    }
    bundles.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    return bundles
  }

  // ── inventory ────────────────────────────────────────────────────────────

  async function inventory() {
    const home = dshHome()
    const workspaces = ctx.workspaceRegistry.list().map((workspace) => ({
      id: workspace.id,
      path: workspaceDirectory(workspace),
      // 0.10.0: objects, not bare strings — the export list renders
      // directory.path and now also carries a per-directory checkbox.
      directories: workspaceDirectories(workspace).map((path) => ({ path })),
      title: workspace.title,
      createdAt: workspace.createdAt,
      sessionIds: [...workspace.sessionIds].map(String),
    }))
    let sessions = []
    try {
      const snapshots = await ctx.sessionPersistence.list()
      sessions = snapshots.map((snapshot) => ({
        id: String(snapshot.header.id),
        cwd: snapshot.header.cwd ?? null,
        createdAt: snapshot.header.createdAt ?? null,
        parent: snapshot.header.parentSession ? String(snapshot.header.parentSession) : null,
        seeded: Boolean(snapshot.header.isSeeded),
        agentPreset: snapshot.header.agentPreset ?? null,
        bytes: snapshot.sizeBytes ?? null,
        format: snapshot.formatStatus ?? null,
      }))
    } catch (error) {
      sessions = []
    }
    const sets = await readRegistrySets(home)
    const attachmentsRoot = join(home, 'attachments')
    return {
      home,
      migrationsDir: join(home, 'migrations'),
      // Effective default for an empty export box: config.defaultOutDir when
      // set, else ~/.dsh/migrations — lets the UI placeholder show where a
      // blank field actually writes instead of always claiming migrations/.
      defaultOutDir: defaultOutDir ?? join(home, 'migrations'),
      prefs: await readPrefs(),
      codeVersion: 12,
      workspaces,
      sessions,
      archived: sets.archived,
      pinned: sets.pinned,
      hasAttachments: await pathExists(attachmentsRoot),
      bundles: await listBundles(),
      excludes: [...excludes],
    }
  }

  async function readManifest(dir) {
    let text
    try {
      text = await fsp.readFile(join(dir, 'manifest.json'), 'utf8')
    } catch {
      // A mistyped / moved / still-syncing path is the common operator error;
      // a raw ENOENT stack line is not actionable in the UI.
      // 0.10.11: a folder that holds upstream's single-file .dshmig packs is
      // the common misreading of "point at the package" — name the candidates.
      let hint = ''
      try {
        const entries = await fsp.readdir(dir, { withFileTypes: true })
        const packs = entries.filter((entry) => entry.isFile() && /\.dshmig$/i.test(entry.name)).map((entry) => entry.name)
        if (packs.length > 0) {
          hint = `；该目录包含 .dshmig 单文件包：${packs.slice(0, 3).join('、')}${packs.length > 3 ? ' 等' : ''}——请直接填它的完整路径`
        }
      } catch {
        /* not a directory (or unreadable): the plain message stands */
      }
      throw new Error(`迁移包不存在或不完整（缺少 manifest.json）：${dir}${hint}`)
    }
    let manifest
    try {
      manifest = JSON.parse(text)
    } catch {
      throw new Error(`迁移包的 manifest.json 不是合法 JSON：${dir}`)
    }
    if (manifest.kind !== BUNDLE_KIND) throw new Error('这不是迁移包：manifest.kind 不匹配')
    if (Number(manifest.schema) > BUNDLE_SCHEMA) throw new Error(`迁移包结构版本 ${manifest.schema} 高于插件支持的 ${BUNDLE_SCHEMA}`)
    return manifest
  }

  async function preview(bundlePath) {
    if (!bundlePath) throw new Error('缺少迁移包路径')
    return withBundleDir(await resolveBundlePath(bundlePath), (dir) => previewInDir(dir))
  }

  async function previewInDir(dir) {
    const manifest = await readManifest(dir)
    let workspaces = []
    try {
      const doc = JSON.parse(await fsp.readFile(join(dir, 'workspaces.json'), 'utf8'))
      workspaces = (doc.workspaces ?? []).map((workspace) => ({
        id: workspace.id,
        path: bundledWorkspacePath(workspace),
        title: workspace.title,
        folder: typeof workspace.folder === 'string' ? workspace.folder : null,
        sessions: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        hasFiles: true,
        directories: bundleWorkspaceDirectories(workspace).map((directory) => ({ path: directory.path, folder: directory.folder, carried: directory.carried })),
      }))
    } catch {
      workspaces = []
    }
    const sizes = {}
    for (const workspace of workspaces) {
      let total = 0
      const plan = workspace.directories ?? []
      for (let index = 0; index < plan.length; index += 1) {
        const files = join(dir, 'files', bundleDirectoryFolder(workspace, plan[index].folder, index))
        if (await pathExists(files)) total += await dirSize(files)
      }
      sizes[workspace.id] = total
    }
    let plugins = []
    try {
      const doc = JSON.parse(await fsp.readFile(join(dir, 'plugins.json'), 'utf8'))
      plugins = Array.isArray(doc?.plugins) ? doc.plugins.map((entry) => ({ name: entry.name, spec: entry.spec, local: Boolean(entry.local) })) : []
    } catch {
      plugins = []
    }
    let notCarried = []
    try {
      const doc = JSON.parse(await fsp.readFile(join(dir, 'not-carried.json'), 'utf8'))
      notCarried = Array.isArray(doc?.directories) ? doc.directories : []
    } catch {
      notCarried = []
    }
    return {
      path: dir,
      createdAt: manifest.createdAt ?? null,
      formatVersion: manifest.formatVersion ?? null,
      source: manifest.source ?? {},
      excludes: manifest.excludes ?? [],
      sessions: Array.isArray(manifest.sessions) ? manifest.sessions.length : 0,
      workspaces: workspaces.map((workspace) => ({ ...workspace, bytes: sizes[workspace.id] ?? 0 })),
      notCarried,
      attachments: await pathExists(join(dir, 'attachments')),
      plugins,
      largeFiles: manifest.largeFiles ?? 0,
      bytes: manifest.bytes ?? null,
    }
  }

  // ── task runner ──────────────────────────────────────────────────────────

  function startTask(kind) {
    const task = {
      id: randomUUID(),
      kind,
      phase: 'running',
      message: '准备中…',
      done: 0,
      total: 0,
      startedAt: Date.now(),
      finishedAt: null,
      result: null,
      error: null,
    }
    tasks.set(task.id, task)
    while (tasks.size > MAX_TASKS) {
      const oldest = tasks.keys().next().value
      if (oldest === undefined) break
      tasks.delete(oldest)
    }
    return task
  }

  function fail(task, error) {
    task.phase = 'failed'
    task.error = error instanceof Error ? error.message : String(error)
    task.message = task.error
    task.finishedAt = Date.now()
  }

  function succeed(task, result) {
    task.phase = 'done'
    task.result = result
    task.message = '完成'
    task.finishedAt = Date.now()
  }

  function taskView(id) {
    const task = tasks.get(String(id))
    if (!task) return { error: '任务不存在或已过期' }
    return task
  }

  // ── fork patch P2: bundle sealing (export receipt + sha256 sidecar) ─────

  /** Root-level governance metadata that must not be part of the payload hash. */
  function isSealExcluded(relative) {
    if (relative.includes('/')) return false
    return (
      relative === 'dir.sha256' ||
      relative === '.partial' ||
      (relative.startsWith('ACK-') && relative.endsWith('.json')) ||
      relative.startsWith('RETIRED')
    )
  }

  function sha256File(path) {
    return new Promise((resolveHash, reject) => {
      const hash = createHash('sha256')
      const stream = createReadStream(path)
      stream.on('error', reject)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('end', () => resolveHash(hash.digest('hex')))
    })
  }

  /**
   * Fork audit fix (SEC-08): verify a bundle's `dir.sha256` payload hashes so
   * the import side can refuse a bundle that changed after it was sealed.
   * Same sha256sum semantics as sealBundle.
   */
  async function verifySidecar(dir) {
    let text
    try {
      text = await fsp.readFile(join(dir, 'dir.sha256'), 'utf8')
    } catch {
      return { checked: false, match: false, differences: ['缺少 dir.sha256 边车文件'] }
    }
    const differences = []
    let checked = 0
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      const match = /^([0-9a-f]{64})  (.+)$/.exec(line)
      if (!match) {
        differences.push(`边车行格式非法：${line.slice(0, 80)}`)
        continue
      }
      const [, expected, relative] = match
      let target
      try {
        target = safeJoinUnder(dir, relative)
      } catch {
        differences.push(`边车路径越界：${relative}`)
        continue
      }
      checked += 1
      if (!(await pathExists(target))) {
        differences.push(`包内缺少文件：${relative}`)
        continue
      }
      const actual = await sha256File(target)
      if (actual !== expected) differences.push(`内容不匹配：${relative}`)
    }
    return { checked, match: differences.length === 0, differences: differences.slice(0, 20) }
  }

  /**
   * Fork patch P2: seal a finished bundle. The export receipt is written
   * first (so the sidecar covers it), then every payload file is hashed into
   * `dir.sha256` in sha256sum format — `<hex>  <rel/path>`, LF line endings,
   * ordinal path order — stable across platforms, so any sha256sum tool
   * can verify the bundle before importing.
   * A seal failure never fails the export: a re-export seals it again.
   */
  async function sealBundle(dir, stats) {
    let version = null
    try {
      const pkg = JSON.parse(
        await fsp.readFile(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8'),
      )
      version = pkg.version ?? null
    } catch {
      /* an unknown plugin version does not fail the seal */
    }
    const receiptName = `RECEIPT-${safeName(hostname())}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    const receipt = {
      kind: 'dsh-migrate-export-receipt',
      schema: 1,
      createdAt: new Date().toISOString(),
      host: hostname(),
      bundle: basename(dir),
      mode: stats.mode,
      stats: {
        sessions: stats.sessions,
        sessionsReused: stats.sessionsReused,
        workspaces: stats.workspaces,
        bytes: stats.bytes,
        filesCopied: stats.filesCopied,
        filesUnchanged: stats.filesUnchanged,
        filesRemoved: stats.filesRemoved,
        bytesCopied: stats.bytesCopied,
      },
      plugin: { name: 'dsh-workspace-migrate', version },
    }
    await retryFs(() => fsp.writeFile(join(dir, receiptName), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8'), receiptName)

    const files = []
    const stack = ['']
    while (stack.length > 0) {
      const relative = stack.pop()
      const absolute = relative ? join(dir, relative) : dir
      let entries
      try {
        entries = await fsp.readdir(absolute, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const child = relative ? `${relative}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          stack.push(child)
          continue
        }
        if (!entry.isFile() || isSealExcluded(child)) continue
        files.push(child)
      }
    }
    files.sort()
    const lines = []
    for (const relative of files) {
      lines.push(`${await sha256File(join(dir, relative))}  ${relative}`)
    }
    const sidecar = lines.length > 0 ? `${lines.join('\n')}\n` : ''
    await retryFs(() => fsp.writeFile(join(dir, 'dir.sha256'), sidecar, 'utf8'), 'dir.sha256')
    return {
      receipt: receiptName,
      sidecar: 'dir.sha256',
      files: files.length,
      sidecarSha256: createHash('sha256').update(sidecar, 'utf8').digest('hex'),
    }
  }

  // ── export ───────────────────────────────────────────────────────────────

  /**
   * Wrap the export body so local scratch artefacts (TEMP staging tree and the
   * locally compressed zip) are dropped even when the export fails halfway.
   * The success path already cleans up after itself; an aborted packed export
   * used to leave a full copy of the bundle in %TEMP% (disk litter that also
   * looks like a usable bundle to a confused operator).
   */
  async function runExport(task, options) {
    if (typeof options?.bundlePath === 'string' && options.bundlePath) {
      options.bundlePath = await resolveBundlePath(options.bundlePath)
    }
    const scratch = { staging: null, zipLocal: null, unverifiedZip: null, large: null }
    try {
      return await runExportCore(task, options, scratch)
    } finally {
      if (scratch.staging) await dropStaging(scratch.staging)
      if (scratch.large) await dropStaging(scratch.large)
      for (const path of [scratch.zipLocal, scratch.unverifiedZip]) {
        if (!path) continue
        try {
          await retryFs(() => fsp.rm(path, { force: true }), 'scratch')
        } catch {
          /* TEMP cleanup is best effort; never mask the original error */
        }
      }
    }
  }

  async function runExportCore(task, options, scratch) {
    const home = dshHome()
    // Fork patch P3: explicit outDir wins, then config.defaultOutDir, then ~/.dsh/migrations.
    const outRoot =
      options.outDir && String(options.outDir).trim()
        ? resolve(String(options.outDir))
        : (defaultOutDir ?? join(home, 'migrations'))
    const updating = options.mode === 'update' && options.bundlePath && String(options.bundlePath).trim().length > 0
    // P5 transport envelope: pack=true (default) delivers ONE .zip on outDir
    // and works in a local staging dir; pack=false keeps the folder bundle.
    // An update keeps the target's current form (zip→zip, folder→folder).
    const pack = options.pack !== false
    const dryRun = options.dryRun === true
    let dir
    let staging = null
    let finalZip = null
    let previousState = null
    let bundleWorkspaceIds = null
    let bundleOptions = null
    if (updating) {
      const target = resolve(String(options.bundlePath))
      // Friendly failure before any read/write: a moved or mistyped path used
      // to surface a raw ENOENT for both zip and folder targets.
      if (!(await pathExists(target))) throw new Error(`迁移包不存在：${target}`)
      const zipTarget = isZipPath(target)
      finalZip = zipTarget ? target : null
      if (zipTarget && dryRun) {
        // Dry runs write nothing anywhere: read bundle metadata straight out
        // of the zip instead of extracting to staging. Reuse counts for zip
        // envelopes are computed at execution time.
        dir = newStaging('stage') // planned name only; never created
        const manifestText = await zipReadEntry(target, 'manifest.json')
        if (!manifestText) throw new Error('这个迁移包没有 manifest.json')
        const manifest = JSON.parse(manifestText.toString('utf8'))
        if (manifest.kind !== BUNDLE_KIND) throw new Error('这不是迁移包：manifest.kind 不匹配')
        if (Number(manifest.schema) > BUNDLE_SCHEMA) {
          throw new Error(`迁移包结构版本 ${manifest.schema} 高于插件支持的 ${BUNDLE_SCHEMA}`)
        }
        bundleOptions = manifest.options ?? null
        const stateText = await zipReadEntry(target, 'state.json')
        if (!stateText) throw new Error('这个迁移包没有增量状态（可能是旧版本导出的），请先做一次完整导出')
        previousState = JSON.parse(stateText.toString('utf8'))
        const workspacesText = await zipReadEntry(target, 'workspaces.json')
        if (workspacesText) {
          bundleWorkspaceIds = (JSON.parse(workspacesText.toString('utf8')).workspaces ?? []).map((workspace) => String(workspace.id))
        }
      } else {
        if (zipTarget) {
          // P5: update a zip envelope via local staging, then repack at the end.
          staging = newStaging('stage')
          scratch.staging = staging
          await fsp.mkdir(staging, { recursive: true })
          await zipExtract(target, staging)
          dir = staging
        } else {
          dir = target
        }
        bundleOptions = (await readManifest(dir)).options ?? null
        try {
          previousState = JSON.parse(await fsp.readFile(join(dir, 'state.json'), 'utf8'))
        } catch {
          throw new Error('这个迁移包没有增量状态（可能是旧版本导出的），请先做一次完整导出')
        }
        try {
          const doc = JSON.parse(await fsp.readFile(join(dir, 'workspaces.json'), 'utf8'))
          bundleWorkspaceIds = (doc.workspaces ?? []).map((workspace) => String(workspace.id))
        } catch {
          bundleWorkspaceIds = null
        }
      }
    } else if (pack) {
      staging = newStaging('stage')
      if (!dryRun) scratch.staging = staging
      dir = staging
      finalZip = join(outRoot, `dsh-migration-${stamp()}.zip`)
    } else {
      dir = join(outRoot, `dsh-migration-${stamp()}`)
    }

    // 0.9.1 fix: an update that omits the packaging flags inherits the bundle's
    // own scope (the same rule includePlugins already follows). Coercing an
    // omitted flag to false used to silently strip files/ and attachments/
    // that were already inside the bundle, so a later restore lost them.
    if (updating) {
      if (options.includeFiles === undefined) options.includeFiles = bundleOptions?.includeFiles === true
      if (options.includeAttachments === undefined) options.includeAttachments = bundleOptions?.includeAttachments === true
      if (options.attachmentsMode === undefined && (bundleOptions?.attachmentsMode === 'all' || bundleOptions?.attachmentsMode === 'referenced')) {
        options.attachmentsMode = bundleOptions.attachmentsMode
      }
    }
    options.includeFiles = options.includeFiles === true
    options.includeAttachments = options.includeAttachments === true
    if (options.attachmentsMode !== 'all' && options.attachmentsMode !== 'referenced') options.attachmentsMode = 'referenced'
    // 0.9.9 · upstream 0.10.13: an update inherits the bundle's oversized
    // policy when the caller omits it (same rule as includeFiles above).
    if (updating && options.oversizedOutside === undefined && typeof bundleOptions?.oversizedOutside === 'boolean') {
      options.oversizedOutside = bundleOptions.oversizedOutside
    }
    options.oversizedOutside = options.oversizedOutside === true
    // Per-export staging ceiling: explicit config wins; otherwise the FAT32
    // opt-out restores the old 4 GiB-1 ceiling; the default packs everything.
    const ceiling = explicitMaxFileBytes != null ? explicitMaxFileBytes : options.oversizedOutside ? FAT32_MAX_FILE_BYTES : null

    // Fork patch P1: a dry run must not touch the filesystem or the live
    // library — skip the flush, the mkdir, and every write below.
    if (!dryRun) {
      task.message = '刷新会话日志…'
      await ctx.sessionPersistence.flush()
    }

    const snapshots = await ctx.sessionPersistence.list()
    const snapshotById = new Map(snapshots.map((snapshot) => [String(snapshot.header.id), snapshot]))
    const allWorkspaces = ctx.workspaceRegistry.list()
    // An update keeps the bundle's own workspace set: re-selecting everything
    // would silently pull unrelated projects into a bundle meant for a subset.
    const selected =
      Array.isArray(options.workspaceIds) && options.workspaceIds.length > 0
        ? allWorkspaces.filter((workspace) => options.workspaceIds.includes(String(workspace.id)))
        : updating && bundleWorkspaceIds
          ? allWorkspaces.filter((workspace) => bundleWorkspaceIds.includes(String(workspace.id)))
          : allWorkspaces

    const sessionIds = new Set()
    for (const workspace of selected) for (const id of workspace.sessionIds) sessionIds.add(String(id))

    let grew = true
    while (grew) {
      grew = false
      for (const snapshot of snapshots) {
        const parent = snapshot.header.parentSession
        const id = String(snapshot.header.id)
        if (parent && sessionIds.has(String(parent)) && !sessionIds.has(id)) {
          sessionIds.add(id)
          grew = true
        }
      }
    }

    const ordered = [...sessionIds]
      .filter((id) => snapshotById.has(id))
      .sort((a, b) => {
        const left = snapshotById.get(a).header
        const right = snapshotById.get(b).header
        const leftChild = left.parentSession ? 1 : 0
        const rightChild = right.parentSession ? 1 : 0
        return leftChild - rightChild || (left.createdAt ?? 0) - (right.createdAt ?? 0)
      })

    // Fork audit fix (AUD-02): never drop sessions silently. Every snapshot
    // outside the export scope is reported with a reason.
    const orderedSet = new Set(ordered)
    const sessionsUnexported = snapshots
      .map((snapshot) => String(snapshot.header.id))
      .filter((id) => !orderedSet.has(id))
      .map((id) => {
        const parent = snapshotById.get(id)?.header?.parentSession
        return {
          id,
          reason: parent ? '父会话不在导出范围' : '未挂载到所选工作区且无父会话链',
        }
      })

    // Fork patch P1: dry-run stops here with a full plan; nothing below runs.
    if (dryRun) {
      let wouldReuse = 0
      if (previousState) {
        for (const id of ordered) {
          const previous = previousState.sessions?.[id]
          const snapshot = snapshotById.get(id)
          const sourceBytes = typeof snapshot?.sizeBytes === 'number' ? snapshot.sizeBytes : null
          const sourceEvents = typeof snapshot?.eventCount === 'number' ? snapshot.eventCount : null
          if (
            previous &&
            previous.meta &&
            previous.meta.file &&
            sourceBytes !== null &&
            previous.sourceBytes === sourceBytes &&
            previous.sourceEvents === sourceEvents &&
            (await safePathExists(join(dir, 'sessions'), previous.meta.file))
          ) {
            wouldReuse += 1
          }
        }
      }
      const planWarnings = []
      for (const workspace of selected) {
        if (!workspaceDirectory(workspace)) planWarnings.push(unresolvedWorkspaceWarning(workspace))
      }
      if (sessionsUnexported.length > 0) {
        planWarnings.push(`${sessionsUnexported.length} 个会话不在导出范围（详见 sessionsUnexported），确认后仍可继续`)
      }
      if (finalZip && updating) {
        planWarnings.push('zip 增量的复用文件数在执行时计算（dry-run 不解压）')
      }
      return {
        dryRun: true,
        path: finalZip ?? dir,
        packed: Boolean(finalZip),
        outRoot,
        mode: updating ? 'update' : 'full',
        sessions: ordered.length,
        sessionsWouldReuse: wouldReuse,
        sessionsUnexported,
        workspaces: selected.length,
        workspaceIds: selected.map((workspace) => String(workspace.id)),
        includeFiles: Boolean(options.includeFiles),
        includeAttachments: Boolean(options.includeAttachments),
        warnings: planWarnings,
      }
    }

    // Fork audit fix (SEC-09): mark the bundle incomplete until manifest.json
    // lands, so an interrupted export is visible instead of masquerading.
    // Fork audit hotfix: every write below may land on a sync drive when
    // pack=false, so each one goes through retryFs (a finished export must not
    // fail because the sync client held a just-touched directory/file).
    await retryFs(() => fsp.mkdir(dir, { recursive: true }), 'bundle-dir')
    await retryFs(() => fsp.writeFile(join(dir, '.partial'), `${new Date().toISOString()}\n`, 'utf8'), '.partial')

    await retryFs(() => fsp.mkdir(join(dir, 'sessions'), { recursive: true }), 'sessions-dir')
    task.total = ordered.length + (options.includeFiles ? selected.length : 0) + 2
    const manifestSessions = []
    const includedIds = new Set()
    const sessionState = {}
    // Attachment references of every exported session (0.9.0, upstream 0.7.0):
    // the bundle carries only the blobs the conversations actually reference,
    // not the whole attachment library.
    const exportAttachmentRefs = new Map()
    let bytes = 0
    let sessionsReused = 0
    let sessionsUpdated = 0
    let eventsAdded = 0

    const zstd = await loadZstd()
    const sessionsFailed = []
    for (const id of ordered) {
      const snapshot = snapshotById.get(id)
      const previous = previousState?.sessions?.[id]
      // Reuse only when the source log itself is unchanged: compare the
      // backend's own size/event count, never the packaged artifact size.
      const sourceBytes = typeof snapshot?.sizeBytes === 'number' ? snapshot.sizeBytes : null
      const sourceEvents = typeof snapshot?.eventCount === 'number' ? snapshot.eventCount : null
      if (
        previous &&
        previous.meta &&
        previous.meta.file &&
        sourceBytes !== null &&
        previous.sourceBytes === sourceBytes &&
        previous.sourceEvents === sourceEvents &&
        (await safePathExists(join(dir, 'sessions'), previous.meta.file))
      ) {
        includedIds.add(id)
        manifestSessions.push(previous.meta)
        sessionState[id] = previous
        sessionsReused += 1
        // The reused session still contributes its attachment references:
        // read the copy already inside the bundle (cheap, local) instead of
        // re-encoding the source log.
        try {
          const reused = await loadSessionDocument(dir, previous.meta)
          for (const event of reused.events ?? []) {
            if (event && event.data) collectAttachments(event.data, exportAttachmentRefs)
          }
        } catch {
          /* a session we cannot re-read here keeps its bundled attachments */
        }
        task.done += 1
        task.message = `复用未变化的会话 ${sessionsReused} 个`
        continue
      }
      // Fork audit fix (AUD-01): a corrupt session log must never abort the
      // whole export mid-write. Skip it, record the reason, keep going.
      try {
        const handle = await ctx.sessionPersistence.open(id, 'read')
        try {
          const { events } = await handle.read()
          for (const event of events ?? []) {
            if (event && event.data) collectAttachments(event.data, exportAttachmentRefs)
          }
          const document = {
            header: handle.header,
            inheritedEventCount: handle.inheritedEventCount,
            events,
          }
          const text = JSON.stringify(document)
          const packed = zstd ? zstd.zstdCompressSync(Buffer.from(text, 'utf8')) : null
          const file = packed ? `${safeName(id)}.json.zst` : `${safeName(id)}.json`
          await retryFs(() => fsp.writeFile(join(dir, 'sessions', file), packed ?? text), `sessions/${file}`)
          bytes += packed ? packed.length : Buffer.byteLength(text)
          includedIds.add(id)
          const meta = {
            id,
            file,
            compressed: Boolean(packed),
            createdAt: handle.header.createdAt ?? null,
            cwd: handle.header.cwd ?? null,
            parent: handle.header.parentSession ? String(handle.header.parentSession) : null,
            seeded: Boolean(handle.header.isSeeded),
            inherited: handle.inheritedEventCount ?? 0,
            events: Array.isArray(events) ? events.length : 0,
          }
          manifestSessions.push(meta)
          const previousEvents = typeof previous?.events === 'number' ? previous.events : null
          if (updating && previousEvents !== null && meta.events > previousEvents) {
            sessionsUpdated += 1
            eventsAdded += meta.events - previousEvents
          }
          sessionState[id] = {
            meta,
            sourceBytes,
            sourceEvents,
            bytes: packed ? packed.length : Buffer.byteLength(text),
            events: Array.isArray(events) ? events.length : 0,
          }
        } finally {
          await handle.close()
        }
      } catch (error) {
        sessionsFailed.push({ id, reason: error instanceof Error ? error.message : String(error) })
        task.done += 1
        task.message = `跳过读取失败的会话 ${sessionsFailed.length} 个…`
        continue
      }
      task.done += 1
      task.message = `已导出会话 ${task.done}/${ordered.length}`
    }

    const sets = await readRegistrySets(home)
    const workspaceDirs = new Map(selected.map((workspace) => [String(workspace.id), workspaceDirectory(workspace)]))
    // 0.9.7 · one folder per project directory inside the bundle (upstream
    // 0.10.13): the main directory keeps the historical safeName(id) folder so
    // every existing bundle and state.json key still lines up, extras get
    // "<id>--<index>". Folder names are deterministic, so an update of our own
    // bundle re-derives them; a foreign bundle's folders are remembered here
    // for the stale-tree cleanup below.
    const directoryPlans = new Map()
    for (const workspace of selected) {
      const id = String(workspace.id)
      const paths = workspaceDirectories(workspace)
      const plan = (paths.length > 0 ? paths : workspaceDirs.get(id) ? [workspaceDirs.get(id)] : []).map((path, index) => ({
        path,
        folder: index === 0 ? safeName(id) : `${safeName(id)}--${index}`,
      }))
      directoryPlans.set(id, plan)
    }
    const previousFolders = new Map()
    const previousCarried = new Map()
    if (updating) {
      try {
        const previousDoc = JSON.parse(await fsp.readFile(join(dir, 'workspaces.json'), 'utf8'))
        for (const item of previousDoc.workspaces ?? []) {
          if (!item || !item.id) continue
          const plan = bundleWorkspaceDirectories(item)
          plan.forEach((directory, index) => {
            const key = index === 0 ? String(item.id) : `${String(item.id)}::${index}`
            if (directory.folder) previousFolders.set(key, String(directory.folder))
            previousCarried.set(key, directory.carried !== false)
          })
        }
      } catch {
        /* a missing or older document just means deterministic folder names */
      }
    }
    // 0.10.0 · per-directory carrying (upstream 0.10.13): the main directory
    // always travels, extras default to carried; an explicit carryDirectories
    // selection wins, and an update without one inherits the bundle's own
    // flags so repeated syncs keep the operator's earlier choice.
    const carryPlan = new Map()
    const carryInput =
      options.carryDirectories && typeof options.carryDirectories === 'object' && !Array.isArray(options.carryDirectories)
        ? options.carryDirectories
        : null
    for (const workspace of selected) {
      const id = String(workspace.id)
      const plan = directoryPlans.get(id) ?? []
      const requested = carryInput && Array.isArray(carryInput[id]) ? carryInput[id].map(Number) : null
      const carried = new Set()
      for (let index = 0; index < plan.length; index += 1) {
        if (index === 0) {
          carried.add(0)
          continue
        }
        const key = `${id}::${index}`
        const keep = requested ? requested.includes(index) : updating && previousCarried.has(key) ? previousCarried.get(key) : true
        if (keep) carried.add(index)
      }
      carryPlan.set(id, carried)
    }
    const fileWarnings = []
    for (const workspace of selected) {
      if (!workspaceDirs.get(String(workspace.id))) fileWarnings.push(unresolvedWorkspaceWarning(workspace))
    }
    const workspaceDoc = {
      version: 2,
      order: selected.map((workspace) => String(workspace.id)),
      workspaces: selected.map((workspace) => {
        const id = String(workspace.id)
        const plan = directoryPlans.get(id) ?? []
        return {
          id,
          path: plan[0]?.path ?? workspaceDirs.get(id) ?? null,
          title: workspace.title,
          folder: safeName(id),
          directories: plan.map((directory, index) => ({
            path: directory.path,
            folder: directory.folder,
            carried: carryPlan.get(id)?.has(index) ?? true,
          })),
          createdAt: workspace.createdAt ?? null,
          sessionIds: [...workspace.sessionIds].map(String).filter((id) => includedIds.has(id)),
        }
      }),
      archived: sets.archived.filter((id) => includedIds.has(id)),
      pinned: sets.pinned.filter((id) => includedIds.has(id)),
    }
    await retryFs(() => fsp.writeFile(join(dir, 'workspaces.json'), JSON.stringify(workspaceDoc, null, 2)), 'workspaces.json')

    // Guard against packaging the bundle into itself: compare against the
    // FINAL destination (zip location or folder bundle), never the staging
    // dir, on real paths so junctions/case/trailing seps cannot slip past.
    const outDir = finalZip ? dirname(finalZip) : dir
    const filesState = {}
    // 0.9.0 · upstream 0.10.2: oversized files never enter the archive (a zip
    // entry tops out at 4 GiB and a huge blob breaks sync drives); they are
    // staged under <包名>.large/ with a manifest the importer restores.
    const largeEntries = []
    const largeStage = newStaging('large')
    scratch.large = largeStage
    let filesCopied = 0
    let filesUnchanged = 0
    let filesRemoved = 0
    let bytesCopied = 0
    // Project-local credential files withheld from the bundle (relative paths,
    // deduplicated across workspaces and retries). Reported once in warnings.
    const credentialSkips = new Set()
    const recordCredentialSkip = (relative) => credentialSkips.add(String(relative))
    // Cloud placeholder files withheld from the bundle: local metadata only,
    // content still in the cloud (see listOfflineFiles). Reported once too.
    const offlineSkips = new Set()
    const recordOfflineSkip = (relative) => offlineSkips.add(String(relative))
    const copyJobs = []
    const notCarriedJobs = []
    const notCarriedDirs = []
    for (const workspace of selected) {
      if (!options.includeFiles) break
      const plan = directoryPlans.get(String(workspace.id)) ?? []
      if (plan.length === 0) {
        // Unresolved directories were already reported in fileWarnings.
        task.done += 1
        continue
      }
      plan.forEach((directory, index) => copyJobs.push({ workspace, directory, index, isLast: index === plan.length - 1 }))
    }
    for (const { workspace, directory, index: directoryIndex, isLast } of copyJobs) {
      const source = directory.path
      const stateKey = directoryIndex === 0 ? String(workspace.id) : `${String(workspace.id)}::${directoryIndex}`
      if (!(await pathExists(source))) {
        fileWarnings.push(`跳过不存在的项目目录：${workspace.title}（${source}）`)
        if (isLast) task.done += 1
        continue
      }
      const carriedNow = carryPlan.get(String(workspace.id))?.has(directoryIndex) ?? true
      if (!carriedNow) {
        // 0.10.0: left unchecked by the operator — keep the directory record
        // (order and path mapping unchanged) but no files; an update drops a
        // tree an earlier export copied for this directory.
        if (updating) await retryFs(() => fsp.rm(join(dir, 'files', directory.folder), { recursive: true, force: true }), 'files-remove-not-carried')
        filesState[stateKey] = {}
        notCarriedJobs.push({ workspace, directory, source })
        if (isLast) task.done += 1
        continue
      }
      if (await isInside(outDir, source)) {
        fileWarnings.push(`导出目录位于项目「${workspace.title}」内部，已跳过它的文件复制，避免把导出包复制进自己`)
        if (isLast) task.done += 1
        continue
      }
      const dest = join(dir, 'files', directory.folder)
      const probe = await listOfflineFiles(source, excludes)
      for (const warning of probe.warnings) {
        fileWarnings.push(`项目「${workspace.title}」：${warning}`)
      }
      const offline = probe.files
      const current = await walkFiles(source, excludes, recordCredentialSkip, offline, recordOfflineSkip)
      const stageLarge = async (relative, info, reason) => {
        const from = join(source, relative)
        const to = join(largeStage, 'files', directory.folder, ...relative.split('/'))
        await retryFs(() => fsp.mkdir(dirname(to), { recursive: true }), 'large-mkdir')
        await retryFs(() => fsp.copyFile(from, to), 'large-copy')
        largeEntries.push({ workspaceId: String(workspace.id), title: workspace.title, folder: directory.folder, path: relative, size: info[0], reason })
      }
      if (updating) {
        const previousFiles = previousState.files?.[stateKey] ?? {}
        // A file an earlier export packed is a placeholder now: keep its
        // packaged copy. Skipping must never shrink a bundle — the operator
        // read "not packed", not "delete what you already have".
        const keptOffline = new Set()
        if (offline) {
          for (const relative of offline) {
            if (current.has(relative) || !previousFiles[relative]) continue
            let keptTarget
            try {
              keptTarget = safeJoinUnder(dest, relative)
            } catch {
              continue
            }
            if (await pathExists(keptTarget)) keptOffline.add(relative)
          }
        }
        for (const [relative, info] of current) {
          const before = previousFiles[relative]
          let target
          try {
            target = safeJoinUnder(dest, relative)
          } catch {
            continue
          }
          if (ceiling != null && info[0] > ceiling) {
            await stageLarge(relative, info, `单文件 ${info[0]} 字节超过上限 ${ceiling}`)
            await retryFs(() => fsp.rm(target, { force: true }), 'files-remove-oversize')
            continue
          }
          if (before && before[0] === info[0] && before[1] === info[1] && (await pathExists(target))) {
            // Fork audit fix (SEC-06): reuse only when the packaged copy still
            // matches its source bytes — never trust size/mtime alone.
            const sourceHash = await sha256File(join(source, relative))
            const targetHash = await sha256File(target)
            if (sourceHash === targetHash) {
              filesUnchanged += 1
              continue
            }
          }
          await retryFs(() => fsp.mkdir(dirname(target), { recursive: true }), 'files-mkdir')
          await retryFs(() => fsp.copyFile(join(source, relative), target), 'files-copy')
          filesCopied += 1
          bytesCopied += info[0]
        }
        for (const relative of Object.keys(previousFiles)) {
          if (current.has(relative)) continue
          if (keptOffline.has(relative)) {
            // The packaged copy survives a placeholder transition; record it
            // as unchanged instead of deleting it.
            filesUnchanged += 1
            continue
          }
          // Fork audit fix (SEC-01): deletion keys come from the bundle's
          // state.json — refuse anything that would escape the bundle.
          let target
          try {
            target = safeJoinUnder(dest, relative)
          } catch {
            fileWarnings.push(`增量清理跳过非法路径键：${relative}`)
            continue
          }
          await retryFs(() => fsp.rm(target, { force: true }), 'files-remove')
          filesRemoved += 1
        }
        // Keep the retained copies in this round's state so the next update
        // still tracks them instead of losing them from state.json.
        for (const relative of keptOffline) current.set(relative, previousFiles[relative])
      } else {
        // Per-file copy (upstream 0.10.2): the old whole-tree cp could not
        // intercept oversized files before they entered the archive. walkFiles
        // already withheld credentials and excluded directories.
        for (const [relative, info] of current) {
          let target
          try {
            target = safeJoinUnder(dest, relative)
          } catch {
            continue
          }
          if (ceiling != null && info[0] > ceiling) {
            await stageLarge(relative, info, `单文件 ${info[0]} 字节超过上限 ${ceiling}`)
            continue
          }
          await retryFs(() => fsp.mkdir(dirname(target), { recursive: true }), 'files-mkdir')
          await retryFs(() => fsp.copyFile(join(source, relative), target), 'files-copy')
          filesCopied += 1
          bytesCopied += info[0]
        }
      }
      filesState[stateKey] = Object.fromEntries(current)
      if (isLast) {
        task.done += 1
        task.message = updating
          ? `增量更新：${workspace.title}（变更 ${filesCopied}，未变 ${filesUnchanged}）`
          : `已复制项目文件：${workspace.title}`
      }
    }
    // 0.10.0 · not-carried.json: one lightweight manifest per skipped
    // directory (same exclude / credential / offline rules as packing) so the
    // importer can name the gap and the suggested sync path.
    for (const job of notCarriedJobs) {
      const probe = await listOfflineFiles(job.source, excludes)
      const listed = await walkFiles(job.source, excludes, null, probe.files, null)
      const files = [...listed].map(([path, info]) => ({ path, size: info[0] }))
      notCarriedDirs.push({
        workspaceId: String(job.workspace.id),
        title: job.workspace.title,
        folder: job.directory.folder,
        sourcePath: job.source,
        files,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
      })
    }
    // Credential files are withheld silently nowhere: the operator must know a
    // project path contained one (they may need to move it by hand instead of
    // assuming the bundle is complete).
    if (credentialSkips.size > 0) {
      const sample = [...credentialSkips].slice(0, 3).join('、')
      fileWarnings.push(
        `${credentialSkips.size} 个凭据类文件已跳过（不随迁移包外泄）：${sample}${credentialSkips.size > 3 ? ' 等' : ''}。如确需在新机器使用，请手工迁移并自行保管。`,
      )
    }
    if (offlineSkips.size > 0) {
      const sample = [...offlineSkips].slice(0, 3).join('、')
      const keepNote = updating ? '；增量更新时包内已有的副本保留不删' : ''
      fileWarnings.push(
        `${offlineSkips.size} 个云占位文件已跳过（本地只有元数据、内容在云端，不随迁移包）：${sample}${offlineSkips.size > 3 ? ' 等' : ''}${keepNote}。如需一并打包，先在同步盘客户端把这些文件下载到本地再导出。`,
      )
    }
    if (updating) {
      for (const oldKey of Object.keys(previousState.files ?? {})) {
        const separatorIndex = oldKey.indexOf('::')
        const oldId = separatorIndex === -1 ? oldKey : oldKey.slice(0, separatorIndex)
        const oldIndex = separatorIndex === -1 ? 0 : Number(oldKey.slice(separatorIndex + 2))
        const oldFolderFromKey = Number.isInteger(oldIndex) && oldIndex > 0 ? `${safeName(oldId)}--${oldIndex}` : safeName(oldId)
        const oldFolder = previousFolders.get(oldKey) ?? oldFolderFromKey
        if (filesState[oldKey]) {
          // A foreign bundle may carry a different folder for the same key;
          // this run's deterministic folder now owns the content — drop the
          // old tree so an update of that bundle does not keep both copies.
          if (previousFolders.has(oldKey) && normalKey(previousFolders.get(oldKey)) !== normalKey(oldFolderFromKey)) {
            await retryFs(() => fsp.rm(join(dir, 'files', previousFolders.get(oldKey)), { recursive: true, force: true }), 'files-remove-foreign')
          }
          continue
        }
        // Fork audit fix (SEC-01): ids come from state.json — validate before rm.
        if (!isSafePathSegment(oldId)) {
          fileWarnings.push(`增量清理跳过非法项目 id：${oldId}`)
          continue
        }
        await retryFs(() => fsp.rm(join(dir, 'files', oldFolder), { recursive: true, force: true }), 'files-remove-tree')
      }
    }

    // Oversized files: record them in the bundle so the importer knows what to
    // restore from <包名>.large/ (which lands beside the bundle at the end).
    if (largeEntries.length > 0) {
      await retryFs(
        () =>
          fsp.writeFile(
            join(dir, 'large-files.json'),
            JSON.stringify({ version: 1, maxFileBytes: ceiling, entries: largeEntries }, null, 2),
          ),
        'large-files.json',
      )
      fileWarnings.push(
        `${largeEntries.length} 个超大文件未进包，已放在 <包名>.large/（${largeEntries.slice(0, 3).map((entry) => entry.path).join('、')}${largeEntries.length > 3 ? ' 等' : ''}）；导入时把 .large/ 目录与迁移包放在一起即可自动还原。`,
      )
    } else if (updating && (await pathExists(join(dir, 'large-files.json')))) {
      // 0.9.9 · upstream 0.10.13: this update packed no oversized files — a
      // stale manifest would send the importer looking for a .large/ payload
      // the bundle no longer pairs with. Remove it (the sibling .large/ dir,
      // if any, is ignored without a manifest and self-heals on the next
      // staged export).
      await retryFs(() => fsp.rm(join(dir, 'large-files.json'), { force: true }), 'large-files-remove')
    }
    if (notCarriedDirs.length > 0) {
      await retryFs(
        () => fsp.writeFile(join(dir, 'not-carried.json'), JSON.stringify({ version: 1, directories: notCarriedDirs }, null, 2)),
        'not-carried.json',
      )
    } else if (await pathExists(join(dir, 'not-carried.json'))) {
      // Everything travels again — a stale manifest would report a gap the
      // bundle no longer has (same rule as the large-files cleanup above).
      await retryFs(() => fsp.rm(join(dir, 'not-carried.json'), { force: true }), 'not-carried-remove')
    }

    let attachmentsBytes = 0
    const attachmentsRoot = join(home, 'attachments')
    if (options.includeAttachments && (await pathExists(attachmentsRoot))) {
      const mode = options.attachmentsMode === 'all' ? 'all' : 'referenced'
      if (mode === 'all') {
        await retryFs(() => fsp.cp(attachmentsRoot, join(dir, 'attachments'), { recursive: true, force: true }), 'attachments-cp')
      } else {
        // 0.9.0 · upstream 0.7.0: only the attachments the exported sessions
        // reference (their 154 MB library became 1.2 MB referenced). A bundle
        // without references to scan keeps the whole library — never silently
        // ship a bundle missing blobs a conversation points at.
        const attachmentsService = ctx.get('attachments')
        const resolveHostPath = (ref) => {
          try {
            if (typeof ref.mediaType === 'string' && typeof attachmentsService?.imageHostPath === 'function') {
              return attachmentsService.imageHostPath(ref)
            }
            if (typeof attachmentsService?.fileHostPath === 'function') return attachmentsService.fileHostPath(ref)
          } catch {
            /* fall through to the full-copy fallback below */
          }
          return undefined
        }
        const staged = new Set()
        let resolveFailed = 0
        for (const [id, ref] of exportAttachmentRefs) {
          const hostPath = resolveHostPath(ref)
          if (!hostPath) {
            resolveFailed += 1
            continue
          }
          const relative = String(hostPath).slice(attachmentsRoot.length).replace(/^[\\/]+/, '')
          if (!relative || relative.startsWith('..')) {
            resolveFailed += 1
            continue
          }
          const target = safeJoinUnder(join(dir, 'attachments'), relative)
          await retryFs(() => fsp.mkdir(dirname(target), { recursive: true }), 'attachments-mkdir')
          await retryFs(() => fsp.copyFile(hostPath, target), 'attachments-copy')
          staged.add(normalKey(target))
        }
        if (resolveFailed > 0 && exportAttachmentRefs.size > 0 && staged.size === 0) {
          // Nothing resolved: the service is missing or misbehaving — fall
          // back to the old whole-library copy rather than lose attachments.
          fileWarnings.push(`附件引用解析失败（${resolveFailed} 条），回退为整库打包附件`)
          await retryFs(() => fsp.cp(attachmentsRoot, join(dir, 'attachments'), { recursive: true, force: true }), 'attachments-cp')
        } else {
          if (resolveFailed > 0) {
            fileWarnings.push(`${resolveFailed} 个附件引用无法解析到本机文件，未打包（详见会话「导入前体检」）`)
          }
          // Incremental hygiene: a blob no session references any more must
          // not linger in an updated bundle.
          const stagedRoot = join(dir, 'attachments')
          const stale = []
          const stack = [stagedRoot]
          while (stack.length > 0) {
            const currentDir = stack.pop()
            let entries = []
            try {
              entries = await fsp.readdir(currentDir, { withFileTypes: true })
            } catch {
              continue
            }
            for (const entry of entries) {
              const full = join(currentDir, entry.name)
              if (entry.isDirectory()) stack.push(full)
              else if (entry.isFile() && !staged.has(normalKey(full))) stale.push(full)
            }
          }
          for (const path of stale) await retryFs(() => fsp.rm(path, { force: true }), 'attachments-prune')
        }
      }
      attachmentsBytes = await dirSize(join(dir, 'attachments'))
    }

    const filesBytes = await dirSize(join(dir, 'files'))
    // 0.9.0 · upstream 0.6.0: record the source profile's plugin list (text
    // only — installs stay human-operated). Updates keep the bundle's original
    // state: no manifest stays no manifest unless explicitly asked.
    let pluginManifest = null
    const hadPlugins = await pathExists(join(dir, 'plugins.json'))
    const wantPlugins = options.includePlugins === true || (updating && options.includePlugins !== false && hadPlugins)
    if (wantPlugins) {
      pluginManifest = await collectPluginManifest()
      if (pluginManifest) {
        await retryFs(() => fsp.writeFile(join(dir, 'plugins.json'), JSON.stringify(pluginManifest, null, 2)), 'plugins.json')
      } else {
        fileWarnings.push('未能读取本机 profile 的插件清单（profiles/*/package.json 缺失），未写入 plugins.json')
      }
    } else if (hadPlugins) {
      await retryFs(() => fsp.rm(join(dir, 'plugins.json'), { force: true }), 'plugins.json')
    }
    // Ship this plugin itself so the target machine can install it without a
    // separate copy; the bundle is useless there without the same plugin.
    // Fork audit fix (ARCH-01/04): copy an explicit install-file whitelist —
    // a path-substring filter once wiped the copy on npm-style installs, and
    // a filter-based copy leaked docs/ and stray files into every bundle.
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const pluginDest = join(dir, 'plugin', 'dsh-migrate')
      const installFiles = ['package.json', 'cordis.patch.yml', 'index.js', 'zipfs.js', 'client.js', 'icon.svg', 'LICENSE', 'README.md']
      await retryFs(() => fsp.mkdir(pluginDest, { recursive: true }), 'plugin-mkdir')
      for (const name of installFiles) {
        const sourceFile = join(here, name)
        if (await pathExists(sourceFile)) await retryFs(() => fsp.copyFile(sourceFile, join(pluginDest, name)), 'plugin-copy')
      }
      const localeSource = join(here, 'locale')
      if (await pathExists(localeSource)) {
        await retryFs(() => fsp.mkdir(join(pluginDest, 'locale'), { recursive: true }), 'plugin-mkdir')
        for (const entry of await fsp.readdir(localeSource, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith('.json')) {
            await retryFs(() => fsp.copyFile(join(localeSource, entry.name), join(pluginDest, 'locale', entry.name)), 'plugin-copy')
          }
        }
      }
      if (!(await pathExists(join(pluginDest, 'package.json')))) {
        fileWarnings.push('插件自携带副本不完整：缺少 package.json，目标机将无法从迁移包安装插件')
      }
    } catch (error) {
      fileWarnings.push(
        `插件自携带副本失败（目标机需另行安装 dsh-workspace-migrate）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const totalBytes = bytes + filesBytes + attachmentsBytes
    if (explicitMaxBundleBytes != null && totalBytes > explicitMaxBundleBytes) {
      fileWarnings.push(
        `迁移包内容合计 ${totalBytes} 字节超过建议上限 ${explicitMaxBundleBytes}：本插件的 zip 已支持 ZIP64，但部分旧解压工具可能打不开，建议缩小导出范围或分批导出`,
      )
    }
    const manifest = {
      schema: BUNDLE_SCHEMA,
      kind: BUNDLE_KIND,
      plugin: 'plugin/dsh-migrate',
      mode: updating ? 'update' : 'full',
      createdAt: new Date().toISOString(),
      source: {
        home,
        host: hostname(),
        platform: platform(),
        appVersion: process.env.DSH_CLIENT_VERSION ?? null,
        dshVersion: (await readLocalDshVersion()) || null,
      },
      formatVersion: pickFormatVersion(snapshots),
      options: {
        includeFiles: Boolean(options.includeFiles),
        includeAttachments: Boolean(options.includeAttachments),
        includePlugins: Boolean(pluginManifest),
        attachmentsMode: options.attachmentsMode === 'all' ? 'all' : 'referenced',
        oversizedOutside: Boolean(options.oversizedOutside),
      },
      largeFiles: largeEntries.length,
      excludes: [...excludes],
      bytes: totalBytes,
      sessions: manifestSessions,
      skippedSessions: sessionsFailed,
      workspaces: workspaceDoc.workspaces,
      archived: workspaceDoc.archived.length,
      pinned: workspaceDoc.pinned.length,
    }
    await retryFs(() => fsp.writeFile(join(dir, 'manifest.json.tmp'), JSON.stringify(manifest, null, 2)), 'manifest.json.tmp')
    await retryFs(
      () =>
        fsp.writeFile(
          join(dir, 'state.json.tmp'),
          JSON.stringify({ version: 1, createdAt: new Date().toISOString(), sessions: sessionState, files: filesState }),
        ),
      'state.json.tmp',
    )
    // Atomic-ish completion: state first, manifest last (its presence marks a
    // usable bundle), then lift the incomplete marker (SEC-09).
    await retryFs(() => fsp.rename(join(dir, 'state.json.tmp'), join(dir, 'state.json')), 'state.json')
    await retryFs(() => fsp.rename(join(dir, 'manifest.json.tmp'), join(dir, 'manifest.json')), 'manifest.json')
    // Marker cleanup must never fail a finished export: sync-drive clients
    // hold just-written files briefly (EBUSY on unlink is common), and the
    // marker is cosmetic — manifest.json is the real completion signal.
    try {
      await retryFs(() => fsp.rm(join(dir, '.partial'), { force: true }), '.partial')
    } catch (error) {
      fileWarnings.push(
        `导出已完成，但 .partial 标记清理被文件占用（同步盘/杀毒扫描常见，包内容完整）：${error instanceof Error ? error.message : String(error)}。可手动删除该文件，不影响导入。`,
      )
    }
    task.done += 1

    if (sessionsFailed.length > 0) {
      fileWarnings.push(
        `${sessionsFailed.length} 个会话读取失败已跳过（详见 sessionsSkipped）：${sessionsFailed.slice(0, 3).map((entry) => entry.id).join('、')}${sessionsFailed.length > 3 ? ' 等' : ''}`,
      )
    }
    if (sessionsUnexported.length > 0) {
      fileWarnings.push(
        `${sessionsUnexported.length} 个会话不在导出范围（详见 sessionsUnexported）：${sessionsUnexported.slice(0, 3).map((entry) => entry.id).join('、')}${sessionsUnexported.length > 3 ? ' 等' : ''}`,
      )
    }

    const result = {
      path: dir,
      mode: updating ? 'update' : 'full',
      sessions: manifestSessions.length,
      sessionsSkipped: sessionsFailed,
      sessionsUnexported,
      sessionsReused,
      sessionsUpdated,
      eventsAdded,
      workspaces: workspaceDoc.workspaces.length,
      bytes: totalBytes,
      sessionBytes: bytes,
      filesBytes,
      attachmentsBytes,
      filesCopied,
      filesUnchanged,
      filesRemoved,
      bytesCopied,
      largeFiles: { count: largeEntries.length, dir: null },
      notCarried: {
        directories: notCarriedDirs.length,
        files: notCarriedDirs.reduce((sum, entry) => sum + entry.files.length, 0),
        bytes: notCarriedDirs.reduce((sum, entry) => sum + entry.bytes, 0),
      },
      plugins: pluginManifest ? pluginManifest.plugins.length : 0,
      warnings: fileWarnings,
    }
    // Fork patch P2: seal every finished export (full or update) so
    // an external verifier and the importing machine can verify payload bytes.
    try {
      result.seal = { sealed: true, ...(await sealBundle(dir, result)) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result.seal = { sealed: false, error: message }
      fileWarnings.unshift(`⚠ 导出封存失败（dir.sha256/回执未写入，重新导出即可补封）：${message}`)
    }

    // P5 transport envelope: compress the sealed bundle into ONE zip on the
    // destination root (or refresh the existing one on update), drop the
    // local staging tree. The sync drive sees a single archive + one-line
    // hash sidecar instead of a tree of small files.
    if (finalZip) {
      task.message = '压缩迁移包…'
      // P5 placement: compress on LOCAL staging first, then place exactly one
      // finished file on the destination (often a sync drive). The drive never
      // sees the intermediate tree or a .tmp litter, and a same-directory
      // rename (which some sync clients re-upload) is avoided entirely.
      const zipLocal = `${dir}.zip`
      scratch.zipLocal = zipLocal
      const packedStats = await retryFs(() => zipDirectory(dir, zipLocal), 'zip')
      const zipSha = await sha256File(zipLocal)
      // The destination root may not exist yet (folder bundles created it
      // implicitly via mkdir recursive; packed ones never touch it until now).
      await retryFs(() => fsp.mkdir(dirname(finalZip), { recursive: true }), 'outRoot')
      await retryFs(() => fsp.copyFile(zipLocal, finalZip), 'zip-place')
      // Until its hash is verified, a zip on the destination is not a finished
      // bundle: if anything below fails, the wrapper deletes the unverified
      // archive instead of leaving it on the sync drive. Once the content hash
      // matches, keep the zip even if the transfer sidecar cannot be written
      // (a verified zip is still a valid bundle; only the sidecar is missing).
      scratch.unverifiedZip = finalZip
      const landedSha = await sha256File(finalZip)
      if (landedSha !== zipSha) {
        throw new Error(`压缩包落盘校验不符（${basename(finalZip)}），未写边车；请重试导出`)
      }
      scratch.unverifiedZip = null
      await retryFs(() => fsp.writeFile(`${finalZip}.sha256`, `${zipSha}  ${basename(finalZip)}\n`, 'utf8'), 'zip-sidecar')
      result.path = finalZip
      result.packed = true
      result.zip = {
        name: basename(finalZip),
        sha256: zipSha,
        sidecar: `${basename(finalZip)}.sha256`,
        files: packedStats.files,
        bytes: packedStats.bytes,
      }
      try {
        await retryFs(() => fsp.rm(zipLocal, { force: true }), 'zip-local')
        scratch.zipLocal = null
      } catch {
        /* TEMP is self-healing */
      }
      if (staging) {
        await dropStaging(staging)
        scratch.staging = null
      }
    } else {
      result.packed = false
    }
    // Land <包名>.large/ beside the finished bundle (zip or folder) so the
    // sync drive carries the oversize payload along with its archive.
    if (largeEntries.length > 0) {
      task.message = '放置超大文件目录…'
      const largeRoot = `${finalZip ? finalZip.replace(/\.zip$/i, '') : trimSep(dir)}.large`
      await retryFs(() => fsp.rm(largeRoot, { recursive: true, force: true }), 'large-root')
      await retryFs(() => fsp.mkdir(dirname(largeRoot), { recursive: true }), 'large-root-mkdir')
      await retryFs(() => fsp.cp(largeStage, largeRoot, { recursive: true, force: true }), 'large-place')
      result.largeFiles = { count: largeEntries.length, dir: largeRoot }
    }
    try {
      await dropStaging(largeStage)
      scratch.large = null
    } catch {
      /* TEMP is self-healing */
    }
    return result
  }

  function pickFormatVersion(snapshots) {
    for (const snapshot of snapshots) {
      const version = snapshot.header?.version
      if (typeof version === 'number') return version
    }
    return null
  }

  // ── import ───────────────────────────────────────────────────────────────

  async function loadSessionDocument(dir, meta) {
    const candidates = []
    if (meta.file) {
      // Fork audit fix (SEC-05): the manifest is bundle-supplied — its file
      // name must stay inside sessions/ and never steer a path elsewhere.
      const name = String(meta.file)
      if (!isSafePathSegment(name)) throw new Error(`迁移包会话文件名非法：${name}`)
      candidates.push(name)
    }
    candidates.push(`${safeName(meta.id)}.json.zst`, `${safeName(meta.id)}.json`)
    for (const name of candidates) {
      const full = safeJoinUnder(join(dir, 'sessions'), name)
      let buffer
      try {
        buffer = await fsp.readFile(full)
      } catch (error) {
        if (error && error.code === 'ENOENT') continue
        throw error
      }
      if (name.endsWith('.zst')) {
        const zstd = await loadZstd()
        if (!zstd) throw new Error('本机运行时不支持 zstd，无法解压会话文件')
        const document = JSON.parse(zstd.zstdDecompressSync(buffer).toString('utf8'))
        normalizeSessionDocument(document)
        return document
      }
      const document = JSON.parse(buffer.toString('utf8'))
      normalizeSessionDocument(document)
      return document
    }
    throw new Error(`迁移包缺少会话文件：${meta.id}`)
  }

  async function removeSessionDirs(root, id) {
    // Fork audit fix (SEC-03): the id is bundle-supplied. A value like '..'
    // must never resolve a delete target outside the project directory.
    const safeId = String(id)
    if (!isSafePathSegment(safeId)) return 0
    let removed = 0
    let projects
    try {
      projects = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return removed
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const projectRoot = resolve(join(root, project.name))
      const target = resolve(join(projectRoot, safeId))
      if (target === projectRoot || !target.startsWith(projectRoot + sep)) continue
      if (await pathExists(target)) {
        await fsp.rm(target, { recursive: true, force: true })
        removed += 1
        try {
          const rest = await fsp.readdir(join(root, project.name))
          if (rest.length === 0) await fsp.rmdir(join(root, project.name))
        } catch {
          /* keep a non-empty project directory */
        }
      }
    }
    return removed
  }

  /** Undo variant of removeSessionDirs: move into trash instead of deleting. */
  async function moveSessionDirsToTrash(root, id, trashDir) {
    const safeId = String(id)
    if (!isSafePathSegment(safeId)) return 0
    let moved = 0
    let projects
    try {
      projects = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return moved
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const projectRoot = resolve(join(root, project.name))
      const target = resolve(join(projectRoot, safeId))
      if (target === projectRoot || !target.startsWith(projectRoot + sep)) continue
      if (!(await pathExists(target))) continue
      const destination = join(trashDir, 'sessions', project.name, safeId)
      await fsp.mkdir(dirname(destination), { recursive: true })
      await fsp.rename(target, destination)
      moved += 1
      try {
        const rest = await fsp.readdir(join(root, project.name))
        if (rest.length === 0) await fsp.rmdir(join(root, project.name))
      } catch {
        /* keep a non-empty project directory */
      }
    }
    return moved
  }

  // ── copy containment (0.9.0 · upstream 0.10.9 #14) ──────────────────────
  // `cp -r` between two directories whose real paths contain one another
  // copies the destination into itself until the filesystem gives up. Compare
  // realpath boundaries (junctions, case and trailing separators must not
  // slip past) before any recursive copy.
  async function realPathSafe(path) {
    try {
      return await fsp.realpath(path)
    } catch {
      return resolve(String(path))
    }
  }

  async function pathsIntersect(a, b) {
    const left = normalKey(await realPathSafe(a))
    const right = normalKey(await realPathSafe(b))
    return (
      left === right ||
      left.startsWith(right + '\\') ||
      left.startsWith(right + '/') ||
      right.startsWith(left + '\\') ||
      right.startsWith(left + '/')
    )
  }

  /** One-directional containment on real paths: is `candidate` inside `root`? */
  async function isInside(candidate, root) {
    const child = normalKey(await realPathSafe(candidate))
    const parent = normalKey(await realPathSafe(root))
    return child === parent || child.startsWith(parent + '\\') || child.startsWith(parent + '/')
  }

  // ── persistent undo record (0.9.0 · upstream 0.7.0) ─────────────────────
  // "Undo this import" used to die with the process. The plugin now persists
  // what the last import created (ids + event counts) so the undo survives a
  // restart — and can refuse sessions that were continued since (their event
  // count grew), which an undo must never delete.
  function lastImportPath() {
    return join(dshHome(), 'migrations', 'last-import.json')
  }

  async function readLastImportRecord() {
    try {
      const record = JSON.parse(await fsp.readFile(lastImportPath(), 'utf8'))
      return record && record.kind === 'dsh-migrate-last-import' && record.rolledBackAt == null ? record : null
    } catch {
      return null
    }
  }

  async function writeLastImportRecord(sourcePath, report, sessionEventCounts) {
    const target = lastImportPath()
    await fsp.mkdir(dirname(target), { recursive: true })
    const record = {
      kind: 'dsh-migrate-last-import',
      schema: 1,
      createdAt: new Date().toISOString(),
      bundle: sourcePath,
      workspaces: report.workspaces.filter((entry) => createdWorkspaces.has(entry.id)).map((entry) => entry.id),
      sessions: [...report.importedSessions],
      sessionEvents: Object.fromEntries(sessionEventCounts),
    }
    await retryFs(() => fsp.writeFile(`${target}.tmp`, JSON.stringify(record, null, 2), 'utf8'), 'last-import.tmp')
    await retryFs(() => fsp.rename(`${target}.tmp`, target), 'last-import')
    return record
  }

  async function lastImportView() {
    const record = await readLastImportRecord()
    return record
      ? {
          hasRecord: true,
          createdAt: record.createdAt,
          bundle: record.bundle ?? null,
          sessions: (record.sessions ?? []).length,
          workspaces: (record.workspaces ?? []).length,
        }
      : { hasRecord: false }
  }

  // ── plugin manifest & setup session (0.9.0 · upstream 0.6.0) ────────────
  // The bundle can carry the installed-plugin list of the source profile.
  // Importing turns it into ONE setup conversation whose messages contain the
  // install commands as text — the plugin never executes an install (red
  // line 1: imports stay human-operated).
  async function collectPluginManifest() {
    const profilesRoot = join(dshHome(), 'profiles')
    let profileName = (process.env.DSH_PROFILE ?? '').trim()
    if (!profileName) {
      try {
        const names = (await fsp.readdir(profilesRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        profileName = names.includes('desktop') ? 'desktop' : (names[0] ?? '')
      } catch {
        profileName = ''
      }
    }
    if (!profileName) return null
    try {
      const packageJson = JSON.parse(await fsp.readFile(join(profilesRoot, profileName, 'package.json'), 'utf8'))
      const dependencies = packageJson?.dependencies ?? {}
      const plugins = Object.entries(dependencies).map(([name, spec]) => {
        const text = String(spec ?? '')
        const local = /^(link:|file:)/.test(text)
        return { name, spec: text, local, source: local ? 'local' : /^(https?:|github:)/.test(text) ? 'url' : 'npm' }
      })
      return { profile: profileName, plugins }
    } catch {
      return null
    }
  }

  async function createPluginSetupSession(dir) {
    const manifest = JSON.parse(await fsp.readFile(join(dir, 'plugins.json'), 'utf8'))
    const plugins = Array.isArray(manifest?.plugins) ? manifest.plugins : []
    if (plugins.length === 0) return { created: false, reason: '迁移包插件清单为空' }
    const profile = String(manifest.profile ?? 'desktop')
    const lines = plugins.map((plugin) => {
      if (plugin.local) return `- ${plugin.name}（本地插件 ${plugin.spec}，不随迁移包；请从原机拷贝后再装）`
      // npm specs are bare versions/ranges — the command needs name@spec to
      // resolve; URL/github specs install as-is.
      const target = plugin.source === 'npm' ? `${plugin.name}@${plugin.spec}` : plugin.spec
      return `- ${plugin.name}：dsh plugin --profile ${profile} add ${target}`
    })
    const text = [
      `以下插件来自迁移包记录的 profile「${profile}」，请确认后逐条执行安装（本清单不会自动执行任何安装命令）：`,
      '',
      ...lines,
    ].join('\n')
    const setupDir = join(dshHome(), 'plugin-setup')
    await fsp.mkdir(setupDir, { recursive: true })
    let entity =
      typeof ctx.workspaceRegistry.resolveByPath === 'function'
        ? await ctx.workspaceRegistry.resolveByPath(setupDir).catch(() => undefined)
        : undefined
    if (!entity) entity = await ctx.workspaceRegistry.create(setupDir, '插件安装')
    const now = Date.now()
    const id = `session-${randomUUID()}`
    const snapshots = await ctx.sessionPersistence.list().catch(() => [])
    const version = pickFormatVersion(snapshots)
    const events = [
      {
        type: 'system/message',
        seq: 0,
        time: now,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'system',
            source: { kind: 'system-prompt', placeholder: true },
            content: [{ type: 'text', text: '本会话由「备份与迁移」创建，记录迁移包里的插件清单与安装命令。命令只是文本，不会自动执行。' }],
          },
        },
      },
      {
        type: 'user/message',
        seq: 1,
        time: now,
        data: {
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
          role: 'user',
          id: randomUUID(),
        },
      },
      { type: 'session/title', seq: 2, time: now, data: { title: `插件安装清单（${plugins.length} 个）`, messageSeqs: [1], source: { kind: 'fallback' } } },
    ]
    const header = { id, createdAt: now, cwd: setupDir, ...(typeof version === 'number' ? { version } : {}) }
    const probeError = await validateCandidateLog(header, events, 0)
    if (probeError !== null && probeError !== undefined) {
      throw new Error(`安装会话未通过 DSH 日志校验：${probeError}`)
    }
    const handle = await ctx.sessionPersistence.create(header)
    try {
      await handle.append(events)
      await handle.flush()
    } finally {
      await handle.close()
    }
    try {
      await entity.attachSession(id)
    } catch {
      /* a session without a workspace still opens fine */
    }
    createdSessions.add(id)
    return { created: true, sessionId: id, workspace: String(entity.id), plugins: plugins.length }
  }

  async function rollback(payload) {
    // Trusted ids come from this process's creations, or — with `last: true` —
    // from the record this plugin wrote at the end of the last import. Nothing
    // else is ever deletable.
    const record = payload && payload.last === true ? await readLastImportRecord() : null
    if (payload && payload.last === true && !record) {
      return { workspaces: [], sessions: [], error: '没有可撤销的最近导入记录（可能已撤销或记录缺失）' }
    }
    const workspaceIds = record ? [...(record.workspaces ?? [])] : Array.isArray(payload.workspaceIds) ? payload.workspaceIds.map(String) : []
    const sessionIds = record ? [...(record.sessions ?? [])] : Array.isArray(payload.sessionIds) ? payload.sessionIds.map(String) : []
    const trustedWorkspaces = record ? new Set(record.workspaces ?? []) : createdWorkspaces
    const trustedSessions = record ? new Set(record.sessions ?? []) : createdSessions
    // Undo moves things into ~/.dsh/trash/undo-import-<ts>/ instead of hard
    // deleting them, with a MANIFEST for manual recovery.
    const trashDir = join(dshHome(), 'trash', `undo-import-${stamp()}`)
    const manifest = { kind: 'dsh-migrate-undo-import', schema: 1, createdAt: new Date().toISOString(), bundle: record?.bundle ?? null, workspaces: [], sessions: [] }
    let trashMade = false
    const result = { workspaces: [], sessions: [], trash: trashDir }
    // Pre-scan: a session that was continued after the import owns new content
    // the undo must never take away. While any such session exists, workspace
    // registrations stay untouched too — removing the grouping under a kept
    // conversation would only strand it.
    const protectedSessions = new Set()
    if (record) {
      for (const id of sessionIds) {
        const expected = record.sessionEvents?.[id]
        if (typeof expected !== 'number') continue
        try {
          const stored = await readStoredSession(id)
          if (stored.events.length > expected) protectedSessions.add(id)
        } catch {
          /* unreadable here; the move below still refuses unsafe paths */
        }
      }
    }
    for (const id of workspaceIds) {
      if (!trustedWorkspaces.has(id)) {
        result.workspaces.push({ id, refused: '不是本次运行创建的项目，已拒绝删除' })
        continue
      }
      if (protectedSessions.size > 0) {
        result.workspaces.push({ id, refused: '有会话在导入后被继续使用，撤销已跳过项目登记删除（保留归属）' })
        continue
      }
      try {
        const entity = typeof ctx.workspaceRegistry.get === 'function' ? ctx.workspaceRegistry.get(id) : undefined
        if (entity) {
          manifest.workspaces.push({
            id,
            path: workspaceDirectory(entity),
            title: entity.title,
            sessionIds: [...entity.sessionIds].map(String),
          })
          trashMade = true
        }
        result.workspaces.push({ id, removed: await ctx.workspaceRegistry.delete(id) })
      } catch (error) {
        result.workspaces.push({ id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const root = join(dshHome(), 'sessions')
    for (const id of sessionIds) {
      if (!trustedSessions.has(id)) {
        result.sessions.push({ id, refused: '不是本次运行导入的会话，已拒绝删除' })
        continue
      }
      if (protectedSessions.has(id)) {
        result.sessions.push({ id, refused: '导入后已被继续使用（事件数已增长），已拒绝撤销' })
        continue
      }
      try {
        const moved = await moveSessionDirsToTrash(root, id, trashDir)
        if (moved > 0) {
          trashMade = true
          manifest.sessions.push({ id, moved })
        }
        result.sessions.push({ id, removed: moved })
      } catch (error) {
        result.sessions.push({ id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (trashMade) {
      try {
        await fsp.mkdir(trashDir, { recursive: true })
        await fsp.writeFile(join(trashDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8')
      } catch {
        /* the moves themselves already succeeded */
      }
    }
    if (record) {
      try {
        record.rolledBackAt = new Date().toISOString()
        await fsp.writeFile(lastImportPath(), JSON.stringify(record, null, 2), 'utf8')
      } catch {
        /* worst case the undo can be attempted twice; both runs are safe */
      }
    }
    return result
  }

  async function cleanupWorkspaces(payload) {
    const only = Array.isArray(payload.workspaceIds) ? payload.workspaceIds.map(String) : null
    const removed = []
    const skipped = []
    for (const workspace of ctx.workspaceRegistry.list()) {
      const id = String(workspace.id)
      if (only && !only.includes(id)) continue
      // Only registrations that point at nothing and hold nothing are safe to drop.
      if (workspace.sessionIds.length > 0) continue
      const directory = workspaceDirectory(workspace)
      if (!directory) {
        // An unreadable registry shape is not proof that the directory is gone.
        skipped.push({ id, path: null, reason: '无法解析项目目录，为避免误删已跳过清理' })
        continue
      }
      const presence = await pathPresence(directory)
      if (presence === 'present') continue
      if (presence === 'unknown') {
        // A permission error or temporarily unreachable drive is not proof
        // that the project is gone; keep the registration and report why.
        skipped.push({ id, path: directory, reason: '无法确认项目目录是否存在（访问异常），已跳过清理' })
        continue
      }
      try {
        removed.push({ id, path: directory, removed: await ctx.workspaceRegistry.delete(id) })
      } catch (error) {
        removed.push({ id, path: directory, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { removed, skipped }
  }

  // ── attachment audit ─────────────────────────────────────────────────────

  /** Collect every attachment reference reachable from one event payload. */
  function collectAttachments(value, out, depth = 0) {
    if (depth > 12 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) collectAttachments(item, out, depth + 1)
      return
    }
    if (typeof value.attachmentId === 'string' && !out.has(value.attachmentId)) out.set(value.attachmentId, value)
    for (const key of Object.keys(value)) collectAttachments(value[key], out, depth + 1)
  }

  /** Whether this machine can still resolve one attachment reference. */
  function attachmentExists(ref) {
    const attachments = ctx.get('attachments')
    if (!attachments) return true
    try {
      if (typeof ref.mediaType === 'string' && typeof attachments.imageHostPath === 'function') {
        return typeof attachments.imageHostPath(ref) === 'string'
      }
      if (typeof attachments.fileHostPath === 'function') {
        return typeof attachments.fileHostPath(ref) === 'string'
      }
    } catch {
      return false
    }
    return true
  }

  function auditEventList(events) {
    const refs = new Map()
    for (const event of events ?? []) {
      if (event && event.data) collectAttachments(event.data, refs)
    }
    const missingIds = []
    for (const [id, ref] of refs) if (!attachmentExists(ref)) missingIds.push(id)
    return { refs: refs.size, missing: missingIds.length, missingIds: missingIds.slice(0, 20) }
  }

  function auditDocument(document) {
    return auditEventList(document.events ?? [])
  }

  // ── incremental re-import (0.7.0 → 0.9.0 alignment) ─────────────────────
  // A historical session that was re-activated on the source machine keeps its
  // id but grows. The bundle therefore carries a longer log; the destination
  // must append the unseen tail instead of skipping the id. Only a shared
  // lineage is accepted (fast-forward via alignContentLineage), so a diverged
  // local log — for example one that was resumed here too — is never
  // overwritten, truncated or interleaved.

  async function readStoredSession(id) {
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      const result = await handle.read()
      return {
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount ?? 0,
        events: Array.isArray(result.events) ? result.events : [],
      }
    } finally {
      await handle.close()
    }
  }

  function isSessionOwnedError(error) {
    const text = `${error?.name ?? ''} ${error?.message ?? ''}`
    return /AlreadyOwned|already owned|正在使用|被占用/i.test(text)
  }

  // Event vocabulary this plugin appends without a second opinion. `append`
  // only checks the envelope and seq contiguity; the read path refuses an
  // unknown type unless the event is marked `ignorable`, so an append could
  // otherwise make an existing session unreadable. Unknown-but-ignorable
  // events are the documented forward-compatibility mechanism and stay
  // allowed. Snapshotted at DSH 0.3.0-rc.1; the one type added since —
  // `environment/change` (workspace environments, after 0.4.0-alpha.1) — is
  // admitted dynamically by hostKnowsEnvironmentChange(): only a host that
  // carries the environments registry can read the event back, and a host
  // that cannot must keep refusing it.
  const KNOWN_SESSION_EVENT_TYPES = new Set([
    'action-cards/decision',
    'agent-preset/selected',
    'agent/inbox/spliced',
    'approval/asked',
    'approval/decided',
    'approval/policy',
    'assistant/attempt',
    'assistant/message',
    'command/done',
    'command/run',
    'compaction/end',
    'compaction/prune',
    'compaction/start',
    'compaction/summary',
    'deliverables/presented',
    'developer/message',
    'feedback/message-delete',
    'feedback/message-put',
    'feedback/record',
    'goal/change',
    'hook/invoked',
    'hook/result',
    'image/offload',
    'job/registered',
    'job/settled',
    'llm/retry',
    'llm/retry-started',
    'model/selection',
    'permission/preset',
    'plan/mode',
    'request/context',
    'request/header',
    'sandbox/mode',
    'schedule/change',
    'session-log-deepseek/delivery-accepted',
    'session/end-seed',
    'session/title',
    'session/title-llm-request',
    'step/end',
    'step/start',
    'subagent/catalog',
    'subagent/descriptor',
    'subagent/model-selection-policy',
    'system/message',
    'team/member',
    'team/message/delivered',
    'team/message/queued',
    'team/mode',
    'team/task',
    'todo/write',
    'tool-workflow/agent-end',
    'tool-workflow/agent-start',
    'tool-workflow/run-end',
    'tool-workflow/run-start',
    'tool/call',
    'tool/ptc-dispatch',
    'tool/ptc-dispatch-start',
    'tool/result',
    'turn/end',
    'turn/start',
    'user/message',
    'web/deepseek-search-llm-request',
    'working-directory/change',
    'workspace-root/change',
    'workspace/changes',
  ])

  /**
   * Whether the running DSH can read an `environment/change` event. The type
   * arrived with the workspace environments registry, so that registry's
   * presence is the capability test: appending the event on an older host
   * would write a log its read path refuses, and the session would never open
   * again.
   */
  function hostKnowsEnvironmentChange() {
    return typeof ctx.workspaceRegistry?.environments?.mainDirectory === 'function'
  }

  /**
   * Point bundled `environment/change` events at this machine's environment
   * (0.9.4). The bundled id names the source machine's environment, which the
   * target registry does not store: a session that records a missing
   * environment never records the real one — the log already answers "which
   * environment" — so it would follow no environment forever. The accounting
   * workspace supplies the id this machine would have recorded; sessions no
   * workspace accounts for keep the bundled id (they follow no environment
   * either way). Returns how many events were rewritten.
   */
  function retargetEnvironmentEvents(events, sessionId, environmentHint = '') {
    let resolved = false
    let targetId = ''
    let rewritten = 0
    for (const event of events) {
      if (!event || event.type !== 'environment/change') continue
      if (!resolved) {
        resolved = true
        targetId = typeof environmentHint === 'string' ? environmentHint.trim() : ''
        if (!targetId) {
          try {
            const workspace =
              typeof ctx.workspaceRegistry?.resolveBySession === 'function'
                ? ctx.workspaceRegistry.resolveBySession(sessionId)
                : undefined
            const id = workspace?.defaultEnvironmentId
            targetId = typeof id === 'string' ? id.trim() : ''
          } catch {
            targetId = ''
          }
        }
      }
      if (!targetId) continue
      const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : null
      if (!data || data.id === targetId) continue
      event.data = { ...data, id: targetId }
      rewritten += 1
    }
    return rewritten
  }

  /**
   * The DSH version this host runs (0.9.5). Best effort: the Desktop host
   * reads its own installation through the ASAR-aware fs, shell-style runs
   * answer through DSH_INSTALL_DIR, and a deployment that answers neither
   * records no version — imports then skip the newer-source warning instead
   * of guessing.
   */
  async function readLocalDshVersion() {
    const candidates = []
    if (process.env.DSH_INSTALL_DIR) candidates.push(join(process.env.DSH_INSTALL_DIR, 'package.json'))
    try {
      const exeDir = dirname(process.execPath)
      candidates.push(join(exeDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      candidates.push(join(exeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    } catch {
      /* execPath unavailable; the remaining candidates still apply */
    }
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(await fsp.readFile(candidate, 'utf8'))
        const version = typeof parsed?.version === 'string' ? parsed.version.trim() : ''
        if (version) return version
      } catch {
        /* try the next candidate */
      }
    }
    return ''
  }

  /**
   * Order two DSH-style versions: numeric triples first, then prerelease rank
   * (release > rc > beta > alpha). Unparseable input compares equal — a
   * warning is only pushed when both sides are understood.
   */
  function compareDshVersions(left, right) {
    const parse = (value) => {
      const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? '').trim())
      if (!match) return null
      const tag = match[4] ? match[4].split('.')[0].toLowerCase() : ''
      const rank = tag === '' ? 4 : tag.startsWith('alpha') ? 1 : tag.startsWith('beta') ? 2 : tag.startsWith('rc') ? 3 : 2.5
      return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], rank }
    }
    const a = parse(left)
    const b = parse(right)
    if (!a || !b) return 0
    for (let index = 0; index < 3; index += 1) {
      if (a.nums[index] !== b.nums[index]) return a.nums[index] < b.nums[index] ? -1 : 1
    }
    if (a.rank === b.rank) return 0
    return a.rank < b.rank ? -1 : 1
  }

  /** Describe why a tail batch must not be appended, or null when it is safe. */
  function invalidAppendTail(events) {
    for (const event of events) {
      if (!event || typeof event.type !== 'string') return '事件缺少类型'
      if (typeof event.seq !== 'number' || typeof event.time !== 'number') return '事件信封缺少 seq/time'
      if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return '事件 data 不是对象'
      if (event.type === 'session/end-seed') return '禁止追加 fork 继承标记'
      if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true) {
        // 0.9.4 · a host without the environments registry cannot read this
        // event back; keep refusing it there instead of poisoning the log.
        if (event.type === 'environment/change' && hostKnowsEnvironmentChange()) continue
        return `未知事件类型 ${event.type}`
      }
    }
    return null
  }

  /**
   * Authoritative log validation: build a throwaway Session from the exact
   * candidate log (local prefix + unseen tail) with DSH's own constructor and
   * never enter it into the store. The read path rejects malformed payloads of
   * K N O W N types too, so an allowlist alone cannot prove an append safe.
   * Returns an error message, or null when the log is constructible.
   */
  async function validateCandidateLog(header, events, inheritedEventCount) {
    const sessions = ctx.get('sessions')
    if (!sessions || typeof sessions.prepare !== 'function') return undefined
    const sessionData = ctx.get('sessionData')
    if (!sessionData || typeof sessionData.create !== 'function') {
      // DSH <= 0.2.2: SessionStore.prepare(id, { seed, meta, ... }).
      try {
        const probeId = `session-probe-${randomUUID()}`
        sessions.prepare(probeId, {
          seed: events,
          meta: { ...header, id: probeId },
          inheritedEventCount: inheritedEventCount ?? 0,
          eventState: 'detached',
        })
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    // DSH 0.3+: SessionStore.prepare(data, { mode }) consumes SessionData.
    // Create throwaway data through the public sessionData service. The shipped
    // JSONL backend materializes lazily, so a probe closed without flush()
    // leaves nothing on disk; an invalid log fails in create/prepare and stores
    // nothing either.
    let probe
    try {
      const probeId = `session-probe-${randomUUID()}`
      probe = await sessionData.create(
        { ...header, id: probeId },
        { seed: events, inheritedEventCount: inheritedEventCount ?? 0 },
      )
      sessions.prepare(probe, { mode: 'create' })
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    } finally {
      if (probe) {
        try {
          await probe.close()
        } catch {
          /* the probe owns no durable state */
        }
      }
    }
  }

  /**
   * Fast-forward one existing session. Returns an outcome instead of throwing:
   * a merge problem is reported as a skip and never aborts the whole import.
   * The append happens through the public write handle, so the backend keeps
   * its single-writer and contiguous-seq guarantees. Report counters are
   * returned to the caller and committed only after the append succeeds.
   */
  async function mergeStoredSession({
    id,
    bundleHeader,
    bundleEvents,
    pairs,
    options,
    willInstallAttachments,
    formatMismatch,
  }) {
    let local
    try {
      local = await readStoredSession(id)
    } catch (error) {
      return { outcome: 'skipped', reason: `读取本机会话失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (formatMismatch) {
      return { outcome: 'skipped', reason: '迁移包日志格式与本机不一致，已跳过增量更新（建议两台机器使用同一版本 DSH）' }
    }
    // Same id on both machines must be the same session, not a coincidence.
    if (local.header?.createdAt !== bundleHeader?.createdAt) {
      return { outcome: 'conflict', reason: '同 id 会话的创建时间不一致，已拒绝增量更新' }
    }
    const localEvents = local.events
    const localCount = localEvents.length
    const bundleCount = bundleEvents.length
    const alignment = alignContentLineage(localEvents, bundleEvents, pairs)
    if (alignment.divergedAt) {
      return {
        outcome: 'conflict',
        reason: `两端已分叉（本机第 ${alignment.divergedAt.localIndex + 1} 个内容事件与包内不一致），未改动本机`,
      }
    }
    if (alignment.localExtra) {
      return {
        outcome: 'localNewer',
        reason: `本机较新（本机内容多于包内：本机 ${localCount} 个事件 / 包内 ${bundleCount} 个），未改动本机`,
      }
    }
    // Only content events fast-forward. Trailing bookkeeping markers the
    // bundle carries but this machine cannot pair one-to-one (delivery
    // markers, the source's model route, placeholder heads) must never be
    // appended, or every re-import would append them again.
    const tail = bundleEvents.slice(alignment.bundleTailStart).filter((event) => !isAccountingEvent(event))
    if (tail.length === 0) return { outcome: 'upToDate', total: localCount }
    // The append must start at the local next seq. A pure fast-forward tail
    // already sits there; when accounting events on either side shifted the
    // counts, renumber the tail and drag its internal seq refs along.
    const startSeq = Number(tail[0]?.seq)
    if (!Number.isFinite(startSeq)) {
      return { outcome: 'conflict', reason: '包内事件缺少有效序号，未改动本机' }
    }
    const delta = localCount - startSeq
    renumberTail(tail, startSeq, delta)
    const invalid = invalidAppendTail(tail)
    if (invalid) {
      return { outcome: 'conflict', reason: `包内事件不可安全追加（${invalid}），未改动本机` }
    }
    // History in the appended tail still names the old machine's paths.
    let rewritten = 0
    if (options.rewritePaths !== false && pairs.length > 0) {
      const stats = { count: 0 }
      for (const event of tail) {
        if (event.data && typeof event.data === 'object') event.data = rewritePaths(event.data, pairs, stats)
      }
      rewritten = stats.count
    }
    let attachmentGap = null
    if (!willInstallAttachments) {
      const audit = auditEventList(tail)
      if (audit.missing > 0) attachmentGap = { missing: audit.missing, total: audit.refs }
    }
    // Land the model route on this machine's default model (0.9.0 · upstream
    // 0.10.7 #11): one accounting event, excluded from lineage comparison and
    // undo bookkeeping. `modelRoute: 'keep'` preserves the bundled route.
    let modelRouted = false
    if (options.modelRoute !== 'keep') {
      const selection = currentModelSelection()
      const last = lastModelSelection([...localEvents, ...tail])
      if (selection && !modelSelectionEqual(last, selection)) {
        tail.push(buildModelRouteEvent(selection, localCount + tail.length, Date.now()))
        modelRouted = true
      }
    }
    // 0.9.0 · upstream 0.10.4 (#5): a dangling developer/message headerSeq
    // makes DSH reject the whole session at read time. The local prefix is
    // append-only, so only tail events are (and can be) repaired here.
    const candidate = [...local.events, ...tail]
    const headerSeqCleared = repairDanglingHeaderSeq(candidate)
    // Constructing the candidate log with DSH's own Session validates every
    // event payload (the read path is stricter than the append path), so a
    // bundle cannot poison a readable session with a malformed known type.
    const candidateError = await validateCandidateLog(local.header, candidate, local.inheritedEventCount ?? 0)
    if (candidateError !== null && candidateError !== undefined) {
      return { outcome: 'conflict', reason: `追加后无法通过 DSH 日志校验（${candidateError}），未改动本机` }
    }
    let writer
    try {
      writer = await ctx.sessionPersistence.open(id, 'write')
    } catch (error) {
      if (isSessionOwnedError(error)) {
        return { outcome: 'locked', reason: '本机会话正在使用中（可能已在界面打开），已跳过增量更新' }
      }
      return { outcome: 'skipped', reason: `打开本机会话写入失败：${error instanceof Error ? error.message : String(error)}` }
    }
    try {
      // Re-read under the write lock: the log may have moved between list()
      // and ownership acquisition. Never append against a stale count.
      const current = await writer.read()
      const currentEvents = Array.isArray(current.events) ? current.events : []
      const currentAlignment = alignContentLineage(currentEvents, bundleEvents, pairs)
      if (currentEvents.length !== localCount || currentAlignment.divergedAt || currentAlignment.localExtra) {
        return { outcome: 'conflict', reason: '本机会话在导入过程中发生变化，已跳过' }
      }
      await writer.append(tail)
      try {
        await writer.flush()
      } catch (flushError) {
        // append is accepted before the durability barrier; if the tail is
        // already visible the session was updated, so do not report a lie.
        const after = await writer.read()
        const afterEvents = Array.isArray(after.events) ? after.events : []
        if (afterEvents.length !== localCount + tail.length) {
          throw flushError
        }
      }
      return { outcome: 'updated', appended: tail.length, total: localCount + tail.length, rewritten, attachmentGap, modelRouted, headerSeqCleared }
    } catch (error) {
      return { outcome: 'skipped', reason: `追加事件失败：${error instanceof Error ? error.message : String(error)}` }
    } finally {
      try {
        await writer.close()
      } catch {
        /* a closed writer already released ownership */
      }
    }
  }

  async function auditBundle(bundlePath) {
    if (!bundlePath) throw new Error('缺少迁移包路径')
    return withBundleDir(await resolveBundlePath(bundlePath), (dir) => auditBundleInDir(dir))
  }

  async function auditBundleInDir(dir) {
    const manifest = await readManifest(dir)
    const problems = []
    let totalRefs = 0
    let totalMissing = 0
    let scanned = 0
    for (const meta of manifest.sessions ?? []) {
      let document
      try {
        document = await loadSessionDocument(dir, meta)
      } catch {
        continue
      }
      scanned += 1
      const result = auditDocument(document)
      totalRefs += result.refs
      totalMissing += result.missing
      if (result.missing > 0) {
        problems.push({
          id: String(meta.id),
          cwd: meta.cwd ?? null,
          refs: result.refs,
          missing: result.missing,
          missingIds: result.missingIds,
        })
      }
    }
    const attachmentsInBundle = await pathExists(join(dir, 'attachments'))
    // Fork audit fix (SEC-08): the pre-import check surface reports payload
    // integrity whenever the bundle carries a sealed sidecar.
    const integrity = await verifySidecar(dir)
    return {
      path: dir,
      sessions: (manifest.sessions ?? []).length,
      integrity,
      scanned,
      attachmentsInBundle,
      attachmentService: Boolean(ctx.get('attachments')),
      totalRefs,
      totalMissing,
      problems,
      advice:
        totalMissing === 0
          ? null
          : attachmentsInBundle
            ? '包内带了 attachments 目录：勾选「包含图片附件」会把它们装到本机；导入后仍提示缺失，说明该附件在旧机器上就已经不在了。'
            : '包内没有附件。把旧机器的 ~/.dsh/attachments 整个拷到新机器同名位置，或重新导出并勾选附件。',
    }
  }

  async function runImport(task, options) {
    if (!options.bundlePath) throw new Error('缺少迁移包路径')
    const sourcePath = resolve(await resolveBundlePath(String(options.bundlePath)))
    return withBundleDir(sourcePath, (dir) => runImportInDir(task, options, dir, sourcePath))
  }

  async function runImportInDir(task, options, dir, sourcePath) {
    const manifest = await readManifest(dir)
    // Fork audit fix (SEC-08): when the bundle carries a sealed sidecar,
    // verify it before touching the live library. A mismatch is refused
    // unless the operator explicitly opts out via skipIntegrityCheck.
    const integrity = await verifySidecar(dir)
    if (integrity.checked && !integrity.match && options.skipIntegrityCheck !== true) {
      throw new Error(
        `迁移包完整性校验失败（${integrity.differences.length} 处差异：${integrity.differences.slice(0, 3).join('；')}）。已拒绝导入；如确认无碍，请显式传 skipIntegrityCheck 重试。`,
      )
    }
    const workspaceDoc = JSON.parse(await fsp.readFile(join(dir, 'workspaces.json'), 'utf8'))
    const rootDir =
      options.rootDir && String(options.rootDir).trim() ? resolve(normalizeTargetPath(options.rootDir)) : null
    const remapInput = options.remap && typeof options.remap === 'object' ? options.remap : {}

    // Resolve one target directory per bundled project: an explicit per-project
    // mapping wins, then <rootDir>/<project title>, then the original path.
    // Reserve every explicit target first, so a derived title can never
    // shadow a project the operator mapped deliberately.
    const targets = []
    const usedTargets = new Set()
    const explicitOwners = new Map()
    for (const workspace of workspaceDoc.workspaces ?? []) {
      const sourcePath = bundledWorkspacePath(workspace)
      const explicit =
        sourcePath && Object.prototype.hasOwnProperty.call(remapInput, sourcePath)
          ? String(remapInput[sourcePath] ?? '').trim()
          : ''
      if (!explicit) {
        targets.push({ source: { ...workspace, path: sourcePath }, target: null, explicit: false })
        continue
      }
      const target = resolve(normalizeTargetPath(explicit))
      const key = normalKey(target)
      const label = workspace.title || String(workspace.id || '未命名')
      if (explicitOwners.has(key)) {
        throw new Error(`多个项目映射到同一目标目录：${target}（${explicitOwners.get(key)}、${label}）；请为它们选择不同目录`)
      }
      explicitOwners.set(key, label)
      usedTargets.add(key)
      targets.push({ source: { ...workspace, path: sourcePath }, target, explicit: true })
    }
    if (rootDir) {
      const rootKey = normalKey(resolve(rootDir))
      const rootPrefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep
      for (const entry of targets) {
        if (entry.explicit) continue
        const base = safeSegment(entry.source.title || (entry.source.path ? basename(entry.source.path) : ''), entry.source.id)
        let candidate = join(rootDir, base)
        let suffix = 2
        while (usedTargets.has(normalKey(candidate))) {
          candidate = join(rootDir, `${base}-${suffix}`)
          suffix += 1
        }
        const key = normalKey(resolve(candidate))
        if (!key.startsWith(rootPrefix)) throw new Error(`派生目标越出导入根目录：${candidate}`)
        usedTargets.add(key)
        entry.target = candidate
      }
    } else {
      for (const entry of targets) {
        if (entry.explicit) continue
        if (!entry.source.path) {
          throw new Error(
            `迁移包未记录项目「${entry.source.title || entry.source.id}」的原始路径；请填写「新根目录」（rootDir），将按项目标题恢复`,
          )
        }
        // Fork audit fix (SEC-02): the bundled workspace.path is data from the
        // bundle, not a decision by this machine's operator. Writing there by
        // default let a crafted bundle choose any destination. Require the
        // operator to name a new root (or explicit per-project targets) instead.
        throw new Error('未指定导入目标：请填写「新根目录」（rootDir）或为每个项目提供显式目标（remap），拒绝默认写入迁移包内记录的原始路径')
      }
    }

    // 0.9.7 · every bundled directory gets its own target (upstream 0.10.13).
    // Main keeps the rules above; extras take an explicit remap, else derive
    // <rootDir>/<title>--<basename> under the same root, else refuse — SEC-02
    // (never write bundle-supplied paths by default) covers附加目录 too.
    const rootPrefix = rootDir ? (() => { const key = normalKey(resolve(rootDir)); return key.endsWith(sep) ? key : key + sep })() : ''
    for (const entry of targets) {
      const plan = bundleWorkspaceDirectories(entry.source)
      entry.directories = plan.map((directory, index) => ({
        source: directory.path,
        target: index === 0 ? entry.target : null,
        folder: directory.folder,
        index,
      }))
      for (let index = 1; index < plan.length; index += 1) {
        const directory = plan[index]
        const override =
          directory.path && Object.prototype.hasOwnProperty.call(remapInput, directory.path)
            ? String(remapInput[directory.path] ?? '').trim()
            : ''
        let directoryTarget
        if (override) {
          directoryTarget = resolve(normalizeTargetPath(override))
        } else if (rootDir) {
          const label = safeSegment(entry.source.title || (entry.source.path ? basename(entry.source.path) : ''), entry.source.id)
          const base = `${label}--${safeSegment(basename(directory.path) || `dir-${index + 1}`, `dir-${index + 1}`)}`
          let candidate = join(rootDir, base)
          let suffix = 2
          while (usedTargets.has(normalKey(resolve(candidate)))) {
            candidate = join(rootDir, `${base}-${suffix}`)
            suffix += 1
          }
          const key = normalKey(resolve(candidate))
          if (!key.startsWith(rootPrefix)) throw new Error(`附加目录目标越出导入根目录：${candidate}`)
          directoryTarget = candidate
        } else {
          throw new Error(
            `迁移包为项目「${entry.source.title || entry.source.id}」携带附加目录 ${directory.path}；未指定导入目标，请填写「新根目录」或为该目录提供显式目标（remap）`,
          )
        }
        const directoryKey = normalKey(resolve(directoryTarget))
        if (usedTargets.has(directoryKey)) throw new Error(`附加目录的目标路径与其它目录冲突：${directoryTarget}`)
        usedTargets.add(directoryKey)
        entry.directories[index].target = directoryTarget
      }
    }

    const manifestSessions = Array.isArray(manifest.sessions) ? manifest.sessions : []
    // Per-workspace mappings: two DSH 0.4 workspaces may legitimately share a
    // directory (and a pathless old bundle may contain two workspaces whose
    // member sessions share the same cwd). A global from->to map would
    // silently send one workspace's sessions to the other's target.
    const extraPairs = []
    const extraKeys = new Set()
    const addExtraPair = (from, to) => {
      if (!from || !to) return
      const key = normalKey(trimSep(from))
      if (extraKeys.has(key)) return
      extraKeys.add(key)
      extraPairs.push({ from: String(from), to: String(to) })
    }
    for (const [from, to] of Object.entries(remapInput)) {
      if (!from || !to || String(from).trim() === String(to).trim()) continue
      if (targets.some((entry) => entry.source.path && normalKey(entry.source.path) === normalKey(from))) continue
      addExtraPair(String(from), String(to))
    }
    for (const entry of targets) {
      const ownPairs = []
      const ownKeys = new Set()
      const addOwnPair = (from, to) => {
        if (!from || !to) return
        const key = normalKey(trimSep(from))
        if (ownKeys.has(key)) return
        ownKeys.add(key)
        ownPairs.push({ from: String(from), to: String(to) })
      }
      if (entry.source.path) {
        if (entry.source.path !== entry.target) addOwnPair(entry.source.path, entry.target)
      } else {
        // 0.9.1 on DSH 0.4 omitted the workspace path, but its member sessions
        // still carry the old cwd. Recover topmost cwd roots so headers and
        // content can be rewritten to this workspace's target. Never infer a
        // mapping for a filesystem root (drive root / "/") from untrusted data.
        const memberIds = new Set((entry.source.sessionIds ?? []).map(String))
        const cwds = []
        for (const meta of manifestSessions) {
          if (!memberIds.has(String(meta.id)) || typeof meta.cwd !== 'string') continue
          const cwd = meta.cwd.trim()
          if (!cwd) continue
          const trimmed = trimSep(cwd)
          const absolute = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('/') || cwd.startsWith('\\\\')
          const rootOnly = /^[A-Za-z]:$/.test(trimmed) || trimmed === ''
          if (absolute && !rootOnly && !cwds.includes(cwd)) cwds.push(cwd)
        }
        cwds.sort((a, b) => a.length - b.length)
        const roots = []
        for (const cwd of cwds) {
          const key = normalKey(trimSep(cwd))
          if (
            roots.some((root) => {
              const rootKey = normalKey(trimSep(root))
              return key === rootKey || key.startsWith(rootKey + '\\') || key.startsWith(rootKey + '/')
            })
          ) {
            continue
          }
          roots.push(cwd)
        }
        for (const from of roots) {
          if (normalKey(trimSep(from)) === normalKey(trimSep(entry.target))) continue
          addOwnPair(from, entry.target)
        }
      }
      for (const directory of entry.directories ?? []) {
        // The main source→target pair is already in (or intentionally absent
        // from) the block above; extras join here, and a pathless main joins
        // through this loop too because its own block had no path to pair.
        if (directory.index === 0 && entry.source.path) continue
        if (!directory.source || !directory.target) continue
        if (normalKey(trimSep(directory.source)) === normalKey(trimSep(directory.target))) continue
        addOwnPair(directory.source, directory.target)
      }
      for (const extra of extraPairs) {
        const key = normalKey(trimSep(extra.from))
        if (ownKeys.has(key)) continue
        ownKeys.add(key)
        ownPairs.push(extra)
      }
      ownPairs.sort((a, b) => normalKey(b.from).length - normalKey(a.from).length)
      entry.pairs = ownPairs
    }

    const report = {
      path: sourcePath,
      rootDir,
      workspaces: [],
      sessionsImported: 0,
      importedSessions: [],
      sessionsUpdated: 0,
      eventsAppended: 0,
      sessionsUpToDate: 0,
      updatedSessions: [],
      sessionsSkipped: [],
      seeded: 0,
      ungrouped: 0,
      rewritten: 0,
      modelRoutesAdjusted: 0,
      developerHeaderSeqCleared: 0,
      largeFilesRestored: 0,
      largeFilesMissing: [],
      notCarried: { directories: 0, files: 0, bytes: 0 },
      pluginSetup: null,
      missingAttachments: 0,
      attachmentGaps: [],
      filesCopied: 0,
      fileSkips: [],
      attachments: false,
      warnings: [],
    }
    if (integrity.checked && !integrity.match) {
      report.warnings.push(
        `迁移包边车校验有差异（${integrity.differences.length} 处），已按 skipIntegrityCheck 显式放行：${integrity.differences.slice(0, 3).join('；')}`,
      )
    }
    // 0.10.0: directories whose files did not travel still get created and
    // registered (their sessions restore fine) — the report names the gap.
    try {
      const doc = JSON.parse(await fsp.readFile(join(dir, 'not-carried.json'), 'utf8'))
      const dirs = Array.isArray(doc?.directories) ? doc.directories : []
      if (dirs.length > 0) {
        const files = dirs.reduce((sum, entry) => sum + (Array.isArray(entry.files) ? entry.files.length : 0), 0)
        const bytes = dirs.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0)
        report.notCarried = { directories: dirs.length, files, bytes }
        report.warnings.push(
          `${dirs.length} 个目录的文件未随包携带（共 ${files} 个文件、${bytes} 字节）：目标目录已创建，但内容需按 not-carried.json 记录的路径自行同步（源：${dirs.slice(0, 2).map((entry) => entry.sourcePath).join('、')}${dirs.length > 2 ? ' 等' : ''}）。`,
        )
      }
    } catch {
      /* a bundle without the manifest simply carried everything */
    }
    const willInstallAttachments = Boolean(options.includeAttachments) && (await pathExists(join(dir, 'attachments')))
    // 0.9.4 · whether this host can read the `environment/change` event a
    // newer source machine writes into its workspace sessions.
    const hostReadsEnvironmentChange = hostKnowsEnvironmentChange()

    const snapshots = await ctx.sessionPersistence.list()
    const localVersion = pickFormatVersion(snapshots)
    const bundleVersion = typeof manifest.formatVersion === 'number' ? manifest.formatVersion : null
    const formatMismatch = bundleVersion !== null && typeof localVersion === 'number' && bundleVersion !== localVersion
    if (formatMismatch) {
      report.warnings.push(
        `迁移包会话格式 v${bundleVersion} 与本机 v${localVersion} 不同；每个会话会先经 DSH 构造器试校验，无法读取的会话跳过，建议两台机器使用同一版本的 DSH。`,
      )
    }
    // 0.9.5 · the manifest records the exporting DSH; when the source is newer
    // the per-session skips below are expected — say so once, up front, rather
    // than making the operator infer it from each skip reason.
    const sourceDsh = typeof manifest.source?.dshVersion === 'string' ? manifest.source.dshVersion : ''
    const localDsh = await readLocalDshVersion()
    if (sourceDsh && localDsh && compareDshVersions(sourceDsh, localDsh) > 0) {
      report.warnings.push(
        `迁移包由 DSH ${sourceDsh} 导出，本机为 ${localDsh}：源端更新，本机读不懂的会话会逐个跳过；建议先把本机 DSH 升到不低于源端的版本再导入`,
      )
    }

    const preOrder = ctx.workspaceRegistry.list().map((workspace) => String(workspace.id))
    const preExisting = new Set(preOrder)
    const created = []
    task.total = (workspaceDoc.workspaces ?? []).length + (manifest.sessions ?? []).length + 2

    for (const entry of targets) {
      try {
        await fsp.mkdir(entry.target, { recursive: true })
        for (const directory of entry.directories ?? []) {
          if (directory.index === 0 || !directory.target) continue
          await fsp.mkdir(directory.target, { recursive: true })
        }
        const entity = await ctx.workspaceRegistry.create(entry.target, entry.source.title)
        if ((entry.directories?.length ?? 0) > 1) {
          const environmentStore = ctx.workspaceRegistry.environments
          if (environmentStore && typeof environmentStore.setResources === 'function' && entity.defaultEnvironmentId != null) {
            const resources = (entry.directories ?? []).filter((directory) => directory.target).map((directory) => ({ kind: 'dir', path: directory.target }))
            if (preExisting.has(String(entity.id))) {
              // Re-importing into an existing workspace must not remove extra
              // directories the operator added locally after the first import.
              const seen = new Set(resources.map((resource) => normalKey(resource.path)))
              const current = typeof environmentStore.get === 'function' ? environmentStore.get(entity.defaultEnvironmentId) : null
              for (const resource of current?.resources ?? []) {
                if (!resource || resource.kind !== 'dir' || !resource.path) continue
                const key = normalKey(resource.path)
                if (seen.has(key)) continue
                seen.add(key)
                resources.push({ kind: 'dir', path: String(resource.path) })
              }
            }
            try {
              await environmentStore.setResources(entity.defaultEnvironmentId, resources)
            } catch (error) {
              report.warnings.push(
                `项目「${entry.source.title}」的附加目录设置失败（${entry.target}）：${error instanceof Error ? error.message : String(error)}`,
              )
            }
          } else {
            report.warnings.push(`当前 DSH 不支持多目录环境，项目「${entry.source.title}」只保留了主目录`)
          }
        }
        if (entry.source.title && entity.title !== entry.source.title && !preExisting.has(String(entity.id))) {
          try {
            await entity.setTitle(entry.source.title)
          } catch {
            /* rename is cosmetic; keep the created title */
          }
        }
        created.push({ source: entry.source, entity, target: entry.target, pairs: entry.pairs, directories: entry.directories ?? [] })
        if (!preExisting.has(String(entity.id))) createdWorkspaces.add(String(entity.id))
        report.workspaces.push({
          id: String(entity.id),
          path: entry.target,
          title: entity.title,
          from: entry.source.path || null,
          directories: (entry.directories ?? []).map((directory) => directory.target).filter(Boolean),
        })
      } catch (error) {
        report.warnings.push(
          `项目「${entry.source.title}」创建失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      task.done += 1
      task.message = `已创建项目 ${created.length}/${targets.length}`
    }

    const tailAnchor = preOrder[0]
    for (let index = created.length - 1; index >= 0; index -= 1) {
      const anchor = created[index + 1]?.entity.id ?? tailAnchor
      try {
        await ctx.workspaceRegistry.insertBefore(created[index].entity.id, anchor)
      } catch {
        /* order is cosmetic */
      }
    }

    const existing = new Set(snapshots.map((snapshot) => String(snapshot.header.id)))
    const attached = new Set()
    // Workspace.sessionIds is the authoritative membership record. It is the
    // only reliable way to reattach a session when the legacy bundle lost its
    // workspace path; fall back to mapped cwd matching only when membership
    // is absent.
    const directMembership = new Map()
    for (const entry of created) {
      for (const memberId of entry.source.sessionIds ?? []) {
        const key = String(memberId)
        if (!directMembership.has(key)) directMembership.set(key, entry)
      }
    }
    // Export also carries descendants reached through parentSession even when
    // they are not listed in workspace.sessionIds. They inherit the owning
    // workspace (and its mapping) by walking parent links upward.
    const parentById = new Map()
    for (const meta of manifestSessions) {
      parentById.set(String(meta.id), meta.parent ? String(meta.parent) : '')
    }
    const workspaceMembership = new Map(directMembership)
    for (const meta of manifestSessions) {
      const key = String(meta.id)
      if (workspaceMembership.has(key)) continue
      let ancestor = parentById.get(key) || ''
      const seen = new Set([key])
      while (ancestor && !seen.has(ancestor)) {
        seen.add(ancestor)
        if (directMembership.has(ancestor)) {
          workspaceMembership.set(key, directMembership.get(ancestor))
          break
        }
        ancestor = parentById.get(ancestor) || ''
      }
    }
    const createdForSession = (id, mappedCwd) => {
      const listed = workspaceMembership.get(String(id))
      if (listed) return listed
      return mappedCwd ? created.find((entry) => normalKey(mappedCwd) === normalKey(entry.target)) : undefined
    }
    // Event counts of sessions created by this import, for the persistent
    // undo record (a session that grew afterwards must not be undone).
    const sessionEventCounts = new Map()
    // Operator opt-out; default on, so a re-activated history updates without
    // extra clicks. The UI checkbox and the HTTP body both carry this flag.
    const mergeExisting = options.mergeExisting !== false

    for (const meta of manifest.sessions ?? []) {
      const id = String(meta.id)
      // Fork audit fix (SEC-03): ids steer filesystem paths on rollback —
      // anything outside the safe charset is refused up front.
      if (!isSafePathSegment(id)) {
        report.sessionsSkipped.push({ id, reason: '会话 id 含非法字符，已跳过' })
        task.done += 1
        continue
      }
      // Path mapping is per owning workspace: DSH allows several workspaces
      // (and pathless old bundles may inherit several member cwds) to share
      // one old directory, but each session must land under its own target.
      const ownerEntry = workspaceMembership.get(id)
      const sessionPairs = ownerEntry ? ownerEntry.pairs : extraPairs
      try {
        const document = await loadSessionDocument(dir, meta)
        // Fork audit fix (SEC-04): the manifest id and the document header id
        // are both bundle-supplied; they must agree before anything is created
        // or registered for rollback.
        const headerId = document.header && document.header.id != null ? String(document.header.id) : ''
        if (headerId !== id) {
          report.sessionsSkipped.push({ id, reason: `会话文件内 id（${headerId || '缺失'}）与清单不一致，已跳过` })
          task.done += 1
          continue
        }
        const events = Array.isArray(document.events) ? document.events : []
        const header = {
          ...document.header,
          version: typeof localVersion === 'number' ? localVersion : document.header.version,
        }
        // 0.9.4 · the format probe only runs on a version mismatch, but a
        // vocabulary gap alone also makes DSH refuse the whole log: skip with
        // the reason instead of writing a session this host cannot read back.
        // 0.9.6 · only when this run would WRITE such a log wholesale — a
        // merge appends content events alone (environment/change never travels
        // in a tail), so an existing local session stays fast-forwardable.
        if (!hostReadsEnvironmentChange && !existing.has(id) && events.some((event) => event?.type === 'environment/change')) {
          report.sessionsSkipped.push({
            id,
            reason: '源机 DSH 较新，会话含本机 DSH 无法读取的事件 environment/change；已跳过（建议两端 DSH 升级到同一版本后重试）',
          })
          task.done += 1
          continue
        }
        // DSH stores a seeded (fork) session as ONE full log: the inherited
        // prefix, a `session/end-seed` marker at inheritedEventCount, then the
        // child's own events. Import must preserve that shape by creating with
        // the same inheritedEventCount — prepending the parent prefix again
        // (the old flatten) duplicates events and breaks seq contiguity, so the
        // backend refuses the whole append and the fork never arrives.
        const seeded = Boolean(header.isSeeded)
        const inheritedCount = Number(document.inheritedEventCount ?? 0)
        if (seeded) {
          if (
            inheritedCount <= 0 ||
            events.length <= inheritedCount ||
            events[inheritedCount]?.type !== 'session/end-seed' ||
            events[inheritedCount]?.data?.inherited !== true
          ) {
            report.sessionsSkipped.push({ id, reason: 'fork 会话缺少继承标记或继承前缀不完整，已跳过' })
            task.done += 1
            continue
          }
        } else if (inheritedCount !== 0) {
          report.sessionsSkipped.push({ id, reason: '非 fork 会话带有继承计数，已跳过' })
          task.done += 1
          continue
        }

        // Re-activated historical session: the id already exists on this
        // machine. Fast-forward only — append the unseen tail when the local
        // log is a strict prefix of the bundle, otherwise leave it untouched.
        if (existing.has(id)) {
          if (!mergeExisting) {
            report.sessionsSkipped.push({ id, reason: '同 id 会话已存在（本次已关闭增量更新）' })
            task.done += 1
            continue
          }
          const decision = await mergeStoredSession({
            id,
            bundleHeader: document.header,
            bundleEvents: events,
            pairs: sessionPairs,
            options,
            willInstallAttachments,
            formatMismatch,
          })
          // Membership restore rides every reconciled outcome: a session this
          // bundle accounts for may exist here unowned (its workspace was
          // deleted on this machine), and 0.4 attach is the only way back into
          // the registry — `updated` already did this, `upToDate` did not.
          const restoreMembership = async () => {
            const mappedCwd = document.header?.cwd ? mapPath(String(document.header.cwd), sessionPairs) : ''
            const match = createdForSession(id, mappedCwd)
            if (match && !attached.has(`${match.entity.id}:${id}`)) {
              try {
                await match.entity.attachSession(id)
                attached.add(`${match.entity.id}:${id}`)
              } catch (error) {
                report.warnings.push(`会话 ${id} 归属到项目失败：${error instanceof Error ? error.message : String(error)}`)
              }
            } else if (!match) {
              report.ungrouped += 1
            }
          }
          if (decision.outcome === 'updated') {
            report.sessionsUpdated += 1
            report.eventsAppended += decision.appended
            report.updatedSessions.push({ id, appended: decision.appended, total: decision.total })
            report.rewritten += decision.rewritten
            report.modelRoutesAdjusted += decision.modelRouted ? 1 : 0
            report.developerHeaderSeqCleared += decision.headerSeqCleared ?? 0
            if (decision.attachmentGap) {
              report.missingAttachments += 1
              report.attachmentGaps.push({ id, ...decision.attachmentGap })
            }
          } else if (decision.outcome === 'upToDate') {
            report.sessionsUpToDate += 1
            await restoreMembership()
          } else {
            report.sessionsSkipped.push({ id, reason: decision.reason })
          }
          task.done += 1
          task.message = `增量更新 ${report.sessionsUpdated} 个会话（追加 ${report.eventsAppended} 事件）· 已最新 ${report.sessionsUpToDate}`
          continue
        }

        // New session on this machine: persist it through the public service.
        if (!willInstallAttachments) {
          const audit = auditDocument(document)
          if (audit.missing > 0) {
            report.missingAttachments += 1
            report.attachmentGaps.push({ id, missing: audit.missing, total: audit.refs })
          }
        }
        if (header.cwd) {
          const originalCwd = String(header.cwd)
          const mappedCwd = mapPath(originalCwd, sessionPairs)
          const mappedInsideTargets = isUnderTargets(mappedCwd, targets)
          if (mappedCwd !== originalCwd && !mappedInsideTargets) {
            // String-prefix replacement alone is not containment: a bundled
            // cwd such as `<old-root>\\..\\..\\outside` must never cause a
            // mkdir (or get persisted) under the mapped root.
            throw new Error(`会话 cwd 映射后越出导入目标目录（${mappedCwd}），已跳过该会话`)
          }
          header.cwd = mappedInsideTargets ? resolve(mappedCwd) : mappedCwd
          if (sessionPairs.length > 0 && mappedInsideTargets) {
            try {
              await fsp.mkdir(header.cwd, { recursive: true })
            } catch {
              /* creating the working directory is best effort */
            }
          }
        }
        // Historical tool calls and results still name the old machine's paths.
        // A seeded log's inherited prefix is a real copy inside this session,
        // so it is rewritten too (the old flatten only rewrote own events).
        if (options.rewritePaths !== false && sessionPairs.length > 0) {
          const stats = { count: 0 }
          for (const event of events) {
            if (event && event.data && typeof event.data === 'object') {
              event.data = rewritePaths(event.data, sessionPairs, stats)
            }
          }
          report.rewritten += stats.count
        }
        // 0.9.4 · repoint bundled environment records at this machine's
        // workspace environment (see retargetEnvironmentEvents); the owning
        // workspace is known from bundle membership before the write.
        retargetEnvironmentEvents(events, id, ownerEntry?.entity?.defaultEnvironmentId)
        // 0.9.0 · upstream 0.10.4 (#5): a dangling developer/message headerSeq
        // makes DSH reject the whole session at read time — drop just the
        // field on every import path, keep the message.
        report.developerHeaderSeqCleared += repairDanglingHeaderSeq(events)
        // 0.9.0 · upstream 0.10.7 (#11): land the model route on this
        // machine's default model so a continued chat authenticates here
        // instead of chasing the old machine's provider.
        if (options.modelRoute !== 'keep') {
          const selection = currentModelSelection()
          if (selection && ensureModelRoute(events, selection)) report.modelRoutesAdjusted += 1
        }
        // Cross-format bundles: DSH 0.3 refuses a log whose event payloads do
        // not validate under the current Session constructor. Probe the exact
        // candidate before creating anything, and skip the session on failure
        // instead of writing a log the next read cannot interpret.
        if (formatMismatch) {
          const probeError = await validateCandidateLog(header, events, seeded ? inheritedCount : 0)
          if (probeError !== null && probeError !== undefined) {
            report.sessionsSkipped.push({
              id,
              reason: `迁移包日志格式 v${bundleVersion} 与本机 v${localVersion} 不一致，试校验未通过（${probeError}），已跳过会话`,
            })
            task.done += 1
            continue
          }
        }
        const handle = await ctx.sessionPersistence.create(
          header,
          seeded ? { inheritedEventCount: inheritedCount } : undefined,
        )
        try {
          if (events.length > 0) await handle.append(events)
          await handle.flush()
        } finally {
          await handle.close()
        }
        if (seeded) report.seeded += 1
        existing.add(id)
        createdSessions.add(id)
        sessionEventCounts.set(id, events.length)
        report.sessionsImported += 1
        report.importedSessions.push(id)

        const match = createdForSession(id, header.cwd ?? '')
        if (match && !attached.has(`${match.entity.id}:${id}`)) {
          try {
            await match.entity.attachSession(id)
            attached.add(`${match.entity.id}:${id}`)
          } catch (error) {
            report.warnings.push(`会话 ${id} 归属到项目失败：${error instanceof Error ? error.message : String(error)}`)
          }
        } else if (!match) {
          report.ungrouped += 1
        }
      } catch (error) {
        report.sessionsSkipped.push({ id, reason: error instanceof Error ? error.message : String(error) })
      }
      task.done += 1
      task.message = `已导入会话 ${report.sessionsImported}/${(manifest.sessions ?? []).length}`
    }

    for (const id of workspaceDoc.pinned ?? []) {
      if (!existing.has(String(id))) continue
      try {
        await ctx.workspaceRegistry.pinSession(String(id))
      } catch {
        /* pin is cosmetic */
      }
    }
    for (const id of workspaceDoc.archived ?? []) {
      if (!existing.has(String(id))) continue
      try {
        await ctx.workspaceRegistry.archiveSession(String(id))
      } catch {
        /* archive is cosmetic */
      }
    }

    if (options.includeFiles) {
      for (const entry of created) {
        const plan = entry.directories?.length
          ? entry.directories
          : [{ source: entry.source.path, target: entry.target, folder: null, index: 0 }]
        for (const directory of plan) {
          const folder = bundleDirectoryFolder(entry.source, directory.folder, directory.index ?? 0)
          const source = join(dir, 'files', folder)
          if (!(await pathExists(source))) continue
          try {
            // 0.9.0 · upstream 0.10.9 (#14): a copy pair whose real paths
            // contain one another would recurse into its own destination.
            if (await pathsIntersect(directory.target, source)) {
              report.fileSkips.push({ path: directory.target, reason: '目标目录与包内来源互含，已跳过文件复制（防递归）' })
              continue
            }
            const items = await fsp.readdir(directory.target)
            if (items.length > 0 && !options.overwriteFiles) {
              report.fileSkips.push({ path: directory.target, reason: '目标目录非空，已跳过文件复制' })
              continue
            }
            await fsp.cp(source, directory.target, { recursive: true, force: true })
            report.filesCopied += 1
          } catch (error) {
            report.warnings.push(`复制项目文件失败：${directory.target}（${error instanceof Error ? error.message : String(error)}）`)
          }
        }
      }
    }

    // 0.9.0 · upstream 0.10.2: oversized files never rode in the archive —
    // they were staged beside the bundle (`.large/`) with a manifest. Put
    // them back into their projects from there when present.
    if (options.includeFiles && (await pathExists(join(dir, 'large-files.json')))) {
      try {
        const largeIndex = JSON.parse(await fsp.readFile(join(dir, 'large-files.json'), 'utf8'))
        const largeRoot =
          options.largeDir && String(options.largeDir).trim()
            ? resolve(String(options.largeDir))
            : isZipPath(sourcePath)
              ? `${sourcePath.replace(/\.zip$/i, '')}.large`
              : `${trimSep(sourcePath)}.large`
        for (const item of Array.isArray(largeIndex?.entries) ? largeIndex.entries : []) {
          const workspaceId = String(item.workspaceId ?? '')
          const relative = String(item.path ?? '')
          const targetEntry = created.find((entry) => String(entry.source.id) === workspaceId)
          if (!isSafePathSegment(workspaceId) || !relative || !targetEntry) {
            report.largeFilesMissing.push({ ...item, reason: '清单项无对应项目，无法还原' })
            continue
          }
          const itemFolder = typeof item.folder === 'string' && item.folder ? item.folder : null
          const folder = itemFolder ?? bundleDirectoryFolder({ id: workspaceId }, null, 0)
          let baseTarget = targetEntry.target
          if (itemFolder) {
            const match = (targetEntry.directories ?? []).find(
              (directory) => bundleDirectoryFolder(targetEntry.source, directory.folder, directory.index ?? 0) === itemFolder,
            )
            if (match?.target) baseTarget = match.target
          }
          let from
          let to
          try {
            from = safeJoinUnder(join(largeRoot, 'files', folder), relative)
            to = safeJoinUnder(baseTarget, relative)
          } catch {
            report.largeFilesMissing.push({ ...item, reason: '清单路径非法，已跳过' })
            continue
          }
          if (!(await pathExists(from))) {
            report.largeFilesMissing.push({ ...item, reason: `未在 .large/ 中找到（期望位置：${from}）` })
            continue
          }
          await retryFs(() => fsp.mkdir(dirname(to), { recursive: true }), 'large-mkdir')
          await retryFs(() => fsp.copyFile(from, to), 'large-copy')
          report.largeFilesRestored += 1
        }
        if (report.largeFilesMissing.length > 0) {
          report.warnings.push(
            `${report.largeFilesMissing.length} 个超大文件未还原（未随包或 .large/ 缺失）：把文件按 large-files.json 里的期望位置放好后重新导入，或手工拷入目标项目。`,
          )
        }
      } catch (error) {
        report.warnings.push(`超大文件清单处理失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    if (options.includeAttachments && (await pathExists(join(dir, 'attachments')))) {
      try {
        await fsp.cp(join(dir, 'attachments'), join(dshHome(), 'attachments'), { recursive: true, force: true })
        report.attachments = true
      } catch (error) {
        report.warnings.push(`复制附件失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // 0.9.0 · upstream 0.6.0: a bundle with a plugin manifest can leave one
    // setup conversation listing the install commands (text only — nothing is
    // installed without the operator).
    if (options.pluginSetup === true && (await pathExists(join(dir, 'plugins.json')))) {
      try {
        report.pluginSetup = await createPluginSetupSession(dir)
      } catch (error) {
        report.warnings.push(`插件安装会话创建失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // 0.9.0 · upstream 0.7.0: persist what this import created so "undo"
    // survives a restart; sessions continued since are protected by counts.
    try {
      await writeLastImportRecord(sourcePath, report, sessionEventCounts)
    } catch (error) {
      report.warnings.push(`撤销记录写入失败（导入结果不受影响，仅「撤销上一次导入」不可用）：${error instanceof Error ? error.message : String(error)}`)
    }

    task.done += 1
    return report
  }

  // ── HTTP surface ─────────────────────────────────────────────────────────

  function sendJson(res, status, value) {
    const body = Buffer.from(JSON.stringify(value), 'utf8')
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }

  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 1_000_000) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  /**
   * 身份认证。宿主提供 `connection` 服务时必须用它：
   *   ctx.connection.admit({ headers }) 会校验浏览器签名凭据（或 API token），
   *   返回 `{}` 或 `{ rejection: 401 | 403 }`。
   * 没有该服务（老宿主）时退回 Origin 检查，并额外要求 Origin 存在——
   * 缺 Origin 的请求只可能来自非浏览器客户端。
   */
  /**
   * 身份认证。只认宿主的 `connection` 服务：
   *   - 0.2 宿主：`connection.requestRejection({ headers })` —— 宿主自带的
   *     Host/Origin 围栏 + 浏览器签名凭据（login-token cookie）校验，被拒 401/403；
   *   - 0.3 宿主：请求准入已经移到 WebServer 载体。注册路由用的是默认的
   *     `auth: 'required'`，handler 只会在 Host/Origin 与凭据校验通过后才执行，
   *     这里不能再拿只有 headers 的 ConnectionTrustRequest 重复 admit。
   * 没有这个服务就**直接拒绝**：Origin/Host 只是请求头，客户端可以随便写，
   * 不能当身份凭据用。迁移、回滚、清理这类会写盘的操作宁可不可用，也不可无认证。
   */
  function authenticate(req) {
    const connection = ctx.get('connection')
    if (!connection) return { status: 503, reason: 'unavailable' }
    try {
      if (typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers: req.headers })
        return rejection ? { status: rejection } : {}
      }
      if (typeof connection.admit === 'function') {
        // 0.3 moved admission into the WebServer carrier: our route is registered
        // with the default `auth: required`, so the handler is only reached after
        // Host/Origin and credential verification, with a live Peer. Re-checking
        // with a partial ConnectionTrustRequest here rejects valid browser
        // requests (0.3 needs url/socket facts we do not build), which made every
        // plugin route answer 401 on 0.3.0-rc.1.
        return {}
      }
      return { status: 503, reason: 'unavailable' }
    } catch {
      return { status: 401 }
    }
  }

  async function handler(req, res) {
    const auth = authenticate(req)
    if (auth.status) {
      const message =
        auth.reason === 'unavailable'
          ? '宿主未提供 connection 认证服务，已拒绝处理（不做无身份校验的迁移）'
          : auth.status === 401
            ? '需要先在 Harness 中登录（缺少或无效的浏览器凭据）'
            : '拒绝跨站请求'
      sendJson(res, auth.status, { error: message })
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const route = url.pathname.slice(ROUTE_PREFIX.length) || '/'
    try {
      if (req.method === 'GET' && route === '/inventory') {
        sendJson(res, 200, await inventory())
        return
      }
      if (req.method === 'GET' && route === '/preview') {
        const bundlePath = url.searchParams.get('path')
        const value = await preview(bundlePath)
        await savePrefs({ lastBundlePath: String(bundlePath ?? '') })
        sendJson(res, 200, value)
        return
      }
      if (req.method === 'GET' && route === '/check') {
        const bundlePath = url.searchParams.get('path')
        const value = await auditBundle(bundlePath)
        await savePrefs({ lastBundlePath: String(bundlePath ?? '') })
        sendJson(res, 200, value)
        return
      }
      if (req.method === 'POST' && route === '/bundle-upload') {
        sendJson(res, 200, await receiveBundleUpload(req))
        return
      }
      if (req.method === 'GET' && route === '/task') {
        sendJson(res, 200, taskView(url.searchParams.get('id')))
        return
      }
      if (req.method === 'POST' && route === '/export') {
        const body = await readJson(req)
        // Remember the operator's export destination (raw box value; empty
        // clears it back to "follow config.defaultOutDir") so the next visit
        // opens pre-filled. Only this browser route writes it — the model
        // tool never does — and update/dry-run exports write nothing new,
        // so neither may move the pointer.
        if (body && body.mode !== 'update' && body.dryRun !== true) {
          await savePrefs({ lastOutDir: typeof body.outDir === 'string' ? body.outDir : '' })
        }
        const task = startTask('export')
        runExport(task, body).then((result) => succeed(task, result)).catch((error) => fail(task, error))
        sendJson(res, 200, { taskId: task.id })
        return
      }
      if (req.method === 'POST' && route === '/import') {
        const body = await readJson(req)
        // Remember the operator's choices so the next import is one pick: the
        // explicit target here is the operator's own (never bundle-supplied).
        await savePrefs({
          lastImportRootDir: typeof body.rootDir === 'string' ? body.rootDir : '',
          lastBundlePath: typeof body.bundlePath === 'string' ? body.bundlePath : '',
        })
        const task = startTask('import')
        runImport(task, body).then((result) => succeed(task, result)).catch((error) => fail(task, error))
        sendJson(res, 200, { taskId: task.id })
        return
      }
      if (req.method === 'POST' && route === '/rollback') {
        sendJson(res, 200, await rollback(await readJson(req)))
        return
      }
      if (req.method === 'GET' && route === '/last-import') {
        sendJson(res, 200, await lastImportView())
        return
      }
      if (req.method === 'POST' && route === '/cleanup') {
        sendJson(res, 200, await cleanupWorkspaces(await readJson(req)))
        return
      }
      sendJson(res, 404, { error: '未知接口' })
    } catch (error) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }))

  // ── fork patch P1: model tools ──────────────────────────────────────────
  // The HTTP routes require browser credentials, so an agent can never drive
  // them; these tools run in-process with the Host's own identity instead.
  // Export is gated: without apply=true it only returns a dry-run plan.

  const renderJson = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  ctx.effect(() =>
    ctx.tools.register({
      name: 'dsh_migrate_status',
      description:
        'Read-only migration status: DSH home, migration bundle roots, existing bundles, workspace/session counts, and configured default export directory. Never writes files.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          properties: {
            home: { type: 'string' },
            migrationsDir: { type: 'string' },
            prefs: {},
            defaultOutDir: {},
            codeVersion: { type: 'integer' },
            workspaces: { type: 'integer' },
            sessions: { type: 'integer' },
            hasAttachments: { type: 'boolean' },
            bundles: { type: 'array', items: { type: 'object' } },
            excludes: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => renderJson(value),
      },
      async execute(_args, exec) {
        if (exec.signal.aborted) throw new Error('已取消')
        const inv = await inventory()
        return {
          home: inv.home,
          migrationsDir: inv.migrationsDir,
          prefs: await readPrefs(),
          defaultOutDir,
          codeVersion: inv.codeVersion,
          workspaces: inv.workspaces.length,
          sessions: inv.sessions.length,
          hasAttachments: inv.hasAttachments,
          bundles: inv.bundles,
          excludes: inv.excludes,
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'dsh_migrate_export',
      description:
        'Export DSH workspaces and session logs into a portable migration bundle — by default a single .zip on outDir (sync-drive friendly), or a folder with pack=false. Dry-run by default: returns the plan without writing; pass apply=true to actually write. mode=update incrementally refreshes an existing bundlePath (folder or .zip). Import/rollback stay UI-only on purpose.',
      parameters: {
        type: 'object',
        properties: {
          apply: { type: 'boolean', description: 'Actually write the bundle. false (default) returns the plan only.' },
          pack: {
            type: 'boolean',
            description:
              'Pack the sealed bundle into ONE .zip on outDir and clean local staging (default true) — ideal for sync drives. pack:false writes the folder bundle. Updates keep the target form.',
          },
          outDir: {
            type: 'string',
            description: 'Directory that will contain the bundle. Defaults to config.defaultOutDir, then ~/.dsh/migrations.',
          },
          mode: { type: 'string', enum: ['full', 'update'], description: 'full creates a new bundle; update refreshes bundlePath in place.' },
          bundlePath: { type: 'string', description: 'Existing bundle (folder or .zip); required when mode is update.' },
          includeFiles: {
            type: 'boolean',
            description: 'Also copy project files into the bundle (full export defaults false; update inherits the bundle’s own scope when omitted).',
          },
          includeAttachments: {
            type: 'boolean',
            description: 'Also copy ~/.dsh/attachments into the bundle (full export defaults false; update inherits the bundle’s own scope when omitted).',
          },
          attachmentsMode: {
            type: 'string',
            enum: ['referenced', 'all'],
            description:
              'referenced packs only the attachments the exported sessions reference; all copies the whole library (full export defaults referenced; update inherits the bundle’s own scope when omitted).',
          },
          includePlugins: {
            type: 'boolean',
            description: 'Also record the source profile plugin list as plugins.json (records only, never installs). Default false; updates keep the bundle state.',
          },
          oversizedOutside: {
            type: 'boolean',
            description: 'Stage files over 4 GiB beside the bundle (.large/) instead of packing them (FAT32 compat). Default false — oversized files ride in the ZIP64 archive; updates inherit the bundle’s policy when omitted.',
          },
          carryDirectories: {
            type: 'object',
            description: 'Per-workspace carried directory indexes for a full export ({ workspaceId: [0, 1, …] }); index 0 (main) is always carried. Omitted = carry every directory; updates inherit the bundle’s selection when omitted.',
          },
          workspaceIds: { type: 'array', items: { type: 'string' }, description: 'Restrict the export to these workspace ids; default all.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            dryRun: { type: 'boolean' },
            applied: { type: 'boolean' },
            path: { type: 'string' },
            outRoot: { type: 'string' },
            mode: { type: 'string' },
            sessions: { type: 'integer' },
            sessionsSkipped: { type: 'array', items: { type: 'object' } },
            sessionsUnexported: { type: 'array', items: { type: 'object' } },
            sessionsReused: { type: 'integer' },
            sessionsUpdated: { type: 'integer' },
            eventsAdded: { type: 'integer' },
            sessionsWouldReuse: { type: 'integer' },
            workspaces: { type: 'integer' },
            bytes: { type: 'integer' },
            seal: { type: 'object' },
            packed: { type: 'boolean' },
            zip: { type: 'object' },
            largeFiles: { type: 'object' },
            notCarried: { type: 'object' },
            plugins: { type: 'integer' },
            warnings: { type: 'array', items: { type: 'string' } },
          },
        },
        render: (_args, value) => renderJson(value),
      },
      async execute(rawArgs, exec) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        if (exec.signal.aborted) throw new Error('已取消')
        const mode = args.mode === 'update' ? 'update' : 'full'
        if (mode === 'update' && !(args.bundlePath && String(args.bundlePath).trim())) {
          throw new Error("mode='update' 需要 bundlePath（已有迁移包目录）")
        }
        const options = {
          dryRun: args.apply !== true,
          pack: args.pack !== false,
          outDir: typeof args.outDir === 'string' ? args.outDir : '',
          mode,
          bundlePath: typeof args.bundlePath === 'string' ? args.bundlePath : '',
          // Omitted means "keep the bundle's own scope" on update — mapping it
          // to false silently stripped files/ and attachments/ already in the
          // bundle (0.9.1 fix; same rule as includePlugins below).
          includeFiles: args.includeFiles === true ? true : args.includeFiles === false ? false : undefined,
          includeAttachments: args.includeAttachments === true ? true : args.includeAttachments === false ? false : undefined,
          attachmentsMode:
            args.attachmentsMode === 'all' ? 'all' : args.attachmentsMode === 'referenced' ? 'referenced' : undefined,
          // Omitted means "keep the bundle's own state" on update — mapping it
          // to false would silently delete an existing plugins.json.
          includePlugins: args.includePlugins === true ? true : args.includePlugins === false ? false : undefined,
          oversizedOutside: args.oversizedOutside === true ? true : args.oversizedOutside === false ? false : undefined,
          carryDirectories:
            args.carryDirectories && typeof args.carryDirectories === 'object' && !Array.isArray(args.carryDirectories) ? args.carryDirectories : undefined,
          workspaceIds: Array.isArray(args.workspaceIds) ? args.workspaceIds.map(String) : undefined,
        }
        const task = startTask('export')
        try {
          const result = await runExport(task, options)
          succeed(task, result)
          return { applied: !options.dryRun, ...result }
        } catch (error) {
          fail(task, error)
          throw error
        }
      },
    }),
  )

  ctx.effect(() => () => {
    tasks.clear()
  })
}
