export const OUTPUT_JSON_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description: 'Exactly one ready-to-run single-line shell command (no newlines, no markdown). Empty string only if strictly impossible due to unresolvable ambiguity.',
    },
    error: {
      type: 'string',
      description: 'Empty string when command is returned; otherwise a short concise Chinese reason why command is empty.',
    },
  },
  required: ['command', 'error'],
  additionalProperties: false,
});

/**
 * Builds the focused prompt instructing the CLI agent to perform read-only
 * exploration when the request is vague, and output strictly one shell command.
 */
export function buildTranslationPrompt(reqCtx) {
  const isSsh = reqCtx.mode === 'ssh';
  const targetLabel = isSsh
    ? `REMOTE SSH HOST (${reqCtx.host || 'remote'})`
    : `LOCAL MACHINE (${reqCtx.os || 'macOS'})`;

  const toolGuidance = isSsh
    ? [
        'IMPORTANT: You are running on the user\'s local Mac, NOT on the remote host.',
        'NEVER inspect local files or run local commands to answer about the remote host.',
        `ALWAYS use the read-only nlsh_* tools (passing req_id="${reqCtx.reqId}") to inspect files, directories, configs, processes, ports, containers, or services on the REMOTE SSH HOST.`,
      ].join('\n')
    : [
        `If the request is vague (paths, filenames, ports, PIDs, services, docker containers, config keys, git branches), proactively inspect the environment using read-only tools (especially nlsh_list_dir, nlsh_find_files, nlsh_grep_files, nlsh_read_file, nlsh_inspect_system with req_id="${reqCtx.reqId}").`,
        'NEVER modify files, create files, delete files, kill processes, restart services, or execute the user\'s requested action.',
      ].join('\n');

  const snapshotLines = [
    `Target: ${targetLabel}`,
    `OS: ${reqCtx.os || 'unknown'}`,
    `Shell: ${reqCtx.shell || 'zsh'}`,
    `User: ${reqCtx.user || 'unknown'}`,
    `Working Directory (cwd): ${reqCtx.cwd || '.'}`,
  ];

  if (reqCtx.gitBranch) {
    snapshotLines.push(`Git Branch: ${reqCtx.gitBranch}`);
  }
  if (reqCtx.lastExit !== undefined && reqCtx.lastExit !== '') {
    snapshotLines.push(`Previous Command Exit Code: ${reqCtx.lastExit}`);
  }
  if (Array.isArray(reqCtx.recentHistory) && reqCtx.recentHistory.length > 0) {
    snapshotLines.push('Recent Shell History (oldest -> newest):');
    for (const h of reqCtx.recentHistory.slice(-8)) {
      snapshotLines.push(`  - ${h}`);
    }
  }
  if (Array.isArray(reqCtx.cwdEntries) && reqCtx.cwdEntries.length > 0) {
    snapshotLines.push(`Top entries in cwd: ${reqCtx.cwdEntries.slice(0, 40).join(', ')}`);
  }
  if (reqCtx.screenTail) {
    snapshotLines.push('Recent Terminal Screen Output (read-only snapshot):');
    snapshotLines.push(reqCtx.screenTail.slice(-2400));
  }

  return [
    'You are a terminal natural-language-to-command engine operating in STRICT READ-ONLY mode.',
    '',
    'RULES:',
    '1. STRICTLY READ-ONLY EXPLORATION FIRST: Whenever the user refers to files, directories, logs, configs, ports, PIDs, processes, containers, or services vaguely (or by partial content/symptom), you MUST actively call read-only tools FIRST to discover the EXACT concrete filename, absolute/relative path, PID, container name, or service name.',
    '2. RESOLVE CONCRETE TARGETS — DO NOT GUESS OR DEFER: NEVER output generic wrapper scripts like `f=$(grep ...) && tail "$f"` or placeholder paths when you can resolve the real path/PID/name right now via read-only inspection! Output the clean, direct command targeting the exact resolved file/PID/container (e.g., `tail -n 20 /var/log/app/worker.log`).',
    '3. NEVER EXECUTE OR MUTATE: Never modify/create/delete files, never kill processes, never restart services, never run the user\'s requested action.',
    '4. OS & SHELL ACCURATE: Match flags to the target OS and shell (e.g., BSD flags on macOS vs GNU flags on Linux). Prefer concise relative paths for files inside cwd and absolute paths for system files outside cwd. Quote paths with spaces safely.',
    '5. SINGLE-LINE COMMAND ONLY: Your final answer MUST be a JSON object {"command": "<single-line shell command>", "error": ""} with NO markdown fences, NO commentary, and NO embedded newlines inside command (chain with &&, ;, or | if needed).',
    '6. If truly unresolvable even after inspecting, return {"command": "", "error": "<short concise Chinese reason>"}.',
    '',
    toolGuidance,
    '',
    '=== TARGET CONTEXT ===',
    ...snapshotLines,
    '',
    '=== USER NATURAL LANGUAGE REQUEST ===',
    reqCtx.query,
  ].join('\n');
}

