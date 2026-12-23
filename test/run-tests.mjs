import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(pluginRoot, 'hooks', 'compress.mjs');

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runHook(home, payload) {
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    env: {
      ...process.env,
      KIMI_CODE_HOME: home,
      KIMI_TOOL_COMPRESSOR_MIN_CHARS: '3000',
      KIMI_TOOL_COMPRESSOR_TARGET_CHARS: '3500',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 0, `hook exited non-zero: ${res.stderr}`);
  if (!res.stdout.trim()) return null;
  return JSON.parse(res.stdout).hookSpecificOutput.updatedToolOutput;
}

function addBashTaskLog(home, sessionId, taskName, content) {
  const dir = path.join(home, 'sessions', 'wm_test', sessionId, 'agents', 'main', 'tasks', taskName);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'output.log');
  fs.writeFileSync(p, content);
  return p;
}

test('small preview (<1900 chars) passes through untouched', (t) => {
  const home = makeTempHome(t);
  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_call_id: 'tc1',
    session_id: 's1',
    tool_output: 'short output',
  });
  assert.equal(out, null);
});

test('Bash output >2000 chars is fully compressed and backed up verbatim', (t) => {
  const home = makeTempHome(t);
  const sessionId = 'session_bash_full';
  const lines = [];
  for (let i = 1; i <= 800; i++) lines.push(`line ${i} normal info lorem ipsum dolor sit amet`);
  lines.splice(400, 0, 'FATAL Error: UNIQUE_MARKER_IN_MIDDLE connection refused');
  const full = lines.join('\n');
  addBashTaskLog(home, sessionId, 'bash-aaaabbbb', full);

  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_call_id: 'call_1',
    session_id: sessionId,
    cwd: '/tmp',
    tool_input: { command: 'npm test' },
    tool_output: full.slice(0, 2000),
  });
  assert.ok(out, 'expected compression output');
  assert.match(out, /tool-compressor \u5df2\u538b\u7f29/);
  assert.ok(out.includes('UNIQUE_MARKER_IN_MIDDLE'), 'important error line preserved');
  assert.ok(out.length < full.length * 0.4, `compressed too large: ${out.length} vs ${full.length}`);

  const backupMatch = out.match(/\[\u5b8c\u6574\u539f\u6587\u5907\u4efd\]: (.+)/);
  assert.ok(backupMatch);
  assert.equal(fs.readFileSync(backupMatch[1], 'utf8'), full, 'backup must equal full original');
});

test('parallel Bash calls with identical outputs claim different task files', (t) => {
  const home = makeTempHome(t);
  const sessionId = 'session_parallel';
  const full = Array.from({ length: 600 }, (_, i) => `identical output line ${i} abcdefghijklmnop`).join('\n');
  addBashTaskLog(home, sessionId, 'bash-11112222', full);
  addBashTaskLog(home, sessionId, 'bash-33334444', full);

  const base = { hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: sessionId, tool_input: {}, tool_output: full.slice(0, 2000) };
  const out1 = runHook(home, { ...base, tool_call_id: 'call_A' });
  const out2 = runHook(home, { ...base, tool_call_id: 'call_B' });
  assert.ok(out1 && out2);
  const b1 = out1.match(/\[\u5b8c\u6574\u539f\u6587\u5907\u4efd\]: (.+)/)[1];
  const b2 = out2.match(/\[\u5b8c\u6574\u539f\u6587\u5907\u4efd\]: (.+)/)[1];
  assert.equal(fs.readFileSync(b1, 'utf8'), full);
  assert.equal(fs.readFileSync(b2, 'utf8'), full);
});

test('Bash passes through when full original cannot be found (never drops unseen chars)', (t) => {
  const home = makeTempHome(t);
  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_call_id: 'missing1',
    session_id: 'session_missing',
    tool_output: 'x'.repeat(2000),
  });
  assert.equal(out, null);
});

