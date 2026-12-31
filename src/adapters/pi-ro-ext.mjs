/**
 * Pi coding agent extension exposing nlsh's strictly read-only tools.
 * Loaded dynamically via `pi --print --no-tools -e <this-file>` (SSH)
 * or `pi --print --tools read,grep,find,ls -e <this-file>` (local).
 */
import http from 'node:http';
import { RO_TOOL_DEFINITIONS } from '../ro-tools.mjs';

function callDaemonTool(toolName, args) {
  return new Promise((resolve) => {
    const socketPath = process.env.NLSH_DAEMON_SOCKET || '';
    const token = process.env.NLSH_INTERNAL_TOKEN || '';
    const reqId = process.env.NLSH_REQ_ID || '';
    if (!socketPath) {
      resolve('Error: NLSH_DAEMON_SOCKET not set');
      return;
    }

    const body = JSON.stringify({ req_id: reqId, tool: toolName, args: args || {} });
    const req = http.request(
      {
        socketPath,
        path: '/internal/tool',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-NLSH-Internal-Token': token,
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data || '{}');
            resolve(String(parsed.output ?? parsed.error ?? ''));
          } catch {
            resolve(data || '(empty)');
          }
        });
      }
    );
    req.on('error', (err) => resolve(`Error: ${err.message}`));
    req.write(body);
    req.end();
  });
}

export default function nlshReadOnlyExtension(pi) {
  if (!pi || typeof pi.registerTool !== 'function') return;
  for (const def of RO_TOOL_DEFINITIONS) {
    pi.registerTool({
      name: def.name,
      label: def.name,
      description: def.description,
      parameters: def.inputSchema,
      async execute(_toolCallId, params) {
        const text = await callDaemonTool(def.name, params);
        return {
          content: [{ type: 'text', text }],
          details: {},
        };
      },
    });
  }
}
