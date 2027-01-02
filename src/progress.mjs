import path from 'node:path';

const INSPECT_LABELS = {
  os_info: '检查系统信息',
  ports: '检查监听端口',
  processes: '检查运行进程',
  disk: '检查磁盘空间',
  docker_ps: '检查 Docker 容器',
  docker_logs: '查看容器日志',
  services: '检查系统服务',
  service_status: '检查服务状态',
  which_tools: '检查可用工具',
  git_status: '检查 Git 状态',
};

function clampText(text, maxChars = 36) {
  const clean = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 1).trimEnd() + '…';
}

function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^[\s#>*\-•]+/gm, '')
    .trim();
}

/**
 * Extracts a single short "what the agent is currently thinking/doing" line
 * from accumulated reasoning/thinking text (never dumps full chain-of-thought).
 */
export function extractThinkingSnippet(rawThinking, maxChars = 36) {
  const text = String(rawThinking || '').trim();
  if (!text) return '';

  // 1. Prefer the latest explicit thinking heading (e.g. "**Checking logs**" or "### Inspecting ports")
  const headingMatches = [...text.matchAll(/(?:^|\n)\s*(?:\*\*([^*\n]{2,80})\*\*|#{1,4}\s+([^\n]{2,80}))/g)];
  if (headingMatches.length > 0) {
    const lastMatch = headingMatches[headingMatches.length - 1];
    const heading = (lastMatch[1] || lastMatch[2] || '').trim();
    const afterHeading = text.slice((lastMatch.index || 0) + lastMatch[0].length).trim();
    // If the heading is recent (little trailing prose), show it directly
    if (heading && afterHeading.length < 180) {
      return clampText(stripMarkdown(heading), maxChars);
    }
  }

  // 2. Otherwise pick the latest non-empty meaningful clause/line
  const lines = text
    .split(/\r?\n/)
    .map((l) => stripMarkdown(l))
    .filter((l) => l.length >= 2 && !/^[\{\}\[\]",:]+$/.test(l));

  if (!lines.length) return '';
  let candidate = lines[lines.length - 1];

  // If the last line has multiple sentences, prefer the latest complete or active clause
  const clauses = candidate
    .split(/(?:[。！？；;]|(?:\.\s+))/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  if (clauses.length > 0) {
    candidate = clauses[clauses.length - 1];
  }

  return clampText(candidate, maxChars);
}

/**
 * Converts a read-only tool call into a short, human-friendly single-line status.
 */
export function humanizeToolCall(toolName, args = {}) {
  const raw = String(toolName || '').trim();
  // Strip MCP server prefix like "mcp__nlsh__" or "nlsh/" or "nlsh:"
  const normalized = raw.replace(/^.*(?:__|\/|:)/, '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};

  if (normalized === 'nlsh_inspect_system' || normalized === 'inspect_system') {
    const kind = String(a.kind || '').trim();
    const label = INSPECT_LABELS[kind] || `检查 ${kind || '系统状态'}`;
    const detail = a.target || a.filter || '';
    return clampText(detail ? `${label} ${detail}` : label, 38);
  }

  if (normalized === 'nlsh_grep_files' || normalized === 'grep_files' || normalized === 'grep_search' || normalized === 'grep') {
    const pat = a.pattern || a.query || a.Query || '';
    return clampText(pat ? `搜索 ${pat}` : '搜索文件内容', 38);
  }

  if (normalized === 'nlsh_find_files' || normalized === 'find_files' || normalized === 'find_by_name' || normalized === 'glob') {
    const target = a.name_pattern || a.pattern || a.Pattern || a.path || '';
    return clampText(target ? `查找 ${target}` : '查找文件', 38);
  }

  if (normalized === 'nlsh_read_file' || normalized === 'read_file' || normalized === 'view_file' || normalized === 'read') {
    const p = String(a.path || a.Path || a.AbsolutePath || '').trim();
    const name = p ? (path.basename(p) || p) : '';
    return clampText(name ? `读取 ${name}` : '读取文件', 38);
  }

  if (normalized === 'nlsh_list_dir' || normalized === 'list_dir' || normalized === 'ls') {
    const p = String(a.path || a.DirectoryPath || '.').trim();
    return clampText(`查看目录 ${p}`, 38);
  }

  const shortName = normalized.replace(/^nlsh_/, '') || '排查';
  const detail = a.kind || a.pattern || a.name_pattern || a.path || a.target || '';
  return clampText(detail ? `${shortName} ${detail}` : shortName, 38);
}

function parseMaybeJsonArgs(val) {
  if (!val) return {};
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Parses one NDJSON line from `agy --output-format stream-json`.
 * Mutates `state` (thinkingBuf, resultEvent) and returns an optional concise status string.
 */
export function parseAgyStreamLine(line, state) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return '';

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return '';
  }
  if (!obj || typeof obj !== 'object') return '';

  const type = String(obj.type || obj.event || '').toLowerCase();

  // Terminal result payload
  if (
    type === 'result' ||
    (obj.structured_output && typeof obj.structured_output === 'object') ||
    (typeof obj.status === 'string' && ('response' in obj || 'error' in obj))
  ) {
    state.resultEvent = obj;
    return '';
  }

  if (type === 'init' || type === 'session_start') {
    return '已连接，开始分析';
  }

  // Tool call detection across agy stream-json event variants
  const toolObj = obj.tool_call || obj.toolCall || obj.tool_use || obj.step?.tool_call || obj.step?.toolCall || obj.data?.tool_call;
  if (toolObj && typeof toolObj === 'object') {
    const tName = toolObj.name || toolObj.tool || toolObj.tool_name || '';
    const tArgs = parseMaybeJsonArgs(toolObj.args || toolObj.arguments || toolObj.input);
    if (tName) return `排查: ${humanizeToolCall(tName, tArgs)}`;
  }
  if ((type === 'tool_call' || type === 'tool_use') && (obj.name || obj.tool)) {
    const tArgs = parseMaybeJsonArgs(obj.args || obj.arguments || obj.input);
    return `排查: ${humanizeToolCall(obj.name || obj.tool, tArgs)}`;
  }

  // Thinking / reasoning deltas
  const thinkingDelta =
    (typeof obj.thinking === 'string' && obj.thinking) ||
    (typeof obj.thought === 'string' && obj.thought) ||
    (typeof obj.reasoning === 'string' && obj.reasoning) ||
    (typeof obj.delta?.thinking === 'string' && obj.delta.thinking) ||
    (typeof obj.delta?.thought === 'string' && obj.delta.thought) ||
    (typeof obj.step?.thinking === 'string' && obj.step.thinking) ||
    (typeof obj.step?.thought === 'string' && obj.step.thought) ||
    (typeof obj.data?.thinking === 'string' && obj.data.thinking) ||
    ((type.includes('think') || type.includes('reason')) && typeof (obj.text || obj.content || obj.delta) === 'string'
      ? (obj.text || obj.content || obj.delta)
      : '');

  if (thinkingDelta) {
    // Handle both incremental deltas and full-text step snapshots cleanly
    if (state.thinkingBuf && thinkingDelta.startsWith(state.thinkingBuf)) {
      state.thinkingBuf = thinkingDelta;
    } else {
      state.thinkingBuf = (state.thinkingBuf || '') + thinkingDelta;
    }
    if (state.thinkingBuf.length > 4000) {
      state.thinkingBuf = state.thinkingBuf.slice(-4000);
    }
    const snippet = extractThinkingSnippet(state.thinkingBuf);
    return snippet ? `思考: ${snippet}` : '思考中';
  }

  // Final answer streaming phase
  if (
    type.includes('text') ||
    type.includes('message') ||
    typeof obj.delta?.text === 'string' ||
    (type === 'step_update' && typeof obj.response === 'string' && obj.response)
  ) {
    return '生成单行命令中';
  }

  return '';
}

/**
 * Parses one JSONL line from `codex exec --json`.
 * Mutates `state` (thinkingBuf) and returns an optional concise status string.
 */
export function parseCodexStreamLine(line, state) {
  const trimmed = String(line || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return '';

  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return '';
  }
  if (!obj || typeof obj !== 'object') return '';

  const type = String(obj.type || '').toLowerCase();
  if (type === 'thread.started' || type === 'turn.started') {
    return '已连接，开始分析';
  }

  const item = obj.item && typeof obj.item === 'object' ? obj.item : null;
  if (item) {
    const itype = String(item.type || '').toLowerCase();
    if (itype === 'reasoning') {
      const rText =
        (typeof item.text === 'string' && item.text) ||
        (Array.isArray(item.summary) ? item.summary.map((s) => s?.text || s).join('\n') : '');
      if (rText) {
        state.thinkingBuf = rText;
        const snippet = extractThinkingSnippet(rText);
        return snippet ? `思考: ${snippet}` : '思考中';
      }
      return '思考中';
    }
    if (itype === 'mcp_tool_call') {
      const tName = item.tool || item.name || '';
      const tArgs = parseMaybeJsonArgs(item.arguments || item.args);
      if (tName) return `排查: ${humanizeToolCall(tName, tArgs)}`;
    }
    if (itype === 'command_execution') {
      const cmd = clampText(item.command || '', 30);
      return cmd ? `只读检查: ${cmd}` : '只读检查中';
    }
    if (itype === 'agent_message') {
      return '生成单行命令中';
    }
  }

  return '';
}