test('Read source lines are compressed with correct file line numbers and backup', (t) => {
  const home = makeTempHome(t);
  const filePath = path.join(home, 'big.ts');
  const lines = [];
  for (let i = 1; i <= 500; i++) lines.push(i === 250 ? 'throw new Error("UNIQUE_TS_ERROR");' : `export const value_${i} = ${i}; // some padding text here`);
  fs.writeFileSync(filePath, lines.join('\n'));

  const readResultText = lines.slice(0, 200).map((l, i) => `${i + 1}\t${l}`).join('\n') + '\n<system>200 lines read from file</system>';
  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_call_id: 'read1',
    session_id: 'session_read',
    tool_input: { path: filePath, line_offset: 1, n_lines: 200 },
    tool_output: readResultText.slice(0, 2000),
  });
  assert.ok(out);
  assert.match(out, /\n1\t/);
  assert.ok(!out.includes('1\t1\t'), 'no doubled line numbers');
  assert.ok(!out.includes('UNIQUE_TS_ERROR'), 'line 250 outside requested 1-200 range must not appear');
  const backupPath = out.match(/\[\u5b8c\u6574\u539f\u6587\u5907\u4efd\]: (.+)/)[1];
  assert.ok(fs.readFileSync(backupPath, 'utf8').startsWith(lines[0]));
});

test('Read on binary/media extension passes through', (t) => {
  const home = makeTempHome(t);
  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Read',
    tool_call_id: 'readimg',
    session_id: 's_img',
    tool_input: { path: '/tmp/foo.png' },
    tool_output: 'x'.repeat(2000),
  });
  assert.equal(out, null);
});

test('spilled output uses output_path and shrinks preview while keeping middle errors', (t) => {
  const home = makeTempHome(t);
  const spillPath = path.join(home, 'spill.txt');
  const body = Array.from({ length: 3000 }, (_, i) => (i === 1500 ? 'ERROR UNIQUE_SPILL_ERROR mid-file' : `spill row ${i} padding padding padding`)).join('\n');
  fs.writeFileSync(spillPath, body);
  const preview = `Tool output exceeded 50000 characters; the full output was saved to a file.\ntool_name: Bash\ntool_call_id: tcSpill\noutput_size_chars: ${body.length}\noutput_path: ${spillPath}\nnext_step: Use Read with output_path to page through the saved output, or Grep to search it.\n` + body.slice(0, 1800);

  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Grep',
    tool_call_id: 'tcSpill',
    session_id: 's_spill',
    tool_input: {},
    tool_output: preview,
  });
  assert.ok(out);
  assert.ok(out.includes('UNIQUE_SPILL_ERROR'));
  assert.ok(out.includes(spillPath));
  assert.ok(out.length < 5500, `spill compressed size too large: ${out.length}`);
});

test('deduplicates repeated lines and strips ANSI + progress CR', (t) => {
  const home = makeTempHome(t);
  const sessionId = 's_dedup';
  const full = '\x1b[31mERROR\x1b[0m progress 10%\rprogress 99%\rprogress 100%\n' + 'repeated warning line for testing\n'.repeat(200) + Array.from({ length: 200 }, (_, i) => `tail ${i} abcdefghij`).join('\n');
  addBashTaskLog(home, sessionId, 'bash-dedup', full);
  const out = runHook(home, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_call_id: 'dedup1',
    session_id: sessionId,
    tool_output: full.slice(0, 2000),
  });
  assert.ok(out);
  assert.ok(out.includes('progress 100%'));
  assert.ok(!out.includes('progress 10%'));
  assert.ok(out.includes('\u91cd\u590d 200 \u6b21'));
  assert.ok(!out.includes('\u001b'));
});

test('malformed JSON exits 0 with empty stdout (fail-open)', (t) => {
  const home = makeTempHome(t);
  const res = spawnSync(process.execPath, [scriptPath], {
    input: '{not valid json',
    env: { ...process.env, KIMI_CODE_HOME: home },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
});
