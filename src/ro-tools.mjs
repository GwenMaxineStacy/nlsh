import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const MAX_OUTPUT_BYTES = 24 * 1024;
const MAX_FILE_READ_LINES = 200;
const EXEC_TIMEOUT_MS = 8000;

export const ALLOWED_INSPECT_KINDS = Object.freeze([
  'os_info',
  'ports',
  'processes',
  'disk',
  'docker_ps',
  'docker_logs',
  'services',
  'service_status',
  'which_tools',
  'git_status',
]);

const SAFE_IDENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,127}$/;

/**
 * POSIX single-quote escaping: makes any string 100% safe as a single literal word in /bin/sh.
 */
export function shQuote(value) {
  const s = String(value ?? '');
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function truncateText(text, maxBytes = MAX_OUTPUT_BYTES) {
  const str = String(text ?? '');
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  return buf.subarray(0, maxBytes).toString('utf8') + '\n... [output truncated]';
}

function runExecFile(bin, args, { cwd, timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          LC_ALL: 'C',
        },
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const err = String(stderr ?? '');
        const code = error && typeof error.code === 'number' ? error.code : (error ? 1 : 0);
        resolve({
          ok: !error,
          code,
          stdout: truncateText(out),
          stderr: truncateText(err, 4096),
          errorMessage: error ? error.message : '',
        });
      }
    );
  });
}

function runSshCommand(session, remoteShCommand, timeoutMs = EXEC_TIMEOUT_MS) {
  if (!session || session.mode !== 'ssh' || !session.ctlPath) {
    return Promise.resolve({
      ok: false,
      code: 1,
      stdout: '',
      stderr: 'Missing SSH control socket for remote inspection.',
      errorMessage: 'Missing SSH control socket',
    });
  }

  const args = [
    '-S', session.ctlPath,
    '-o', 'ControlMaster=no',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-T',
    session.sshTarget || 'nlsh-ctl',
    remoteShCommand,
  ];
  return runExecFile('/usr/bin/ssh', args, { timeoutMs });
}

function resolveLocalPath(targetPath, cwd) {
  const base = cwd || os.homedir();
  if (!targetPath || targetPath === '.') return base;
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/')) return path.join(os.homedir(), targetPath.slice(2));
  return path.isAbsolute(targetPath) ? targetPath : path.resolve(base, targetPath);
}

function resolveRemotePathExpr(targetPath, cwd) {
  const raw = String(targetPath || '.').trim() || '.';
  if (raw === '~') return '"$HOME"';
  if (raw.startsWith('~/')) return `"$HOME/"${shQuote(raw.slice(2))}`;
  if (raw.startsWith('/')) return shQuote(raw);
  const base = String(cwd || '.').trim() || '.';
  if (raw === '.') return shQuote(base);
  return `${shQuote(base)}/${shQuote(raw)}`;
}

// ============================================================================
// 1. list_dir
// ============================================================================
async function listDir(ctx, args = {}) {
  const maxEntries = Math.min(Math.max(Number(args.max_entries) || 120, 1), 300);
  const showHidden = Boolean(args.show_hidden);

  if (ctx.mode === 'ssh') {
    const pExpr = resolveRemotePathExpr(args.path || '.', ctx.cwd);
    const lsFlag = showHidden ? '-la' : '-l';
    const cmd = `ls ${lsFlag} -- ${pExpr} 2>&1 | head -n ${maxEntries + 2}`;
    const res = await runSshCommand(ctx, cmd);
    return res.stdout || res.stderr || '(empty)';
  }

  const resolved = resolveLocalPath(args.path || '.', ctx.cwd);
  try {
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const filtered = showHidden ? entries : entries.filter((e) => !e.name.startsWith('.'));
    const lines = [];
    for (const ent of filtered.slice(0, maxEntries)) {
      const full = path.join(resolved, ent.name);
      let meta = '';
      try {
        const st = fs.lstatSync(full);
        const typeChar = ent.isDirectory() ? 'd' : ent.isSymbolicLink() ? 'l' : '-';
        const mtime = st.mtime.toISOString().slice(0, 16).replace('T', ' ');
        meta = `${typeChar} ${String(st.size).padStart(10, ' ')} ${mtime}`;
      } catch {
        meta = '?          ?                ?';
      }
      lines.push(`${meta}  ${ent.name}${ent.isDirectory() ? '/' : ''}`);
    }
    if (filtered.length > maxEntries) {
      lines.push(`... (${filtered.length - maxEntries} more entries)`);
    }
    return lines.length ? lines.join('\n') : '(empty directory)';
  } catch (err) {
    return `Error listing ${resolved}: ${err.message}`;
  }
}

