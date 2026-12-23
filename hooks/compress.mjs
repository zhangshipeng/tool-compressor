import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const envInt = (name, fallback) => {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const MIN_ORIGINAL_CHARS = envInt('KIMI_TOOL_COMPRESSOR_MIN_CHARS', 4000);
const TARGET_CHARS = envInt('KIMI_TOOL_COMPRESSOR_TARGET_CHARS', 6000);
const MAX_LINE_CHARS = envInt('KIMI_TOOL_COMPRESSOR_MAX_LINE_CHARS', 400);
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const BASH_MTIME_WINDOW_MS = 180_000;
const STDIN_LIMIT = 4 * 1024 * 1024;

const BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg|mp4|mov|webm|avi|mp3|wav|pdf|zip|gz|tgz|bz2|xz|7z|tar|so|dll|dylib|exe|bin|woff2?|ttf|otf|eot|sqlite3?|db|class|pyc)$/i;

const IMPORTANT_LINE_RE = /(\berror\b|\bfailed\b|\bfailure\b|\bfatal\b|\bexception\b|\btraceback\b|\bpanic\b|\bcritical\b|\bwarn(?:ing)?\b|denied|refused|timed?\s*out|cannot|not found|exit code|\u9519\u8bef|\u5931\u8d25|\u5f02\u5e38|\u8b66\u544a|\u4e25\u91cd)/i;

const ANSI_RE = /[\u001b\u009b][[\]()#;?]*(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007|[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;

const homeDir = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
const backupRoot = process.env.KIMI_TOOL_COMPRESSOR_BACKUP_DIR || path.join(homeDir, 'tool-compressor', 'backups');
const claimRoot = path.join(homeDir, 'tool-compressor', 'claims');

function safeSegment(s, max = 120) {
  return String(s || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max) || 'x';
}

function stripControlAndCr(text) {
  const withoutAnsi = text.replace(ANSI_RE, '');
  const lines = withoutAnsi.split('\n');
  return lines.map((line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean.includes('\r')) {
      const parts = clean.split('\r');
      return parts[parts.length - 1];
    }
    return clean;
  });
}

function capLine(line, maxChars) {
  if (line.length <= maxChars) return line;
  const head = Math.floor(maxChars * 0.7);
  const tail = maxChars - head - 20;
  return `${line.slice(0, head)} \u2026[${line.length - head - tail}\u5b57\u7b26\u7701\u7565]\u2026 ${line.slice(-Math.max(0, tail))}`;
}

function collapseDuplicates(numberedLines) {
  const out = [];
  let i = 0;
  while (i < numberedLines.length) {
    const [lineNo, raw] = numberedLines[i];
    const trimmed = raw.trim();
    let j = i + 1;
    while (j < numberedLines.length && numberedLines[j][1].trim() === trimmed) j++;
    const runLen = j - i;
    if (runLen >= 3 && trimmed.length > 0) {
      out.push(numberedLines[i]);
      out.push([lineNo, `[\u4e0a\u884c\u91cd\u590d ${runLen} \u6b21\uff0c\u5df2\u5408\u5e76]`]);
      i = j;
    } else {
      for (let k = i; k < j; k++) out.push(numberedLines[k]);
      i = j;
    }
  }
  return out;
}

function prepareLines(fullText, firstLineNo = 1) {
  const rawLines = stripControlAndCr(fullText);
  const capped = rawLines.map((l, idx) => [firstLineNo + idx, capLine(l, MAX_LINE_CHARS)]);
  return collapseDuplicates(capped);
}

function joinRange(lines) {
  return lines.map(([n, content]) => `${n}\t${content}`).join('\n');
}

