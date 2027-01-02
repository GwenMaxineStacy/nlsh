#!/usr/bin/env node
/**
 * End-to-end daemon test (100% local Unix socket, zero open TCP ports, zero remote scripts):
 *  - Verifies /health, /translate?format=line streaming
 *  - Verifies MCP read-only tool routing through /internal/tool -> ro-tools -> live status
 *  - Verifies /ssh/register returns local ControlMaster path (no remote bootstrap!)
 *  - Verifies shell syntax validity
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { PROJECT_ROOT } from '../src/config.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlsh-e2e-'));
const runtimeDir = path.join(tmpRoot, 'rt');
const workDir = path.join(tmpRoot, 'work');
fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(workDir, 'secret-report-2026.log'), 'ERROR port=9123 failed\n');

// Create a mock agy binary that simulates a transient loadCodeAssist EOF on attempt 1,
// then exercises MCP read-only grep on attempt 2 and prints JSON command!
const attemptFile = path.join(tmpRoot, 'attempt-count');
const mockAgy = path.join(tmpRoot, 'mock-agy');
fs.writeFileSync(
  mockAgy,
  `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const countFile = ${JSON.stringify(attemptFile)};
const n = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) + 1 : 1;
fs.writeFileSync(countFile, String(n));
if (n === 1) {
  console.error('error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF');
  console.log(JSON.stringify({ status: 'ERROR', response: '', error: 'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF', num_turns: 0 }));
  process.exit(1);
}

const mcpCfgPath = path.join(process.cwd(), '.agents', 'plugins', 'nlsh-readonly', 'mcp_config.json');
const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
const srv = mcpCfg.mcpServers.nlsh;

const mcp = spawn(srv.command, srv.args, {
  env: { ...process.env, ...srv.env },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const lines = [];
let buf = '';
mcp.stdout.on('data', (c) => {
  buf += c.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const l = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (l) lines.push(JSON.parse(l));
    if (lines.length === 2) {
      const txt = lines[1].result.content[0].text;
      const match = txt.match(/secret-report-2026\\.log/);
      const cmd = match ? 'grep -n 9123 secret-report-2026.log' : 'echo not-found';
      console.log(JSON.stringify({ command: cmd, error: '' }));
      mcp.kill('SIGTERM');
      process.exit(0);
    }
  }
});

mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\\n');
mcp.stdin.write(JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'nlsh_grep_files', arguments: { path: '.', pattern: '9123' } },
}) + '\\n');
`,
  { mode: 0o755 }
);

const testConfigPath = path.join(tmpRoot, 'config.json');
fs.writeFileSync(
  testConfigPath,
  JSON.stringify({
    cli: 'agy',
    model: 'gemini-helium',
    effort: 'medium',
    timeout_sec: 15,
    ssh_passthrough_hosts: ['switch-*'],
    cli_paths: { agy: mockAgy },
  })
);

function unixReq(sock, reqPath, method = 'GET', headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sock, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const daemon = spawn(process.execPath, [path.join(PROJECT_ROOT, 'src', 'daemon.mjs')], {
  env: { ...process.env, NLSH_RUNTIME_DIR: runtimeDir, NLSH_CONFIG: testConfigPath },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let daemonStderr = '';
daemon.stderr.on('data', (c) => { daemonStderr += c.toString('utf8'); });

const sock = path.join(runtimeDir, 'nlshd.sock');

try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(sock)) {
      try {
        const h = await unixReq(sock, '/health');
        if (h.status === 200) {
          ready = true;
          break;
        }
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ready, `Daemon failed to become healthy. stderr:\n${daemonStderr}`);

  // 1. Local translation + MCP live read-only exploration + streaming status
  const tr = await unixReq(
    sock,
    '/translate?format=line',
    'POST',
    {
      'X-NLSH-Cwd-B64': Buffer.from(workDir).toString('base64'),
      'X-NLSH-Os-B64': Buffer.from('Darwin arm64').toString('base64'),
      'X-NLSH-Shell': 'zsh',
    },
    '找一下包含9123端口报错的那个日志'
  );
  assert.equal(tr.status, 200);
  assert.match(tr.body, /^S:.*agy · gemini-helium/m);
  assert.match(tr.body, /^S:.*网络偶发断开，自动重试 \(2\/3\)/m);
  assert.match(tr.body, /^S:.*排查: 搜索 9123/m);
  assert.match(tr.body, /^C:grep -n 9123 secret-report-2026\.log$/m);
  console.log('  PASS  transient EOF auto-retry -> mock agy -> MCP read-only grep -> streaming status & single-line command');

  // 2. Local-only SSH registration (returns sid + local ctl_path only, zero remote bootstrap!)
  const reg = await unixReq(sock, '/ssh/register', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ ssh_target: 'ubuntu@prod-1' }));
  assert.equal(reg.status, 200);
  const regJson = JSON.parse(reg.body);
  assert.equal(regJson.passthrough, false);
  assert.ok(regJson.sid && regJson.ctl_path);
  assert.equal(regJson.bootstrap_b64, undefined);
  console.log('  PASS  SSH registration is 100% local (ctl_path only, zero remote bootstrap)');

  // 3. Passthrough host matching
  const pt = await unixReq(sock, '/ssh/register', 'POST', { 'Content-Type': 'application/json' }, JSON.stringify({ ssh_target: 'admin@switch-core1' }));
  assert.equal(JSON.parse(pt.body).passthrough, true);
  console.log('  PASS  ssh_passthrough_hosts wildcard matching');

  // 4. Shell & Python syntax checks
  execFileSync('/bin/zsh', ['-n', path.join(PROJECT_ROOT, 'shell', 'init.zsh')]);
  execFileSync('/usr/bin/python3', ['-m', 'py_compile', path.join(PROJECT_ROOT, 'src', 'ssh-pty.py')]);
  console.log('  PASS  shell/init.zsh & src/ssh-pty.py syntax valid');

  console.log('\nAll E2E tests passed.');
} finally {
  daemon.kill('SIGTERM');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
