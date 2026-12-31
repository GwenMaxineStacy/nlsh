import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');

export const SUPPORTED_CLIS = ['agy', 'codex', 'opencode', 'pi'];
export const SUPPORTED_EFFORTS = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const DEFAULTS = Object.freeze({
  cli: 'agy',
  model: 'gemini-helium',
  effort: 'medium',
  timeout_sec: 45,
  agy_use_shared_server: true,
  ssh_passthrough_hosts: [],
  cli_paths: {
    agy: '',
    codex: '',
    opencode: '',
    pi: '',
  },
});

export function getRuntimeDir() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const dir = process.env.NLSH_RUNTIME_DIR || path.join('/tmp', `nlsh-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getConfigPath() {
  return process.env.NLSH_CONFIG || DEFAULT_CONFIG_PATH;
}

/**
 * Hot-loads the single config.json file on every request so edits take effect immediately.
 */
export function loadConfig(configPath = getConfigPath()) {
  let raw = {};
  try {
    const text = fs.readFileSync(configPath, 'utf8');
    raw = JSON.parse(text);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Invalid config at ${configPath}: ${err.message}`);
    }
  }

  const cli = String(raw.cli ?? DEFAULTS.cli).trim().toLowerCase();
  if (!SUPPORTED_CLIS.includes(cli)) {
    throw new Error(`Unsupported cli "${cli}" in ${configPath}. Supported: ${SUPPORTED_CLIS.join(', ')}`);
  }

  const model = String(raw.model ?? DEFAULTS.model).trim();
  const effort = String(raw.effort ?? DEFAULTS.effort).trim().toLowerCase();
  if (effort && !SUPPORTED_EFFORTS.includes(effort)) {
    throw new Error(`Unsupported effort "${effort}". Supported: ${SUPPORTED_EFFORTS.join(', ')}`);
  }

  const timeoutSec = Number(raw.timeout_sec ?? DEFAULTS.timeout_sec);
  const timeout_sec = Number.isFinite(timeoutSec) && timeoutSec >= 5 && timeoutSec <= 300
    ? Math.floor(timeoutSec)
    : DEFAULTS.timeout_sec;

  const ssh_passthrough_hosts = Array.isArray(raw.ssh_passthrough_hosts)
    ? raw.ssh_passthrough_hosts.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const cli_paths = {
    ...DEFAULTS.cli_paths,
    ...(raw.cli_paths && typeof raw.cli_paths === 'object' ? raw.cli_paths : {}),
  };

  return {
    configPath,
    cli,
    model,
    effort,
    timeout_sec,
    agy_use_shared_server: raw.agy_use_shared_server !== false,
    ssh_passthrough_hosts,
    cli_paths,
  };
}

/**
 * Resolves binary path for a CLI, checking config override, PATH, and known macOS install locations.
 */
export function resolveCliBinary(cliName, config) {
  const override = config?.cli_paths?.[cliName];
  if (override && fs.existsSync(override)) {
    return override;
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extraDirs = [
    path.join(os.homedir(), '.local', 'bin'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(), '.opencode', 'bin'),
    path.join(os.homedir(), '.bun', 'bin'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ];

  for (const dir of [...pathDirs, ...extraDirs]) {
    const candidate = path.join(dir, cliName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }

  return null;
}
