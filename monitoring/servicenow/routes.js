import { z } from 'zod';
import { environmentAuth, incidentStore, instanceName, ServiceNowError, testIncident } from './incident.js';
import { runMcp } from './mcp.js';

const input = z.strictObject({
  action: z.enum(['check', 'ensure']),
  username: z.string().max(120).optional(),
  password: z.string().max(1024).optional(),
});
const problem = (status, detail) => ({ status, data: { detail } });

export function serviceNowRoutes(env, { request: transport, directory } = {}) {
  const configured = instanceName.safeParse(env.SERVICENOW_INSTANCE);
  const allowWrite = env.SERVICENOW_ALLOW_TEST_WRITE === '1';
  const savedAuth = environmentAuth(env);
  let running = false;
  return async function handle(req, port) {
    if (!['127.0.0.1:' + port, 'localhost:' + port].includes(req.headers.host) ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
      return problem(403, 'Use the local Signal dashboard.');
    }
    if (!configured.success) return problem(503, 'Configure a developer instance in .env.servicenow.local.');
    const instance = configured.data;
    const base = { instance, allowWrite, savedAuth: Boolean(savedAuth), test: testIncident };
    try {
      if (req.method === 'GET') {
        const last = await incidentStore(instance, directory).read();
        return { status: 200, data: { ...base, ...last } };
      }
      if (req.method !== 'POST') return problem(405, 'Method unavailable.');
      if (req.headers.origin !== 'http://' + req.headers.host || req.headers['content-type'] !== 'application/json') {
        return problem(403, 'Start this test in Signal.');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 4096) return problem(413, 'Request too large.');
        chunks.push(chunk);
      }
      let parsed;
      try { parsed = input.safeParse(JSON.parse(Buffer.concat(chunks).toString())); } catch {}
      if (!parsed?.success) return problem(400, 'Invalid test request.');
      const { action, username, password } = parsed.data;
      const create = action === 'ensure';
      if (create && !allowWrite) return problem(403, 'The sandbox is read-only.');
      if (!savedAuth && (!username || !password)) return problem(400, 'Enter the developer instance username and password.');
      if (running) return problem(409, 'A test is already running.');
      running = true;
      try {
        const result = await runMcp({ instance, auth: savedAuth ?? { type: 'basic', username, password },
          allowWrite: create, request: transport, directory });
        return { status: 200, data: { ...base, ...result, checked: new Date().toISOString() } };
      } finally {
        running = false;
      }
    } catch (error) {
      if (error instanceof ServiceNowError) {
        const status = { unauthorized: 401, forbidden: 403, credentials: 400, conflict: 409, uncertain: 409 };
        return problem(status[error.code] ?? 502, error.message);
      }
      return problem(500, 'The local ServiceNow connection is unavailable.');
    }
  };
}
