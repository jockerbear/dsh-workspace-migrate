# Changelog

All notable changes to this project. Versions follow SemVer (`0.x`).

## 0.10.0 — 2027-01-02

### Added

- **Per-directory carrying with `not-carried.json`** (upstream 0.10.13): every extra workspace directory can be left out of a new export. The export list renders a checkbox per extra directory (main always travels), the new `carryDirectories` option (`{ workspaceId: [0, 1, …] }`) carries the selection through the browser route and the model tool, and `workspaces.json` records a `carried` flag per directory. Skipped directories keep their record — order, path mapping and session routing are untouched — while their files are listed in a bundle-root `not-carried.json` (relative paths + sizes under the same exclude / credential / offline rules). An update inherits the bundle's own selection when the option is omitted, refreshes the manifest, drops a tree a previous export copied when the box is unchecked again, and removes the manifest once everything travels. Import creates and registers every target directory as before, then reports `notCarried` (directories / files / bytes) with an actionable warning; the import preview shows the gap per directory plus editable per-directory target inputs (remap keys are the source paths the host already honoured).
- **Upstream `.dshmig` single-file bundles** (upstream 0.10.11): `isZipPath` now accepts `.dshmig`, so bundle listing, preview and import treat it like a `.zip`; a *folder* that only holds `.dshmig` packs gets an actionable hint naming the candidates instead of the generic missing-manifest error.
- **Directory-picker availability gates the browse buttons** (upstream 0.10.12): `createPickDirectory` exposes a lazily probed `available` flag (seats are read at render time, long after boot), and the five browse buttons disable themselves with a tooltip when no picker seat exists — picker errors were already surfaced by both panes.

### Fixed

- **The export list rendered `附加目录: undefined`**: `inventory` returned bare path strings while the client read `directory.path`. Inventory now returns `{ path }` objects, matching the preview shape.

### Notes

- Regression coverage: 17 new smoke assertions for carrying (default carries all, selection drops the body copy, carried flags, manifest contents + excludes, result/preview reporting, inventory objects, update inheritance + refresh + empty state key, re-carry cleanup, un-carry tree removal, import gap reporting + counts, per-directory remap, two source contracts) and 4 for `.dshmig` / picker availability — **314 smoke assertions total**, `migrate-govern.ps1 selftest` 132 items.
- `installation-directory` guard checked against DSH 0.4.1-alpha.2 source: it lives only in `dsh-api-workspace-controller` (RPC) and the client API — the `workspaceRegistry` service this plugin uses has no guard, so no code change was needed.
- `engines.dsh` unchanged — one build still covers DSH 0.2.x–0.4.x; re-verified on DSH **0.4.1-alpha.2**.

## 0.9.9 — 2027-01-02

### Changed

