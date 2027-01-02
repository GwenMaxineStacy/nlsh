import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveCliBinary } from '../config.mjs';
import { OUTPUT_JSON_SCHEMA, buildTranslationPrompt, extractSingleLineCommand } from '../prompt.mjs';
import { parseAgyStreamLine } from '../progress.mjs';
import { runCliSubprocess } from './spawn-util.mjs';

function ensureAgyWorkspace({ runtimeDir, daemonSocket, internalToken }) {
  const wsDir = path.join(runtimeDir, 'agy-ws');
  const pluginDir = path.join(wsDir, '.agents', 'plugins', 'nlsh-readonly');
  fs.mkdirSync(pluginDir, { recursive: true, mode: 0o700 });

  const mcpServerPath = path.join(PROJECT_ROOT, 'src', 'mcp-server.mjs');
  const denyHookScript = path.join(pluginDir, 'deny-writes.sh');

  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      name: 'nlsh-readonly',
      displayName: 'nlsh read-only explorer',
      version: '1.0.0',
      description: 'Strictly read-only local and SSH exploration tools for nlsh.',
    }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        nlsh: {
          command: process.execPath,
          args: [mcpServerPath],
          env: {
            NLSH_DAEMON_SOCKET: daemonSocket,
            NLSH_INTERNAL_TOKEN: internalToken,
          },
        },
      },
    }, null, 2),
    'utf8'
  );

  fs.writeFileSync(
    denyHookScript,
    '#!/bin/sh\necho \'{"decision":"deny","reason":"nlsh enforces strict read-only mode"}\'\n',
    { mode: 0o700 }
  );

  fs.writeFileSync(
    path.join(pluginDir, 'hooks.json'),
    JSON.stringify({
      'nlsh-readonly-guard': {
        enabled: true,
        PreToolUse: [
          {
            matcher: 'write_file|edit_file|run_command|manage_task|delete_file|write_to_file|replace_file_content|multi_replace_file_content',
            hooks: [
              {
                type: 'command',
                command: './deny-writes.sh',
                timeout: 5,
              },
            ],
          },
        ],
      },
    }, null, 2),
    'utf8'
  );

  const schemaPath = path.join(runtimeDir, 'output-schema.json');
  fs.writeFileSync(schemaPath, JSON.stringify(OUTPUT_JSON_SCHEMA, null, 2), 'utf8');

  return { wsDir, schemaPath };
}

function writeAgySessionSettings(runtimeDir, mode) {
  const settingsPath = path.join(runtimeDir, `agy-settings-${mode}.json`);
  const deny = [
    'write_file(*)',
    'edit_file(*)',
    'run_command(*)',
    'command(*)',
    'delete_file(*)',
  ];
  const allow = ['mcp(*)'];
  if (mode === 'ssh') {
    deny.push('read_file(*)');
  } else {
    allow.push('read_file(*)');
  }

  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ permissions: { deny, allow } }, null, 2),
    'utf8'
  );
  return settingsPath;
}

const TRANSIENT_NET_RE = /(?:loadCodeAssist.*EOF|:\s*EOF\b|unexpected EOF|connection reset by peer|TLS handshake timeout|broken pipe|i\/o timeout|remote error: tls)/i;

function isTransientAgyError(res, resultEvent) {
  const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
  if (!TRANSIENT_NET_RE.test(combined)) return false;
  if (resultEvent && typeof resultEvent === 'object') {
    return resultEvent.status === 'ERROR' && (resultEvent.num_turns ?? 0) === 0;
  }
  try {
    const parsed = JSON.parse(String(res.stdout || '').trim());
    if (parsed && typeof parsed === 'object') {
      return parsed.status === 'ERROR' && (parsed.num_turns ?? 0) === 0;
    }
  } catch {
    // non-JSON stderr failure
  }
  return res.code !== 0;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'));
      return;
    }
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('已取消'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runAgyAdapter({ config, reqCtx, runtimeDir, daemonSocket, internalToken, signal, emitStatus }) {
  const bin = resolveCliBinary('agy', config);
  if (!bin) {
    return { command: '', error: '未找到 agy CLI，请先安装或在 config.json 指定 cli_paths.agy' };
  }

  const { wsDir, schemaPath } = ensureAgyWorkspace({ runtimeDir, daemonSocket, internalToken });
  const settingsPath = writeAgySessionSettings(runtimeDir, reqCtx.mode);
  const prompt = buildTranslationPrompt(reqCtx);

  const args = [
    '--disable-slash-commands',
    '--sandbox',
    '--settings', settingsPath,
    '--output-format', 'stream-json',
    '--json-schema', schemaPath,
    '--print-timeout', `${config.timeout_sec}s`,
  ];

  if (!config.agy_use_shared_server) {
    args.push('--no-server');
  }
  if (config.model) {
    args.push('--model', config.model);
  }
  if (config.effort) {
    const agyEffort = config.effort === 'off' || config.effort === 'minimal' ? 'low' : config.effort;
    args.push('--effort', agyEffort);
  }
  // In local mode, grant read-only workspace visibility to the user's real cwd too.
  if (reqCtx.mode === 'local' && reqCtx.cwd && fs.existsSync(reqCtx.cwd)) {
    args.push('--add-dir', reqCtx.cwd);
  }

  args.push('--print', prompt);

  const maxAttempts = 3;
  let res = null;
  let streamState = { thinkingBuf: '', resultEvent: null };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    streamState = { thinkingBuf: '', resultEvent: null };
    res = await runCliSubprocess(bin, args, {
      cwd: wsDir,
      env: {
        ...process.env,
        NLSH_DAEMON_SOCKET: daemonSocket,
        NLSH_INTERNAL_TOKEN: internalToken,
        NLSH_REQ_ID: reqCtx.reqId,
      },
      timeoutMs: (config.timeout_sec + 5) * 1000,
      signal,
      onStdoutLine: (line) => {
        const status = parseAgyStreamLine(line, streamState);
        if (status && typeof emitStatus === 'function') {
          emitStatus(status);
        }
      },
    });

    if (process.env.NLSH_DEBUG) {
      process.stderr.write(`[nlsh:agy] attempt=${attempt} exit=${res.code}\n[nlsh:agy:stderr]\n${res.stderr}\n[nlsh:agy:stdout]\n${res.stdout}\n`);
    }

    if (attempt < maxAttempts && isTransientAgyError(res, streamState.resultEvent)) {
      if (typeof emitStatus === 'function') {
        emitStatus(`网络偶发断开，自动重试 (${attempt + 1}/${maxAttempts})`);
      }
      await sleepAbortable(450 * attempt, signal);
      continue;
    }
    break;
  }

  if (streamState.resultEvent) {
    return extractSingleLineCommand(JSON.stringify(streamState.resultEvent));
  }

  if (res.code !== 0 && !res.stdout.trim()) {
    const msg = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
    return { command: '', error: `agy 执行失败: ${msg || `exit ${res.code}`}` };
  }

  // Fallback for NDJSON lines where final payload wasn't tagged as type=result
  const lines = String(res.stdout || '').trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const parsed = extractSingleLineCommand(line);
    if (parsed.command) return parsed;
  }

  return extractSingleLineCommand(res.stdout);
}
