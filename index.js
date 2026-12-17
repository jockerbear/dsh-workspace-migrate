import { promises as fsp, createReadStream, createWriteStream } from 'node:fs'
import { join, resolve, basename, dirname, sep } from 'node:path'
import { homedir, hostname, platform, tmpdir } from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { zipDirectory, zipExtract, zipReadEntry, zipCountEntries } from './zipfs.js'

/**
 * Host half of the migration plugin: exports the three durable layers of a
 * Harness install (workspace registry, session logs, project files) into one
 * portable folder, and replays that folder on another machine through the
 * public `sessionPersistence` / `workspaceRegistry` services.
 */

const ROUTE_PREFIX = '/api/dsh-migrate'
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
    return /\.zip$/i.test(String(path ?? '').trim())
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
   */
  async function walkFiles(root, skipNames, onCredential) {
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

  /** A filesystem-safe single path segment derived from a project title. */
  function safeSegment(value, fallback) {
    const cleaned = String(value ?? '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '')
    return cleaned.length > 0 ? cleaned.slice(0, 80) : String(fallback ?? 'workspace')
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
    const key = normalKey(path)
    return targets.some((entry) => {
      const root = normalKey(entry.target)
      return key === root || key.startsWith(root + '\\') || key.startsWith(root + '/')
    })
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
        if (size > MAX_UPLOAD_BYTES) fail(new Error('迁移包超过 4 GiB；zip64 包不受支持'))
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
      path: workspace.path,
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
      throw new Error(`迁移包不存在或不完整（缺少 manifest.json）：${dir}`)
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
    return withBundleDir(bundlePath, (dir) => previewInDir(dir))
  }

  async function previewInDir(dir) {
    const manifest = await readManifest(dir)
    let workspaces = []
    try {
      const doc = JSON.parse(await fsp.readFile(join(dir, 'workspaces.json'), 'utf8'))
      workspaces = (doc.workspaces ?? []).map((workspace) => ({
        id: workspace.id,
        path: workspace.path,
        title: workspace.title,
        sessions: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0,
        hasFiles: true,
      }))
    } catch {
      workspaces = []
    }
    const sizes = {}
    for (const workspace of workspaces) {
      const files = join(dir, 'files', safeName(workspace.id))
      sizes[workspace.id] = (await pathExists(files)) ? await dirSize(files) : 0
    }
    return {
      path: dir,
      createdAt: manifest.createdAt ?? null,
      formatVersion: manifest.formatVersion ?? null,
      source: manifest.source ?? {},
      excludes: manifest.excludes ?? [],
      sessions: Array.isArray(manifest.sessions) ? manifest.sessions.length : 0,
      workspaces: workspaces.map((workspace) => ({ ...workspace, bytes: sizes[workspace.id] ?? 0 })),
      attachments: await pathExists(join(dir, 'attachments')),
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
    const scratch = { staging: null, zipLocal: null, unverifiedZip: null }
    try {
      return await runExportCore(task, options, scratch)
    } finally {
      if (scratch.staging) await dropStaging(scratch.staging)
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
        await readManifest(dir)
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
    const workspaceDoc = {
      version: 1,
      order: selected.map((workspace) => String(workspace.id)),
      workspaces: selected.map((workspace) => ({
        id: String(workspace.id),
        path: workspace.path,
        title: workspace.title,
        createdAt: workspace.createdAt ?? null,
        sessionIds: [...workspace.sessionIds].map(String).filter((id) => includedIds.has(id)),
      })),
      archived: sets.archived.filter((id) => includedIds.has(id)),
      pinned: sets.pinned.filter((id) => includedIds.has(id)),
    }
    await retryFs(() => fsp.writeFile(join(dir, 'workspaces.json'), JSON.stringify(workspaceDoc, null, 2)), 'workspaces.json')

    const fileWarnings = []
    // Guard against packaging the bundle into itself: compare against the
    // FINAL destination (zip location or folder bundle), never the staging dir.
    const outKey = normalKey(finalZip ? dirname(finalZip) : dir)
    const filesState = {}
    let filesCopied = 0
    let filesUnchanged = 0
    let filesRemoved = 0
    let bytesCopied = 0
    // Project-local credential files withheld from the bundle (relative paths,
    // deduplicated across workspaces and retries). Reported once in warnings.
    const credentialSkips = new Set()
    const recordCredentialSkip = (relative) => credentialSkips.add(String(relative))
    for (const workspace of selected) {
      if (!options.includeFiles) break
      const source = workspace.path
      if (!(await pathExists(source))) {
        fileWarnings.push(`跳过不存在的项目目录：${workspace.title}（${source}）`)
        task.done += 1
        continue
      }
      const sourceKey = normalKey(source)
      if (outKey === sourceKey || outKey.startsWith(sourceKey + '\\') || outKey.startsWith(sourceKey + '/')) {
        fileWarnings.push(`导出目录位于项目「${workspace.title}」内部，已跳过它的文件复制，避免把导出包复制进自己`)
        task.done += 1
        continue
      }
      const dest = join(dir, 'files', safeName(workspace.id))
      const current = await walkFiles(source, excludes, recordCredentialSkip)
      if (updating) {
        const previousFiles = previousState.files?.[workspace.id] ?? {}
        for (const [relative, info] of current) {
          const before = previousFiles[relative]
          let target
          try {
            target = safeJoinUnder(dest, relative)
          } catch {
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
      } else {
        await retryFs(
          () =>
            fsp.cp(source, dest, {
              recursive: true,
              force: true,
              filter: (entry) => {
                if (normalKey(entry) === normalKey(source)) return true
                const name = basename(entry)
                // Defence in depth: walkFiles already reports+skips credentials,
                // but the bulk copy must never carry one either.
                if (isCredentialFile(name)) return false
                return !excludes.has(name.toLowerCase())
              },
            }),
          'files-cp',
        )
        filesCopied += current.size
        for (const info of current.values()) bytesCopied += info[0]
      }
      filesState[workspace.id] = Object.fromEntries(current)
      task.done += 1
      task.message = updating
        ? `增量更新：${workspace.title}（变更 ${filesCopied}，未变 ${filesUnchanged}）`
        : `已复制项目文件：${workspace.title}`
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
    if (updating) {
      for (const oldId of Object.keys(previousState.files ?? {})) {
        if (filesState[oldId]) continue
        // Fork audit fix (SEC-01): ids come from state.json — validate before rm.
        if (!isSafePathSegment(oldId)) {
          fileWarnings.push(`增量清理跳过非法项目 id：${oldId}`)
          continue
        }
        await retryFs(() => fsp.rm(join(dir, 'files', safeName(oldId)), { recursive: true, force: true }), 'files-remove-tree')
      }
    }

    let attachmentsBytes = 0
    const attachmentsRoot = join(home, 'attachments')
    if (options.includeAttachments && (await pathExists(attachmentsRoot))) {
      await retryFs(() => fsp.cp(attachmentsRoot, join(dir, 'attachments'), { recursive: true, force: true }), 'attachments-cp')
      attachmentsBytes = await dirSize(join(dir, 'attachments'))
    }

    const filesBytes = await dirSize(join(dir, 'files'))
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
      },
      formatVersion: pickFormatVersion(snapshots),
      options: {
        includeFiles: Boolean(options.includeFiles),
        includeAttachments: Boolean(options.includeAttachments),
      },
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
        return JSON.parse(zstd.zstdDecompressSync(buffer).toString('utf8'))
      }
      return JSON.parse(buffer.toString('utf8'))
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

  async function rollback(payload) {
    const workspaceIds = Array.isArray(payload.workspaceIds) ? payload.workspaceIds.map(String) : []
    const sessionIds = Array.isArray(payload.sessionIds) ? payload.sessionIds.map(String) : []
    const result = { workspaces: [], sessions: [] }
    for (const id of workspaceIds) {
      if (!createdWorkspaces.has(id)) {
        result.workspaces.push({ id, refused: '不是本次运行创建的项目，已拒绝删除' })
        continue
      }
      try {
        result.workspaces.push({ id, removed: await ctx.workspaceRegistry.delete(id) })
      } catch (error) {
        result.workspaces.push({ id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const root = join(dshHome(), 'sessions')
    for (const id of sessionIds) {
      if (!createdSessions.has(id)) {
        result.sessions.push({ id, refused: '不是本次运行导入的会话，已拒绝删除' })
        continue
      }
      try {
        result.sessions.push({ id, removed: await removeSessionDirs(root, id) })
      } catch (error) {
        result.sessions.push({ id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return result
  }

  async function cleanupWorkspaces(payload) {
    const only = Array.isArray(payload.workspaceIds) ? payload.workspaceIds.map(String) : null
    const removed = []
    for (const workspace of ctx.workspaceRegistry.list()) {
      const id = String(workspace.id)
      if (only && !only.includes(id)) continue
      // Only registrations that point at nothing and hold nothing are safe to drop.
      if (workspace.sessionIds.length > 0) continue
      if (await pathExists(workspace.path)) continue
      try {
        removed.push({ id, path: workspace.path, removed: await ctx.workspaceRegistry.delete(id) })
      } catch (error) {
        removed.push({ id, path: workspace.path, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { removed }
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

  // ── incremental re-import (0.7.0) ────────────────────────────────────────
  // A historical session that was re-activated on the source machine keeps its
  // id but grows. The bundle therefore carries a longer log; the destination
  // must append the unseen tail instead of skipping the id. Only a strict
  // prefix match is accepted (fast-forward), so a diverged local log — for
  // example one that was resumed here too — is never overwritten, truncated or
  // interleaved. Prefix identity uses seq/type/time: path rewriting mutates
  // event.data only and must never make the same lineage look different.
  function lineageKey(event) {
    return `${event?.seq}\u0000${event?.type}\u0000${event?.time}`
  }

  function firstLineageMismatch(localEvents, bundleEvents, length) {
    const limit = Math.min(length, localEvents.length, bundleEvents.length)
    for (let index = 0; index < limit; index += 1) {
      const local = localEvents[index]
      const bundled = bundleEvents[index]
      if (local?.seq !== index || bundled?.seq !== index) return index
      if (lineageKey(local) !== lineageKey(bundled)) return index
    }
    return -1
  }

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

  // Event vocabulary of the running DSH build (0.3.0-rc.1). `append` only
  // checks the envelope and seq contiguity; the read path refuses an unknown
  // type unless the event is marked `ignorable`, so an append could otherwise
  // make an existing session unreadable. Unknown-but-ignorable events are the
  // documented forward-compatibility mechanism and stay allowed.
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

  /** Describe why a tail batch must not be appended, or null when it is safe. */
  function invalidAppendTail(events) {
    for (const event of events) {
      if (!event || typeof event.type !== 'string') return '事件缺少类型'
      if (typeof event.seq !== 'number' || typeof event.time !== 'number') return '事件信封缺少 seq/time'
      if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return '事件 data 不是对象'
      if (event.type === 'session/end-seed') return '禁止追加 fork 继承标记'
      if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true) return `未知事件类型 ${event.type}`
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
    const mismatch = firstLineageMismatch(localEvents, bundleEvents, Math.min(localCount, bundleCount))
    if (mismatch >= 0) {
      return { outcome: 'conflict', reason: `两端已分叉（第 ${mismatch + 1} 个事件不一致），未改动本机` }
    }
    if (localCount === bundleCount) return { outcome: 'upToDate', total: localCount }
    if (localCount > bundleCount) {
      return {
        outcome: 'localNewer',
        reason: `本机较新（本机 ${localCount} 个事件 / 包内 ${bundleCount} 个），未改动本机`,
      }
    }
    const tail = bundleEvents.slice(localCount)
    if (tail.length === 0) return { outcome: 'upToDate', total: localCount }
    if (tail[0]?.seq !== localCount) {
      return { outcome: 'conflict', reason: `事件序号不连续（本机 ${localCount} 个事件，包内从 ${tail[0]?.seq} 起）` }
    }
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
    // Constructing the candidate log with DSH's own Session validates every
    // event payload (the read path is stricter than the append path), so a
    // bundle cannot poison a readable session with a malformed known type.
    const candidateError = await validateCandidateLog(local.header, [...local.events, ...tail], local.inheritedEventCount ?? 0)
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
      if (currentEvents.length !== localCount || firstLineageMismatch(currentEvents, bundleEvents, localCount) >= 0) {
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
        if (afterEvents.length !== bundleCount || firstLineageMismatch(afterEvents, bundleEvents, bundleCount) >= 0) {
          throw flushError
        }
      }
      return { outcome: 'updated', appended: tail.length, total: bundleCount, rewritten, attachmentGap }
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
    return withBundleDir(bundlePath, (dir) => auditBundleInDir(dir))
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
    const sourcePath = resolve(String(options.bundlePath))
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
    const targets = []
    const usedTargets = new Set()
    for (const workspace of workspaceDoc.workspaces ?? []) {
      const explicit = Object.prototype.hasOwnProperty.call(remapInput, workspace.path)
        ? String(remapInput[workspace.path] ?? '').trim()
        : ''
      let target
      if (explicit) {
        target = resolve(normalizeTargetPath(explicit))
      } else if (rootDir) {
        const base = safeSegment(workspace.title || basename(workspace.path), workspace.id)
        let candidate = join(rootDir, base)
        let suffix = 2
        while (usedTargets.has(normalKey(candidate))) {
          candidate = join(rootDir, `${base}-${suffix}`)
          suffix += 1
        }
        target = candidate
      } else {
        // Fork audit fix (SEC-02): the bundled workspace.path is data from the
        // bundle, not a decision by this machine's operator. Writing there by
        // default let a crafted bundle choose any destination. Require the
        // operator to name a new root (or explicit per-project targets) instead.
        throw new Error('未指定导入目标：请填写「新根目录」（rootDir）或为每个项目提供显式目标（remap），拒绝默认写入迁移包内记录的原始路径')
      }
      usedTargets.add(normalKey(target))
      targets.push({ source: workspace, target })
    }

    const pairs = []
    for (const entry of targets) {
      if (entry.source.path === entry.target) continue
      pairs.push({ from: entry.source.path, to: entry.target })
    }
    for (const [from, to] of Object.entries(remapInput)) {
      if (!from || !to || String(from).trim() === String(to).trim()) continue
      if (targets.some((entry) => normalKey(entry.source.path) === normalKey(from))) continue
      pairs.push({ from: String(from), to: String(to) })
    }
    pairs.sort((a, b) => normalKey(b.from).length - normalKey(a.from).length)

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
    const willInstallAttachments = Boolean(options.includeAttachments) && (await pathExists(join(dir, 'attachments')))

    const snapshots = await ctx.sessionPersistence.list()
    const localVersion = pickFormatVersion(snapshots)
    const bundleVersion = typeof manifest.formatVersion === 'number' ? manifest.formatVersion : null
    const formatMismatch = bundleVersion !== null && typeof localVersion === 'number' && bundleVersion !== localVersion
    if (formatMismatch) {
      report.warnings.push(
        `迁移包会话格式 v${bundleVersion} 与本机 v${localVersion} 不同；每个会话会先经 DSH 构造器试校验，无法读取的会话跳过，建议两台机器使用同一版本的 DSH。`,
      )
    }

    const preOrder = ctx.workspaceRegistry.list().map((workspace) => String(workspace.id))
    const preExisting = new Set(preOrder)
    const created = []
    task.total = (workspaceDoc.workspaces ?? []).length + (manifest.sessions ?? []).length + 2

    for (const entry of targets) {
      try {
        await fsp.mkdir(entry.target, { recursive: true })
        const entity = await ctx.workspaceRegistry.create(entry.target, entry.source.title)
        if (entry.source.title && entity.title !== entry.source.title && !preExisting.has(String(entity.id))) {
          try {
            await entity.setTitle(entry.source.title)
          } catch {
            /* rename is cosmetic; keep the created title */
          }
        }
        created.push({ source: entry.source, entity, target: entry.target })
        if (!preExisting.has(String(entity.id))) createdWorkspaces.add(String(entity.id))
        report.workspaces.push({ id: String(entity.id), path: entry.target, title: entity.title, from: entry.source.path })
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
            pairs,
            options,
            willInstallAttachments,
            formatMismatch,
          })
          if (decision.outcome === 'updated') {
            report.sessionsUpdated += 1
            report.eventsAppended += decision.appended
            report.updatedSessions.push({ id, appended: decision.appended, total: decision.total })
            report.rewritten += decision.rewritten
            if (decision.attachmentGap) {
              report.missingAttachments += 1
              report.attachmentGaps.push({ id, ...decision.attachmentGap })
            }
            // The updated session may belong to a workspace created by this run.
            const mappedCwd = document.header?.cwd ? mapPath(String(document.header.cwd), pairs) : ''
            const match = mappedCwd
              ? created.find((entry) => normalKey(mappedCwd) === normalKey(entry.target))
              : undefined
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
          } else if (decision.outcome === 'upToDate') {
            report.sessionsUpToDate += 1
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
          header.cwd = mapPath(header.cwd, pairs)
          if (pairs.length > 0 && isUnderTargets(header.cwd, targets)) {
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
        if (options.rewritePaths !== false && pairs.length > 0) {
          const stats = { count: 0 }
          for (const event of events) {
            if (event && event.data && typeof event.data === 'object') {
              event.data = rewritePaths(event.data, pairs, stats)
            }
          }
          report.rewritten += stats.count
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
        report.sessionsImported += 1
        report.importedSessions.push(id)

        const match = created.find((entry) => normalKey(header.cwd ?? '') === normalKey(entry.target))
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
        const source = join(dir, 'files', safeName(entry.source.id))
        if (!(await pathExists(source))) continue
        try {
          const items = await fsp.readdir(entry.target)
          if (items.length > 0 && !options.overwriteFiles) {
            report.fileSkips.push({ path: entry.target, reason: '目标目录非空，已跳过文件复制' })
            continue
          }
          await fsp.cp(source, entry.target, { recursive: true, force: true })
          report.filesCopied += 1
        } catch (error) {
          report.warnings.push(`复制项目文件失败：${entry.target}（${error instanceof Error ? error.message : String(error)}）`)
        }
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
          includeFiles: { type: 'boolean', description: 'Also copy project files into the bundle (default false).' },
          includeAttachments: { type: 'boolean', description: 'Also copy ~/.dsh/attachments into the bundle (default false).' },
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
          includeFiles: args.includeFiles === true,
          includeAttachments: args.includeAttachments === true,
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
