import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './mcp.js';
import { environmentAuth, instanceName } from './incident.js';

const instance = instanceName.safeParse(process.env.SERVICENOW_INSTANCE);
if (!instance.success) {
  console.error('Set SERVICENOW_INSTANCE to the developer name, such as dev123456.');
  process.exit(1);
}
const server = buildServer({
  instance: instance.data, auth: environmentAuth(process.env),
  allowWrite: process.env.SERVICENOW_ALLOW_TEST_WRITE === '1',
});
await server.connect(new StdioServerTransport());
