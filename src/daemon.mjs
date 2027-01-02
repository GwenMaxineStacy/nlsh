#!/usr/bin/env node
/**
 * nlshd — Lightweight 100% local daemon for nlsh.
 *
 * Listens ONLY on a local Unix domain socket ($RUNTIME_DIR/nlshd.sock, mode 0600).
 * Zero open TCP ports. Zero files or scripts injected onto remote SSH hosts.
 *
 * Endpoints:
 *  - GET  /health           : daemon & active config status
 *  - POST /translate        : local or SSH translation (streams S:/C:/E: lines or NDJSON)
 *  - POST /internal/tool    : read-only MCP/extension tool bridge (authenticated by internalToken)
 *  - POST /ssh/register     : registers a local SSH ControlMaster session (returns sid & ctl_path)
 *  - DELETE /ssh/unregister : removes an SSH session on exit
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getRuntimeDir, loadConfig } from './config.mjs';
import { executeReadOnlyTool } from './ro-tools.mjs';
import { humanizeToolCall } from './progress.mjs';
import { runBackendAdapter } from './adapters/index.mjs';

const runtimeDir = getRuntimeDir();
const socketPath = path.join(runtimeDir, 'nlshd.sock');
const metaPath = path.join(runtimeDir, 'daemon.json');
const pidPath = path.join(runtimeDir, 'daemon.pid');
const internalToken = crypto.randomBytes(24).toString('hex');

// Registered local SSH ControlMaster sessions: sid -> { sid, ctlPath, sshTarget, createdAt }
const sshSessions = new Map();
// Active in-flight translation requests: reqId -> { ctx, emitStatus, createdAt }
const activeRequests = new Map();
let latestReqId = '';

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function decodeB64Header(req, headerName) {
  const raw = req.headers[headerName.toLowerCase()];
  if (!raw || typeof raw !== 'string') return '';
  try {
    return Buffer.from(raw.trim(), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function summarizeToolCall(tool, args) {
  const short = tool.replace(/^nlsh_/, '');
  if (!args || typeof args !== 'object') return short;
  const detail = args.kind || args.pattern || args.name_pattern || args.path || args.target || '';
  const clean = String(detail).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
  return clean ? `${short} ${clean}` : short;
}

function matchesPassthroughHost(target, patterns) {
  if (!target || !patterns.length) return false;
  const host = target.includes('@') ? target.split('@').pop() : target;
  for (const pat of patterns) {
    if (pat === target || pat === host) return true;
    const regex = new RegExp(
      '^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
    );
    if (regex.test(host) || regex.test(target)) return true;
  }
  return false;
}

function parseTranslationPayload(req, bodyText) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json')) {
    const obj = JSON.parse(bodyText || '{}');
    const sid = String(obj.session_id || '').trim();
    const session = sid ? sshSessions.get(sid) : null;
    const mode = session ? 'ssh' : (obj.mode === 'ssh' ? 'ssh' : 'local');
    return {
      mode,
      query: String(obj.query || '').trim(),
      cwd: String(obj.cwd || '.').trim(),
      os: String(obj.os || '').trim(),
      shell: String(obj.shell || '').trim(),
      user: String(obj.user || '').trim(),
      host: String(obj.host || session?.sshTarget || '').trim(),
      gitBranch: String(obj.git_branch || '').trim(),
      lastExit: obj.last_exit ?? '',
      recentHistory: Array.isArray(obj.recent_history) ? obj.recent_history.map(String) : [],
      cwdEntries: Array.isArray(obj.cwd_entries) ? obj.cwd_entries.map(String) : [],
      screenTail: String(obj.screen_tail || '').trim(),
      ctlPath: String(obj.ctl_path || session?.ctlPath || '').trim(),
      sshTarget: String(obj.ssh_target || session?.sshTarget || '').trim(),
    };
  }

  const sid = String(req.headers['x-nlsh-session'] || '').trim();
  const session = sid ? sshSessions.get(sid) : null;
  const mode = session ? 'ssh' : 'local';
  const historyRaw = decodeB64Header(req, 'x-nlsh-history-b64');
  const entriesRaw = decodeB64Header(req, 'x-nlsh-entries-b64');
  const screenTail = decodeB64Header(req, 'x-nlsh-screen-b64');

  return {
    mode,
    query: String(bodyText || '').trim(),
    cwd: decodeB64Header(req, 'x-nlsh-cwd-b64') || String(req.headers['x-nlsh-cwd'] || '.'),
    os: decodeB64Header(req, 'x-nlsh-os-b64') || String(req.headers['x-nlsh-os'] || ''),
    shell: String(req.headers['x-nlsh-shell'] || ''),
    user: decodeB64Header(req, 'x-nlsh-user-b64') || String(req.headers['x-nlsh-user'] || ''),
    host: decodeB64Header(req, 'x-nlsh-host-b64') || session?.sshTarget || '',
    gitBranch: decodeB64Header(req, 'x-nlsh-git-b64') || '',
    lastExit: String(req.headers['x-nlsh-last-exit'] || ''),
    recentHistory: historyRaw ? historyRaw.split('\n').filter(Boolean) : [],
    cwdEntries: entriesRaw ? entriesRaw.split('\n').filter(Boolean) : [],
    screenTail: screenTail.trim(),
    ctlPath: session?.ctlPath || '',
    sshTarget: session?.sshTarget || '',
  };
}

async function handleTranslate(req, res) {
  const urlObj = new URL(req.url, 'http://localhost');
  const lineMode = urlObj.searchParams.get('format') === 'line';

  let bodyText = '';
  try {
    bodyText = await readBody(req);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(lineMode ? `E:${err.message}\n` : JSON.stringify({ error: err.message }) + '\n');
    return;
  }

  let payload;
  try {
    payload = parseTranslationPayload(req, bodyText);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(lineMode ? `E:请求解析失败\n` : JSON.stringify({ error: err.message }) + '\n');
    return;
  }

  if (!payload.query) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(lineMode ? `E:空输入\n` : JSON.stringify({ error: 'empty query' }) + '\n');
    return;
  }

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(lineMode ? `E:${err.message}\n` : JSON.stringify({ error: err.message }) + '\n');
    return;
  }

  res.writeHead(200, {
    'Content-Type': lineMode ? 'text/plain; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'close',
  });

  const emit = (type, value, extraError = '') => {
    if (res.writableEnded || res.destroyed) return;
    if (lineMode) {
      const clean = String(value || '').replace(/[\r\n]+/g, ' ');
      if (type === 'status') res.write(`S:${clean}\n`);
      else if (type === 'command') res.write(`C:${clean}\n`);
      else if (type === 'error') res.write(`E:${clean}\n`);
    } else {
      const obj = type === 'status'
        ? { type: 'status', text: value }
        : { type: 'result', command: type === 'command' ? value : '', error: type === 'error' ? value : extraError };
      res.write(JSON.stringify(obj) + '\n');
    }
  };

  const reqId = crypto.randomBytes(8).toString('hex');
  const reqCtx = { ...payload, reqId };
  const ac = new AbortController();

  req.on('close', () => {
    if (!res.writableEnded) {
      ac.abort();
    }
  });

  const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const startedAt = Date.now();
  const modelLabel = config.model ? `${config.cli} · ${config.model}` : config.cli;
  let currentPhase = payload.mode === 'ssh' ? `${modelLabel} · SSH 只读排查` : `${modelLabel} · 只读排查`;
  let spinnerIdx = 0;
  let lastEmitAt = 0;
  let lastRendered = '';

  const emitProgress = (nextPhase = '', { force = false } = {}) => {
    if (res.writableEnded || res.destroyed) return;
    if (nextPhase) {
      const cleaned = String(nextPhase).replace(/[\r\n]+/g, ' ').trim();
      if (cleaned) currentPhase = cleaned;
    }
    const now = Date.now();
    if (!force && now - lastEmitAt < 180) return;
    const elapsedSec = Math.floor((now - startedAt) / 1000);
    const frame = SPINNER[spinnerIdx++ % SPINNER.length];
    const suffix = elapsedSec >= 1 ? ` (${elapsedSec}s)` : '';
    const line = `${frame} ${currentPhase}${suffix}`;
    if (!force && line === lastRendered) return;
    lastEmitAt = now;
    lastRendered = line;
    emit('status', line);
  };

  activeRequests.set(reqId, {
    ctx: reqCtx,
    emitStatus: (msg) => emitProgress(msg, { force: true }),
    createdAt: startedAt,
  });
  latestReqId = reqId;

  emitProgress(currentPhase, { force: true });
  const heartbeat = setInterval(() => {
    emitProgress('', { force: true });
  }, 900);
  heartbeat.unref();

  try {
    const result = await runBackendAdapter({
      config,
      reqCtx,
      runtimeDir,
      daemonSocket: socketPath,
      internalToken,
      signal: ac.signal,
      emitStatus: (msg) => emitProgress(msg),
    });

    clearInterval(heartbeat);
    if (result.command) {
      emit('command', result.command);
    } else {
      emit('error', result.error || '未能生成命令');
    }
  } catch (err) {
    clearInterval(heartbeat);
    emit('error', err?.message || String(err));
  } finally {
    clearInterval(heartbeat);
    activeRequests.delete(reqId);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

async function handleInternalTool(req, res) {
  const token = String(req.headers['x-nlsh-internal-token'] || '');
  if (!token || token !== internalToken) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }

  let body;
  try {
    body = JSON.parse((await readBody(req)) || '{}');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid JSON' }));
    return;
  }

  const reqId = String(body.req_id || latestReqId || '');
  const active = activeRequests.get(reqId) || activeRequests.get(latestReqId);
  if (!active) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No active nlsh request context found' }));
    return;
  }

  const tool = String(body.tool || '');
  const args = body.args || {};
  active.emitStatus(`排查: ${humanizeToolCall(tool, args)}`);

  try {
    const output = await executeReadOnlyTool(active.ctx, tool, args);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ output }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err?.message || String(err) }));
  }
}

async function handleSshRegister(req, res) {
  let body = {};
  try {
    const raw = await readBody(req);
    body = raw.trim().startsWith('{') ? JSON.parse(raw) : { ssh_target: raw.trim() };
  } catch {
    body = {};
  }

  const sshTarget = String(body.ssh_target || req.headers['x-nlsh-target'] || '').trim();
  let config;
  try {
    config = loadConfig();
  } catch {
    config = { ssh_passthrough_hosts: [] };
  }

  if (matchesPassthroughHost(sshTarget, config.ssh_passthrough_hosts)) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ passthrough: true }));
    return;
  }

  const sid = crypto.randomBytes(6).toString('hex');
  // Keep ControlPath short (< 104 bytes macOS sun_path limit)
  const ctlPath = path.join(runtimeDir, `c-${sid}.sock`);

  sshSessions.set(sid, {
    sid,
    ctlPath,
    sshTarget,
    createdAt: Date.now(),
  });

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    passthrough: false,
    sid,
    ctl_path: ctlPath,
  }));
}

function handleSshUnregister(req, res) {
  const urlObj = new URL(req.url, 'http://localhost');
  const sid = urlObj.searchParams.get('sid') || '';
  if (sid) {
    sshSessions.delete(sid);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
}

const unixServer = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && urlObj.pathname === '/health') {
    let cfg = null;
    try {
      cfg = loadConfig();
    } catch (err) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, config_error: err.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      pid: process.pid,
      cli: cfg.cli,
      model: cfg.model,
      effort: cfg.effort,
      sessions: sshSessions.size,
    }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/translate') {
    await handleTranslate(req, res);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/internal/tool') {
    await handleInternalTool(req, res);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/ssh/register') {
    await handleSshRegister(req, res);
    return;
  }

  if ((req.method === 'POST' || req.method === 'DELETE') && urlObj.pathname === '/ssh/unregister') {
    handleSshUnregister(req, res);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

function cleanupAndExit(code = 0) {
  try { fs.unlinkSync(socketPath); } catch { /* ignore */ }
  try { fs.unlinkSync(pidPath); } catch { /* ignore */ }
  try { fs.unlinkSync(metaPath); } catch { /* ignore */ }
  process.exit(code);
}

process.on('SIGINT', () => cleanupAndExit(0));
process.on('SIGTERM', () => cleanupAndExit(0));

try { fs.unlinkSync(socketPath); } catch { /* ignore */ }
unixServer.listen(socketPath, () => {
  try { fs.chmodSync(socketPath, 0o600); } catch { /* ignore */ }
  fs.writeFileSync(pidPath, String(process.pid), { mode: 0o600 });
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ pid: process.pid, socketPath, startedAt: new Date().toISOString() }, null, 2),
    { mode: 0o600 }
  );
});