// ============================================================================
// 2. read_file
// ============================================================================
async function readFileTool(ctx, args = {}) {
  const filePath = String(args.path || '').trim();
  if (!filePath) return 'Error: path is required.';

  const startLine = Math.max(1, Math.floor(Number(args.start_line) || 1));
  const requestedEnd = Math.floor(Number(args.end_line) || (startLine + 119));
  const endLine = Math.max(startLine, Math.min(requestedEnd, startLine + MAX_FILE_READ_LINES - 1));

  if (ctx.mode === 'ssh') {
    const pExpr = resolveRemotePathExpr(filePath, ctx.cwd);
    const cmd = `if [ ! -f ${pExpr} ]; then echo "Error: file not found or not a regular file"; exit 1; fi; nl -ba ${pExpr} | sed -n '${startLine},${endLine}p' | head -c ${MAX_OUTPUT_BYTES}`;
    const res = await runSshCommand(ctx, cmd);
    return res.stdout || res.stderr || '(empty file)';
  }

  const resolved = resolveLocalPath(filePath, ctx.cwd);
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile()) return `Error: ${resolved} is not a regular file.`;
    const fd = fs.openSync(resolved, 'r');
    try {
      const cap = Math.min(st.size, 512 * 1024);
      const buf = Buffer.alloc(cap);
      const bytesRead = fs.readSync(fd, buf, 0, cap, 0);
      const sample = buf.subarray(0, Math.min(bytesRead, 4096));
      if (sample.includes(0)) {
        return `Error: ${resolved} appears to be a binary file (${st.size} bytes).`;
      }
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      const slice = lines.slice(startLine - 1, endLine);
      const numbered = slice.map((l, i) => `${startLine + i}: ${l}`).join('\n');
      const suffix = st.size > cap ? `\n... [file is ${st.size} bytes; read capped at first 512KB]` : '';
      return truncateText(numbered + suffix);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return `Error reading ${resolved}: ${err.message}`;
  }
}

// ============================================================================
// 3. find_files
// ============================================================================
async function findFiles(ctx, args = {}) {
  const maxDepth = Math.min(Math.max(Math.floor(Number(args.max_depth) || 4), 1), 8);
  const maxResults = Math.min(Math.max(Math.floor(Number(args.max_results) || 80), 1), 200);
  const pattern = args.name_pattern ? String(args.name_pattern).trim() : '';
  const type = ['f', 'd', 'l'].includes(args.type) ? args.type : '';
  const sortBy = ['mtime', 'size', 'name'].includes(args.sort_by) ? args.sort_by : 'name';

  if (ctx.mode === 'ssh') {
    const pExpr = resolveRemotePathExpr(args.path || '.', ctx.cwd);
    const parts = [`find ${pExpr} -maxdepth ${maxDepth}`];
    if (type) parts.push(`-type ${type}`);
    if (pattern) parts.push(`-iname ${shQuote(pattern)}`);

    let cmd;
    if (sortBy === 'mtime') {
      cmd = `${parts.join(' ')} 2>/dev/null | head -n 400 | xargs -r ls -ldtr 2>/dev/null | tail -n ${maxResults}`;
    } else if (sortBy === 'size') {
      cmd = `${parts.join(' ')} 2>/dev/null | head -n 400 | xargs -r ls -ldS 2>/dev/null | head -n ${maxResults}`;
    } else {
      cmd = `${parts.join(' ')} 2>/dev/null | head -n ${maxResults}`;
    }
    const res = await runSshCommand(ctx, cmd);
    return res.stdout || '(no matches)';
  }

  const root = resolveLocalPath(args.path || '.', ctx.cwd);
  const findArgs = [root, '-maxdepth', String(maxDepth)];
  if (type) findArgs.push('-type', type);
  if (pattern) findArgs.push('-iname', pattern);

  const res = await runExecFile('/usr/bin/find', findArgs);
  const paths = res.stdout.split('\n').filter(Boolean);
  if (!paths.length) return '(no matches)';

  if (sortBy === 'mtime' || sortBy === 'size') {
    const withStats = paths.slice(0, 500).map((p) => {
      try {
        const st = fs.lstatSync(p);
        return { p, mtime: st.mtimeMs, size: st.size, iso: st.mtime.toISOString().slice(0, 16).replace('T', ' ') };
      } catch {
        return { p, mtime: 0, size: 0, iso: '?' };
      }
    });
    withStats.sort((a, b) => (sortBy === 'mtime' ? b.mtime - a.mtime : b.size - a.size));
    return truncateText(
      withStats
        .slice(0, maxResults)
        .map((x) => `${String(x.size).padStart(10, ' ')}  ${x.iso}  ${x.p}`)
        .join('\n')
    );
  }

  return truncateText(paths.slice(0, maxResults).join('\n'));
}

