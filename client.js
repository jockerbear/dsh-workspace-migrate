window.__ModuleLoader__.load({
  id: 'dsh-workspace-migrate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const NS = 'dsh-migrate'
    const API = '/api/dsh-migrate'

    const ZH = {
      title: '备份与迁移',
      subtitle: '把工作区、项目成果和对话内容打包带走，在新电脑上还原。导出在旧电脑做，导入在新电脑做。',
      tabExport: '导出（旧电脑）',
      tabImport: '导入（新电脑）',
      projects: '工作区',
      projectsHint: '选中的工作区会连同归属的会话一起打包；子会话会自动带上。',
      selectAll: '全选',
      selectNone: '清空',
      sessionCount: '个会话',
      files: '同时打包项目文件',
      filesHint: '排除 node_modules、.git 等可重建目录。',
      attachments: '同时打包图片附件',
      pack: '压缩为单文件 zip（推荐）',
      packHint: '同步盘只放 1 个压缩包 + 1 行哈希，推送/拉取出错概率最小；导入时自动解压。取消勾选则输出文件夹形态。',
      largeOutside: '超大文件不进包（兼容 FAT32）',
      largeOutsideHint: '新导出时超过 4 GiB 的文件默认直接打进迁移包（ZIP64）；勾选后放包旁 .large/ 目录，适合 FAT32 U 盘或旧解压工具。增量更新沿用原包策略。',
      carryHint: '附加目录默认全部携带文件；取消勾选则只迁移会话与路径映射，文件需自行同步（差额写入 not-carried.json 清单）。',
      notCarriedBadge: '未携带文件',
      notCarriedSummary: '以下目录的文件未随包携带：目标目录照常创建，内容请按清单自行同步',
      outDir: '导出位置',
      outDirHint: '留空则写到导出默认目录（见输入框提示）；导出后会记住本次填写，下次自动填入。',
      startExport: '开始导出',
      exportRunning: '正在导出…',
      exportDone: '导出完成',
      exportFailed: '导出失败',
      bundlePath: '迁移包路径',
      loadPreview: '读取迁移包',
      recent: '最近导出',
      preview: '迁移包内容',
      source: '来源',
      createdAt: '创建时间',
      formatVersion: '日志格式',
      sessions: '会话',
      remap: '路径映射',
      remapHint: '每个项目的目标路径；留空则使用上面的「新根目录」派生。安全默认：不写迁移包记录的原始路径——新根与逐项映射至少填一项，否则拒绝导入。目录不存在会自动创建。',
      from: '原路径',
      extraDirectory: '附加目录',
      to: '新路径',
      importFiles: '导入项目文件',
      overwrite: '目标目录非空时仍覆盖',
      startImport: '开始导入',
      importRunning: '正在导入…',
      importDone: '导入完成',
      importFailed: '导入失败',
      report: '结果',
      imported: '已导入会话',
      skipped: '跳过',
      updated: '增量更新',
      eventsAppended: '追加事件',
      upToDate: '已最新',
      mergeExisting: '增量更新已存在的会话（仅快进合并）',
      mergeExistingHint: '同一个会话在旧电脑上继续聊过：本机只停在旧内容时追加新事件；两端都继续过则跳过，绝不覆盖本机。追加无法用「撤销这次导入」回退。',
      mergeNotUndoable: '增量追加的事件无法撤销',
      seeded: '保留继承前缀的 fork 会话',
      warnings: '提醒',
      undo: '撤销这次导入',
      undoConfirm: '将删除本次导入创建的项目登记和会话文件，确定吗？',
      undone: '已撤销本次导入',
      refused: '拒绝',
      update: '增量更新已有迁移包',
      updateHint: '只复制新增或修改过的文件，未变化的文件与会话直接复用。适合同一个包反复同步。',
      updateNow: '开始增量更新',
      reused: '复用会话',
      copied: '复制文件',
      unchanged: '未变',
      removed: '已删除',
      importRoot: '导入到（新根目录）',
      importRootHint: '每个项目会自动建一个以项目名命名的子文件夹；下面每一行仍可单独改。必填其一：新根或逐项映射。默认沿用上次填写的地址。',
      chooseBundle: '选择迁移包…',
      bundleNotChosen: '未选择迁移包',
      bundleHint: '点「选择迁移包」从文件对话框选 .zip，或选文件夹形态的迁移包；需要时也可手动填写路径。',
      bundleDialogHint: '选 .zip 会先拷到本机（不写同步盘）再读取；文件夹形态用「选择文件夹」。',
      chooseZip: '选择 .zip 文件…',
      chooseFolder: '选择文件夹…',
      chooseRoot: '选择目录…',
      manualPath: '手动填写路径',
      manualPathHide: '收起手动填写',
      uploading: '正在拷贝迁移包…',
      cancel: '取消',
      rewritePaths: '重写对话里提到的旧路径',
      rewritePathsHint: '工具调用与结果中的旧绝对路径会换成新路径，续聊时模型才找得到文件。',
      rewrittenPaths: '重写路径',
      ungrouped: '未归属项目的会话',
      cleaned: '已清理失效项目',
      cleanup: '清理失效项目',
      checkup: '导入前体检',
      checkupRunning: '正在检查…',
      refs: '附件引用',
      missingRefs: '缺失',
      attachmentAdvice: '建议',
      missingAttachments: '缺失附件的会话',
      noBundles: '还没有迁移包。先在旧电脑上导出。',
      loading: '加载中…',
      empty: '没有数据',
      bytes: '大小',
      close: '关闭',
      refreshList: '刷新列表',
      reconnecting: '连接中断，正在重连…（任务仍在运行）',
      startNetworkFailed: '无法连接服务，未能确认任务是否已启动，请稍后重试。',
      networkLost: '连接中断，请稍后重试',
      pickerUnavailable: '此环境不支持目录选择，请手动输入路径',
      modelRoute: '把会话路由到本机默认模型（推荐）',
      modelRouteHint: '导入后把会话的模型路由落到本机当前默认模型，续聊才不会因为旧机器的 provider 配置鉴权失败；取消勾选则原样保留旧路由。',
      pluginSetup: '创建插件安装会话（只写命令、不执行安装）',
      attachmentsReferenced: '只打包会话引用到的附件（推荐）',
      attachmentsReferencedHint: '只带被引用的附件可大幅缩小迁移包，取消则整库全量打包（旧行为）。',
      includePlugins: '包含插件清单（只记录，不执行安装）',
      undoLast: '撤销上一次导入',
      undoLastNone: '没有可撤销的导入记录',
      undoLastRecord: '上次导入',
      pluginManifest: '插件清单',
      modelRoutesAdjusted: '会话已路由到本机模型',
      developerHeaderSeqCleared: '清理悬空 headerSeq',
      largeFilesRestored: '超大文件还原',
      largeFilesMissing: '超大文件缺失',
      pluginSetupDone: '插件安装会话已创建',
    }
    const EN = {
      title: 'Backup and Migration',
      subtitle: 'Package workspaces, project files, and conversations, then restore them on the new machine. Export on the old computer, import on the new one.',
      tabExport: 'Export (old computer)',
      tabImport: 'Import (new computer)',
      projects: 'Workspaces',
      projectsHint: 'Selected workspaces carry their sessions; sub-sessions are included automatically.',
      selectAll: 'All',
      selectNone: 'None',
      sessionCount: 'sessions',
      files: 'Include project files',
      filesHint: 'Skips rebuildable directories such as node_modules and .git.',
      attachments: 'Include image attachments',
      pack: 'Pack as a single .zip (recommended)',
      packHint: 'Puts one archive plus a one-line hash on the sync drive — the smallest push/pull error surface. Import extracts it automatically. Clear to write a folder bundle instead.',
      largeOutside: 'Keep oversized files outside the bundle (FAT32)',
      largeOutsideHint: 'New exports pack files over 4 GiB into the ZIP64 bundle by default; checking stages them in a .large/ folder beside it instead. Updates keep the bundle’s own policy.',
      carryHint: 'Extra directories carry their files by default; uncheck to migrate sessions and path mappings only (a not-carried.json list records the gap).',
      notCarriedBadge: 'files not carried',
      notCarriedSummary: 'Files for these directories did not travel: targets are still created — sync the contents yourself per the list',
      outDir: 'Export location',
      outDirHint: 'Empty writes to the default export directory (shown in the field); your entry is remembered and pre-filled next time.',
      startExport: 'Start export',
      exportRunning: 'Exporting…',
      exportDone: 'Export finished',
      exportFailed: 'Export failed',
      bundlePath: 'Bundle path',
      loadPreview: 'Read bundle',
      recent: 'Recent exports',
      preview: 'Bundle contents',
      source: 'Source',
      createdAt: 'Created',
      formatVersion: 'Log format',
      sessions: 'Sessions',
      remap: 'Path mapping',
      remapHint: 'Target path per project; leave empty to derive it from the new root above. Safety default: never writes to the bundle-recorded original paths — provide a root or per-row targets, otherwise the import is refused. Missing folders are created.',
      from: 'From',
      extraDirectory: 'Extra directory',
      to: 'To',
      importFiles: 'Import project files',
      overwrite: 'Overwrite when the target folder is not empty',
      startImport: 'Start import',
      importRunning: 'Importing…',
      importDone: 'Import finished',
      importFailed: 'Import failed',
      report: 'Result',
      imported: 'Sessions imported',
      skipped: 'Skipped',
      updated: 'sessions updated',
      eventsAppended: 'events appended',
      upToDate: 'up to date',
      mergeExisting: 'Update existing sessions (fast-forward only)',
      mergeExistingHint: 'When the same session was resumed on the old computer, its new events are appended as long as this machine still holds the older prefix. If both sides were resumed, it is skipped instead of overwritten. Appended events cannot be undone.',
      mergeNotUndoable: 'Appended events cannot be undone',
      seeded: 'Seeded forks preserved',
      warnings: 'Notes',
      undo: 'Undo this import',
      undoConfirm: 'This deletes the workspace registrations and session files created by this import. Continue?',
      undone: 'Import undone',
      refused: 'refused',
      update: 'Update an existing bundle',
      updateHint: 'Copies only added or changed files and reuses unchanged sessions, so repeated syncs stay cheap.',
      updateNow: 'Start incremental update',
      reused: 'sessions reused',
      copied: 'files copied',
      unchanged: 'unchanged',
      removed: 'removed',
      importRoot: 'Import into (new root)',
      importRootHint: 'Each project gets a subfolder named after it; every row below can still be edited. Required: a root or a target per row. The last used address is remembered.',
      chooseBundle: 'Choose bundle…',
      bundleNotChosen: 'No bundle selected',
      bundleHint: 'Choose a .zip through the file dialog, pick a folder bundle, or type a path manually.',
      bundleDialogHint: 'A chosen .zip is copied to this machine first (never the sync drive), then read. Folder bundles use “Choose folder”.',
      chooseZip: 'Choose .zip file…',
      chooseFolder: 'Choose folder…',
      chooseRoot: 'Choose folder…',
      manualPath: 'Type a path manually',
      manualPathHide: 'Hide manual input',
      uploading: 'Copying bundle…',
      cancel: 'Cancel',
      rewritePaths: 'Rewrite old paths mentioned in conversations',
      rewritePathsHint: 'Absolute paths inside tool calls and results are replaced with the new ones, so a resumed conversation finds its files.',
      rewrittenPaths: 'paths rewritten',
      ungrouped: 'sessions not attached to a project',
      cleaned: 'stale projects removed',
      cleanup: 'Clean up stale projects',
      checkup: 'Pre-flight check',
      checkupRunning: 'Checking…',
      refs: 'attachment refs',
      missingRefs: 'missing',
      attachmentAdvice: 'Advice',
      missingAttachments: 'sessions with missing attachments',
      noBundles: 'No bundle yet. Export on the old computer first.',
      loading: 'Loading…',
      empty: 'Nothing here',
      bytes: 'Size',
      close: 'Close',
      refreshList: 'Refresh list',
      reconnecting: 'Connection lost, reconnecting… (the task is still running)',
      startNetworkFailed: 'Cannot reach the service, and whether the task started is unknown. Try again later.',
      networkLost: 'Connection interrupted, please try again later',
      pickerUnavailable: 'Directory picking is unavailable here; type the path manually',
      modelRoute: 'Route sessions to this machine’s default model (recommended)',
      modelRouteHint: 'After import, session model routing lands on this machine’s current default model, so a resumed chat will not fail on the old machine’s provider credentials. Clear to keep the bundled routing as-is.',
      pluginSetup: 'Create a plugin-installation session (writes commands only, never installs)',
      attachmentsReferenced: 'Pack only attachments referenced by sessions (recommended)',
      attachmentsReferencedHint: 'Only referenced attachments shrink the migration bundle a lot; clear to pack the whole attachment store (the old behavior).',
      includePlugins: 'Include the plugin manifest (recorded only, never installed)',
      undoLast: 'Undo the last import',
      undoLastNone: 'No previous import to undo',
      undoLastRecord: 'Last import',
      pluginManifest: 'Plugin manifest',
      modelRoutesAdjusted: 'Sessions routed to this machine’s model',
      developerHeaderSeqCleared: 'Dangling headerSeq cleared',
      largeFilesRestored: 'Large files restored',
      largeFilesMissing: 'Large files missing',
      pluginSetupDone: 'Plugin-installation session created',
    }

    const C = {
      page: { padding: '26px 30px 48px', maxWidth: 860, display: 'flex', flexDirection: 'column', gap: 18 },
      h1: { margin: 0, fontSize: 19, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      sub: { margin: '6px 0 0', fontSize: 13, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      tabs: { display: 'flex', gap: 6, borderBottom: '1px solid var(--dsw-alias-border-l1)' },
      tab: {
        appearance: 'none', border: 'none', background: 'transparent', cursor: 'pointer',
        padding: '9px 12px', fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-secondary)',
        borderBottom: '2px solid transparent', marginBottom: -1,
      },
      tabActive: { color: 'var(--dsw-alias-label-primary)', borderBottomColor: 'var(--dsw-alias-brand-primary)' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 10, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12,
      },
      cardHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
      cardTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary)' },
      row: {
        display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 0',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      rowText: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 },
      rowTitle: {
        fontSize: 13, color: 'var(--dsw-alias-label-primary)',
        minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)',
        minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      badge: {
        fontSize: 11, padding: '1px 7px', borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap', flexShrink: 0,
      },
      input: {
        width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '7px 9px', fontSize: 12.5,
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, outline: 'none',
      },
      button: {
        appearance: 'none', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        padding: '7px 13px', fontSize: 12.5, cursor: 'pointer',
        whiteSpace: 'nowrap', flexShrink: 0,
      },
      primary: {
        appearance: 'none',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: 8,
        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, var(--dsw-alias-bg-base))',
        color: 'var(--dsw-alias-brand-primary)',
        padding: '8px 16px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
        whiteSpace: 'nowrap', flexShrink: 0,
      },
      primaryOff: { opacity: 0.5, cursor: 'default' },
      label: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      bar: { height: 4, borderRadius: 999, background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden' },
      barFill: { height: '100%', background: 'var(--dsw-alias-brand-primary)', transition: 'width .25s ease' },
      warn: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-state-warn-primary)' },
      error: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-state-error-primary)' },
      ok: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-state-success-primary)' },
      kv: { display: 'flex', gap: 8, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      kvKey: { minWidth: 72, color: 'var(--dsw-alias-label-secondary)' },
      kvVal: { color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' },
      overlay: {
        position: 'fixed', inset: 0, zIndex: 60, padding: 20, background: 'rgba(0, 0, 0, .42)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
      modal: {
        width: 'min(520px, 100%)', maxHeight: 'min(70vh, 620px)', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: 12,
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 12, padding: '18px 20px', boxShadow: '0 18px 48px rgba(0, 0, 0, .28)',
      },
      linkButton: {
        appearance: 'none', alignSelf: 'flex-start', border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)', fontSize: 12, cursor: 'pointer', padding: 0,
      },
      modalButton: {
        appearance: 'none', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        padding: '8px 12px', fontSize: 12.5, cursor: 'pointer', textAlign: 'left',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
    }

    function fmtBytes(n) {
      if (!n || n < 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = n
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
    }

    function fmtTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Tolerate count-or-array shapes in records whose server shape may evolve. */
    function countOf(value) {
      if (typeof value === 'number') return value
      if (Array.isArray(value)) return value.length
      return 0
    }

    /** A request-level failure: `interrupted` means the request never got an answer. */
    class ApiError extends Error {
      constructor(message, interrupted) {
        super(message)
        this.name = 'ApiError'
        this.interrupted = Boolean(interrupted)
      }
    }

    async function fetchJson(path, options) {
      let response
      try {
        response = await fetch(API + path, options)
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        throw new ApiError(message, true)
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        // Only an explicit server answer is a business failure. A gateway-level
        // outage is an interruption the caller may retry through — never proof
        // that the task itself failed (the 0.8.6 lesson).
        if (payload && payload.error) throw new ApiError(String(payload.error), false)
        if (response.status >= 400 && response.status < 500) throw new ApiError(`HTTP ${response.status}`, false)
        throw new ApiError(`HTTP ${response.status}`, true)
      }
      return payload
    }

    async function request(path, options) {
      try {
        return await fetchJson(path, options)
      } catch (cause) {
        if (cause instanceof ApiError && cause.interrupted) {
          // One automatic retry for a dropped request before surfacing it.
          return await fetchJson(path, options)
        }
        throw cause
      }
    }

    const api = {
      get: (path) => request(path, { headers: { accept: 'application/json' } }),
      post: (path, body) =>
        request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
        }),
    }

    /** Friendly text: interruptions read as connection loss, not as task failure. */
    function errText(error, t) {
      const message = error instanceof Error ? error.message : String(error)
      if (error && error.interrupted) return `${t('networkLost')}: ${message}`
      return message
    }

    function undoBodyFromResult(result) {
      return {
        workspaceIds: (result.workspaces || []).map((workspace) => workspace.id),
        sessionIds: result.importedSessions || [],
      }
    }

    function Checkbox(props) {
      return h('input', {
        type: 'checkbox',
        checked: Boolean(props.checked),
        disabled: Boolean(props.disabled),
        onChange: (event) => props.onChange(event.target.checked),
        style: { marginTop: 2, accentColor: 'var(--dsw-alias-brand-primary)' },
      })
    }

    function Kv(props) {
      return h(
        'div',
        { style: C.kv },
        h('span', { style: C.kvKey }, props.label),
        h('span', { style: C.kvVal }, props.value),
      )
    }

    function Progress(props) {
      const t = props.t
      const task = props.task
      const reconnecting = Boolean(props.reconnecting)
      if (!task && !reconnecting) return null
      if (!task) return h('div', { style: C.warn }, t('reconnecting'))
      const total = Number(task.total) || 0
      const done = Number(task.done) || 0
      const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : task.phase === 'done' ? 100 : 8
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 7 } },
        h('div', { style: C.bar }, h('div', { style: { ...C.barFill, width: `${percent}%` } })),
        h(
          'div',
          { style: task.phase === 'failed' ? C.error : C.hint },
          task.phase === 'failed' ? task.error || task.message : task.message || '',
        ),
        reconnecting ? h('div', { style: C.warn }, t('reconnecting')) : null,
      )
    }

    function TaskResult(props) {
      const { t, task, kind } = props
      if (!task || task.phase !== 'done' || !task.result) return null
      const result = task.result
      if (kind === 'export') {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
          h('div', { style: C.ok }, `${t('exportDone')} · ${result.sessions} ${t('sessions')} · ${fmtBytes(result.bytes)}`),
          result.mode === 'update'
            ? h(
                'div',
                { style: C.hint },
                `${t('reused')} ${result.sessionsReused} · ${t('copied')} ${result.filesCopied} (${fmtBytes(result.bytesCopied)}) · ${t('unchanged')} ${result.filesUnchanged} · ${t('removed')} ${result.filesRemoved}`,
              )
            : null,
          result.mode === 'update' && result.sessionsUpdated > 0
            ? h('div', { style: C.hint }, `${t('updated')} ${result.sessionsUpdated} · ${t('eventsAppended')} ${result.eventsAdded}`)
            : null,
          h('div', { style: C.mono, title: result.path }, result.path),
          (result.warnings || []).length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                ...result.warnings.map((text, index) => h('div', { key: index, style: C.warn }, `• ${text}`)),
              )
            : null,
        )
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: C.ok }, `${t('importDone')} · ${t('imported')} ${result.sessionsImported} · ${t('skipped')} ${result.sessionsSkipped.length}`),
        result.sessionsUpdated > 0
          ? h('div', { style: C.ok }, `${t('updated')} ${result.sessionsUpdated} · ${t('eventsAppended')} ${result.eventsAppended}`)
          : null,
        result.sessionsUpToDate > 0 ? h('div', { style: C.hint }, `${t('upToDate')}: ${result.sessionsUpToDate}`) : null,
        result.sessionsUpdated > 0 ? h('div', { style: C.hint }, t('mergeNotUndoable')) : null,
        result.seeded > 0 ? h('div', { style: C.hint }, `${t('seeded')}: ${result.seeded}`) : null,
        result.rewritten > 0 ? h('div', { style: C.hint }, `${t('rewrittenPaths')}: ${result.rewritten}`) : null,
        // Extended report counters: rendered only when the server carries them.
        countOf(result.modelRoutesAdjusted) > 0
          ? h('div', { style: C.hint }, `${t('modelRoutesAdjusted')}: ${countOf(result.modelRoutesAdjusted)}`)
          : null,
        countOf(result.developerHeaderSeqCleared) > 0
          ? h('div', { style: C.hint }, `${t('developerHeaderSeqCleared')}: ${countOf(result.developerHeaderSeqCleared)}`)
          : null,
        countOf(result.largeFilesRestored) > 0
          ? h('div', { style: C.hint }, `${t('largeFilesRestored')}: ${countOf(result.largeFilesRestored)}`)
          : null,
        countOf(result.largeFilesMissing) > 0
          ? h('div', { style: C.warn }, `${t('largeFilesMissing')}: ${countOf(result.largeFilesMissing)}`)
          : null,
        result.pluginSetup ? h('div', { style: C.hint }, t('pluginSetupDone')) : null,
        result.missingAttachments > 0
          ? h('div', { style: C.warn }, `${t('missingAttachments')}: ${result.missingAttachments}`)
          : null,
        result.ungrouped > 0 ? h('div', { style: C.warn }, `${t('ungrouped')}: ${result.ungrouped}`) : null,
        result.warnings.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              ...result.warnings.map((text, index) => h('div', { key: index, style: C.warn }, `• ${text}`)),
            )
          : null,
        result.sessionsSkipped.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 180, overflowY: 'auto' } },
              ...result.sessionsSkipped.map((item, index) =>
                h('div', { key: index, style: C.hint, title: `${item.id} — ${item.reason}` }, `• ${item.id} — ${item.reason}`),
              ),
            )
          : null,
      )
    }

    function usePolling(t) {
      const [taskId, setTaskId] = useState(null)
      const [task, setTask] = useState(null)
      const [error, setError] = useState(null)
      const [reconnecting, setReconnecting] = useState(false)
      const [startInterrupted, setStartInterrupted] = useState(false)

      useEffect(() => {
        if (!taskId) return undefined
        let stopped = false
        let timer = null
        let attempts = 0
        const schedule = (fn, delay) => {
          timer = setTimeout(fn, delay)
        }
        const tick = async () => {
          let value
          try {
            value = await api.get(`/task?id=${encodeURIComponent(taskId)}`)
          } catch (cause) {
            if (stopped) return
            if (cause && cause.interrupted) {
              // A dropped poll says nothing about the task, which keeps running
              // server-side. Keep the last progress on screen and retry with
              // exponential backoff: 0.6s doubling to a 5s cap.
              attempts += 1
              setReconnecting(true)
              schedule(tick, Math.min(5000, 600 * Math.pow(2, Math.min(attempts - 1, 4))))
              return
            }
            const message = cause instanceof Error ? cause.message : String(cause)
            setError(message)
            setReconnecting(false)
            setTask({ phase: 'failed', error: message, message, done: 0, total: 0 })
            return
          }
          if (stopped) return
          attempts = 0
          setReconnecting(false)
          if (value && value.error) {
            setError(value.error)
            setTask({ phase: 'failed', error: value.error, message: value.error, done: 0, total: 0 })
            return
          }
          if (value) setTask(value)
          const phase = value && value.phase
          // Only an explicit terminal phase stops the poll; anything else keeps
          // watching instead of silently abandoning a live task.
          if (phase !== 'done' && phase !== 'failed') schedule(tick, 450)
        }
        schedule(tick, 250)
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
        }
      }, [taskId])

      const run = useCallback(async (kind, body) => {
        setError(null)
        setReconnecting(false)
        setStartInterrupted(false)
        setTask({ phase: 'running', message: t(kind === 'export' ? 'exportRunning' : 'importRunning'), done: 0, total: 0 })
        try {
          const started = await api.post(`/${kind}`, body)
          if (!started || !started.taskId) {
            throw new Error('server did not return a task id')
          }
          setTaskId(started.taskId)
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          if (cause && cause.interrupted) {
            // The start request may or may not have reached the server — that is
            // a connection interruption, not a task failure.
            setTask(null)
            setStartInterrupted(true)
            return
          }
          setError(message)
          setTask({ phase: 'failed', error: message, message, done: 0, total: 0 })
        }
      }, [t])

      return { task, error, reconnecting, startInterrupted, run }
    }

    function ExportPane(props) {
      const { t, inventory, reload, pickDirectory } = props
      const [selected, setSelected] = useState(null)
      const [includeFiles, setIncludeFiles] = useState(true)
      const [includeAttachments, setIncludeAttachments] = useState(true)
      const [includePlugins, setIncludePlugins] = useState(false)
      const [attachmentsReferenced, setAttachmentsReferenced] = useState(true)
      const [pack, setPack] = useState(true)
      const [oversizedOutside, setOversizedOutside] = useState(false)
      const [carryMap, setCarryMap] = useState({})
      const [outDir, setOutDir] = useState('')
      const [updateTarget, setUpdateTarget] = useState('')
      const [cleanupNote, setCleanupNote] = useState(null)
      const { task, reconnecting, startInterrupted, run } = usePolling(t)

      const workspaces = inventory ? inventory.workspaces : []
      const bundles = inventory && inventory.bundles ? inventory.bundles : []
      const active = selected === null ? new Set(workspaces.map((workspace) => workspace.id)) : selected

      useEffect(() => {
        if (!updateTarget && bundles.length > 0) setUpdateTarget(bundles[0].path)
      }, [bundles, updateTarget])

      const prefsApplied = useRef(false)
      useEffect(() => {
        if (prefsApplied.current || !inventory) return
        prefsApplied.current = true
        const remembered = inventory.prefs || {}
        // The remembered value is the operator's own earlier export choice —
        // written only by the export route, never by a bundle — so pre-filling
        // it is the export-side counterpart of SEC-02's operator-only rule.
        if (remembered.lastOutDir) setOutDir(remembered.lastOutDir)
      }, [inventory])

      const chooseOutDir = async () => {
        const picked = await pickDirectory()
        if (picked.ok) {
          if (picked.value) setOutDir(picked.value)
          return
        }
        setCleanupNote(picked.unavailable ? t('pickerUnavailable') : errText(picked.error, t))
      }

      const toggle = (id) => {
        const next = new Set(active)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        setSelected(next)
      }

      // 0.10.0 · per-directory carrying: main (index 0) always travels,
      // extras default to carried; only touched workspaces are sent so an
      // untouched export behaves exactly like the legacy carry-everything.
      const isCarried = (id, index) => !(carryMap[id] && carryMap[id][index] === false)
      const toggleCarry = (id, index) => {
        const current = { ...(carryMap[id] || {}) }
        current[index] = !isCarried(id, index)
        setCarryMap({ ...carryMap, [id]: current })
      }
      const buildCarry = () => {
        const out = {}
        for (const workspace of workspaces) {
          const flags = carryMap[workspace.id]
          if (!flags) continue
          const carried = []
          const total = (workspace.directories || []).length
          for (let index = 0; index < total; index += 1) if (isCarried(workspace.id, index)) carried.push(index)
          out[workspace.id] = carried
        }
        return Object.keys(out).length > 0 ? out : undefined
      }

      const cleanup = async () => {
        try {
          const result = await api.post('/cleanup', {})
          const removed = (result.removed || []).filter((entry) => entry.removed).length
          const skipped = (result.skipped || []).length
          setCleanupNote(skipped > 0 ? `${t('cleaned')} ${removed} · ${t('cleanupSkipped')} ${skipped}` : `${t('cleaned')} ${removed}`)
          reload()
        } catch (error) {
          setCleanupNote(errText(error, t))
        }
      }

      const running = task && task.phase === 'running'
      const attachmentsMode = attachmentsReferenced ? 'referenced' : 'all'
      const pickOff = pickDirectory.available === false

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: C.card },
          h(
            'div',
            { style: C.cardHead },
            h('div', { style: C.cardTitle }, t('projects')),
            h(
              'div',
              { style: { display: 'flex', gap: 6 } },
              h('button', { style: C.button, onClick: () => setSelected(new Set(workspaces.map((w) => w.id))) }, t('selectAll')),
              h('button', { style: C.button, onClick: () => setSelected(new Set()) }, t('selectNone')),
              h('button', { style: C.button, onClick: cleanup }, t('cleanup')),
            ),
          ),
          h('div', { style: C.hint }, t('projectsHint')),
          h('div', { style: C.hint }, t('carryHint')),
          cleanupNote ? h('div', { style: C.hint }, cleanupNote) : null,
          workspaces.length === 0
            ? h('div', { style: C.hint }, t('empty'))
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column' } },
                ...workspaces.map((workspace) =>
                  h(
                    'div',
                    { key: workspace.id, style: C.row },
                    h(Checkbox, { checked: active.has(workspace.id), onChange: () => toggle(workspace.id) }),
                    h(
                      'div',
                      { style: C.rowText },
                      h('div', { style: C.rowTitle, title: workspace.title }, workspace.title),
                      h('div', { style: C.mono, title: workspace.path }, workspace.path),
                      ...(workspace.directories || []).slice(1).map((directory, index) =>
                        h(
                          'div',
                          { key: `dir-${index}`, style: { display: 'flex', alignItems: 'center', gap: 6 }, title: directory.path },
                          h(Checkbox, { checked: isCarried(workspace.id, index + 1), onChange: () => toggleCarry(workspace.id, index + 1) }),
                          h('span', { style: C.hint }, `${t('extraDirectory')}: ${directory.path}`),
                          isCarried(workspace.id, index + 1) ? null : h('span', { style: C.badge }, t('notCarriedBadge')),
                        ),
                      ),
                    ),
                    h('span', { style: C.badge }, `${workspace.sessionIds.length} ${t('sessionCount')}`),
                  ),
                ),
              ),
        ),
        h(
          'div',
          { style: C.card },
          h('label', { style: C.label }, h(Checkbox, { checked: includeFiles, onChange: setIncludeFiles }), t('files')),
          h('div', { style: C.hint }, t('filesHint')),
          h('label', { style: C.label }, h(Checkbox, { checked: includeAttachments, onChange: setIncludeAttachments }), t('attachments')),
          h('label', { style: C.label }, h(Checkbox, { checked: attachmentsReferenced, onChange: setAttachmentsReferenced }), t('attachmentsReferenced')),
          h('div', { style: C.hint }, t('attachmentsReferencedHint')),
          h('label', { style: C.label }, h(Checkbox, { checked: includePlugins, onChange: setIncludePlugins }), t('includePlugins')),
          h('label', { style: C.label }, h(Checkbox, { checked: pack, onChange: setPack }), t('pack')),
          h('div', { style: C.hint }, t('packHint')),
          h('label', { style: C.label }, h(Checkbox, { checked: oversizedOutside, onChange: setOversizedOutside }), t('largeOutside')),
          h('div', { style: C.hint }, t('largeOutsideHint')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h('div', { style: C.hint }, t('outDir')),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('input', {
                style: C.input,
                value: outDir,
                placeholder: inventory ? inventory.defaultOutDir || inventory.migrationsDir : '',
                onChange: (event) => setOutDir(event.target.value),
                spellCheck: false,
              }),
              h(
                'button',
                {
                  style: pickOff ? { ...C.button, opacity: 0.5 } : C.button,
                  disabled: pickOff,
                  title: pickOff ? t('pickerUnavailable') : undefined,
                  onClick: chooseOutDir,
                },
                t('chooseRoot'),
              ),
            ),
            h('div', { style: C.hint }, t('outDirHint')),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h(
              'button',
              {
                style: running || active.size === 0 ? { ...C.primary, ...C.primaryOff } : C.primary,
                disabled: running || active.size === 0,
                onClick: () =>
                  run('export', {
                    workspaceIds: [...active],
                    includeFiles,
                    includeAttachments,
                    includePlugins,
                    attachmentsMode,
                    pack,
                    oversizedOutside,
                    carryDirectories: buildCarry(),
                    outDir: outDir.trim() || null,
                  }),
              },
              running ? t('exportRunning') : t('startExport'),
            ),
          ),
          bundles.length > 0
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 7,
                    borderTop: '1px solid var(--dsw-alias-border-l1)',
                    paddingTop: 11,
                  },
                },
                h('div', { style: C.cardTitle }, t('update')),
                h('div', { style: C.hint }, t('updateHint')),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  bundles.length > 0
                    ? h(
                        'select',
                        {
                          style: { ...C.input, flex: 1 },
                          value: updateTarget,
                          onChange: (event) => setUpdateTarget(event.target.value),
                        },
                        ...bundles.map((bundle) =>
                          h(
                            'option',
                            { key: bundle.path, value: bundle.path },
                            `${bundle.name} · ${bundle.sessions} ${t('sessions')}`,
                          ),
                        ),
                      )
                    : null,
                  h(
                    'button',
                    {
                      style: running ? { ...C.button, ...C.primaryOff } : C.button,
                      disabled: running || !updateTarget,
                      onClick: () =>
                        run('export', {
                          mode: 'update',
                          bundlePath: updateTarget,
                          includeFiles,
                          includeAttachments,
                          includePlugins,
                          attachmentsMode,
                        }),
                    },
                    t('updateNow'),
                  ),
                ),
                h('input', {
                  style: C.input,
                  value: updateTarget,
                  placeholder: 'D:\\path\\to\\dsh-migration-…',
                  onChange: (event) => setUpdateTarget(event.target.value),
                  spellCheck: false,
                }),
              )
            : null,
          h(Progress, { t, task, reconnecting }),
          startInterrupted ? h('div', { style: C.warn }, t('startNetworkFailed')) : null,
          h(TaskResult, { t, task, kind: 'export' }),
        ),
        task && task.phase === 'done' && task.result
          ? h('button', { style: C.button, onClick: reload }, t('refreshList'))
          : null,
      )
    }

    function ImportPane(props) {
      const { t, inventory, reload, pickDirectory, lastImport, reloadLast } = props
      const bundles = inventory ? inventory.bundles : []
      const [bundlePath, setBundlePath] = useState('')
      const [preview, setPreview] = useState(null)
      const [remap, setRemap] = useState({})
      const [includeFiles, setIncludeFiles] = useState(true)
      const [includeAttachments, setIncludeAttachments] = useState(true)
      const [overwriteFiles, setOverwriteFiles] = useState(false)
      const [rootDir, setRootDir] = useState('')
      const [rewritePaths, setRewritePaths] = useState(true)
      const [mergeExisting, setMergeExisting] = useState(true)
      const [modelRouteLocal, setModelRouteLocal] = useState(true)
      const [pluginSetup, setPluginSetup] = useState(false)
      const [check, setCheck] = useState(null)
      const [checking, setChecking] = useState(false)
      const [loadError, setLoadError] = useState(null)
      const [undoNote, setUndoNote] = useState(null)
      const [bundleDialog, setBundleDialog] = useState(false)
      const [manualPath, setManualPath] = useState(false)
      const [uploading, setUploading] = useState(false)
      const fileInput = useRef(null)
      const prefsApplied = useRef(false)
      const { task, reconnecting, startInterrupted, run } = usePolling(t)
      const running = task && task.phase === 'running'

      const pickDir = async () => {
        const picked = await pickDirectory()
        if (!picked.ok) {
          setLoadError(picked.unavailable ? t('pickerUnavailable') : errText(picked.error, t))
          return null
        }
        return picked.value || null
      }
      const pickOff = pickDirectory.available === false

      const undo = async (payload) => {
        if (!window.confirm(t('undoConfirm'))) return
        try {
          const report = await api.post('/rollback', payload)
          const entries = [...(report.workspaces || []), ...(report.sessions || [])]
          const removed = entries.filter((entry) => entry.removed).length
          const refused = entries.filter((entry) => entry.refused).length
          setUndoNote(`${t('undone')} ${removed}${refused > 0 ? ` · ${t('refused')} ${refused}` : ''}`)
          reload()
          if (reloadLast) reloadLast()
        } catch (error) {
          setLoadError(errText(error, t))
        }
      }

      const undoLast = async () => {
        // Prefer this process's own import report (precise ids); fall back to
        // the durable record so the undo survives a restart.
        const current = task && task.phase === 'done' && task.result ? undoBodyFromResult(task.result) : null
        await undo(current || { last: true })
      }

      useEffect(() => {
        if (prefsApplied.current || !inventory) return
        prefsApplied.current = true
        const remembered = inventory.prefs || {}
        // Remembered values are the operator's own earlier choices, never data
        // read from a bundle — SEC-02's explicit-target rule still holds.
        if (remembered.lastImportRootDir) setRootDir(remembered.lastImportRootDir)
        if (remembered.lastBundlePath) setBundlePath(remembered.lastBundlePath)
        else if (bundles.length > 0) setBundlePath(bundles[0].path)
      }, [inventory, bundles])

      useEffect(() => {
        // A finished import creates a new durable undo record.
        if (task && task.phase === 'done' && reloadLast) reloadLast()
      }, [task, reloadLast])

      useEffect(() => {
        // The undo button lives in this pane: refresh its durable record every
        // time the pane mounts, not only when the settings section mounts.
        if (reloadLast) reloadLast()
      }, [])

      const posixTarget = Boolean(
        preview && (preview.workspaces || []).some((workspace) => String(workspace.path || '').startsWith('/')),
      )
      const targetSeparator = posixTarget ? '/' : '\\'

      /** Derive every per-project target from one operator-chosen root. */
      const deriveRemap = (value, snapshot) => {
        const trimmed = String(value || '').trim().replace(/[\\/]+$/, '')
        // Follow the separator style of what was typed, then of the bundle:
        // a POSIX bundle imported on Linux must never grow backslashes.
        const separator =
          trimmed.startsWith('/') || (trimmed.includes('/') && !trimmed.includes('\\')) ? '/' : targetSeparator
        const next = {}
        const usedNames = new Set()
        for (const workspace of (snapshot && snapshot.workspaces) || []) {
          // Bundles exported by 0.9.1 on DSH 0.4 lost the source path. Those
          // projects have no per-row remap key: the import root restores them
          // by title (and the backend reports the missing source explicitly).
          if (!workspace.path) continue
          const cleanName = (input) =>
            String(input ?? '')
              .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .replace(/[. ]+$/g, '')
              .slice(0, 80)
          const pathLeaf = String(workspace.path)
            .split(/[\\/]/)
            .filter(Boolean)
            .pop() || ''
          const base = cleanName(workspace.title || pathLeaf) || cleanName(workspace.id) || 'workspace'
          let name = base
          let suffix = 2
          while (usedNames.has(name.toLowerCase())) {
            name = `${base}-${suffix}`
            suffix += 1
          }
          usedNames.add(name.toLowerCase())
          next[workspace.path] = trimmed ? `${trimmed}${separator}${name}` : ''
        }
        return next
      }

      const applyRoot = (value) => {
        setRootDir(value)
        if (!preview) return
        setRemap(deriveRemap(value, preview))
      }

      const runCheck = async () => {
        if (!bundlePath) return
        setChecking(true)
        setCheck(null)
        try {
          setCheck(await api.get(`/check?path=${encodeURIComponent(bundlePath)}`))
        } catch (error) {
          setLoadError(errText(error, t))
        } finally {
          setChecking(false)
        }
      }

      const load = async (path) => {
        setCheck(null)
        setLoadError(null)
        setPreview(null)
        try {
          const value = await api.get(`/preview?path=${encodeURIComponent(path)}`)
          setPreview(value)
          // Never pre-fill a bundle-recorded path as the import target. The
          // F2/SEC-02 guard only works when writing to the original path is an
          // explicit operator decision; a remembered root the operator chose
          // (or typed/picked now) is that decision, the bundle's own path never.
          setRemap(deriveRemap(rootDir, value))
        } catch (error) {
          setLoadError(errText(error, t))
        }
      }

      const uploadBundle = async (file) => {
        setUploading(true)
        setLoadError(null)
        try {
          const response = await fetch(`${API}/bundle-upload`, {
            method: 'POST',
            headers: {
              'content-type': 'application/octet-stream',
              'x-bundle-name': encodeURIComponent(file.name),
            },
            body: file,
          })
          let payload = null
          try {
            payload = await response.json()
          } catch {
            payload = null
          }
          if (!response.ok) throw new Error((payload && payload.error) || `HTTP ${response.status}`)
          setBundleDialog(false)
          setBundlePath(payload.path)
          await load(payload.path)
        } catch (error) {
          setLoadError(errText(error, t))
        } finally {
          setUploading(false)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h(
          'div',
          { style: C.card },
          h('div', { style: C.cardTitle }, t('bundlePath')),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('span', { style: { ...C.mono, flex: 1, minWidth: 180 }, title: bundlePath || undefined }, bundlePath || t('bundleNotChosen')),
            h(
              'button',
              {
                style: uploading ? { ...C.button, ...C.primaryOff } : C.button,
                disabled: uploading,
                onClick: () => setBundleDialog(true),
              },
              uploading ? t('uploading') : t('chooseBundle'),
            ),
            h(
              'button',
              { style: C.button, disabled: !bundlePath || uploading, onClick: () => bundlePath && load(bundlePath) },
              t('loadPreview'),
            ),
          ),
          h('div', { style: C.hint }, t('bundleHint')),
          bundles.length === 0 ? h('div', { style: C.hint }, t('noBundles')) : null,
          h('button', { style: C.linkButton, onClick: () => setManualPath(!manualPath) }, manualPath ? t('manualPathHide') : t('manualPath')),
          manualPath
            ? h('input', {
                style: C.input,
                value: bundlePath,
                placeholder: 'D:\\path\\to\\dsh-migration-…',
                onChange: (event) => setBundlePath(event.target.value),
                spellCheck: false,
              })
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h(
              'button',
              {
                style: checking ? { ...C.button, ...C.primaryOff } : C.button,
                disabled: checking || !bundlePath,
                onClick: runCheck,
              },
              checking ? t('checkupRunning') : t('checkup'),
            ),
            check
              ? h(
                  'span',
                  { style: check.totalMissing === 0 ? C.ok : C.warn },
                  `${check.sessions} ${t('sessions')} · ${check.totalRefs} ${t('refs')} · ${check.totalMissing} ${t('missingRefs')}`,
                )
              : null,
          ),
          check && check.advice ? h('div', { style: C.warn }, `${t('attachmentAdvice')}: ${check.advice}`) : null,
          check && check.problems.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 150, overflowY: 'auto' } },
                ...check.problems.map((problem) =>
                  h('div', { key: problem.id, style: C.hint }, `• ${problem.id} — ${problem.missing}/${problem.refs}`),
                ),
              )
            : null,
          loadError ? h('div', { style: C.error }, loadError) : null,
        ),
        h(
          'div',
          { style: C.card },
          h('div', { style: C.cardTitle }, t('undoLastRecord')),
          lastImport && lastImport.hasRecord
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h(
                  'div',
                  { style: C.hint },
                  `${fmtTime(lastImport.createdAt)} · ${countOf(lastImport.sessions)} ${t('sessions')} · ${countOf(lastImport.workspaces)} ${t('projects')}`,
                ),
                lastImport.bundle
                  ? h('div', { style: C.mono, title: String(lastImport.bundle) }, String(lastImport.bundle))
                  : null,
              )
            : h('div', { style: C.hint }, t('undoLastNone')),
          h(
            'button',
            {
              style: lastImport && lastImport.hasRecord ? C.button : { ...C.button, ...C.primaryOff },
              disabled: !(lastImport && lastImport.hasRecord),
              onClick: undoLast,
            },
            t('undoLast'),
          ),
          undoNote ? h('span', { style: C.ok }, undoNote) : null,
        ),
        preview
          ? h(
              'div',
              { style: C.card },
              h('div', { style: C.cardTitle }, t('preview')),
              h(Kv, { label: t('createdAt'), value: fmtTime(preview.createdAt) }),
              h(Kv, { label: t('source'), value: `${preview.source.host || '—'} · ${preview.source.platform || '—'}` }),
              h(Kv, { label: t('formatVersion'), value: preview.formatVersion ? `v${preview.formatVersion}` : '—' }),
              h(Kv, { label: t('sessions'), value: String(preview.sessions) }),
              h(Kv, { label: t('bytes'), value: fmtBytes(preview.bytes || 0) }),
              Array.isArray(preview.plugins) && preview.plugins.length > 0
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                    h('div', { style: C.cardTitle }, t('pluginManifest')),
                    ...preview.plugins.map((plugin, index) =>
                      h(
                        'div',
                        { key: `${plugin.name || index}`, style: C.hint },
                        `${plugin.name || '—'}${plugin.version || plugin.spec ? ` · ${plugin.version || plugin.spec}` : ''}`,
                      ),
                    ),
                  )
                : null,
              Array.isArray(preview.notCarried) && preview.notCarried.length > 0
                ? h(
                    'div',
                    { style: C.warn },
                    `${t('notCarriedSummary')}：` +
                      preview.notCarried
                        .map((entry) => `${entry.title || entry.workspaceId}（${(entry.files || []).length} · ${fmtBytes(entry.bytes || 0)}）`)
                        .join('；'),
                  )
                : null,
            )
          : null,
        preview && (preview.workspaces || []).length > 0
          ? h(
              'div',
              { style: C.card },
              h('div', { style: C.cardTitle }, t('remap')),
              h('div', { style: C.hint }, t('remapHint')),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 5, padding: '4px 0 10px' } },
                h('div', { style: C.cardTitle }, t('importRoot')),
                h(
                  'div',
                  { style: { display: 'flex', gap: 8 } },
                  h('input', {
                    style: C.input,
                    value: rootDir,
                    placeholder: posixTarget ? '/home/<user>/dsh' : 'E:\\DSH',
                    onChange: (event) => applyRoot(event.target.value),
                    spellCheck: false,
                  }),
                  h(
                    'button',
                    {
                      style: pickOff ? { ...C.button, opacity: 0.5 } : C.button,
                      disabled: pickOff,
                      title: pickOff ? t('pickerUnavailable') : undefined,
                      onClick: async () => {
                        const dir = await pickDir()
                        if (dir) applyRoot(dir)
                      },
                    },
                    t('chooseRoot'),
                  ),
                ),
                h('div', { style: C.hint }, t('importRootHint')),
              ),
              ...(preview.workspaces || []).map((workspace) =>
                h(
                  'div',
                  { key: workspace.id, style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
                    h('span', { style: C.rowTitle, title: workspace.title }, workspace.title),
                    h('span', { style: C.badge }, `${workspace.sessions} ${t('sessionCount')} · ${fmtBytes(workspace.bytes || 0)}`),
                  ),
                  workspace.path
                    ? h(
                        'div',
                        { style: C.mono, title: `${t('from')}: ${workspace.path}` },
                        `${t('from')}: ${workspace.path}`,
                      )
                    : h('div', { style: C.hint }, t('sourcePathMissing')),
                  ...(workspace.directories || []).slice(1).map((directory, index) =>
                    h(
                      'div',
                      { key: `dir-${index}`, style: { display: 'flex', gap: 8, alignItems: 'center' }, title: directory.path },
                      h('span', { style: C.hint }, `${t('extraDirectory')}: ${directory.path}`),
                      directory.carried === false ? h('span', { style: C.badge }, t('notCarriedBadge')) : null,
                      h('input', {
                        style: C.input,
                        value: remap[directory.path] ?? '',
                        placeholder: directory.path,
                        onChange: (event) => setRemap({ ...remap, [directory.path]: event.target.value }),
                        spellCheck: false,
                      }),
                      h(
                        'button',
                        {
                          style: pickOff ? { ...C.button, opacity: 0.5 } : C.button,
                          disabled: pickOff,
                          title: pickOff ? t('pickerUnavailable') : undefined,
                          onClick: async () => {
                            const picked = await pickDir()
                            if (picked) setRemap({ ...remap, [directory.path]: picked })
                          },
                        },
                        t('chooseRoot'),
                      ),
                    ),
                  ),
                  workspace.path
                    ? h(
                        'div',
                        { style: { display: 'flex', gap: 8 } },
                        h('input', {
                          style: C.input,
                          value: remap[workspace.path] ?? '',
                          placeholder: workspace.path,
                          onChange: (event) => setRemap({ ...remap, [workspace.path]: event.target.value }),
                          spellCheck: false,
                        }),
                        h(
                          'button',
                          {
                            style: pickOff ? { ...C.button, opacity: 0.5 } : C.button,
                            disabled: pickOff,
                            title: pickOff ? t('pickerUnavailable') : undefined,
                            onClick: async () => {
                              const dir = await pickDir()
                              if (dir) setRemap({ ...remap, [workspace.path]: dir })
                            },
                          },
                          t('chooseRoot'),
                        ),
                      )
                    : null,
                ),
              ),
            )
          : null,
        preview
          ? h(
              'div',
              { style: C.card },
              h('label', { style: C.label }, h(Checkbox, { checked: includeFiles, onChange: setIncludeFiles }), t('importFiles')),
              preview.attachments
                ? h('label', { style: C.label }, h(Checkbox, { checked: includeAttachments, onChange: setIncludeAttachments }), t('attachments'))
                : null,
              h('label', { style: C.label }, h(Checkbox, { checked: overwriteFiles, onChange: setOverwriteFiles }), t('overwrite')),
              h('label', { style: C.label }, h(Checkbox, { checked: rewritePaths, onChange: setRewritePaths }), t('rewritePaths')),
              h('div', { style: C.hint }, t('rewritePathsHint')),
              h('label', { style: C.label }, h(Checkbox, { checked: mergeExisting, onChange: setMergeExisting }), t('mergeExisting')),
              h('div', { style: C.hint }, t('mergeExistingHint')),
              h('label', { style: C.label }, h(Checkbox, { checked: modelRouteLocal, onChange: setModelRouteLocal }), t('modelRoute')),
              h('div', { style: C.hint }, t('modelRouteHint')),
              Array.isArray(preview.plugins) && preview.plugins.length > 0
                ? h('label', { style: C.label }, h(Checkbox, { checked: pluginSetup, onChange: setPluginSetup }), t('pluginSetup'))
                : null,
              h(
                'button',
                {
                  style: running ? { ...C.primary, ...C.primaryOff } : C.primary,
                  disabled: running,
                  onClick: () => run('import', {
                    bundlePath,
                    remap,
                    rootDir: rootDir.trim() || null,
                    rewritePaths,
                    mergeExisting,
                    includeFiles,
                    includeAttachments,
                    overwriteFiles,
                    modelRoute: modelRouteLocal ? 'local' : 'keep',
                    pluginSetup: pluginSetup ? true : false,
                  }),
                },
                running ? t('importRunning') : t('startImport'),
              ),
              h(Progress, { t, task, reconnecting }),
              startInterrupted ? h('div', { style: C.warn }, t('startNetworkFailed')) : null,
              h(TaskResult, { t, task, kind: 'import' }),
              task && task.phase === 'done'
                ? h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                    h('button', { style: C.button, onClick: reload }, t('refreshList')),
                    // Project creation failures already skip the workspace, but
                    // their sessions can still have been imported; offer undo
                    // whenever this run created either kind of record.
                    (task.result.workspaces || []).length > 0 ||
                    (task.result.importedSessions || []).length > 0
                      ? h('button', { style: C.button, onClick: () => undo(undoBodyFromResult(task.result)) }, t('undo'))
                      : null,
                    undoNote ? h('span', { style: C.ok }, undoNote) : null,
                  )
                : null,
            )
          : null,
        bundleDialog
          ? h(
              'div',
              {
                style: C.overlay,
                onClick: (event) => {
                  if (event.target === event.currentTarget) setBundleDialog(false)
                },
              },
              h(
                'div',
                { style: C.modal },
                h('div', { style: C.cardTitle }, t('chooseBundle')),
                h('div', { style: C.hint }, t('bundleDialogHint')),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  h(
                    'button',
                    {
                      style: C.button,
                      disabled: uploading,
                      onClick: () => {
                        setBundleDialog(false)
                        if (fileInput.current) fileInput.current.click()
                      },
                    },
                    t('chooseZip'),
                  ),
                  h(
                    'button',
                    {
                      style: pickOff ? { ...C.button, opacity: 0.5 } : C.button,
                      disabled: pickOff,
                      title: pickOff ? t('pickerUnavailable') : undefined,
                      onClick: async () => {
                        const dir = await pickDir()
                        if (dir) {
                          setBundleDialog(false)
                          setBundlePath(dir)
                          await load(dir)
                        }
                      },
                    },
                    t('chooseFolder'),
                  ),
                  bundles.length > 0
                    ? h(
                        'div',
                        {
                          style: {
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 6,
                            borderTop: '1px solid var(--dsw-alias-border-l1)',
                            paddingTop: 10,
                          },
                        },
                        h('div', { style: C.hint }, t('recent')),
                        ...bundles.slice(0, 8).map((bundle) =>
                          h(
                            'button',
                            {
                              key: bundle.path,
                              style: { ...C.modalButton, fontFamily: 'ui-monospace, monospace', fontSize: 11.5 },
                              title: bundle.path,
                              onClick: () => {
                                setBundleDialog(false)
                                setBundlePath(bundle.path)
                                load(bundle.path)
                              },
                            },
                            `${bundle.name} · ${bundle.sessions} ${t('sessions')}`,
                          ),
                        ),
                      )
                    : null,
                ),
                h('button', { style: C.button, onClick: () => setBundleDialog(false) }, t('cancel')),
              ),
            )
          : null,
        h('input', {
          ref: fileInput,
          type: 'file',
          accept: '.zip,application/zip,application/x-zip-compressed',
          style: { display: 'none' },
          onChange: (event) => {
            const file = event.target.files && event.target.files[0]
            event.target.value = ''
            if (file) uploadBundle(file)
          },
        }),
      )
    }

    function MigrateSection(props) {
      const t = props.t
      const pickDirectory = props.pickDirectory
      const [tab, setTab] = useState('export')
      const [inventory, setInventory] = useState(null)
      const [lastImport, setLastImport] = useState(null)
      const [loadError, setLoadError] = useState(null)

      const load = useCallback(async () => {
        try {
          const value = await api.get('/inventory')
          setInventory(value)
          setLoadError(null)
        } catch (error) {
          setLoadError(errText(error, t))
        }
        // Durable undo record (survives restarts). A missing endpoint or record
        // only leaves the undo button disabled — never a page-level error.
        try {
          const record = await api.get('/last-import')
          setLastImport(record && record.hasRecord ? record : null)
        } catch {
          setLastImport(null)
        }
      }, [t])

      useEffect(() => {
        load()
      }, [load])

      return h(
        'div',
        { style: C.page },
        h('div', null, h('h1', { style: C.h1 }, t('title')), h('p', { style: C.sub }, t('subtitle'))),
        loadError ? h('div', { style: C.error }, loadError) : null,
        !inventory && !loadError ? h('div', { style: C.hint }, t('loading')) : null,
        h(
          'div',
          { style: C.tabs },
          h('button', { style: { ...C.tab, ...(tab === 'export' ? C.tabActive : {}) }, onClick: () => setTab('export') }, t('tabExport')),
          h('button', { style: { ...C.tab, ...(tab === 'import' ? C.tabActive : {}) }, onClick: () => setTab('import') }, t('tabImport')),
        ),
        tab === 'export'
          ? h(ExportPane, { t, inventory, reload: load, pickDirectory })
          : h(ImportPane, { t, inventory, reload: load, pickDirectory, lastImport, reloadLast: load }),
      )
    }

    /** Stable snapshot for useSyncExternalStore when the locale seat is absent. */
    const LOCALE_SNAPSHOT = Object.freeze({ revision: 0 })

    function pickFallbackLocale() {
      try {
        const lang = String((typeof navigator !== 'undefined' && navigator.language) || '')
        return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    /** Optional directory-picking chain: remote seat first, catalogued seat after. */
    function createPickDirectory(ctx) {
      // DSH 0.4.0-alpha.1 renamed associated service keys from `ns.name` to
      // `ns:name`; the dot form still resolves silently today but a later
      // breaking release removes it. Probe the colon key first, then the dot
      // key, then the `remote` namespace — each probe isolated so one missing
      // or throwing seat can never mask the fallbacks behind it.
      const seat = (key) => {
        try {
          const found = ctx.get(key)
          return found && typeof found.pick === 'function' ? found : null
        } catch {
          return null
        }
      }
      const remotePicker = () => {
        const direct = seat('remote:directoryPicker') || seat('remote.directoryPicker')
        if (direct) return direct
        try {
          const remote = ctx.get('remote')
          const nested = remote && remote.directoryPicker
          if (nested && typeof nested.pick === 'function') return nested
        } catch {
          /* optional seat — fall through */
        }
        return null
      }
      const pick = async () => {
        try {
          const picker = remotePicker()
          if (picker) {
            const result = await picker.pick()
            if (result && result.ok) return { ok: true, value: result.value || null }
            const message = result && result.error && result.error.message ? result.error.message : 'directory picker failed'
            return { ok: false, error: new Error(message) }
          }
          // Catalogued fallback when the remote seat is absent.
          const uiWorkspace = ctx.get('uiWorkspace')
          if (uiWorkspace && typeof uiWorkspace.pickDirectory === 'function') {
            const value = await uiWorkspace.pickDirectory()
            return { ok: true, value: value || null }
          }
          return { ok: false, unavailable: true }
        } catch (cause) {
          return { ok: false, error: cause instanceof Error ? cause : new Error(String(cause)) }
        }
      }
      // 0.10.12: browse buttons read this at render time — long after boot,
      // when the seats above are registered — so a missing seat disables
      // them instead of failing only after the click. Probed once, lazily.
      let availability
      Object.defineProperty(pick, 'available', {
        get() {
          if (availability === undefined) {
            try {
              if (remotePicker()) availability = true
              else {
                const ui = ctx.get('uiWorkspace')
                availability = Boolean(ui && typeof ui.pickDirectory === 'function')
              }
            } catch {
              availability = false
            }
          }
          return availability
        },
      })
      return pick
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const dicts = { zh: ZH, en: EN }
        // Optional seats are read through ctx.get with undefined checks, so a
        // missing capability degrades one feature instead of failing the page
        // (the 0.8.3 lesson: bare access to an undeclared ctx member throws).
        let locale = null
        try {
          const found = ctx.get('locale')
          if (found && (typeof found.register === 'function' || typeof found.bind === 'function')) locale = found
        } catch {
          locale = null
        }
        if (locale && typeof locale.register === 'function') {
          for (const id of ['zh', 'en']) {
            try {
              ctx.effect(() => locale.register(NS, id, dicts[id]))
            } catch {
              /* duplicate registration keeps the first occupant */
            }
          }
        }
        let translate = null
        if (locale && typeof locale.bind === 'function') {
          try {
            translate = locale.bind(NS)
          } catch {
            translate = null
          }
        }
        const fallbackDict = dicts[pickFallbackLocale()] || dicts.en
        const t = (key) => {
          if (translate) {
            try {
              const text = translate(key)
              if (text && text !== key) return text
            } catch {
              /* fall through to the built-in dictionary */
            }
          }
          return Object.prototype.hasOwnProperty.call(fallbackDict, key) ? fallbackDict[key] : key
        }

        const pickDirectory = createPickDirectory(ctx)

        function Section() {
          const subscribe = useCallback((onChange) => {
            if (!locale || typeof locale.subscribe !== 'function') return () => {}
            try {
              return locale.subscribe(onChange) || (() => {})
            } catch {
              return () => {}
            }
          }, [])
          const getSnapshot = useCallback(() => {
            if (!locale || typeof locale.getSnapshot !== 'function') return LOCALE_SNAPSHOT
            try {
              return locale.getSnapshot() || LOCALE_SNAPSHOT
            } catch {
              return LOCALE_SNAPSHOT
            }
          }, [])
          React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
          return h(MigrateSection, { t, pickDirectory })
        }

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'migration',
              order: 30,
              label: () => t('title'),
            },
            Section,
          ),
        )
      },
    }
  },
})