/**
 * Extracts and validates a single-line shell command from CLI output (JSON or plain text).
 */
export function extractSingleLineCommand(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { command: '', error: '后端未返回内容' };
  }

  // Try direct JSON parse or embedded JSON object extraction
  const jsonCandidates = [text];
  const fencedJson = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedJson) jsonCandidates.unshift(fencedJson[1].trim());
  const braceStart = text.indexOf('{');
  const braceEnd = text.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    jsonCandidates.push(text.slice(braceStart, braceEnd + 1));
  }

  for (const cand of jsonCandidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object') {
        if (parsed.status === 'ERROR' && typeof parsed.error === 'string' && parsed.error.trim()) {
          return { command: '', error: parsed.error.trim().slice(0, 180) };
        }
        // Handle agy --output-format json wrapper if present (structured_output / response / result)
        if (parsed.structured_output && typeof parsed.structured_output === 'object' && typeof parsed.structured_output.command === 'string') {
          return sanitizeCommand(parsed.structured_output.command, parsed.structured_output.error);
        }
        if (typeof parsed.command === 'string') {
          return sanitizeCommand(parsed.command, parsed.error);
        }
        const nested = parsed.result ?? parsed.response ?? parsed.output ?? parsed.content ?? parsed.text;
        if (typeof nested === 'string' && nested.trim()) {
          return extractSingleLineCommand(nested);
        }
        if (nested && typeof nested === 'object' && typeof nested.command === 'string') {
          return sanitizeCommand(nested.command, nested.error);
        }
        if (typeof parsed.error === 'string' && parsed.error.trim()) {
          return { command: '', error: parsed.error.trim().slice(0, 180) };
        }
      }
    } catch {
      // fall through
    }
  }

  // Fallback: fenced shell block or plain single line
  const fencedShell = text.match(/```(?:sh|bash|zsh|shell)?\s*\n([\s\S]*?)```/i);
  if (fencedShell) {
    return sanitizeCommand(fencedShell[1]);
  }

  return sanitizeCommand(text);
}

export function sanitizeCommand(cmdRaw, errRaw = '') {
  const err = String(errRaw || '').trim();
  let cmd = String(cmdRaw || '').trim();

  // Strip surrounding single backticks if model wrapped inline code
  if (cmd.startsWith('`') && cmd.endsWith('`') && !cmd.includes('\n')) {
    cmd = cmd.slice(1, -1).trim();
  }

  // Strip leading "$ " prompt if accidentally emitted
  if (cmd.startsWith('$ ') && !cmd.includes('\n')) {
    cmd = cmd.slice(2).trim();
  }

  if (!cmd) {
    return { command: '', error: err || '未能确定唯一命令' };
  }

  // Reject multi-line output (refuse to paste broken multi-line prose into prompt)
  const lines = cmd.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) {
    return { command: '', error: '模型返回了多行文本，已拒绝回填' };
  }

  const single = lines[0];
  // Reject control chars (ANSI escapes, CR, NUL) that could manipulate terminal
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(single)) {
    return { command: '', error: '命令包含非法控制字符，已拒绝回填' };
  }

  return { command: single, error: '' };
}