// ============================================================================
// 4. grep_files
// ============================================================================
async function grepFiles(ctx, args = {}) {
  const pattern = String(args.pattern || '').trim();
  if (!pattern) return 'Error: pattern is required.';
  const maxMatches = Math.min(Math.max(Math.floor(Number(args.max_matches) || 60), 1), 150);
  const glob = args.glob ? String(args.glob).trim() : '';

  if (ctx.mode === 'ssh') {
    const pExpr = resolveRemotePathExpr(args.path || '.', ctx.cwd);
    const includeFlag = glob ? `--include=${shQuote(glob)}` : '';
    const rgGlobFlag = glob ? `-g ${shQuote(glob)}` : '';
    const cmd =
      `if command -v rg >/dev/null 2>&1; then ` +
      `rg -n --no-heading --max-count ${maxMatches} ${rgGlobFlag} -- ${shQuote(pattern)} ${pExpr} 2>/dev/null | head -n ${maxMatches}; ` +
      `else ` +
      `grep -rnEI ${includeFlag} -- ${shQuote(pattern)} ${pExpr} 2>/dev/null | head -n ${maxMatches}; ` +
      `fi`;
    const res = await runSshCommand(ctx, cmd);
    return res.stdout || '(no matches)';
  }

  const root = resolveLocalPath(args.path || '.', ctx.cwd);
  const rgBin = ['/opt/homebrew/bin/rg', '/usr/local/bin/rg'].find((b) => fs.existsSync(b));
  if (rgBin) {
    const rgArgs = ['-n', '--no-heading', '--max-count', String(maxMatches)];
    if (glob) rgArgs.push('-g', glob);
    rgArgs.push('--', pattern, root);
    const res = await runExecFile(rgBin, rgArgs);
    const lines = res.stdout.split('\n').filter(Boolean).slice(0, maxMatches);
    return lines.length ? truncateText(lines.join('\n')) : '(no matches)';
  }

  const grepArgs = ['-rnEI'];
  if (glob) grepArgs.push(`--include=${glob}`);
  grepArgs.push('--', pattern, root);
  const res = await runExecFile('/usr/bin/grep', grepArgs);
  const lines = res.stdout.split('\n').filter(Boolean).slice(0, maxMatches);
  return lines.length ? truncateText(lines.join('\n')) : '(no matches)';
}

// ============================================================================
// 5. inspect_system (strict read-only enum allowlist — NO arbitrary shell!)
// ============================================================================
function filterLines(text, filter, maxLines = 80) {
  const lines = String(text || '').split('\n');
  if (!filter) return truncateText(lines.slice(0, maxLines).join('\n'));
  const needle = String(filter).toLowerCase();
  const header = lines[0] ? [lines[0]] : [];
  const matched = lines.slice(1).filter((l) => l.toLowerCase().includes(needle));
  return truncateText([...header, ...matched].slice(0, maxLines).join('\n'));
}

