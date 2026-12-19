#!/usr/bin/env node
/**
 * fix-session-model-route.mjs
 * ---------------------------------------------------------------------------
 * 用途：离线修复「导入过的会话仍指向旧机器模型路由」的问题
 *       （对齐上游 0.10.7 #11 修复器语义）。
 *
 * 原理：**不修改任何既有事件**，只在会话日志末尾追加一条 `model/selection`
 *       记账事件，把该会话的模型路由落到指定的 provider/model：
 *         {"type":"model/selection","seq":N,"time":T,"data":{"provider":"...","model":"...","reasoningEffort":"..."}}
 *       （reasoningEffort 可省；seq = 末事件 seq + 1；time = Date.now()）
 *
 * ⚠️ 警告：必须在【完全退出 DSH】之后运行（桌面版 / 服务端全部退出）！
 *       运行期间不要启动 DSH，否则 DSH 可能并发写同一份会话日志，导致追加
 *       的记账事件被覆盖、或写后校验误判回滚。修完再启动 DSH。
 *
 * 会话日志布局（默认 sessions-root = %USERPROFILE%\.dsh\sessions）：
 *       <sessions-root>\<编码过的cwd>\<sessionId>\session.v4.jsonl.zstd
 *       按目录内 `session*.jsonl*` 泛化识别（兼容历史变体文件名）。
 *       文件为 zstd 压缩的 JSONL（首行 = 单行 header，之后每行一个事件）；
 *       个别文件可能不是 zstd（按魔数 0x28 0xB5 0x2F 0xFD 判断）：
 *       是 zstd → 解压改写后仍用 zstd 压回（扩展名不变）；否则按纯文本 JSONL 处理。
 *
 * 用法示例：
 *   node fix-session-model-route.mjs --provider deepseek --model deepseek-chat --all --dry-run
 *   node fix-session-model-route.mjs --provider deepseek --model deepseek-chat --reasoningEffort high --session 1f2e3d4c-aaaa-bbbb --apply
 *   node fix-session-model-route.mjs --provider openai --model gpt-5 --all --apply --sessions-root "%USERPROFILE%\.dsh\sessions"
 *
 * CLI 契约：
 *   --provider <id>          目标 provider（与 --model 必须同时给出，构成显式目标路由）
 *   --model <id>             目标 model（与 --provider 必须同时给出）
 *   --reasoningEffort <v>    可选，目标 reasoningEffort（如 high/medium/low）
 *   --session <id>           修指定会话（可重复给多个）；与 --all 二者必居其一
 *   --all                    修全部可识别会话；与 --session 二者必居其一
 *   --dry-run                预览：只报告将改什么，不写盘（默认）
 *   --apply                  真正写盘（先备份 → 追加 → 写后校验 → 失败自动回滚）
 *   --sessions-root <path>   会话根目录，默认 %USERPROFILE%\.dsh\sessions（测试时可指向 %TEMP% 假数据）
 *   --trash-root <path>      备份根目录，默认 %USERPROFILE%\.dsh\trash（测试时可指向 %TEMP%）
 *   --help                   打印用法
 *
 * 行为规则：
 *   1) 幂等：会话最后一条 `model/selection` 的 data 与目标完全一致 → 跳过并记为
 *      upToDate；否则追加一条。重复运行第二次应全部 upToDate、零追加。
 *   2) 追加前校验：日志首行是合法 JSON 对象（header）；事件行都是合法 JSON 且带
 *      数字 seq；新 seq = 末事件 seq + 1（无事件则从 0 起）；发现畸形行 → 该会话
 *      FAIL 跳过（绝不写坏）。
 *   3) 备份：每个将被改写的会话，先把原文件（原始字节）拷到
 *      <trash-root>\model-route-fix-<yyyyMMdd-HHmmss>\（保留相对路径），并写
 *      MANIFEST.json（会话 id、原路径、原大小、原 sha256、新 sha256 等）。
 *   4) 写后校验：重读改写后的文件，确认能解压/解析、事件条数 +1、末事件为目标
 *      model/selection、header 未被改动、压缩格式不变；校验失败立即还原原字节并 FAIL。
 *   5) 日志逐步打印（会话 id、动作、原因）；结束输出汇总（updated/upToDate/
 *      failed/warned 计数）与 WARN/FAIL 清单；任一 FAIL 以非零退出码结束。
 *
 * 退出码：0 = 无 FAIL；1 = 存在 FAIL（含会话级失败）；2 = 参数/环境错误。
 * 零外部依赖：只用 Node 内置模块（fs / path / crypto / zlib / os）。
 * ---------------------------------------------------------------------------
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const TOOL_NAME = 'fix-session-model-route';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); // 0x28 0xB5 0x2F 0xFD
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

/* ------------------------------------------------------------------ */
/* 工具函数                                                             */
/* ------------------------------------------------------------------ */

