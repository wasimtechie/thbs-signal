import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { incidentApi, ServiceNowError } from './incident.js';

export const lookupTool = 'signal_get_test_incident';
export const ensureTool = 'signal_ensure_test_incident';

function result(data, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError };
}

export function buildServer(config) {
  const server = new McpServer({ name: 'signal-servicenow', version: '1.0.0' });
  const api = incidentApi(config);
  const handler = run => async () => {
    try { return result(await run()); } catch (error) {
      return result(error instanceof ServiceNowError
        ? { code: error.code, message: error.message }
        : { code: 'local', message: 'Could not read or save the local incident receipt.' }, true);
    }
  };
  server.registerTool(lookupTool, {
    title: 'Check Signal test incident',
    description: 'Read the single correlated Field Assist test incident in the configured developer sandbox.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, handler(api.lookup));
  if (config.allowWrite && config.auth) {
    server.registerTool(ensureTool, {
      title: 'Create or reconcile the Signal test incident',
      description: 'Only with explicit approval. Create at most one synthetic, low-impact Field Assist test incident.',
      inputSchema: z.strictObject({ confirm: z.literal(true) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, handler(api.ensure));
  }
  return server;
}

// The UI uses a per-request MCP session. Credentials stay out of tool arguments and transcripts.
export async function runMcp(config) {
  const server = buildServer(config);
  const client = new Client({ name: 'signal', version: '1.0.0' });
  const [local, peer] = InMemoryTransport.createLinkedPair();
  const name = config.allowWrite ? ensureTool : lookupTool;
  try {
    await server.connect(peer);
    await client.connect(local);
    const { tools } = await client.listTools();
    if (!tools.some(tool => tool.name === name)) throw new ServiceNowError('disabled', 'This action is disabled.');
    const response = await client.callTool({ name, arguments: config.allowWrite ? { confirm: true } : {} });
    const data = response.structuredContent;
    if (response.isError) throw new ServiceNowError(data?.code || 'failed', data?.message || 'MCP request failed.');
    return { ...data, tool: name };
  } finally {
    await client.close();
    await server.close();
  }
}
