import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveCliBinary } from '../config.mjs';
import { buildTranslationPrompt, extractSingleLineCommand } from '../prompt.mjs';
import { runCliSubprocess } from './spawn-util.mjs';

function mapPiThinking(effort) {
  if (!effort) return '';
  if (effort === 'none') return 'off';
  return effort;
}

export async function runPiAdapter({ config, reqCtx, runtimeDir, daemonSocket, internalToken, signal }) {
  const bin = resolveCliBinary('pi', config);
  if (!bin) {
    return { command: '', error: '未找到 pi CLI，请先安装或在 config.json 指定 cli_paths.pi' };
  }

  const emptyDir = path.join(runtimeDir, 'empty-ws');
  fs.mkdirSync(emptyDir, { recursive: true, mode: 0o700 });

  const extPath = path.join(PROJECT_ROOT, 'src', 'adapters', 'pi-ro-ext.mjs');
  const workDir = reqCtx.mode === 'ssh'
    ? emptyDir
    : (reqCtx.cwd && fs.existsSync(reqCtx.cwd) ? reqCtx.cwd : emptyDir);

  const args = ['--print', '--no-session'];
  if (reqCtx.mode === 'ssh') {
    // Strip all local built-ins so pi can ONLY call our read-only remote tools.
    args.push('--no-tools', '-e', extPath);
  } else {
    // Strictly read-only local built-ins + system inspection extension (no write/edit/bash).
    args.push('--tools', 'read,grep,find,ls', '-e', extPath);
  }

  if (config.model) {
    args.push('--model', config.model);
  }
  const thinking = mapPiThinking(config.effort);
  if (thinking) {
    args.push('--thinking', thinking);
  }

  args.push(buildTranslationPrompt(reqCtx));

  const res = await runCliSubprocess(bin, args, {
    cwd: workDir,
    env: {
      ...process.env,
      NLSH_DAEMON_SOCKET: daemonSocket,
      NLSH_INTERNAL_TOKEN: internalToken,
      NLSH_REQ_ID: reqCtx.reqId,
    },
    timeoutMs: config.timeout_sec * 1000,
    signal,
  });

  if (res.code !== 0 && !res.stdout.trim()) {
    const msg = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
    return { command: '', error: `pi 执行失败: ${msg || `exit ${res.code}`}` };
  }

  return extractSingleLineCommand(res.stdout);
}