function buildBudgetedText(numberedLines, budgetChars) {
  const totalLines = numberedLines.length;
  const overhead = 700;
  const bodyBudget = Math.max(1000, budgetChars - overhead);
  const headBudget = Math.floor(bodyBudget * 0.34);
  const midBudget = Math.floor(bodyBudget * 0.32);
  const tailBudget = Math.floor(bodyBudget * 0.34);

  const pickFromStart = (startIdx, budget, maxLines) => {
    const picked = [];
    let chars = 0;
    for (let i = startIdx; i < totalLines && picked.length < maxLines; i++) {
      const len = numberedLines[i][1].length + 10;
      if (chars + len > budget) break;
      picked.push(i);
      chars += len;
    }
    return picked;
  };

  const pickFromEnd = (endIdx, budget, maxLines) => {
    const picked = [];
    let chars = 0;
    for (let i = endIdx - 1; i >= 0 && picked.length < maxLines; i--) {
      const len = numberedLines[i][1].length + 10;
      if (chars + len > budget) break;
      picked.unshift(i);
      chars += len;
    }
    return picked;
  };

  const headIdx = new Set(pickFromStart(0, headBudget, 60));
  const tailIdx = new Set(pickFromEnd(totalLines, tailBudget, 60));

  const important = new Set();
  for (let i = 0; i < totalLines; i++) {
    if (IMPORTANT_LINE_RE.test(numberedLines[i][1])) {
      important.add(i);
    }
  }
  const expanded = new Set();
  for (const idx of important) {
    for (const n of [idx - 1, idx, idx + 1]) {
      if (n >= 0 && n < totalLines) expanded.add(n);
    }
  }

  const sortedMid = [...expanded].filter((i) => !headIdx.has(i) && !tailIdx.has(i)).sort((a, b) => a - b);
  let midChars = 0;
  const chosenMid = new Set();
  for (const idx of sortedMid) {
    const len = numberedLines[idx][1].length + 10;
    if (midChars + len > midBudget) continue;
    chosenMid.add(idx);
    midChars += len;
  }

  const allIdx = new Set([...headIdx, ...chosenMid, ...tailIdx]);
  const sorted = [...allIdx].sort((a, b) => a - b);
  if (sorted.length === 0) return joinRange(numberedLines.slice(0, 30));

  const chunks = [];
  let runStart = sorted[0];
  let prev = sorted[0];
  const flush = (end) => {
    chunks.push(joinRange(numberedLines.slice(runStart, end + 1)));
  };
  for (let k = 1; k < sorted.length; k++) {
    const cur = sorted[k];
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    flush(prev);
    const omittedStart = numberedLines[prev][0] + 1;
    const omittedEnd = numberedLines[cur][0] - 1;
    const label = omittedEnd > omittedStart ? `\u7b2c ${omittedStart}-${omittedEnd} \u884c\uff08${cur - prev - 1} \u884c\uff09` : `\u7b2c ${omittedStart} \u884c`;
    chunks.push(`\u2026 [\u7701\u7565${label}\uff0c\u5b8c\u6574\u5185\u5bb9\u89c1\u539f\u6587\u5907\u4efd] \u2026`);
    runStart = cur;
    prev = cur;
  }
  flush(prev);
  return chunks.join('\n');
}

export function compressText(fullText, opts = {}) {
  const kind = opts.kind || 'bash';
  const minChars = opts.minChars ?? MIN_ORIGINAL_CHARS;
  const targetChars = opts.targetChars ?? TARGET_CHARS;
  if (!fullText || fullText.length < minChars) return null;

  const firstLineNo = opts.firstLineNo ?? 1;
  const numbered = prepareLines(fullText, firstLineNo);
  const cleanText = numbered.map(([, l]) => l).join('\n');
  const rawLineCount = fullText.split('\n').length;

  let compressed;
  if (cleanText.length <= targetChars) {
    if (cleanText.length > fullText.length * 0.85 || fullText.length - cleanText.length < 1200) return null;
    compressed = cleanText;
  } else {
    compressed = buildBudgetedText(numbered, targetChars);
    if (compressed.length > targetChars * 1.2) {
      compressed = compressed.slice(0, Math.floor(targetChars * 1.2));
    }
  }

  if (compressed.length >= fullText.length * 0.8 || fullText.length - compressed.length < 1000) return null;
  return {
    text: compressed,
    originalChars: fullText.length,
    compressedChars: compressed.length,
    originalLines: rawLineCount,
    kind,
  };
}