- **Oversized files ride in the bundle by default** (upstream 0.10.13): the 4 GiB single-file / whole-bundle envelope no longer applies unless the operator opts in. `maxFileBytes` / `maxBundleBytes` now default to *no limit* — an explicit config keeps the old staging/warning at that ceiling, and a new export option `oversizedOutside` (UI: 「超大文件不进包（兼容 FAT32）」, unchecked by default) restores the old 4 GiB-1 `.large/` staging without any config. ZIP64 packing already covered the archive side (0.9.0 · upstream 0.10.7 #12), project-file copies were already kernel-streaming `fsp.copyFile`, and the update "unchanged" comparison already hashes through the streaming `sha256File`, so the larger payloads add no memory regression.

### Fixed

- **An update that packs nothing oversized cleans a stale `large-files.json`** (upstream 0.10.13): the manifest used to survive a policy switch, sending the importer looking for a `.large/` payload the bundle no longer pairs with. The sibling `.large/` directory, if any, is ignored without a manifest and self-heals on the next staged export.

### Notes

- An update that omits `oversizedOutside` inherits the bundle's own policy (same rule as `includeFiles`); `manifest.options.oversizedOutside` records it, and the model tool exposes the same option.
- Regression coverage: 9 new smoke assertions (default packs everything, browser-route plumbing, policy inheritance, stale-manifest cleanup, explicit-config precedence, three source contracts); **293 smoke assertions total**, `migrate-govern.ps1 selftest` 132 items.
- `engines.dsh` unchanged — one build still covers DSH 0.2.x–0.4.x; re-verified on DSH **0.4.1-alpha.2**.

## 0.9.8 — 2026-12-30

### Fixed

- **Directory picker probes the colon associated key first**: DSH 0.4.0-alpha.1 renamed associated service keys from `ns.name` to `ns:name`, and the dot form — which the client seat still used at `client.js` — is accepted only silently today and will be removed in a later breaking release. The seat probe now tries `remote:directoryPicker` first and keeps `remote.directoryPicker` plus the `remote` namespace behind it, with every probe isolated so one missing or throwing seat can no longer mask the fallbacks that follow it. The `uiWorkspace.pickDirectory()` catalogued fallback is unchanged.

### Notes

- Regression coverage: 2 new smoke assertions (colon-key probe ordered first, dot-key + `remote` namespace fallbacks kept); **284 smoke assertions total**, `migrate-govern.ps1 selftest` 132 items. The picker seat itself is UI-only and cannot be driven headless, so the contract is held at source level.
- `engines.dsh` unchanged — one build still covers DSH 0.2.x–0.4.x; re-verified on DSH **0.4.1-alpha.1** (bundle `fiberPhase=active`, live `dsh_migrate_status` / `dsh_migrate_export` dry-run both clean).
- Released as `v0.9.8` so every machine picks the picker fix up from the Release tarball; the intermediate `0.9.7-local.1` build never shipped and keeps no index entry.

## 0.9.7 — 2026-12-28

### Added

- **Multi-directory workspaces migrate in full** (ported from upstream 0.10.13): DSH 0.4 environments can hold several directories, and until now only the main one travelled. Export writes `workspaces.json` v2 with `directories: [{path, folder}]` — the main directory keeps the historical `safeName(id)` folder so every existing bundle and state key still lines up, extras get `id--index` — copies each directory into its own `files/<folder>`, and records per-directory state under `id::index`. Import derives one target per directory (explicit `remap` → `<rootDir>/<title>--<basename>` → refuse, keeping the SEC-02 stance that bundle paths are never written by default), maps session paths across every directory, creates them all, and writes the full resource list back through `environments.setResources` as a **union** — a directory the operator added locally after the first import is never dropped. Large-file restore and the cwd-containment guard are directory-aware; a host without `setResources` warns and keeps the main directory only.
- **Inventory and preview expose the directory list**; the export selection list and import preview render extra directories as `附加目录` lines.

### Notes

- Legacy bundles without the `directories` fields keep importing through the id-based main-folder fallback (covered by an explicit regression check); upstream `.dshmig` bundles' folder names are read as-is through the explicit `folder` field. Per-directory remap inputs, per-directory carrying checkboxes and `not-carried.json` remain deferred — the current scope always carries every directory (upstream's default).
- Regression coverage: 8 new smoke assertions (directory plan, per-directory files/state, inventory field, target derivation + setResources, cwd mapping, union-not-replace, unsupported-host warning, legacy fallback); **282 smoke assertions total**, `migrate-govern.ps1 selftest` 132 items.
- `engines.dsh` unchanged.

## 0.9.6 — 2026-12-28

### Fixed

