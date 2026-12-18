import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4173';
const localApi = 'http://127.0.0.1:4180';
const compose = (...args) => promisify(execFile)('docker', [
  'compose', '--env-file', '.env.network-pulse', '-f', 'monitoring/p0/compose.yaml', ...args,
], { timeout: 60_000 });
const sql = (statement) => compose('exec', '-T', 'database', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'pulse', '-d', 'pulse', '-c', statement);
const oid = (state) => '1.3.6.1.6.3.1.1.5.' + (state === 'down' ? '3' : '4');

async function request(base, path, { token, body, status = 200, headers = {} } = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, ...(token && { Authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'Content-Type': 'application/json', Origin: origin }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, status, `${path} returned HTTP ${response.status}`);
  return response.json();
}

const api = (path, options) => request(origin, '/api/p0/' + path, options);
const workspace = async (id) => (await api('workspace?scenario=' + id)).scenario;

async function session(role) {
  return (await api('session', { body: { role, password: process.env[`PULSE_${role.toUpperCase()}_PASSWORD`] } })).token;
}

async function until(get, message) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = await get();
    if (result) return result;
    await delay(650);
  }
  assert.fail(message);
}

function trap(device, state, at = new Date().toISOString()) {
  return { id: randomUUID(), device, at, source: 'trap', trap_oid: oid(state),
    interface_state: state, message: `Acceptance fixture link ${state}`, severity: 13 };
}

const inject = (items, options = {}) => request(localApi, '/api/v1/internal/network/observations', {
  token: process.env.PULSE_COLLECTOR_KEY, body: { items }, ...options,
});