function usage() {
  return [
    `${TOOL_NAME}.mjs — 离线修复「导入过的会话仍指向旧机器模型路由」（追加 model/selection 记账事件）`,
    '',
    '⚠️ 必须在完全退出 DSH 之后运行；修完再启动 DSH。',
    '',
    '用法：',
    '  node fix-session-model-route.mjs --provider <id> --model <id> [--reasoningEffort <v>]',
    '                                (--session <id> [--session <id> ...] | --all)',
    '                                [--dry-run | --apply] [--sessions-root <path>] [--trash-root <path>]',
    '',
    '参数：',
    '  --provider <id>          目标 provider（与 --model 必须同时给出）',
    '  --model <id>             目标 model（与 --provider 必须同时给出）',
    '  --reasoningEffort <v>    可选，目标 reasoningEffort（如 high/medium/low）',
    '  --session <id>           修指定会话（可重复）；与 --all 二者必居其一',
    '  --all                    修全部可识别会话；与 --session 二者必居其一',
    '  --dry-run                预览将改什么，不写盘（默认）',
    '  --apply                  真正写盘（备份 → 追加 → 写后校验 → 失败回滚）',
    '  --sessions-root <path>   会话根目录，默认 %USERPROFILE%\\.dsh\\sessions',
    '  --trash-root <path>      备份根目录，默认 %USERPROFILE%\\.dsh\\trash',
    '  --help                   打印用法',
    '',
    '示例：',
    '  node fix-session-model-route.mjs --provider deepseek --model deepseek-chat --all --dry-run',
    '  node fix-session-model-route.mjs --provider deepseek --model deepseek-chat --reasoningEffort high --session 1f2e3d4c --apply',
    '',
    '幂等：最后一条 model/selection 的 data 与目标一致则跳过（upToDate）；重复运行应零追加。',
    '退出码：0 = 无 FAIL；1 = 有 FAIL；2 = 参数/环境错误。',
    '',
  ].join('\n');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function stampOf(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function clockOf(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function isZstdBuffer(buf) {
  return buf.length >= 4 && buf[0] === ZSTD_MAGIC[0] && buf[1] === ZSTD_MAGIC[1] && buf[2] === ZSTD_MAGIC[2] && buf[3] === ZSTD_MAGIC[3];
}

/** 目标 data（写入事件、幂等比对都用它） */
function targetDataOf(opts) {
  const data = { provider: opts.provider, model: opts.model };
  if (opts.reasoningEffort !== undefined) data.reasoningEffort = opts.reasoningEffort;
  return data;
}

function routeText(data) {
  return `${data.provider}/${data.model}${data.reasoningEffort !== undefined ? ` (reasoningEffort=${data.reasoningEffort})` : ''}`;
}

/** 识别会话日志文件：`session*.jsonl*`（兼容历史变体文件名） */
function isSessionLogName(name) {
  const lower = name.toLowerCase();
  return lower.startsWith('session') && lower.includes('.jsonl');
}

function listSessionLogs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && isSessionLogName(e.name))
    .map((e) => e.name)
    .sort();
}

function listDirs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                             */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    help: false,
    provider: null,
    model: null,
    reasoningEffort: undefined,
    sessions: [],
    all: false,
    mode: null, // 'dry-run' | 'apply'
    sessionsRoot: path.join(os.homedir(), '.dsh', 'sessions'),
    trashRoot: path.join(os.homedir(), '.dsh', 'trash'),
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = (name) => {
      if (i + 1 >= argv.length) throw new Error(`${name} 缺少参数值`);
      return argv[++i];
    };
    switch (a) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--provider':
        opts.provider = need('--provider');
        break;
      case '--model':
        opts.model = need('--model');
        break;
      case '--reasoningEffort':
        opts.reasoningEffort = need('--reasoningEffort');
        break;
      case '--session':
        opts.sessions.push(need('--session'));
        break;
      case '--all':
        opts.all = true;
        break;
      case '--dry-run':
        if (opts.mode === 'apply') throw new Error('--dry-run 与 --apply 互斥');
        opts.mode = 'dry-run';
        break;
      case '--apply':
        if (opts.mode === 'dry-run') throw new Error('--dry-run 与 --apply 互斥');
        opts.mode = 'apply';
        break;
      case '--sessions-root':
        opts.sessionsRoot = path.resolve(need('--sessions-root'));
        break;
      case '--trash-root':
        opts.trashRoot = path.resolve(need('--trash-root'));
        break;
      default:
        throw new Error(`未知参数：${a}`);
    }
  }

  if (opts.help) return opts;

  if (!opts.provider || !opts.model) {
    throw new Error('必须同时提供 --provider 与 --model（显式目标路由）');
  }
  if (opts.all && opts.sessions.length > 0) {
    throw new Error('--session 与 --all 二者必居其一，不能同时使用');
  }
  if (!opts.all && opts.sessions.length === 0) {
    throw new Error('必须指定 --session <id>（可重复）或 --all');
  }
  if (opts.mode === null) opts.mode = 'dry-run'; // 默认 dry-run，防误伤

  return opts;
}

