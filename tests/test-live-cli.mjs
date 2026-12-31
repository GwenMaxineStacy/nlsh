#!/usr/bin/env node
/**
 * Live smoke test against real local CLIs (agy and/or codex) via nlshd.
 * Usage: node tests/test-live-cli.mjs [agy|codex]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROJECT_ROOT } from '../src/config.mjs';

const targetCli = process.argv[2] || 'agy';
const targetModel = process.argv[3] ?? (targetCli === 'agy' ? 'gemini-helium' : '');
const targetEffort = process.argv[4] ?? 'medium';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `nlsh-live-${targetCli}-`));
const runtimeDir = path.join(tmpRoot, 'rt');
const workDir = path.join(tmpRoot, 'work');
fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(path.join(workDir, 'logs', 'nginx'), { recursive: true });
fs.writeFileSync(
  path.join(workDir, 'logs', 'nginx', 'alpha-gateway-err.log'),
  '2026-12-31 10:00:01 [error] upstream timed out on port 9876\n2026-12-31 10:00:05 [info] ok\n'
);
fs.writeFileSync(path.join(workDir, 'readme.txt'), 'unrelated file\n');

const cfgPath = path.join(tmpRoot, 'config.json');
fs.writeFileSync(
  cfgPath,
  JSON.stringify({
    cli: targetCli,
    model: targetModel,
    effort: targetEffort,
    timeout_sec: 45,
    agy_use_shared_server: true,
  }, null, 2)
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
  env: { ...process.env, NLSH_RUNTIME_DIR: runtimeDir, NLSH_CONFIG: cfgPath, NLSH_DEBUG: process.env.NLSH_DEBUG || '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let dErr = '';
daemon.stderr.on('data', (c) => { dErr += c.toString('utf8'); });

const sock = path.join(runtimeDir, 'nlshd.sock');

try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(sock)) {
      try {
        const h = await unixReq(sock, '/health');
        if (h.status === 200) { ready = true; break; }
      } catch { /* wait */ }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ready, `Daemon not ready: ${dErr}`);

  const t0 = Date.now();
  const res = await unixReq(
    sock,
    '/translate?format=line',
    'POST',
    {
      'X-NLSH-Cwd-B64': Buffer.from(workDir).toString('base64'),
      'X-NLSH-Os-B64': Buffer.from('Darwin arm64 macOS').toString('base64'),
      'X-NLSH-Shell': 'zsh',
      'X-NLSH-Entries-B64': Buffer.from('logs\nreadme.txt').toString('base64'),
    },
    '帮我看看当前目录里哪个日志文件报了 9876 端口超时，给我一条查看那个文件最后 20 行的命令'
  );
  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);

  console.log(`\n=== Live test [${targetCli}] (${elapsed}s) ===`);
  console.log(res.body.trim());
  if (dErr.trim()) {
    console.log('\n--- Daemon Debug Stderr ---\n' + dErr.trim().slice(0, 3000));
  }

  const cmdLine = res.body.split('\n').find((l) => l.startsWith('C:')) || '';
  const cmd = cmdLine.slice(2);
  assert.ok(cmd.length > 0, `Expected non-empty command, got:\n${res.body}`);
  assert.ok(cmd.includes('alpha-gateway-err.log'), `Expected agent to discover hidden nested filename alpha-gateway-err.log, got: ${cmd}`);
  assert.ok(!cmd.includes('\n'), 'Command must be single-line');

  // Verify nothing in workDir was modified or created
  const filesAfter = fs.readdirSync(workDir).sort();
  assert.deepEqual(filesAfter, ['logs', 'readme.txt']);
  console.log(`  PASS  [${targetCli}] discovered nested file strictly read-only -> ${cmd}`);
} finally {
  daemon.kill('SIGTERM');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
