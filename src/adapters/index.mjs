import { runAgyAdapter } from './agy.mjs';
import { runCodexAdapter } from './codex.mjs';
import { runOpencodeAdapter } from './opencode.mjs';
import { runPiAdapter } from './pi.mjs';

const ADAPTERS = {
  agy: runAgyAdapter,
  codex: runCodexAdapter,
  opencode: runOpencodeAdapter,
  pi: runPiAdapter,
};

export async function runBackendAdapter(params) {
  const cli = params.config.cli;
  const fn = ADAPTERS[cli];
  if (!fn) {
    return { command: '', error: `不支持的后端 CLI: ${cli}（仅支持 agy / codex / opencode / pi）` };
  }
  return fn(params);
}