function readFileHead(filePath, bytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readFileCapped(filePath, maxBytes = MAX_SOURCE_BYTES) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size === 0) return null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const read = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function findSessionDirs(sessionId) {
  if (!sessionId) return [];
  const sessionsRoot = path.join(homeDir, 'sessions');
  const found = [];
  let groups;
  try {
    groups = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const g of groups) {
    if (!g.isDirectory()) continue;
    const candidate = path.join(sessionsRoot, g.name, sessionId);
    try {
      if (fs.statSync(candidate).isDirectory()) found.push(candidate);
    } catch {}
  }
  return found;
}

function cleanupOldClaims() {
  try {
    fs.mkdirSync(claimRoot, { recursive: true });
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const f of fs.readdirSync(claimRoot)) {
      const p = path.join(claimRoot, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {}
    }
  } catch {}
}

function tryClaimTaskFile(taskLogPath, toolCallId) {
  try {
    fs.mkdirSync(claimRoot, { recursive: true });
    const key = crypto.createHash('sha1').update(taskLogPath).digest('hex');
    const claimFile = path.join(claimRoot, `${key}.json`);
    const now = Date.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(claimFile, 'wx');
        try {
          fs.writeFileSync(fd, JSON.stringify({ toolCallId, at: now }));
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') return true;
        let prev;
        try {
          prev = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
        } catch {
          return false;
        }
        if (prev.toolCallId === toolCallId) return true;
        if (now - (prev.at || 0) < BASH_MTIME_WINDOW_MS) return false;
        try {
          fs.unlinkSync(claimFile);
        } catch {
          return false;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

function findBashFullOutput(toolOutput, toolCallId, sessionId) {
  if (toolOutput.length < 1900) return null;
  const probe = toolOutput.slice(0, 1800);
  const now = Date.now();
  const candidates = [];

  for (const sessionDir of findSessionDirs(sessionId)) {
    const taskRoots = [];
    const agentsDir = path.join(sessionDir, 'agents');
    try {
      for (const a of fs.readdirSync(agentsDir, { withFileTypes: true })) {
        if (a.isDirectory()) taskRoots.push(path.join(agentsDir, a.name, 'tasks'));
      }
    } catch {}
    taskRoots.push(path.join(sessionDir, 'tasks'));

    for (const root of taskRoots) {
      let entries;
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const logPath = path.join(root, e.name, 'output.log');
        try {
          const st = fs.statSync(logPath);
          if (!st.isFile() || now - st.mtimeMs > BASH_MTIME_WINDOW_MS || st.size < 1800) continue;
          const head = readFileHead(logPath, 8192);
          if (!head.startsWith(probe)) continue;
          candidates.push({ logPath, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of candidates) {
    if (!tryClaimTaskFile(c.logPath, toolCallId)) continue;
    const full = readFileCapped(c.logPath);
    if (full && full.startsWith(probe)) return { text: full, sourceHint: null };
  }
  return null;
}

function findSpillOutput(toolOutput) {
  const m = toolOutput.match(/^output_path:\s*(.+)$/m);
  if (!m) return null;
  const outputPath = m[1].trim();
  if (!outputPath || !path.isAbsolute(outputPath)) return null;
  try {
    const text = readFileCapped(outputPath);
    if (text && text.length >= 2000) return { text, sourceHint: `\u539f\u59cb\u6ea2\u51fa\u6587\u4ef6: ${outputPath}` };
  } catch {}
  return null;
}

function readReadSource(toolInput, cwd) {
  const rawPath = toolInput.path || toolInput.file_path;
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd || process.cwd(), rawPath);
  if (BINARY_EXT_RE.test(absPath)) return null;

  const content = readFileCapped(absPath, 10 * 1024 * 1024);
  if (content === null) return null;
  if (content.slice(0, 4096).includes('\0')) return null;

  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  let start = Number.isFinite(toolInput.line_offset) ? toolInput.line_offset : 1;
  let end;
  if (start < 0) {
    start = Math.max(1, total + start + 1);
    end = total;
    if (Number.isFinite(toolInput.n_lines) && toolInput.n_lines > 0) end = Math.min(total, start + toolInput.n_lines - 1);
  } else {
    start = Math.max(1, Math.floor(start));
    end = Number.isFinite(toolInput.n_lines) && toolInput.n_lines > 0 ? Math.min(total, start + Math.floor(toolInput.n_lines) - 1) : Math.min(total, start + 1999);
  }
  if (start > total || start > end) return null;

  const colOffset = Number.isFinite(toolInput.column_offset) && toolInput.column_offset > 0 ? Math.floor(toolInput.column_offset) : 0;
  const selected = [];
  for (let ln = start; ln <= end; ln++) {
    const raw = lines[ln - 1].replace(/\r$/, '');
    selected.push(colOffset ? raw.slice(colOffset) : raw);
  }
  return {
    text: selected.join('\n'),
    sourceHint: `\u6e90\u6587\u4ef6\u4ecd\u5728\u78c1\u76d8: ${absPath}\uff08\u884c ${start}-${end}\uff09`,
    firstLineNo: start,
    isReadSource: true,
  };
}

function writeBackup(fullText, sessionId, toolCallId, toolName) {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(backupRoot, day);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${safeSegment(sessionId, 40)}__${safeSegment(toolCallId, 60)}__${safeSegment(toolName, 20)}.txt`;
  const filePath = path.join(dir, fileName);
  const fd = fs.openSync(filePath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, fullText, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  return filePath;
}

export function processHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.hook_event_name && payload.hook_event_name !== 'PostToolUse') return null;

  const toolName = payload.tool_name || payload.toolName || '';
  const toolOutput = typeof payload.tool_output === 'string' ? payload.tool_output : '';
  if (!toolOutput || toolOutput.length < 1900) return null;

  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : (payload.toolInput || {});
  const sessionId = payload.session_id || payload.sessionId || 'unknown';
  const toolCallId = payload.tool_call_id || payload.toolCallId || crypto.randomBytes(4).toString('hex');
  const cwd = payload.cwd || process.cwd();

  cleanupOldClaims();

  let found = findSpillOutput(toolOutput);
  const isSpill = Boolean(found);
  let isRead = false;

  if (!found && toolName === 'Bash') {
    found = findBashFullOutput(toolOutput, toolCallId, sessionId);
  } else if (!found && toolName === 'Read') {
    found = readReadSource(toolInput, cwd);
    isRead = Boolean(found);
  }
  if (!found) return null;

  const result = compressText(found.text, {
    kind: toolName,
    firstLineNo: found.firstLineNo || 1,
    targetChars: isSpill ? Math.min(TARGET_CHARS, 4500) : TARGET_CHARS,
  });
  if (!result) return null;

  const backupPath = writeBackup(found.text, sessionId, toolCallId, toolName);
  const ratio = (100 - (result.compressedChars / result.originalChars) * 100).toFixed(1);
  const header = `[tool-compressor \u5df2\u538b\u7f29: \u539f ${result.originalChars} \u5b57\u7b26/${result.originalLines} \u884c -> ${result.compressedChars} \u5b57\u7b26\uff0c\u51cf\u5c11 ${ratio}%]`;
  const footerLines = [
    `[\u5b8c\u6574\u539f\u6587\u5907\u4efd]: ${backupPath}`,
  ];
  if (found.sourceHint) footerLines.push(`[${isRead ? '\u6e90\u6587\u4ef6' : '\u9644\u52a0\u6765\u6e90'}]: ${found.sourceHint.replace(/^[^:]*:\s*/, '')}`);
  footerLines.push('\u4e0a\u8ff0\u538b\u7f29\u4ec5\u4fdd\u7559\u5173\u952e\u7247\u6bb5\uff0c\u88ab\u7701\u7565\u90e8\u5206\u8bf7\u7528 Grep \u6216\u6309\u884c\u53f7 Read \u4e0a\u8ff0\u5907\u4efd\u6587\u4ef6\u67e5\u9605\uff0c\u4e0d\u8981\u731c\u6d4b\u3002');

  return `${header}\n${result.text}\n\n${footerLines.join('\n')}`;
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (raw.length < STDIN_LIMIT) raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const payload = JSON.parse(raw);
      const replaced = processHookPayload(payload);
      if (replaced) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { updatedToolOutput: replaced } }));
      }
    } catch {
      process.exitCode = 0;
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
