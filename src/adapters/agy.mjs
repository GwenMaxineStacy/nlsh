import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveCliBinary } from '../config.mjs';
import { OUTPUT_JSON_SCHEMA, buildTranslationPrompt, extractSingleLineCommand } from '../prompt.mjs';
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

export async function runAgyAdapter({ config, reqCtx, runtimeDir, daemonSocket, internalToken, signal }) {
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
    '--output-format', 'json',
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

  const res = await runCliSubprocess(bin, args, {
    cwd: wsDir,
    env: {
      ...process.env,
      NLSH_DAEMON_SOCKET: daemonSocket,
      NLSH_INTERNAL_TOKEN: internalToken,
      NLSH_REQ_ID: reqCtx.reqId,
    },
    timeoutMs: (config.timeout_sec + 5) * 1000,
    signal,
  });

  if (process.env.NLSH_DEBUG) {
    process.stderr.write(`[nlsh:agy] exit=${res.code}\n[nlsh:agy:stderr]\n${res.stderr}\n[nlsh:agy:stdout]\n${res.stdout}\n`);
  }

  if (res.code !== 0 && !res.stdout.trim()) {
    const msg = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
    return { command: '', error: `agy 执行失败: ${msg || `exit ${res.code}`}` };
  }

  return extractSingleLineCommand(res.stdout);
}
