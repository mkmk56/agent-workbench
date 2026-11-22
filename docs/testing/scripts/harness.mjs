// Phase 6 acceptance harness. Loads engine credentials into memory only.
// Never prints a token: identities are shown as sha256 prefix.
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readEnvFile, engineEnvPath } from '../../src/credentials.js';

const env = readEnvFile(engineEnvPath());
export const envPath = engineEnvPath();
export const secrets = {
  master: env.MCP_BEARER_TOKEN || '',
  human: env.MCP_HUMAN_TOKEN || '',
  muse: env.MCP_MUSE_TOKEN || ''
};
export const fp = (v) => (v ? createHash('sha256').update(v).digest('hex').slice(0, 16) : 'none');

const BASE = process.env.MCP_URL || 'http://127.0.0.1:8080/mcp';

export async function connect(role = 'master', { name = 'phase6-acceptance' } = {}) {
  const token = secrets[role];
  if (!token) throw new Error(`missing ${role} token`);
  const transport = new StreamableHTTPClientTransport(new URL(BASE), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } }
  });
  const client = new Client({ name, version: '0.0.1' });
  await client.connect(transport);
  const call = async (tool, args = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const text = (result?.content || []).map((c) => c.text).filter(Boolean).join('\n');
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { isError: result?.isError === true, text, data: parsed };
  };
  return { client, call, role, close: () => client.close() };
}

export async function withRole(role, fn) {
  const s = await connect(role);
  try { return await fn(s); } finally { await s.close(); }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));