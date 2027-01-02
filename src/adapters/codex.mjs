import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, resolveCliBinary } from '../config.mjs';
import { OUTPUT_JSON_SCHEMA, buildTranslationPrompt, extractSingleLineCommand } from '../prompt.mjs';
import { parseCodexStreamLine } from '../progress.mjs';
import { runCliSubprocess } from './spawn-util.mjs';

export async function runCodexAdapter({ config, reqCtx, runtimeDir, daemonSocket, internalToken, signal, emitStatus }) {
  const bin = resolveCliBinary('codex', config);
  if (!bin) {
    return { command: '', error: '未找到 codex CLI，请先安装或在 config.json 指定 cli_paths.codex' };
  }

  const emptyDir = path.join(runtimeDir, 'empty-ws');
  fs.mkdirSync(emptyDir, { recursive: true, mode: 0o700 });

  const schemaPath = path.join(runtimeDir, 'output-schema.json');
  fs.writeFileSync(schemaPath, JSON.stringify(OUTPUT_JSON_SCHEMA, null, 2), 'utf8');

  const outFile = path.join(runtimeDir, `codex-out-${reqCtx.reqId}.json`);
  const mcpServerPath = path.join(PROJECT_ROOT, 'src', 'mcp-server.mjs');
  const prompt = buildTranslationPrompt(reqCtx);

  const workDir = reqCtx.mode === 'ssh'
    ? emptyDir
    : (reqCtx.cwd && fs.existsSync(reqCtx.cwd) ? reqCtx.cwd : emptyDir);

  const args = [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--color', 'never',
    '--json',
    '-s', 'read-only',
    '-c', 'approval_policy="never"',
    '-c', `mcp_servers.nlsh.command=${JSON.stringify(process.execPath)}`,
    '-c', `mcp_servers.nlsh.args=${JSON.stringify([mcpServerPath])}`,
    '-c', `mcp_servers.nlsh.env.NLSH_DAEMON_SOCKET=${JSON.stringify(daemonSocket)}`,
    '-c', `mcp_servers.nlsh.env.NLSH_INTERNAL_TOKEN=${JSON.stringify(internalToken)}`,
    '-c', `mcp_servers.nlsh.env.NLSH_REQ_ID=${JSON.stringify(reqCtx.reqId)}`,
    '-c', 'mcp_servers.nlsh.default_tools_approval_mode="writes"',
    '--output-schema', schemaPath,
    '-o', outFile,
    '-C', workDir,
  ];

  if (config.model) {
    args.push('-m', config.model);
  }
  if (config.effort && config.effort !== 'none' && config.effort !== 'off') {
    const codexEffort = config.effort === 'max' ? 'xhigh' : config.effort;
    args.push('-c', `model_reasoning_effort=${JSON.stringify(codexEffort)}`);
  }

  args.push('-');

  const streamState = { thinkingBuf: '' };
  try {
    const res = await runCliSubprocess(bin, args, {
      cwd: workDir,
      stdinText: prompt,
      timeoutMs: config.timeout_sec * 1000,
      signal,
      onStdoutLine: (line) => {
        const status = parseCodexStreamLine(line, streamState);
        if (status && typeof emitStatus === 'function') {
          emitStatus(status);
        }
      },
    });

    let rawOut = '';
    if (fs.existsSync(outFile)) {
      rawOut = fs.readFileSync(outFile, 'utf8');
    } else {
      rawOut = res.stdout;
    }

    if (process.env.NLSH_DEBUG) {
      process.stderr.write(`[nlsh:codex] exit=${res.code}\n[nlsh:codex:stderr]\n${res.stderr}\n[nlsh:codex:out]\n${rawOut}\n`);
    }

    if (res.code !== 0 && !rawOut.trim()) {
      const msg = (res.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160);
      return { command: '', error: `codex 执行失败: ${msg || `exit ${res.code}`}` };
    }

    return extractSingleLineCommand(rawOut);
  } finally {
    try {
      fs.unlinkSync(outFile);
    } catch {
      // ignore
    }
  }
}