/* ------------------------------------------------------------------ */
/* 日志解析与校验                                                       */
/* ------------------------------------------------------------------ */

/**
 * 解析并校验 JSONL 会话日志。
 * 返回 { header, lines, events }；任何畸形 → throw Error（调用方记 FAIL 并跳过）。
 */
function parseLog(text) {
  const lines = text.split('\n');
  // 末尾换行产生的空尾巴不算一行
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) throw new Error('日志为空：缺少 header 行');

  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    throw new Error('第 1 行 header 不是合法 JSON');
  }
  if (typeof header !== 'object' || header === null || Array.isArray(header)) {
    throw new Error('第 1 行 header 不是 JSON 对象');
  }

  const events = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const no = i + 1;
    if (line.trim() === '') throw new Error(`第 ${no} 行为空行（畸形行）`);
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new Error(`第 ${no} 行不是合法 JSON（畸形行）`);
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
      throw new Error(`第 ${no} 行不是 JSON 对象（畸形行）`);
    }
    if (typeof obj.seq !== 'number' || !Number.isFinite(obj.seq)) {
      throw new Error(`第 ${no} 行缺少数字 seq（畸形行）`);
    }
    events.push(obj);
  }
  return { header, lines, events };
}

function lastModelSelection(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'model/selection') return events[i];
  }
  return null;
}

function buildEventLine(seq, time, data) {
  return JSON.stringify({ type: 'model/selection', seq, time, data });
}

/* ------------------------------------------------------------------ */
/* 会话发现                                                             */
/* ------------------------------------------------------------------ */

/**
 * 布局：<root>\<编码过的cwd>\<sessionId>\session*.jsonl*
 * 兼容：<root>\<sessionId>\session*.jsonl*（少一层时按会话目录处理）。
 * 返回 [{ sessionId, dir }]。
 */