- **`environment/change` never decides lineage and never travels in an append tail** (upstream 0.10.13): the event is this machine's local state once a full import has retargeted it, so the bundle's copy used to make the *second* update import read as a fork and permanently block fast-forward for that session. The accounting set now includes it — a session without a record gets one from DSH itself at its next turn start — and `renumberTail` closes the seq holes the filter can leave mid-tail (index-based renumbering; previously only a non-zero delta renumbered at all).
- **An old host now fast-forwards content from bundles whose prefix carries the event**: the 0.9.4 skip guards only wholesale log writes (the create path), because a merge appends content events alone.
- **Pasted bundle paths survive Windows "Copy as path" noise** (upstream 0.10.11): `resolveBundlePath` tries the original first — a real file name may legitimately contain such characters — then falls back to the quote-stripped, bidi/zero-width-free form. Applied at the preview, check, import and update-export entries.
- **Up-to-date imports restore workspace membership for unowned sessions** (upstream 0.10.13): when this machine's workspace record is gone (a DSH-side workspace deletion keeps the session logs), the re-import used to leave the session unowned; the `updated` outcome already re-attached it, `upToDate` now does too.

### Notes

- Borrowed from upstream `lij0000-arch/dsh-workspace-migrate` **0.10.10–0.10.13** (previous watermark: 0.10.9 / #14). Reviewed and deferred with reasons: the multi-directory workspace port (architecture divergence; both migration endpoints are single-directory today), ZIP64-default transport replacing `.large/` staging (battle-tested flows), `.dshmig` directory scanning (the recent-bundle list already covers it) and picker-availability UX (client errors are already surfaced).
- Regression coverage: 4 new smoke assertions plus 3 rewritten for the new tail semantics (second-import no-fork, old-host content fast-forward, seq contiguity without the event); **274 smoke assertions total**, `migrate-govern.ps1 selftest` 132 items.
- `engines.dsh` unchanged.

## 0.9.5 — 2026-12-28

### Added

- **The manifest records the exporting DSH version (`source.dshVersion`).** A best-effort probe reads it from `DSH_INSTALL_DIR`, the Desktop host's own ASAR installation, or the CLI layout; a deployment that answers none records nothing instead of guessing.
- **An import from a newer source warns once, up front.** When the bundle's recorded DSH orders above the running one — numeric triples first, then release > rc > beta > alpha — the report leads with a single warning naming both versions and the remedy (upgrade the host), instead of leaving the operator to infer it from each per-session skip.

### Notes

- Regression coverage: 6 new smoke assertions (probe recording; newer, equal, prerelease-reverse and missing-field warning behavior).
- The release gate now diffs the append vocabulary against the running DSH's `known-event-types` in both directions and fails when they drift, so a future DSH event addition breaks the gate before it can break a fast-forward; the extraction runs through an `ELECTRON_RUN_AS_NODE` child because the list lives inside `app.asar`. 273 smoke assertions total, `migrate-govern.ps1 selftest` 132 items.
- `engines.dsh` unchanged.

## 0.9.4 — 2026-12-27

### Fixed

- **Fast-forward merges accept `environment/change` on a host that can read it.** DSH 0.4.0-alpha.2 onward writes this event into workspace sessions at turn start; the append gate's event vocabulary was snapshotted at 0.3.0-rc.1 and refused it, so re-importing a bundle grown on a current machine reported a conflict instead of appending. The type is now admitted dynamically — only when the running host offers the workspace environments registry that carries it — because appending an event an older DSH cannot read would make that session unopenable there.
- **Bundled environment records are repointed at this machine's environment.** The bundled `environment/change` id names the source machine's environment, which the target registry does not store; a session that records a missing environment never records the real one (its log already answers "which environment"), so it would follow no environment forever. On both the full-import and fast-forward paths the event's id now becomes the accounting workspace's `defaultEnvironmentId` — the id this machine would have recorded itself. Sessions no workspace accounts for keep the bundled id; they follow no environment either way.
- **An older host skips such sessions with an explicit reason instead of writing an unreadable log.** The cross-format probe only runs on a session-format mismatch, but a vocabulary gap alone also makes DSH refuse the whole log; the import now checks the known divergence up front and reports that the source DSH is newer, rather than creating a session the next read would reject.

### Notes

- Regression coverage: 9 new smoke assertions (full-import repoint, older-host skip on create and fast-forward, current-host append with repoint and contiguous seq); `migrate-govern.ps1 selftest` 132 items.
- `engines.dsh` unchanged: the fix keys off the live `workspaceRegistry.environments` capability, so one build still covers DSH 0.2.x–0.4.x. Verified on DSH 0.4.0-rc.1.

## 0.9.3 — 2026-12-25

### Fixed

- **Exports skip sync-drive cloud placeholders instead of dying on them.** A placeholder (`FILE_ATTRIBUTE_OFFLINE` / `RECALL_ON_*`) keeps only metadata on this machine — its bytes live in the cloud and may have been written by the other machine's DSH. Copying one either hydrates data nobody asked to download or fails outright with `UNKNOWN: unknown error, copyfile` while the cloud file provider is not running. One PowerShell pass now reads attributes only (never file bytes), prunes the directories exports never pack (`node_modules`, `.git`, `dist`, …) instead of flat `-Recurse`, and the skipped files are reported in a single warning next to the credential-file notice.
- **Probe results are aligned and honest.** Relative keys are stripped from the probe's own `@@ROOT@@` marker case-insensitively; paths that cannot be aligned (8.3 short-name drift) are counted and warned about instead of failing open, and a partial listing (stderr from an unreadable subdirectory), a timeout or a non-zero exit degrades to an explicit warning that says the skip capability is reduced — exports keep their previous behavior rather than crashing.
- **An incremental update never shrinks a bundle over a placeholder.** A file packed by an earlier export that is a placeholder now keeps its packaged copy (counted as unchanged, retained in `state.json`) instead of being deleted by the update cleanup pass, and the warning states that retained copies are kept.

### Notes

- The probe covers project files — the path where this failure lived. Attachments and session logs under a sync-drive DSH home are out of scope for now.
- Regression coverage: 9 cloud-placeholder assertions (fresh skip, warning content, no hydration, local-again repack, update retention, unchanged accounting, fixture cleanup); 256 smoke assertions total, `migrate-govern.ps1 selftest` 132 items.

## 0.9.2 — 2026-12-24

### Fixed

- **DSH 0.4.0 workspace compatibility.** DSH 0.4 removed `Workspace.path`; inventory, export (`workspaces.json` + project files), undo snapshots and stale-project cleanup now resolve a live workspace's directory through `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`. Older DSH releases keep using their `workspace.path` field as a fallback.
- **Unresolvable directories never cause silent file loss or mistaken cleanup.** Export warns instead of writing a fake path or pretending project files were copied. Stale-project cleanup only deletes after `ENOENT`/`ENOTDIR` proves the directory is gone; unresolved environments, permission errors and temporarily unreachable drives are skipped and reported.
- **Bundles made by 0.9.1 on DSH 0.4 remain importable.** When `workspaces.json` has no `path`, import restores the project under the chosen root using its title (or a sanitized id), refuses to proceed without a root, and never uses an empty key for per-project path remapping. Member sessions are reattached from the bundled `sessionIds`; descendants carried only through `parentSession` inherit that owning workspace by walking parent links. Their old `cwd` is recovered from manifest metadata so the session header and content can be rewritten. Mapping is per owning workspace, so two workspaces sharing one old directory still land under their own targets. The import page explains why those rows have no editable source path.
- **Mapped session cwd cannot traverse outside its target.** Before creating a directory or session, the canonical mapped cwd is checked against the resolved project targets. A path such as `<old-root>\\..\\..\\outside` is rejected as a skipped session instead of passing a string-prefix test and creating a directory outside the import root.
- **Project destinations stay distinct.** Explicit mappings that send two projects to the same directory are refused before anything is created; title-derived collisions (including from mixed legacy/pathless bundles) get `-2`, `-3`, … suffixes consistently in the client and Host.

### Compatibility

- `engines.dsh` adds `>=0.4.0-alpha.1 <0.5.0`. The 0.4 line was verified against DSH 0.4.0-alpha.1; 0.3.0-rc.4 and the retained 0.2.x path remain covered by the existing branches.
- DSH 0.4 sessions may contain `environment/change`, which older DSH versions may not read. Prefer matching DSH versions, or migrate from an older version to 0.4.

## 0.9.1 — 2026-12-20

### Fixed

- **An update that omits the packaging flags keeps the bundle's own scope**: `includeFiles`, `includeAttachments` and `attachmentsMode` are now inherited from the target bundle's manifest when the caller does not state them — the same rule `includePlugins` already followed. Previously an omitted flag was coerced to `false`, so `mode=update` silently stripped `files/` and `attachments/` that were already inside the bundle and a later restore lost those project files. An explicit `true`/`false` still wins.

## 0.9.0 — 2026-12-19

### Added

- **Model routes land on this machine's default model** (upstream 0.10.7 #11). Imported and fast-forwarded sessions get one `model/selection` accounting event pointing at the local `agentDefaultModel` selection, so a continued conversation authenticates here instead of chasing the old machine's provider. `modelRoute: 'keep'` preserves the bundled route; the new `tools/fix-session-model-route.mjs` repairs already-imported sessions offline (run `--dry-run` first, after fully exiting DSH).
- **Oversized files travel beside the bundle** (upstream 0.10.2): files beyond the 4 GiB envelope limit are excluded from the archive and staged under `<包名>.large/` with a `large-files.json` manifest; import restores them automatically when the directory rides along (override the location with `largeDir`).
- **Attachment packing follows references** (upstream 0.7.0): the bundle carries only the attachments the exported sessions reference, not the whole library. `attachmentsMode: 'all'` restores whole-library packing; if no reference resolves the exporter falls back to whole-library packing rather than ship a bundle missing blobs.
- **Plugin manifest + setup conversation** (upstream 0.6.0): `includePlugins` records the source profile's plugin list as `plugins.json` (local `link:`/`file:` plugins are marked, never assumed installable); importing with `pluginSetup: true` creates one "插件安装" conversation whose messages contain the install commands as text. Nothing is ever installed automatically.
- **"Undo this import" survives a restart** (upstream 0.7.0): what the last import created is persisted to `~/.dsh/migrations/last-import.json`. Undo moves sessions into `~/.dsh/trash/undo-import-<ts>/` with a MANIFEST instead of hard-deleting, and refuses any session whose event count grew since (continued conversations are never taken away). New route `GET /api/dsh-migrate/last-import`.

### Changed

- **Lineage comparison is content-based** (upstream 0.10.5 #7): `time` and accounting events (`model/selection`, `agent/inbox/spliced`, delivery markers, placeholder system heads) no longer decide whether two logs are the same session — round-trip imports no longer report phantom "diverged" histories. Genuine content divergence still refuses to merge and never touches the local log.
- **Fast-forward tails renumber when counts drift**: appended events carry contiguous seqs, and their internal seq references (`image/offload` `targets[].seq`, envelope `sourceEventSeqs`, `surfaceOp` ranges, `messageSeqs`, `throughSeq`, `headerSeq`, …) move with them (upstream 0.10.8 #13).
- **One build spans DSH 0.2.x and 0.3.x** (upstream 0.10.6 engines shape). Verified on DSH 0.3.0-rc.4; on 0.2.x the preserved 0.7.0 code paths apply, and every fast-forward candidate is still constructed through the running DSH's own Session constructor before an append.
- Project files copy per file instead of one whole-tree `cp` (needed for oversize interception), and every recursive copy refuses source/target pairs whose real paths contain one another (upstream 0.10.9 #14).

### Fixed

- **Placeholder system heads are normalized** (upstream 0.10.7 #9/#10): logs and bundles carrying `source.kind = "system-prompt-placeholder"` were refused as corrupt; they now normalize to the legal `{ kind: "system-prompt", placeholder: true }` shape on every bundle-read path.
- **Dangling `developer/message` `headerSeq` is dropped before writing** (upstream 0.10.4 #5) instead of making the whole session unreadable at the next read; the import report counts cleared fields.

## 0.8.1 — 2026-12-17

### Fixed

- **DSH 0.3 上插件接口全部 401（“需要先在 Harness 中登录”）.** 0.3 把请求准入移到了 WebServer 载体：插件路由用的是默认 `auth: required`，能走到 handler 的请求已经过 Host/Origin 与凭据校验。插件却在 handler 里又用 `connection.admit({ headers })` 自查；0.3 的 `ConnectionTrustRequest` 还需要 url/socket 等事实，缺了这些会把自己的合法请求判成 401。现在 0.3 路径（有 `admit` 且没有 `requestRejection`）直接信任载体已完成的准入；0.2 路径保持原行为。

## 0.8.0 — 2026-12-13

### Changed

- **DSH 0.3.0 compatibility.** `engines.dsh` is now `^0.3.0-rc.1`; 0.7.0 (and earlier 0.7.x) remain the releases for DSH 0.2.x.
- **Candidate-log validation follows the 0.3 constructor contract.** The fast-forward probe now creates throwaway `SessionData` through `ctx.sessionData.create()` and constructs it with `ctx.sessions.prepare(data, { mode: 'create' })`, replacing the removed `prepare(id, { seed, ... })` overload. The probe is never flushed, so the JSONL backend writes nothing.
- **Event vocabulary updated to 0.3.0-rc.1**: `action-cards/decision` and `workspace-root/change` are now accepted when appending a tail.
- **Cross-format imports are probed before creation.** When a bundle's session format differs from the local one, every session log is validated through the current DSH constructor first; a log the current build cannot read is skipped with an explicit reason instead of being written as an unreadable session. Same-format imports keep the original fast path.

## 0.7.0 — 2026-11-15

### Added

- **Incremental re-import of re-activated sessions.** When a session id already exists on the destination, import now appends the unseen tail if — and only if — the local log is a strict prefix of the bundled one. Diverged histories (both sides resumed) and sessions held by a live writer are skipped with an explicit reason instead of being silently dropped; a log-format mismatch and event types this DSH build would refuse to read are skipped too.
- Import report fields: `sessionsUpdated`, `eventsAppended`, `sessionsUpToDate`, `updatedSessions`, `seeded`.
- Export update report fields: `sessionsUpdated`, `eventsAdded`.
- Import UI: “Update existing sessions (fast-forward only)” checkbox (default on) plus an explicit note that appended events cannot be undone.
- `CHANGELOG.md`, minimal CI (`.github/workflows/ci.yml`), `.gitattributes`.

### Changed

- Same-id sessions are no longer reported as “本机已存在同名会话”. Skip reasons now distinguish up-to-date, local-newer and diverged cases; the message says “同 id 会话”.
- Seeded (fork) sessions are imported with DSH’s native structure — inherited prefix + `session/end-seed` marker + own events, created with `inheritedEventCount`. This fixes a pre-existing bug where the importer prepended the parent prefix again, duplicated events and made the batch fail the backend’s seq-contiguity check.

### Safety

- Appends go through `sessionPersistence.open(id, 'write')`, so the backend keeps its single-writer and contiguous-`seq` guarantees; the first appended event must start at the local next-seq.
- Lineage is proven with `header.createdAt` plus the `seq`/`type`/`time` tuple, so path rewriting can never fake a match or a mismatch across re-imports to a different root.
- The event vocabulary of the running DSH build is checked before an append; unknown non-`ignorable` types are refused instead of poisoning an existing session.
- The candidate log (local prefix + tail) is constructed once through DSH's own `Session` constructor via `ctx.sessions.prepare()` — no store entry, no announce — so malformed payloads of otherwise-known types are refused before anything is written.
- The plugin never rewrites or deletes existing local events, and updated sessions are excluded from “Undo this import”.

## 0.6.1 — 2026-11-13

- Remember the last export location; the placeholder shows the effective default directory.

## 0.6.0 — 2026-11-11

- Display name “备份与迁移”; remember import targets; browser `.zip` upload; zip transport envelope hardening.

## 0.5.3-local.7 — 2026-11-11

- Dialog pickers for the bundle and the import root; remember the last import root.
