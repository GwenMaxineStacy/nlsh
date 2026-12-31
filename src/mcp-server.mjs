#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server exposing nlsh's strictly read-only tools.
 * Delegates execution to the local nlshd Unix socket so:
 *  - Every tool call routes to the exact local or SSH ControlMaster context.
 *  - Live read-only progress is streamed back to the waiting terminal prompt.
 *  - No mutating or arbitrary-command tool exists.
 */
import http from 'node:http';
import { RO_TOOL_DEFINITIONS, executeReadOnlyTool } from './ro-tools.mjs';

const SOCKET_PATH = process.env.NLSH_DAEMON_SOCKET || '';
const INTERNAL_TOKEN = process.env.NLSH_INTERNAL_TOKEN || '';
const DEFAULT_REQ_ID = process.env.NLSH_REQ_ID || '';

function callDaemonTool(reqId, name, args) {
  return new Promise((resolve, reject) => {
    if (!SOCKET_PATH) {
      reject(new Error('NLSH_DAEMON_SOCKET not set'));
      return;
    }
    const body = JSON.stringify({
      req_id: reqId || DEFAULT_REQ_ID,
      tool: name,
      args: args || {},
    });
    const req = http.request(
      {
        socketPath: SOCKET_PATH,
        path: '/internal/tool',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-NLSH-Internal-Token': INTERNAL_TOKEN,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data || '{}');
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(String(parsed.output ?? ''));
            } else {
              resolve(`Error: ${parsed.error || `HTTP ${res.statusCode}`}`);
            }
          } catch {
            resolve(data || `Error: HTTP ${res.statusCode}`);
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Tool call timed out'));
    });
    req.write(body);
    req.end();
  });
}

// Fallback standalone mode (for direct unit testing without daemon)
async function invokeTool(name, args) {
  const { req_id, ...toolArgs } = args || {};
  if (SOCKET_PATH) {
    return callDaemonTool(req_id || DEFAULT_REQ_ID, name, toolArgs);
  }
  const fallbackCtx = {
    mode: 'local',
    cwd: process.env.NLSH_TARGET_CWD || process.cwd(),
  };
  return executeReadOnlyTool(fallbackCtx, name, toolArgs);
}

// Add optional req_id property so even long-lived shared MCP servers (e.g. agy server)
// can cleanly disambiguate concurrent terminal tabs.
const MCP_TOOLS = RO_TOOL_DEFINITIONS.map((t) => ({
  ...t,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    ...t.inputSchema,
    properties: {
      ...(t.inputSchema.properties || {}),
      req_id: {
        type: 'string',
        description: 'Optional request ID provided in the prompt for multi-session routing.',
      },
    },
  },
}));

// MCP stdio framing supports both newline-delimited JSON (MCP 2024-11-05 / 2025-03-26)
// and Content-Length LSP-style headers. We detect incoming framing and reply in kind.
let useContentLengthFraming = false;
let recvBuffer = Buffer.alloc(0);

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const payload = `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
    process.stdout.write(payload);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2024-11-05';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'nlsh-readonly',
            version: '1.0.0',
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const text = await invokeTool(toolName, toolArgs);
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: String(text) }],
          isError: String(text).startsWith('Error:'),
        },
      });
      return;
    }

    if (id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (id !== undefined) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    }
  }
}

function drainBuffer() {
  while (recvBuffer.length > 0) {
    // Skip leading whitespace/newlines
    const strPreview = recvBuffer.subarray(0, Math.min(recvBuffer.length, 64)).toString('utf8');
    if (strPreview.startsWith('Content-Length:')) {
      useContentLengthFraming = true;
      const headerEnd = recvBuffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = recvBuffer.subarray(0, headerEnd).toString('utf8');
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        recvBuffer = recvBuffer.subarray(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (recvBuffer.length < bodyStart + length) return;
      const body = recvBuffer.subarray(bodyStart, bodyStart + length).toString('utf8');
      recvBuffer = recvBuffer.subarray(bodyStart + length);
      try {
        handleRequest(JSON.parse(body));
      } catch {
        // ignore malformed json
      }
    } else {
      const nl = recvBuffer.indexOf('\n');
      if (nl === -1) return;
      const line = recvBuffer.subarray(0, nl).toString('utf8').trim();
      recvBuffer = recvBuffer.subarray(nl + 1);
      if (!line) continue;
      try {
        handleRequest(JSON.parse(line));
      } catch {
        // ignore malformed json
      }
    }
  }
}

process.stdin.on('data', (chunk) => {
  recvBuffer = Buffer.concat([recvBuffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  process.exit(0);
});
