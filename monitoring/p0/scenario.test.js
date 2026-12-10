import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4173';

async function request(path, { token, body, status = 200, originHeader = origin } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers.Origin = originHeader;
  }
  const response = await fetch(new URL(path, origin), {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, status, `${path}: HTTP ${response.status}`);
  return await response.json();
}

const api = (path, options) => request(`/api/p0/${path}`, options);
const workspace = (id) => api(`workspace${id ? `?scenario=${id}` : ''}`);

async function role(name) {
  const result = await api('session', { body: {
    role: name, password: process.env[`PULSE_${name.toUpperCase()}_PASSWORD`],
  } });
  assert.equal(result.role, name);
  return result.token;
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(700);
  }
  throw new Error(message);
}

test('P0 incident, SigNoz correlation, approval and postcheck recovery', { timeout: 120_000 }, async (t) => {
  const operator = await role('operator');
  const approver = await role('approver');

  async function start() {
    const body = { request_id: randomUUID() };
    assert.equal((await api('scenarios', { token: operator, body, status: 201 })).id, body.request_id);
    assert.equal((await api('scenarios', { token: operator, body, status: 201 })).id, body.request_id);
    return body.request_id;
  }

  await t.test('protected operations reject an unauthenticated mutation and a foreign origin', async () => {
    await api('scenarios', { body: { request_id: randomUUID() }, status: 401 });
    await api('scenarios', { token: operator, body: { request_id: randomUUID() }, status: 403,
      originHeader: 'http://example.invalid' });
    await api('scenarios', { token: 'operator.999999999999.' + '0'.repeat(64), body: { request_id: randomUUID() }, status: 401 });
  });

  const run = await start();
  const before = await workspace(run);
  const initial = before.scenario;
  const deviceIds = before.resources.filter((item) => item.kind !== 'application').map((item) => item.id);
  const downstream = initial.alarms.find((alarm) => alarm.parent_id);
  assert.equal(deviceIds.length, 20);
  assert.equal(new Set(deviceIds).size, 20);
  assert.equal(downstream.occurrence_count, 100);
  assert.equal(initial.alarms.length, 3);
  assert.notEqual(initial.unrelated.id, initial.incident.id);
  assert.deepEqual(initial.incident.candidate.path, ['bt-pilot-checkout', 'north-aggregation-01', 'north-fiber-01']);
  assert.equal(initial.agent_run.trace_id, initial.trace_id);
  assert.equal(initial.agent_run.agent_id, before.agents[0].agent_id);

  await t.test('Signal reads the linked fixture trace and log from live SigNoz', async () => {
    await waitFor(async () => (await workspace(run)).scenario.delivered_at, 'The OTLP outbox did not deliver.');
    const query = `/api/trace?scope=p0&range=1h&id=${initial.trace_id}`;
    const detail = await waitFor(async () => {
      const response = await fetch(new URL(query, origin), { signal: AbortSignal.timeout(10_000) });
      assert.ok([200, 404].includes(response.status), `SigNoz trace returned HTTP ${response.status}`);
      const data = await response.json();
      return data.spans?.length === 3 && data.logs.length && data;
    }, 'SigNoz did not return the three correlated spans and log.');
    assert.equal(detail.trace.id, initial.trace_id);
    assert.match(detail.logs[0].message, /north transport fault/);
    const spans = Object.fromEntries(detail.spans.map((span) => [span.service, span]));
    assert.equal(spans['bt-pilot-checkout'].parentSpanId, spans['bt-p0-edge'].spanId);
    assert.equal(spans['bt-p0-database'].parentSpanId, spans['bt-pilot-checkout'].spanId);
    assert.match(spans['bt-p0-edge'].spanId, /^[a-f0-9]{16}$/i);
  });

  async function recover(id, forcePostcheckFailure) {
    const job = await api('remediations', { token: operator, status: 201, body: {
      scenario_id: id, force_postcheck_failure: forcePostcheckFailure,
    } });
    const route = `remediations/${job.id}`;
    const body = { payload_hash: job.payload_hash };
    await api(`${route}/execute`, { token: operator, body, status: 409 });
    await api(`${route}/approve`, { token: operator, body, status: 403 });
    await api(`${route}/approve`, { token: approver, body: { payload_hash: 'f'.repeat(64) }, status: 409 });
    await api(`${route}/approve`, { token: approver, body });
    await api(`${route}/execute`, { token: approver, body, status: 403 });
    await api(`${route}/execute`, { token: operator, body, status: 202 });
    await api(`${route}/execute`, { token: operator, body, status: 202 });
    return waitFor(async () => {
      const { scenario } = await workspace(id);
      return ['succeeded', 'rolled back'].includes(scenario.job.status) && scenario;
    }, 'The durable worker did not finish the scenario.');
  }

  await t.test('approved recovery clears matching faults once', async () => {
    const result = await recover(run, false);
    assert.equal(result.job.status, 'succeeded');
    assert.equal(result.incident.status, 'recovered');
    assert.equal(result.unrelated.status, 'investigating');
    assert.equal(result.alarms.find((alarm) => alarm.incident_id === result.unrelated.id).status, 'open');
    assert.ok(result.alarms.filter((alarm) => alarm.incident_id === result.incident.id)
      .every((alarm) => alarm.status === 'cleared'));
    assert.equal(result.audit.filter((event) => event.action === 'Sandbox recovery executing').length, 1);
  });

  await t.test('failed postcheck rolls back matching clears while inventory IDs stay stable', async () => {
    const retry = await start();
    const after = await workspace(retry);
    assert.deepEqual(after.resources.filter((item) => item.kind !== 'application').map((item) => item.id), deviceIds);
    const result = await recover(retry, true);
    assert.equal(result.job.status, 'rolled back');
    assert.equal(result.incident.status, 'investigating');
    assert.ok(result.alarms.every((alarm) => alarm.status === 'open'));
    assert.equal(result.audit.filter((event) => event.action === 'Sandbox recovery executing').length, 1);
  });
});