test('live network, model triage, alerts, and recovery acceptance', { timeout: 300_000 }, async (t) => {
  assert.ok(!process.env.PULSE_ALERT_WEBHOOK_URL || process.env.PULSE_ALERT_WEBHOOK_URL === 'http://alert-receiver:8000/webhook',
    'Run live acceptance with the local sandbox webhook.');
  const operator = await session('operator');
  const approver = await session('approver');
  let north;

  await t.test('independent incidents start from real simulator trap receipts', async () => {
    const devices = await until(async () => {
      const { devices } = await api('network');
      const names = ['north-aggregation-01', 'west-firewall-01'];
      return names.every((name) => devices.some((device) => device.name === name && device.scenario_id)) && devices;
    }, 'The running simulator did not produce both incidents.');
    const id = (name) => devices.find((device) => device.name === name).scenario_id;
    north = await workspace(id('north-aggregation-01'));
    const west = await workspace(id('west-firewall-01'));
    assert.equal(north.source, 'collector');
    assert.equal(north.source_event.device, 'north-aggregation-01');
    assert.notEqual(west.id, north.id);
    assert.deepEqual(west.incident.candidate.path, []);
    assert.equal(west.has_probe, false);
    const { devices: latest } = await api('network');
    assert.equal(latest.find((device) => device.name === 'north-aggregation-01').scenario_id, north.id);
  });

  const device = 'north-fiber-01';
  const down = trap(device, 'down');
  let scenarioId;
  await t.test('a signed checkout alert retries and reaches an independent receiver once', async () => {
    try {
      await compose('stop', '-t', '2', 'alert-receiver');
      assert.deepEqual(await inject([down, down]), { accepted: 1, duplicates: 1 });
      const active = (await api('network')).devices.find((item) => item.name === device);
      scenarioId = active.scenario_id;
      assert.ok(scenarioId);
      await until(async () => (await workspace(scenarioId)).alert_deliveries.find((alert) => alert.status === 'retrying'),
        'The dispatcher did not record a retry during the receiver outage.');
    } finally {
      await compose('start', 'alert-receiver');
    }
    const delivery = await until(async () => (await workspace(scenarioId)).alert_deliveries.find((alert) => alert.status === 'delivered'),
      'The checkout alert did not reach the receiver after it restarted.');
    assert.equal(delivery.event_type, 'checkout.degraded');
    assert.equal(delivery.destination, 'Sandbox webhook');
    assert.equal(delivery.last_http_status, 200);
    assert.ok(delivery.attempts >= 2);
    const replay = await compose('exec', '-T', 'alert-worker', 'python', '-c', [
      'from alert_delivery import connect, send_alert, SANDBOX_URL, TENANT',
      'import sys',
      'from urllib.request import Request, urlopen',
      'from urllib.error import HTTPError',
      'import time',
      'with connect() as db:',
      '    event = db.execute("SELECT * FROM alert_deliveries WHERE tenant_id=%s AND id=%s", (TENANT, sys.argv[1])).fetchone()',
      '    print(send_alert(SANDBOX_URL, event))',
      '    print(send_alert(SANDBOX_URL, event))',
      'try:',
      '    urlopen(Request(SANDBOX_URL, data=b"{}", headers={"X-Signal-Timestamp":str(int(time.time()))}), timeout=5)',
      'except HTTPError as error:',
      '    print(error.code)',
    ].join('\n'), delivery.id);
    assert.deepEqual(replay.stdout.trim().split('\n'), ['200', '200', '401']);
    const receipt = await compose('exec', '-T', 'alert-receiver', 'python', '-c', [
      'import sqlite3, sys',
      'with sqlite3.connect("/var/lib/pulse-alerts/receipts.sqlite") as db:',
      '    print(db.execute("SELECT count(*) FROM receipts WHERE event_id=?", (sys.argv[1],)).fetchone()[0])',
    ].join('\n'), delivery.id);
    assert.equal(receipt.stdout.trim(), '1');
  });

  await t.test('live HTTP trace includes model usage and parent-linked delegated tool activity', async () => {
    const before = await workspace(scenarioId);
    assert.equal(before.source_event.opened_event_id, down.id);
    assert.deepEqual(before.incident.candidate.path, ['bt-pilot-checkout', 'north-aggregation-01', device]);
    await inject([trap(device, 'up', new Date(Date.parse(down.at) - 1000).toISOString())]);
    assert.equal((await workspace(scenarioId)).alarms[0].status, 'open');
    await api(`incidents/${scenarioId}/acknowledge`, { token: operator, body: {} });
    await api(`incidents/${scenarioId}/resolve`, { token: operator, body: {}, status: 409 });
    const ready = await until(async () => {
      const result = await workspace(scenarioId);
      return result.delivered_at && result.agent_job?.delivered_at && result;
    }, 'The checkout and model outboxes did not deliver.');
    assert.equal(ready.http_status, 503);
    assert.ok(ready.latency_ms >= 350);
    assert.ok(ready.incident.acknowledged_at);
    assert.equal(ready.agent_job.status, 'succeeded');
    const [parent, delegate] = ready.agent_runs;
    assert.equal(parent.execution, 'model');
    assert.equal(delegate.parent_run_id, parent.id);
    assert.equal(delegate.session_id, parent.session_id);
    assert.equal(delegate.trace_id, parent.trace_id);
    assert.equal(delegate.activity.filter((entry) => entry.kind === 'Tool').length, 1);
    const calls = ready.agent_runs.flatMap((run) => run.model_calls);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.status === 'succeeded' && call.input_tokens > 0 && call.output_tokens > 0));
    assert.ok(calls.every((call) => call.price_version === 'local-v1' && call.estimated_cost_usd != null
      && Number(call.estimated_cost_usd) === 0));
    const evidence = await until(async () => {
      const response = await fetch(origin + '/api/trace?scope=p0&range=1h&id=' + ready.trace_id,
        { signal: AbortSignal.timeout(12_000) });
      if (response.status === 502) return false;
      assert.ok([200, 404].includes(response.status));
      const detail = await response.json();
      const requiredOperations = ['POST /checkout edge', 'POST /checkout', 'SELECT checkout order',
        'Circuit triage assistant', 'Network evidence reviewer', 'inspect-checkout-evidence', 'knowledge.lookup'];
      const spans = detail.spans ?? [];
      return requiredOperations.every((name) => spans.some((span) => span.operation === name))
        && calls.every((call) => spans.some((span) => span.spanId === call.span_id)) && detail.logs.length && detail;
    }, 'Live SigNoz did not return the linked checkout and triage spans.');
    const find = (name) => evidence.spans.find((span) => span.operation === name);
    assert.equal(find('POST /checkout').parentSpanId, find('POST /checkout edge').spanId);
    assert.equal(find('SELECT checkout order').parentSpanId, find('POST /checkout').spanId);
    assert.equal(find('Network evidence reviewer').parentSpanId, find('Circuit triage assistant').spanId);
    assert.equal(find('inspect-checkout-evidence').parentSpanId, find('Network evidence reviewer').spanId);
    assert.equal(find('knowledge.lookup').parentSpanId, find('Network evidence reviewer').spanId);
    for (const call of calls) {
      const run = ready.agent_runs.find((entry) => entry.id === call.run_id);
      assert.equal(evidence.spans.find((entry) => entry.spanId === call.span_id).parentSpanId, run.span_id);
    }
    assert.match(evidence.logs[0].message, /Checkout returned HTTP 503/);

    const app = await api('applications');
    assert.ok(app.samples.requests > 0);
    assert.ok(app.samples.peak_saturation > 0);
    assert.equal(app.deployments.find((deployment) => deployment.environment === 'Pilot').status, 'Planned');
    assert.ok(app.breach.latency_ms > app.latency_limit_ms);
  });

  await t.test('expiry, durable worker restart, rollback, and separate link clear', async () => {
    const checkoutStatus = async (trace) => {
      const { stdout } = await compose('exec', '-T', 'worker', 'python', '-c',
        'import os, sys; from checkout_telemetry import post_checkout, span_id; ' +
        'print(post_checkout("checkout-edge", "/checkout/" + sys.argv[1], sys.argv[2], span_id(), ' +
        'os.environ["PULSE_WORKLOAD_KEY"])[0])', scenarioId, trace);
      return Number(stdout.trim());
    };
    const makeJob = (failure) => api('remediations', { token: operator, status: 201,
      body: { scenario_id: scenarioId, force_postcheck_failure: failure } });
    const change = (job, action, token, status) => api(`remediations/${job.id}/${action}`, {
      token, status, body: { payload_hash: job.payload_hash },
    });
    const expired = await makeJob(false);
    await sql(`UPDATE remediations SET expires_at=now()-interval '1 second' WHERE id='${expired.id}'`);
    await change(expired, 'approve', approver, 409);
    assert.equal((await workspace(scenarioId)).job.status, 'expired');

    try {
      await compose('stop', '-t', '2', 'worker');
      const rollback = await makeJob(true);
      await change(rollback, 'approve', approver, 200);
      await change(rollback, 'execute', operator, 202);
      assert.equal((await workspace(scenarioId)).job.status, 'queued');
    } finally {
      await compose('start', 'worker');
    }
    const adverse = await until(async () => {
      const current = await workspace(scenarioId);
      return current.job.status === 'rolled back' && current;
    }, 'The worker did not recover the queued job after restart.');
    assert.equal(adverse.alarms[0].status, 'open');
    assert.equal(await checkoutStatus(adverse.trace_id), 503);
    assert.equal(adverse.audit.filter((event) => event.action === 'Sandbox recovery executing').length, 1);
    const succeeded = await makeJob(false);
    assert.equal(succeeded.payload.target, 'bt-pilot-checkout');
    await change(succeeded, 'approve', approver, 200);
    await change(succeeded, 'execute', operator, 202);
    const result = await until(async () => {
      const current = await workspace(scenarioId);
      return current.job.status === 'succeeded' && current;
    }, 'The fallback did not recover after a separate approval.');
    assert.equal(result.alarms[0].status, 'open');
    assert.equal(await checkoutStatus(result.trace_id), 200);
    await inject([trap(device, 'up')]);
    await api(`incidents/${scenarioId}/resolve`, { token: operator, body: {} });
    assert.equal((await workspace(scenarioId)).incident.status, 'resolved');
    assert.equal((await workspace(north.id)).source, 'collector');
    await until(async () => (await workspace(scenarioId)).alert_deliveries.find(
      (alert) => alert.event_type === 'checkout.recovered' && alert.status === 'delivered'),
    'The approved checkout recovery did not deliver its own alert.');
  });

  await t.test('operator rerun is idempotent and keeps the same checkout trace', async () => {
    const previous = await workspace(scenarioId);
    const body = { request_id: randomUUID() };
    const path = `incidents/${scenarioId}/triage`;
    await api(path, { body, status: 401 });
    const first = await api(path, { token: operator, body, status: 202 });
    const replay = await api(path, { token: operator, body, status: 202 });
    assert.equal(first.id, replay.id);
    const rerun = await until(async () => {
      const current = await workspace(scenarioId);
      return current.agent_job?.id === first.id && current.agent_job?.delivered_at && current;
    }, 'The model rerun did not finish.');
    assert.equal(rerun.agent_job.status, 'succeeded');
    assert.equal(rerun.trace_id, previous.trace_id);
    assert.notEqual(rerun.agent_run.id, previous.agent_run.id);
  });

  await t.test('maintenance retains observations and prevents a new incident', async () => {
    const name = 'lab-router-17';
    const device = (await api('network')).devices.find((item) => item.name === name);
    const body = { device_id: device.id, request_id: randomUUID(), minutes: 1, reason: 'Local acceptance' };
    if (!device.maintenance_until) {
      await api('maintenance', { token: operator, body, status: 201 });
      await api('maintenance', { token: operator, body, status: 201 });
    }
    await inject([trap(name, 'down')]);
    const current = (await api('network')).devices.find((item) => item.name === name);
    assert.equal(current.alarm_state, 'open');
    assert.ok(current.maintenance_until);
    assert.equal(current.scenario_id, null);
    await inject([trap(name, 'up')]);
  });

  await t.test('version approval and trusted unknown telemetry are audited', async () => {
    const version = '9999.' + randomInt(1000, 10_000);
    await api('agents/versions', { token: operator, body: { version, description: 'Local acceptance' }, status: 201 });
    const transition = (operation, expected_status, token, status) => api(`agents/versions/${version}/transition`, {
      token, status, body: { operation, expected_status, reason: 'Local acceptance' },
    });
    await transition('submit', 'draft', operator, 200);
    await transition('activate', 'pending approval', operator, 403);
    await transition('retire', 'pending approval', approver, 200);
    const unknown = { event_id: randomUUID(), agent_id: randomUUID(), version: '1.0' };
    const path = '/api/v1/internal/agents/observe';
    await request(localApi, path, { body: unknown, status: 401 });
    const token = process.env.PULSE_WORKLOAD_KEY;
    assert.deepEqual(await request(localApi, path, { token, body: unknown }), { flagged: true, state: 'unknown' });
    await request(localApi, path, { token, body: unknown });
    const current = await api('workspace');
    assert.equal(current.agent_audit.filter((event) => event.agent_id === unknown.agent_id).length, 1);
  });

  await t.test('scheduled probes record an outage and resume after checkout returns', async () => {
    const started = Date.now();
    let outage;
    try {
      await compose('stop', '-t', '2', 'checkout-edge');
      outage = await until(async () => {
        const { breach } = await api('applications');
        return breach?.http_status === 0 && Date.parse(breach.at) >= started && breach;
      }, 'The scheduled checkout probe did not report unavailability.');
      assert.equal(outage.trace_id, null);
    } finally {
      await compose('start', 'checkout-edge');
    }
    const resumed = await until(async () => {
      const app = await api('applications');
      if (!app.samples.probe_fresh || Date.parse(app.samples.last_scheduled_at) <= Date.parse(outage.at)) return false;
      const { stdout } = await sql('SELECT http_status FROM checkout_health_samples ORDER BY observed_at DESC LIMIT 1');
      return stdout.trim() === '200' && app;
    }, 'The checkout scheduler did not resume.');
    assert.ok(resumed.samples.good > 0);
  });

  await t.test('a forged tenant header cannot read or resolve another tenant’s scenario', async () => {
    const tenant = randomUUID();
    const other = randomUUID();
    await sql(`INSERT INTO tenants VALUES ('${tenant}','acceptance'); INSERT INTO scenarios (tenant_id,id,trace_id)
               VALUES ('${tenant}','${other}','acceptance')`);
    try {
      await api(`workspace?scenario=${other}`, { token: operator, status: 404, headers: { 'X-Tenant-Id': tenant } });
      await api(`incidents/${other}/resolve`, { token: operator, status: 404, headers: { 'X-Tenant-Id': tenant }, body: {} });
    } finally {
      await sql(`DELETE FROM scenarios WHERE tenant_id='${tenant}' AND id='${other}';
                 DELETE FROM tenants WHERE id='${tenant}'`);
    }
  });
});
