#!/usr/bin/env node
/**
 * Unit & security tests for nlsh core modules:
 *  - config loading & validation
 *  - single-line command extraction & sanitization
 *  - strictly read-only tool guards (rejecting unknown probes & injection strings)
 *  - MCP stdio JSON-RPC server (initialize, tools/list, tools/call)
 *  - Zsh & Bash command-validity detector edge cases
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { loadConfig, PROJECT_ROOT } from '../src/config.mjs';
import { extractSingleLineCommand, sanitizeCommand } from '../src/prompt.mjs';
import { extractThinkingSnippet, humanizeToolCall, parseAgyStreamLine, parseCodexStreamLine } from '../src/progress.mjs';
import { executeReadOnlyTool, shQuote } from '../src/ro-tools.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running nlsh core tests...');

await test('config loads default agy + gemini-helium + medium', () => {
  const cfg = loadConfig(path.join(PROJECT_ROOT, 'config.example.json'));
  assert.equal(cfg.cli, 'agy');
  assert.equal(cfg.model, 'gemini-helium');
  assert.equal(cfg.effort, 'medium');
});

await test('config rejects unsupported CLI (e.g. claude)', () => {
  const tmpCfg = path.join(os.tmpdir(), `nlsh-bad-cfg-${Date.now()}.json`);
  fs.writeFileSync(tmpCfg, JSON.stringify({ cli: 'claude' }));
  try {
    assert.throws(() => loadConfig(tmpCfg), /Unsupported cli/);
  } finally {
    fs.unlinkSync(tmpCfg);
  }
});

await test('extractSingleLineCommand handles JSON, wrapped agy JSON, fences, and rejects multiline/ANSI', () => {
  assert.deepEqual(
    extractSingleLineCommand('{"command":"du -sh * | sort -hr | head -n 5"}'),
    { command: 'du -sh * | sort -hr | head -n 5', error: '' }
  );
  assert.deepEqual(
    extractSingleLineCommand(JSON.stringify({ response: '{"command":"lsof -i :3000"}' })),
    { command: 'lsof -i :3000', error: '' }
  );
  assert.deepEqual(
    extractSingleLineCommand('```json\n{"command": "git status -sb"}\n```'),
    { command: 'git status -sb', error: '' }
  );
  assert.deepEqual(
    sanitizeCommand('$ ls -la'),
    { command: 'ls -la', error: '' }
  );
  const multi = sanitizeCommand('echo line1\necho line2');
  assert.equal(multi.command, '');
  assert.match(multi.error, /多行/);

  const ansi = sanitizeCommand('echo \x1b[31mhi\x1b[0m');
  assert.equal(ansi.command, '');
  assert.match(ansi.error, /控制字符/);
});

await test('shQuote safely quotes injection payloads', () => {
  const evil = "foo'; rm -rf /; echo '";
  const quoted = shQuote(evil);
  assert.equal(quoted, "'foo'\\''; rm -rf /; echo '\\'''");
});

await test('ro-tools local list_dir, read_file, find_files, grep_files, inspect_system work strictly read-only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlsh-ro-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'nginx.conf'), 'server {\n  listen 80;\n  proxy_pass http://127.0.0.1:3000;\n}\n');
    const ctx = { mode: 'local', cwd: tmpDir };

    const lsOut = await executeReadOnlyTool(ctx, 'nlsh_list_dir', { path: '.' });
    assert.match(lsOut, /nginx\.conf/);

    const grepOut = await executeReadOnlyTool(ctx, 'nlsh_grep_files', { path: '.', pattern: '3000' });
    assert.match(grepOut, /proxy_pass http:\/\/127\.0\.0\.1:3000/);

    const readOut = await executeReadOnlyTool(ctx, 'nlsh_read_file', { path: 'nginx.conf', start_line: 1, end_line: 4 });
    assert.match(readOut, /3:   proxy_pass/);

    const findOut = await executeReadOnlyTool(ctx, 'nlsh_find_files', { path: '.', name_pattern: '*.conf' });
    assert.match(findOut, /nginx\.conf/);

    const osOut = await executeReadOnlyTool(ctx, 'nlsh_inspect_system', { kind: 'os_info' });
    assert.match(osOut, /Darwin/);

    // Security guard: reject unknown inspect kind and shell-injection target names
    const badKind = await executeReadOnlyTool(ctx, 'nlsh_inspect_system', { kind: 'exec_shell' });
    assert.match(badKind, /^Error: unsupported inspect kind/);

    const badTarget = await executeReadOnlyTool(ctx, 'nlsh_inspect_system', { kind: 'docker_logs', target: 'app; rm -rf /' });
    assert.match(badTarget, /^Error:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('MCP stdio server handles initialize, tools/list, and tools/call over JSON-RPC', async () => {
  const mcpPath = path.join(PROJECT_ROOT, 'src', 'mcp-server.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, NLSH_DAEMON_SOCKET: '', NLSH_TARGET_CWD: PROJECT_ROOT },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  const waitForCount = (n) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${n} MCP replies, got ${responses.length}`)), 5000);
    const check = () => {
      if (responses.length >= n) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
      check();
    });
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nlsh_list_dir', arguments: { path: '.' } } }) + '\n');

  await waitForCount(3);
  child.kill('SIGTERM');

  assert.equal(responses[0].result.serverInfo.name, 'nlsh-readonly');
  assert.equal(responses[1].result.tools.length, 5);
  assert.match(responses[2].result.content[0].text, /config\.example\.json/);
});

await test('Zsh __nlsh_is_valid_cmd and __nlsh_is_cmd_prefix handle Enter & smart Tab cleanly', () => {
  const initZsh = path.join(PROJECT_ROOT, 'shell', 'init.zsh');
  const script = `
    # Stub zle & bindkey so we can source init.zsh non-interactively
    zle() { :; }
    bindkey() { echo '"^I" expand-or-complete'; }
    source "${initZsh}"
    check_valid() { __nlsh_is_valid_cmd "$1" && echo "VALID:$1" || echo "NL:$1"; }
    check_tab() {
      if __nlsh_is_valid_cmd "$1" || __nlsh_is_cmd_prefix "$1"; then
        echo "NATIVE_TAB:$1"
      else
        echo "AI_TAB:$1"
      fi
    }
    check_valid ""
    check_valid "# comment"
    check_valid "ls -la"
    check_valid "FOO=1 BAR='a b' git status"
    check_valid "FOO=bar"
    check_valid "if true; then echo hi; fi"
    check_valid "把当前目录最大的5个文件列出来"
    check_valid "帮我查一下占用3000端口的进程 > out.txt"
    check_valid "gti status"
    check_valid "/bin/ls -la"
    check_tab "cd Des"
    check_tab "git ch"
    check_tab "pyth"
    check_tab "./inst"
    check_tab "看看日志"
    check_tab "把当前目录最大的5个文件列出来"
    check_tab "gti status"
    check_tab "show big files"
  `;
  const out = execFileSync('/bin/zsh', ['-c', script], { encoding: 'utf8' });
  assert.match(out, /^VALID:$/m);
  assert.match(out, /^VALID:# comment$/m);
  assert.match(out, /^VALID:ls -la$/m);
  assert.match(out, /^VALID:FOO=1 BAR='a b' git status$/m);
  assert.match(out, /^VALID:FOO=bar$/m);
  assert.match(out, /^VALID:if true; then echo hi; fi$/m);
  assert.match(out, /^NL:把当前目录最大的5个文件列出来$/m);
  assert.match(out, /^NL:帮我查一下占用3000端口的进程 > out\.txt$/m);
  assert.match(out, /^NL:gti status$/m);
  assert.match(out, /^VALID:\/bin\/ls -la$/m);
  assert.match(out, /^NATIVE_TAB:cd Des$/m);
  assert.match(out, /^NATIVE_TAB:git ch$/m);
  assert.match(out, /^NATIVE_TAB:pyth$/m);
  assert.match(out, /^NATIVE_TAB:\.\/inst$/m);
  assert.match(out, /^AI_TAB:看看日志$/m);
  assert.match(out, /^AI_TAB:把当前目录最大的5个文件列出来$/m);
  assert.match(out, /^AI_TAB:gti status$/m);
  assert.match(out, /^AI_TAB:show big files$/m);
});

await test('progress helpers extract concise thinking summary and humanized tool status', () => {
  assert.equal(
    extractThinkingSnippet('First step.\n**Checking nginx upstream configs**\nLet me inspect /etc/nginx.'),
    'Checking nginx upstream configs'
  );
  assert.equal(
    extractThinkingSnippet('我先看看当前目录。再搜索包含 9876 超时的日志文件。'),
    '再搜索包含 9876 超时的日志文件'
  );
  assert.equal(humanizeToolCall('nlsh_grep_files', { pattern: '9876' }), '搜索 9876');
  assert.equal(humanizeToolCall('nlsh_read_file', { path: '/etc/nginx/sites-enabled/app.conf' }), '读取 app.conf');
  assert.equal(humanizeToolCall('nlsh_inspect_system', { kind: 'ports' }), '检查监听端口');

  const agyState = { thinkingBuf: '', resultEvent: null };
  assert.equal(
    parseAgyStreamLine(JSON.stringify({ type: 'step_update', thinking: '**排查 9876 端口超时日志**' }), agyState),
    '思考: 排查 9876 端口超时日志'
  );
  assert.equal(
    parseAgyStreamLine(JSON.stringify({ type: 'tool_call', name: 'nlsh_find_files', args: { name_pattern: '*.log' } }), agyState),
    '排查: 查找 *.log'
  );
  parseAgyStreamLine(JSON.stringify({ type: 'step_update', structured_output: null, thinking: '**继续排查**' }), agyState);
  assert.equal(agyState.resultEvent, null);
  parseAgyStreamLine(JSON.stringify({ type: 'result', status: 'SUCCESS', structured_output: { command: 'tail -n 20 app.log', error: '' } }), agyState);
  assert.equal(agyState.resultEvent?.structured_output?.command, 'tail -n 20 app.log');

  const codexState = { thinkingBuf: '' };
  assert.equal(
    parseCodexStreamLine(JSON.stringify({ type: 'item.updated', item: { type: 'reasoning', text: '**定位报错日志**' } }), codexState),
    '思考: 定位报错日志'
  );
  assert.equal(
    parseCodexStreamLine(JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', tool: 'nlsh_grep_files', arguments: { pattern: '3000' } } }), codexState),
    '排查: 搜索 3000'
  );
});

console.log(`\nAll ${passed} core tests passed.`);
