import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveCliBinary } from '../config.mjs';
import { buildTranslationPrompt, extractSingleLineCommand } from '../prompt.mjs';
import { runCliSubprocess } from './spawn-util.mjs';

export async function runOpencodeAdapter({ config, reqCtx, runtimeDir, daemonSocket, internalToken, signal }) {
  const bin = resolveCliBinary('opencode', config);
  if (!bin) {
    return { command: '', error: '未找到 opencode CLI，请先安装或在 config.json 指定 cli_paths.opencode' };
  }

  const emptyDir = path.join(runtimeDir, 'empty-ws');
  fs.mkdirSync(emptyDir, { recursive: true, mode: 0o700 });

  const mcpServerPath = path.join(PROJECT_ROOT, 'src', 'mcp-server.mjs');
  const workDir = reqCtx.mode === 'ssh'
    ? emptyDir
    : (reqCtx.cwd && fs.existsSync(reqCtx.cwd) ? reqCtx.cwd : emptyDir);

  const inlineConfig = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      nlsh: {
        type: 'local',
        command: [process.execPath, mcpServerPath],
        environment: {
          NLSH_DAEMON_SOCKET: daemonSocket,
          NLSH_INTERNAL_TOKEN: internalToken,
          NLSH_REQ_ID: reqCtx.reqId,
        },
      },
    },
    permission: {
      edit: 'deny',
      write: 'deny',
      bash: 'deny',
      shell: 'deny',
      read: reqCtx.mode === 'ssh' ? 'deny' : 'allow',
      glob: reqCtx.mode === 'ssh' ? 'deny' : 'allow',
      grep: reqCtx.mode === 'ssh' ? 'deny' : 'allow',
      list: reqCtx.mode === 'ssh' ? 'deny' : 'allow',
      'nlsh_*': 'allow',
    },
  };

  const args = ['run'];
  if (config.model) {
    args.push('--model', config.model);
  }
  if (config.effort && config.effort !== 'none' && config.effort !== 'off') {
    args.push('--variant', config.effort);
  }
  args.push(buildTranslationPrompt(reqCtx));

  const res = await runCliSubprocess(bin, args, {
    cwd: workDir,
    env: {
      ...process.env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(inlineConfig),
    },
    timeoutMs: config.timeout_sec * 1000,
    signal,
  });

  if (res.code !== 0 && !res.stdout.trim()) {
    const msg = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
    return { command: '', error: `opencode 执行失败: ${msg || `exit ${res.code}`}` };
  }

  return extractSingleLineCommand(res.stdout);
}