async function inspectSystem(ctx, args = {}) {
  const kind = String(args.kind || '').trim();
  const target = args.target ? String(args.target).trim() : '';
  const filter = args.filter ? String(args.filter).trim() : '';

  if (!ALLOWED_INSPECT_KINDS.includes(kind)) {
    return `Error: unsupported inspect kind "${kind}". Allowed: ${ALLOWED_INSPECT_KINDS.join(', ')}`;
  }

  if ((kind === 'docker_logs' || kind === 'service_status') && !SAFE_IDENT_RE.test(target)) {
    return `Error: "${kind}" requires a valid target name matching ${SAFE_IDENT_RE}`;
  }

  if (ctx.mode === 'ssh') {
    let cmd = '';
    switch (kind) {
      case 'os_info':
        cmd = 'uname -a; [ -f /etc/os-release ] && cat /etc/os-release | head -n 10; echo "SHELL=$SHELL USER=$(id -un) HOST=$(hostname)"';
        break;
      case 'ports':
        cmd = '(ss -tulpn 2>/dev/null || netstat -tulpn 2>/dev/null || lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null) | head -n 120';
        break;
      case 'processes':
        cmd = 'ps aux --sort=-%mem 2>/dev/null | head -n 100 || ps aux | head -n 100';
        break;
      case 'disk':
        cmd = 'df -h';
        break;
      case 'docker_ps':
        cmd = 'docker ps -a --format "table {{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Ports}}" 2>&1 | head -n 80';
        break;
      case 'docker_logs':
        cmd = `docker logs --tail 80 ${shQuote(target)} 2>&1`;
        break;
      case 'services':
        cmd = '(systemctl list-units --type=service --all --no-pager --no-legend 2>/dev/null | head -n 100) || (service --status-all 2>&1 | head -n 100)';
        break;
      case 'service_status':
        cmd = `systemctl status ${shQuote(target)} --no-pager -n 30 2>&1`;
        break;
      case 'which_tools':
        cmd = 'for t in rg fd jq docker docker-compose podman systemctl nginx python3 node git tar rsync curl wget lsof ss netstat htop tmux vim nvim; do command -v "$t" >/dev/null 2>&1 && printf "%s " "$t"; done; echo';
        break;
      case 'git_status': {
        const cwdExpr = resolveRemotePathExpr('.', ctx.cwd);
        cmd = `cd ${cwdExpr} 2>/dev/null && git status --short --branch 2>&1 && echo "---" && git log -n 5 --oneline 2>&1`;
        break;
      }
    }
    const res = await runSshCommand(ctx, cmd);
    const out = res.stdout || res.stderr || '(no output)';
    return filter ? filterLines(out, filter) : truncateText(out);
  }

  // Local macOS strict argv execution (NO shell: true!)
  switch (kind) {
    case 'os_info': {
      const uname = await runExecFile('/usr/bin/uname', ['-a']);
      const sw = await runExecFile('/usr/bin/sw_vers', []);
      return truncateText(`${uname.stdout.trim()}\n${sw.stdout.trim()}\nSHELL=${process.env.SHELL || ''}\nUSER=${os.userInfo().username}\nHOST=${os.hostname()}`);
    }
    case 'ports': {
      const res = await runExecFile('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
      return filterLines(res.stdout || res.stderr || '(none)', filter, 100);
    }
    case 'processes': {
      const res = await runExecFile('/bin/ps', ['aux', '-m']);
      return filterLines(res.stdout || res.stderr, filter, 80);
    }
    case 'disk': {
      const res = await runExecFile('/bin/df', ['-h']);
      return truncateText(res.stdout || res.stderr);
    }
    case 'docker_ps': {
      const dockerBin = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker'].find((b) => fs.existsSync(b)) || 'docker';
      const res = await runExecFile(dockerBin, ['ps', '-a', '--format', 'table {{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}']);
      return filterLines(res.stdout || res.stderr || 'docker unavailable', filter, 80);
    }
    case 'docker_logs': {
      const dockerBin = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker'].find((b) => fs.existsSync(b)) || 'docker';
      const res = await runExecFile(dockerBin, ['logs', '--tail', '80', target]);
      return truncateText(res.stdout || res.stderr);
    }
    case 'services': {
      const brewBin = '/opt/homebrew/bin/brew';
      const parts = [];
      if (fs.existsSync(brewBin)) {
        const b = await runExecFile(brewBin, ['services', 'list']);
        if (b.stdout) parts.push('=== brew services ===\n' + b.stdout.trim());
      }
      const lc = await runExecFile('/bin/launchctl', ['list']);
      if (lc.stdout) parts.push('=== launchctl ===\n' + filterLines(lc.stdout, filter, 60));
      return truncateText(parts.join('\n\n') || '(no services found)');
    }
    case 'service_status': {
      const res = await runExecFile('/bin/launchctl', ['list', target]);
      return truncateText(res.stdout || res.stderr);
    }
    case 'which_tools': {
      const tools = ['rg', 'fd', 'jq', 'docker', 'nginx', 'python3', 'node', 'git', 'tar', 'rsync', 'curl', 'lsof', 'brew', 'ffmpeg', 'vim', 'nvim'];
      const searchDirs = [...(process.env.PATH || '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin'];
      const found = tools.filter((t) =>
        searchDirs.some((d) => {
          try {
            fs.accessSync(path.join(d, t), fs.constants.X_OK);
            return true;
          } catch {
            return false;
          }
        })
      );
      return found.join(' ');
    }
    case 'git_status': {
      const cwd = ctx.cwd || os.homedir();
      const s = await runExecFile('/usr/bin/git', ['status', '--short', '--branch'], { cwd });
      const l = await runExecFile('/usr/bin/git', ['log', '-n', '5', '--oneline'], { cwd });
      return truncateText(`${s.stdout || s.stderr}\n---\n${l.stdout || l.stderr}`);
    }
  }
}

export const RO_TOOL_DEFINITIONS = [
  {
    name: 'nlsh_list_dir',
    description: 'Read-only: list files and directories in the target shell environment (local or remote SSH host).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (relative to target cwd or absolute). Defaults to ".".' },
        show_hidden: { type: 'boolean', description: 'Include dotfiles.' },
        max_entries: { type: 'integer', description: 'Maximum entries to return (default 120, max 300).' },
      },
    },
  },
  {
    name: 'nlsh_read_file',
    description: 'Read-only: read a line range of a text file in the target shell environment to verify paths, ports, config keys, or scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path (relative to target cwd or absolute).' },
        start_line: { type: 'integer', description: '1-based start line (default 1).' },
        end_line: { type: 'integer', description: '1-based end line (max 200 lines per call).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'nlsh_find_files',
    description: 'Read-only: find files or directories in the target shell environment by glob name pattern, type, modification time, or size.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Root directory to search (default ".").' },
        name_pattern: { type: 'string', description: 'Case-insensitive glob pattern like "*.log" or "*nginx*".' },
        type: { type: 'string', enum: ['f', 'd', 'l'], description: 'Filter by file (f), directory (d), or symlink (l).' },
        max_depth: { type: 'integer', description: 'Max recursion depth (1..8, default 4).' },
        sort_by: { type: 'string', enum: ['name', 'mtime', 'size'], description: 'Sort order (default "name").' },
        max_results: { type: 'integer', description: 'Max results (default 80).' },
      },
    },
  },
  {
    name: 'nlsh_grep_files',
    description: 'Read-only: search file contents in the target shell environment for a text or regex pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Search text or regex pattern.' },
        path: { type: 'string', description: 'Directory or file to search (default ".").' },
        glob: { type: 'string', description: 'Optional filename glob filter like "*.conf".' },
        max_matches: { type: 'integer', description: 'Max matching lines (default 60).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'nlsh_inspect_system',
    description: 'Read-only: inspect target runtime state using strict allowlisted read-only probes (OS, listening ports, processes, disk, docker containers/logs, services, installed tools, git status).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ALLOWED_INSPECT_KINDS,
          description: 'Which read-only probe to run.',
        },
        target: {
          type: 'string',
          description: 'Container name (for docker_logs) or service unit name (for service_status).',
        },
        filter: {
          type: 'string',
          description: 'Optional case-insensitive substring filter applied to output lines.',
        },
      },
      required: ['kind'],
    },
  },
];

export async function executeReadOnlyTool(ctx, toolName, args = {}) {
  switch (toolName) {
    case 'nlsh_list_dir':
      return listDir(ctx, args);
    case 'nlsh_read_file':
      return readFileTool(ctx, args);
    case 'nlsh_find_files':
      return findFiles(ctx, args);
    case 'nlsh_grep_files':
      return grepFiles(ctx, args);
    case 'nlsh_inspect_system':
      return inspectSystem(ctx, args);
    default:
      return `Error: unknown read-only tool "${toolName}".`;
  }
}