function discoverSessionDirs(root) {
  const out = [];
  for (const encName of listDirs(root)) {
    const encDir = path.join(root, encName);
    if (listSessionLogs(encDir).length > 0) {
      out.push({ sessionId: encName, dir: encDir });
      continue;
    }
    for (const sesName of listDirs(encDir)) {
      out.push({ sessionId: sesName, dir: path.join(encDir, sesName) });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`参数错误：${e.message}\n用 --help 查看用法。\n`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    process.stdout.write(usage());
    return 0;
  }

  const target = targetDataOf(opts);
  const mode = opts.mode;
  const out = (s) => process.stdout.write(s + '\n');
  const log = (level, sessionId, file, msg) => {
    out(`[${clockOf()}] [${level}] ${sessionId}${file ? '/' + file : ''}: ${msg}`);
  };

  if (!fs.existsSync(opts.sessionsRoot)) {
    process.stderr.write(`sessions-root 不存在：${opts.sessionsRoot}\n`);
    return EXIT_USAGE;
  }

  out(`工具：${TOOL_NAME}  模式：${mode === 'apply' ? 'APPLY（写盘）' : 'DRY-RUN（预览，不写盘）'}`);
  out(`目标路由：${routeText(target)}`);
  out(`sessions-root：${opts.sessionsRoot}`);
  out(`备份根目录：${opts.trashRoot}${mode === 'apply' ? '' : '（dry-run 不产生备份）'}`);
  out('⚠️ 请确认已完全退出 DSH 后再执行（apply 模式会写会话日志）。');
  out('--------------------------------------------------------------------------');

  // ---- 会话发现 / 过滤 ----
  const allSessions = discoverSessionDirs(opts.sessionsRoot);
  const warns = [];
  const fails = [];
  const stats = { updated: 0, upToDate: 0, failed: 0, warned: 0 };
  const manifestEntries = [];

  const warn = (sessionId, file, msg) => {
    stats.warned++;
    warns.push(`${sessionId}${file ? '/' + file : ''}: ${msg}`);
    log('WARN', sessionId, file, msg);
  };
  const fail = (sessionId, file, msg) => {
    stats.failed++;
    fails.push(`${sessionId}${file ? '/' + file : ''}: ${msg}`);
    log('FAIL', sessionId, file, msg);
  };

  let selected;
  if (opts.all) {
    selected = allSessions;
    if (selected.length === 0) {
      warn('-', '-', `sessions-root 下未发现任何可识别会话：${opts.sessionsRoot}`);
    }
  } else {
    selected = [];
    for (const want of opts.sessions) {
      const hits = allSessions.filter((s) => s.sessionId === want);
      if (hits.length === 0) {
        fail(want, '-', `会话未在 sessions-root 下找到：${opts.sessionsRoot}`);
        continue;
      }
      if (hits.length > 1) {
        warn(want, '-', `同一会话 id 命中 ${hits.length} 个目录，全部处理`);
      }
      selected.push(...hits);
    }
  }

  // ---- 备份目录（apply 模式，首个备份时才惰性创建；无更新的重复运行不留空目录）----
  let backupDir = null;
  const ensureBackupDir = () => {
    if (!backupDir) {
      backupDir = path.join(opts.trashRoot, `model-route-fix-${stampOf()}`);
      fs.mkdirSync(backupDir, { recursive: true });
    }
    return backupDir;
  };

  const writeManifest = () => {
    if (!backupDir) return;
    const manifest = {
      tool: TOOL_NAME,
      createdAt: new Date().toISOString(),
      mode,
      sessionsRoot: opts.sessionsRoot,
      target,
      entries: manifestEntries,
    };
    fs.writeFileSync(path.join(backupDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8');
  };

  // ---- 逐会话处理 ----
  for (const ses of selected) {
    const logs = listSessionLogs(ses.dir);
    if (logs.length === 0) {
      warn(ses.sessionId, '-', `会话目录内没有 session*.jsonl* 日志，跳过：${ses.dir}`);
      continue;
    }
    if (logs.length > 1) {
      warn(ses.sessionId, '-', `会话目录内有 ${logs.length} 份日志（${logs.join(', ')}），逐个处理`);
    }

    for (const fileName of logs) {
      const filePath = path.join(ses.dir, fileName);
      const relPath = path.relative(opts.sessionsRoot, filePath);

      // 读原始字节
      let raw;
      try {
        raw = fs.readFileSync(filePath);
      } catch (e) {
        fail(ses.sessionId, fileName, `读取失败：${e.message}`);
        continue;
      }

      // 按魔数判断 zstd / 纯文本
      const isZstd = isZstdBuffer(raw);
      let inner; // 解压后的原始字节（纯文本时即原字节）
      if (isZstd) {
        if (typeof zlib.zstdDecompressSync !== 'function') {
          fail(ses.sessionId, fileName, '当前 Node 不支持 zstd（需要 Node ≥23.8 / ≥22.15），无法处理该文件');
          continue;
        }
        try {
          inner = zlib.zstdDecompressSync(raw);
        } catch (e) {
          fail(ses.sessionId, fileName, `zstd 解压失败：${e.message}`);
          continue;
        }
      } else {
        inner = raw;
      }

      // 解析 + 追加前校验
      const text = inner.toString('utf8');
      let parsed;
      try {
        parsed = parseLog(text);
      } catch (e) {
        fail(ses.sessionId, fileName, `追加前校验失败（${e.message}）→ 跳过，未写入`);
        continue;
      }

      const events = parsed.events;
      const lastSel = lastModelSelection(events);
      if (lastSel && deepEqual(lastSel.data, target)) {
        stats.upToDate++;
        log('UP-TO-DATE', ses.sessionId, fileName, `最后一条 model/selection 已是 ${routeText(target)}，跳过`);
        continue;
      }

      const newSeq = events.length > 0 ? events[events.length - 1].seq + 1 : 0;
      const newTime = Date.now();
      const eventLine = buildEventLine(newSeq, newTime, target);
      const reason = lastSel
        ? `最后一条 model/selection 为 ${routeText(lastSel.data)}，与目标不一致`
        : '日志内没有 model/selection 事件';

      if (mode === 'dry-run') {
        stats.updated++;
        log('WOULD-UPDATE', ses.sessionId, fileName, `${reason} → 将追加 model/selection seq=${newSeq} ${routeText(target)}（dry-run 未写盘）`);
        continue;
      }

      // ---- apply：备份 ----
      const origSha = sha256(raw);
      const backupPath = path.join(ensureBackupDir(), relPath);
      try {
        fs.mkdirSync(path.dirname(backupPath), { recursive: true });
        fs.copyFileSync(filePath, backupPath);
        const braw = fs.readFileSync(backupPath);
        if (!braw.equals(raw)) throw new Error('备份文件与原文件字节不一致');
      } catch (e) {
        fail(ses.sessionId, fileName, `备份失败（${e.message}）→ 未写入`);
        continue;
      }

      // ---- apply：追加事件（保留既有字节，仅在末尾补分隔换行 + 新行）----
      const sep = inner.length > 0 && inner[inner.length - 1] !== 0x0a ? Buffer.from('\n') : Buffer.alloc(0);
      const newInner = Buffer.concat([inner, sep, Buffer.from(eventLine, 'utf8'), Buffer.from('\n')]);
      let newRaw;
      try {
        newRaw = isZstd ? zlib.zstdCompressSync(newInner) : newInner;
      } catch (e) {
        fail(ses.sessionId, fileName, `压缩失败（${e.message}）→ 未写入`);
        continue;
      }
      try {
        fs.writeFileSync(filePath, newRaw);
      } catch (e) {
        fail(ses.sessionId, fileName, `写入失败（${e.message}）→ 请从备份还原：${backupPath}`);
        continue;
      }

      // ---- apply：写后校验 ----
      let checkErr = null;
      try {
        const r2 = fs.readFileSync(filePath);
        if (isZstdBuffer(r2) !== isZstd) throw new Error('写后文件压缩格式与原文件不一致');
        const inner2 = isZstd ? zlib.zstdDecompressSync(r2) : r2;
        const p2 = parseLog(inner2.toString('utf8'));
        if (p2.events.length !== events.length + 1) {
          throw new Error(`事件条数校验失败：${p2.events.length} ≠ ${events.length}+1`);
        }
        const last2 = p2.events[p2.events.length - 1];
        if (last2.type !== 'model/selection') throw new Error('末事件不是 model/selection');
        if (!deepEqual(last2.data, target)) throw new Error(`末事件 data 与目标不一致：${JSON.stringify(last2.data)}`);
        if (last2.seq !== newSeq) throw new Error(`末事件 seq 不是 ${newSeq}：${last2.seq}`);
        if (p2.lines[0] !== parsed.lines[0]) throw new Error('header 行被改动');
      } catch (e) {
        checkErr = e;
      }

      if (checkErr) {
        // 立即从原字节还原
        let restored = false;
        try {
          fs.writeFileSync(filePath, raw);
          restored = fs.readFileSync(filePath).equals(raw);
        } catch {
          restored = false;
        }
        const newShaOnDisk = restored ? origSha : sha256(fs.readFileSync(filePath));
        manifestEntries.push({
          sessionId: ses.sessionId,
          file: fileName,
          originalPath: filePath,
          backupPath,
          originalSize: raw.length,
          originalSha256: origSha,
          newSha256: newShaOnDisk,
          appendedSeq: newSeq,
          status: restored ? 'rolled-back' : 'rollback-failed',
          time: newTime,
        });
        writeManifest();
        fail(
          ses.sessionId,
          fileName,
          `写后校验失败（${checkErr.message}）→ ${restored ? '已从备份还原原始字节' : '⚠️ 还原失败，请人工从备份恢复：' + backupPath}`
        );
        continue;
      }

      const finalSha = sha256(newRaw);
      manifestEntries.push({
        sessionId: ses.sessionId,
        file: fileName,
        originalPath: filePath,
        backupPath,
        originalSize: raw.length,
        originalSha256: origSha,
        newSha256: finalSha,
        appendedSeq: newSeq,
        status: 'updated',
        time: newTime,
      });
      writeManifest();
      stats.updated++;
      log('UPDATED', ses.sessionId, fileName, `${reason} → 已追加 model/selection seq=${newSeq} ${routeText(target)}（备份：${backupPath}）`);
    }
  }

  // ---- 汇总 ----
  out('--------------------------------------------------------------------------');
  out(`汇总（按日志文件计）：updated=${stats.updated} upToDate=${stats.upToDate} failed=${stats.failed} warned=${stats.warned}  模式=${mode}`);
  if (mode === 'dry-run' && stats.updated > 0) {
    out(`（dry-run：上面 ${stats.updated} 个 updated 为「将更新」，未写盘）`);
  }
  out(`WARN 清单（${warns.length}）：`);
  if (warns.length === 0) out('  （无）');
  for (const w of warns) out(`  - ${w}`);
  out(`FAIL 清单（${fails.length}）：`);
  if (fails.length === 0) out('  （无）');
  for (const f of fails) out(`  - ${f}`);
  if (backupDir && manifestEntries.length > 0) {
    out(`备份目录：${backupDir}`);
    out(`备份清单：${path.join(backupDir, 'MANIFEST.json')}`);
  }
  if (stats.failed > 0) {
    out('结果：存在 FAIL，退出码 1');
    return EXIT_FAIL;
  }
  out('结果：全部通过，退出码 0');
  return 0;
}

process.exitCode = main(process.argv.slice(2));
