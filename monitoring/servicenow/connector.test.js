import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { incidentApi, incidentStore, testIncident } from './incident.js';
import { runMcp, lookupTool, ensureTool } from './mcp.js';
import { serviceNowRoutes } from './routes.js';

const instance = 'dev123456';
const ticket = { sys_id: 'a'.repeat(32), number: 'INC0000345', priority: '5',
  state: '1', correlation_id: testIncident.correlation_id };
const auth = { type: 'basic', username: 'test', password: 'password-for-unit-test' };
const makeConfig = async (t, request) => {
  const directory = await mkdtemp(join(tmpdir(), 'signal-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { instance, auth, directory, request, allowWrite: true };
};
const ok = result => Response.json({ result });
const matches = code => error => error.code === code;

test('standard stdio handshake defaults to a read-only tool with no arbitrary input', async t => {
  const client = new Client({ name: 'signal-tests', version: '1.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['monitoring/servicenow/stdio.js'],
    env: { SERVICENOW_INSTANCE: instance } }));
  assert.deepEqual((await client.listTools()).tools.map(item => item.name), [lookupTool]);
  const invalid = await client.callTool({ name: lookupTool, arguments: { url: 'https://example.org' } });
  assert.equal(invalid.isError, true);
});

test('MCP creates and reads back the one approved template, then reconciles an updated status', async t => {
  let record;
  let posts = 0;
  const config = await makeConfig(t, async (url, opts) => {
    assert.equal(url.origin, 'https://dev123456.service-now.com');
    assert.equal(url.pathname, '/api/now/table/incident');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Basic ' + Buffer.from('test:' + auth.password).toString('base64'));
    if (opts.method === 'GET') {
      assert.equal(url.searchParams.get('sysparm_query'), 'correlation_id=' + testIncident.correlation_id);
      return ok(record ? [record] : []);
    }
    assert.equal(opts.method, 'POST');
    posts++;
    assert.deepEqual(JSON.parse(opts.body), testIncident);
    record = { ...ticket, work_notes: 'private' };
    return ok(record);
  });
  const first = await runMcp(config);
  assert.equal(first.tool, ensureTool);
  assert.equal(first.action, 'created');
  assert.deepEqual(first.ticket, ticket);
  record.state = '2';
  const second = await runMcp(config);
  assert.equal(second.action, 'found');
  assert.equal(second.ticket.state, '2');
  assert.equal(posts, 1);
  assert.deepEqual(await readdir(config.directory), [instance + '.json']);
  const contents = await readFile(join(config.directory, instance + '.json'), 'utf8');
  assert.doesNotMatch(contents, /private|password|Authorization|visit submission/);
});

test('lost create acknowledgement is reconciled by a read without another write', async t => {
  let writes = 0;
  const config = await makeConfig(t, async (_, opts) => {
    if (opts.method === 'POST') { writes++; throw new Error('connection lost'); }
    return ok(writes ? [ticket] : []);
  });
  assert.equal((await runMcp(config)).action, 'found');
  assert.equal(writes, 1);
});

test('an ambiguous outage blocks repeated creation across fresh MCP sessions', async t => {
  let writes = 0;
  const config = await makeConfig(t, async (_, opts) => {
    if (opts.method === 'POST') { writes++; throw new Error('timeout'); }
    return ok([]);
  });
  await assert.rejects(runMcp(config), matches('uncertain'));
  await assert.rejects(runMcp(config), matches('uncertain'));
  assert.equal(writes, 1);
});

test('concurrent submissions never create two incidents', async t => {
  let writes = 0;
  const config = await makeConfig(t, async (_, opts) => {
    if (opts.method === 'POST') { writes++; return ok(ticket); }
    return ok(writes ? [ticket] : []);
  });
  const results = await Promise.allSettled([runMcp(config), runMcp(config)]);
  assert.equal(writes, 1);
  assert(results.some(row => row.value?.action === 'created'));
});

test('authenticated MCP read replaces the portal receipt only for the same incident', async t => {
  let rows = [];
  const config = await makeConfig(t, (_, opts) => {
    assert.equal(opts.method, 'GET');
    return ok(rows);
  });
  const store = incidentStore(instance, config.directory);
  await store.record(ticket, 'explorer');
  await assert.rejects(runMcp(config), matches('conflict'));
  rows = [{ ...ticket, sys_id: 'b'.repeat(32) }];
  await assert.rejects(runMcp(config), matches('conflict'));
  assert.equal((await store.read()).source, 'explorer');
  rows = [{ ...ticket, state: '6' }];
  const synced = await runMcp({ ...config, allowWrite: false });
  assert.equal(synced.ticket.state, '6');
  assert.equal(synced.source, 'mcp');
  assert.equal(synced.tool, lookupTool);
});

test('bad hosts, ACL errors, unrelated records, invalid responses and duplicate matches fail closed', async t => {
  for (const host of ['dev123456.evil.com', 'production', 'dev123456@service-now.com', 'localhost']) {
    assert.throws(() => incidentApi({ instance: host }));
  }
  for (const [code, result] of [
    ['forbidden', new Response('private', { status: 403 })],
    ['unauthorized', new Response('secret', { status: 401 })],
    ['invalid', ok([{ ...ticket, correlation_id: 'other' }])],
    ['invalid', new Response('html')],
    ['conflict', ok([ticket, ticket])],
  ]) {
    let attemptedWrite = false;
    const config = await makeConfig(t, async (_, opts) => {
      attemptedWrite ||= opts.method !== 'GET';
      return result;
    });
    await assert.rejects(runMcp(config), matches(code));
    assert.equal(attemptedWrite, false);
  }
});

test('dashboard rejects cross-origin calls, credential leaks and unapproved writes', async t => {
  const config = await makeConfig(t, () => ok([]));
  const handler = serviceNowRoutes({ SERVICENOW_INSTANCE: instance }, config);
  const host = '127.0.0.1:4173';
  function post(body, headers = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = 'POST';
    req.headers = { host, origin: 'http://' + host, 'content-type': 'application/json', ...headers };
    return handler(req, 4173);
  }
  const input = { action: 'check', username: auth.username, password: auth.password };
  assert.equal((await post(input, { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await post(input, { host: 'other.invalid' })).status, 403);
  assert.equal((await post({ ...input, action: 'ensure' })).status, 403);
  assert.equal((await post({ ...input, query: 'random' })).status, 400);
  const checked = await post(input);
  assert.equal(checked.data.action, 'absent');
  assert(!JSON.stringify(checked).includes(auth.password));
});
