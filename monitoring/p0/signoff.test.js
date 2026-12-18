import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const origin = 'http://127.0.0.1:4173';
const internal = 'http://127.0.0.1:4180';
const compose = (...args) => promisify(execFile)('docker', [
  'compose', '--env-file', '.env.network-pulse', '-f', 'monitoring/p0/compose.yaml', ...args,
], { timeout: 60_000 });
const uuid = () => randomUUID();
const hex = () => uuid().replaceAll('-', '');
const sql = (statement) => compose('exec', '-T', 'database', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'pulse', '-d', 'pulse', '-c', statement).then(({ stdout }) => stdout.trim());

async function http(base, path, { token, body, status = 200 } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin });
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers,
    signal: AbortSignal.timeout(15_000), body: body && JSON.stringify(body) });
  assert.equal(response.status, status, `${path} returned HTTP ${response.status}`);
  return response.json();
}

const api = (path, options) => http(origin, '/api/p0/' + path, options);
const workspace = async (id) => (await api('workspace?scenario=' + id)).scenario;
const send = (items, status = 200) => http(internal, '/api/v1/internal/network/observations',
  { token: process.env.PULSE_COLLECTOR_KEY, body: { items }, status });

async function until(check, message, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(550);
  }
  assert.fail(message);
}

const iso = (time = Date.now() - 1200) => new Date(time).toISOString();
const trap = (device, state, at = iso()) => ({
  id: uuid(), source: 'trap', device, at, severity: 13, message: 'Sandbox fixture',
  interface_state: state, trap_oid: '1.3.6.1.6.3.1.1.5.' + (state === 'down' ? '3' : '4'),
});
const deviceIncident = async (device) => (await api('network')).devices.find((row) => row.name === device).scenario_id;

test('P0 sign-off beyond the standard integration suites', { timeout: 300_000 }, async (t) => {
  assert.ok(!process.env.PULSE_ALERT_WEBHOOK_URL ||
    process.env.PULSE_ALERT_WEBHOOK_URL === 'http://alert-receiver:8000/webhook', 'Use the sandbox webhook for sign-off.');
  const [operator, approver] = await Promise.all(['operator', 'approver'].map(async (role) =>
    (await api('session', { body: { role, password: process.env[`PULSE_${role.toUpperCase()}_PASSWORD`] } })).token));
  const localDevice = 'north-fiber-01';
  let networkScenario;

  await t.test('configurable objective, expiring trace evidence and separate application failure', async () => {
    const previous = (await api('applications')).objective;
    const { window_minutes, latency_limit_ms, target_percent, inference_ttl_minutes, evidence_window_minutes } = previous;
    const runtime = { window_minutes: 10, latency_limit_ms: 125, target_percent: 98.5, inference_ttl_minutes: 12,
      evidence_window_minutes: 8 };
    await api('applications/objective', { body: runtime, status: 401 });
    await api('applications/objective', { token: approver, body: runtime, status: 403 });
    try {
      await api('applications/objective', { token: operator, body: runtime });
      await send([trap(localDevice, 'down')]);
      networkScenario = await deviceIncident(localDevice);
      assert.ok(networkScenario);
      const independent = (await api('scenarios', { token: operator, status: 201,
        body: { request_id: uuid(), kind: 'independent application' } })).id;
      const unrelated = await until(async () => {
        const row = await workspace(independent);
        return row.delivered_at && row;
      }, 'Independent catalogue evidence did not reach the outbox.');
      const network = await until(async () => {
        const row = await workspace(networkScenario);
        return row.delivered_at && row;
      }, 'Network-linked checkout evidence did not reach the outbox.');
      assert.equal(unrelated.source, 'application');
      assert.equal(unrelated.http_status, 503);
      assert.notEqual(unrelated.incident.id, network.incident.id);
      assert.deepEqual(unrelated.incident.candidate.path, []);
      assert.ok(network.incident.candidate.path.includes(localDevice));
      assert.equal(network.incident.candidate.evidence_window_minutes, 8);
      assert.ok(network.latency_ms > 125);
      const app = await api('applications');
      assert.equal(app.target_percent, runtime.target_percent);
      assert.equal(app.window_minutes, runtime.window_minutes);
      assert.equal(app.latency_limit_ms, runtime.latency_limit_ms);
      assert.ok(app.visibility_gaps.some((item) => item.dependency === 'Order policy sandbox' && item.missing));
      const dependency = app.trace_dependencies.find((edge) => edge.source === 'bt-pilot-checkout' && edge.target === 'bt-p0-database');
      assert.equal(dependency.status, 'inferred');
      assert.ok(Math.abs(Date.parse(dependency.expires_at) - Date.parse(dependency.observed_at) - 720_000) < 5);
      await sql(`INSERT INTO observed_dependencies
        SELECT tenant_id,'p0-expiry-evidence-fixture','p0-expired-edge-fixture',trace_id,
          now()-interval '2 minutes',now()-interval '1 minute'
        FROM observed_dependencies WHERE source='bt-pilot-checkout' AND target='bt-p0-database'
        ON CONFLICT DO NOTHING`);
      assert.ok((await api('applications')).trace_dependencies.some(
        (edge) => edge.source === 'p0-expiry-evidence-fixture' && edge.status === 'expired'));
      const detail = await until(async () => {
        const response = await fetch(origin + '/api/trace?scope=p0&range=1h&id=' + unrelated.trace_id,
          { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) return;
        const snapshot = await response.json();
        return snapshot.logs.some((entry) => entry.service === 'bt-p0-catalogue') && snapshot;
      }, 'The independent catalogue trace and logs did not reach SigNoz.');
      assert.deepEqual(detail.spans.map((span) => span.service), ['bt-p0-catalogue']);
      assert.equal(network.incident.status, 'new');
      assert.equal((await api(`incidents/${networkScenario}/acknowledge`, { token: operator, body: {} })).status, 'acknowledged');
      assert.equal((await api(`incidents/${networkScenario}/investigate`, { token: operator, body: {} })).status, 'investigating');
    } finally {
      await api('applications/objective', { token: operator,
        body: { window_minutes, latency_limit_ms, target_percent, inference_ttl_minutes, evidence_window_minutes } });
    }
  });

  await t.test('authorized agent registration, normalized telemetry, loop deduplication and suspension', async () => {
    const registration = { name: `Sign-off telemetry agent ${uuid().slice(0, 8)}`, owner: 'Sandbox sign-off',
      runtime: 'OTLP test emitter', deployment: 'Local isolated fixture', model_provider: 'Local test',
      model_name: 'Usage fixture', risk: 'low', version: '1.0', description: 'Observe only', loop_limit: 3 };
    await api('agents', { token: operator, body: { ...registration, owner: '' }, status: 422 });
    const agent = await api('agents', { token: operator, body: registration, status: 201 });
    assert.equal(agent.status, 'draft');
    assert.deepEqual(agent.tool_scopes, []);
    const transition = (operation, expected_status, token, status = 200) => api(`agents/${agent.agent_id}/versions/1.0/transition`,
      { token, status, body: { operation, expected_status, reason: 'P0 sign-off fixture' } });
    await transition('activate', 'draft', approver, 409);
    await transition('submit', 'draft', operator);
    await transition('activate', 'pending approval', operator, 403);
    await transition('activate', 'pending approval', approver);
    const syntheticSecret = 'P0_REDACTION_FIXTURE_' + hex();
    const key = (name, value) => ({ key: name, value: { stringValue: value } });
    const traceId = hex();
    const run = uuid();
    const otlp = (id, spans) => ({ resourceSpans: [{
      resource: { attributes: [key('agent.id', id), key('agent.version', '1.0'), key('test.secret', syntheticSecret)] },
      scopeSpans: [{ spans }],
    }] });
    const newSpan = () => ({ traceId, spanId: hex().slice(0, 16), name: syntheticSecret,
      attributes: [key('agent.action', 'tool.inspect'), key('agent.run.id', run), key('gen_ai.prompt', syntheticSecret)] });
    const ingest = (body) => http(internal, '/api/v1/internal/agents/v1/traces',
      { token: process.env.PULSE_WORKLOAD_KEY, body });
    const batch = otlp(agent.agent_id, Array.from({ length: 5 }, newSpan));
    assert.deepEqual(await ingest(batch), { accepted: 5, duplicates: 0, flagged: 0, loop_alerts: 1 });
    assert.deepEqual(await ingest(batch), { accepted: 0, duplicates: 5, flagged: 0, loop_alerts: 0 });
    assert.equal((await ingest(otlp(uuid(), [newSpan()]))).flagged, 1);
    await transition('suspend', 'active', approver);
    assert.equal((await ingest(otlp(agent.agent_id, [newSpan()]))).flagged, 1);
    await transition('retire', 'suspended', approver);
    const current = await api('workspace');
    assert.equal(current.agent_alerts.filter((event) => event.run_id === run).length, 1);
    assert.ok(current.agent_audit.some((event) => event.action === 'Unknown agent telemetry'));
    assert.ok(current.agent_audit.some((event) => event.agent_id === agent.agent_id && event.action === 'Inactive agent telemetry'));
    assert.equal(await sql(`SELECT count(*) FROM agent_observations WHERE trace_id='${traceId}'`), '7');
    assert.equal(await sql(`SELECT count(*) FROM network_telemetry_outbox WHERE payloads::text LIKE '%${syntheticSecret}%'`), '0');
    assert.ok(!JSON.stringify(current).includes(syntheticSecret));
    const history = await api('agent-monitor');
    const observations = history.observations.filter((event) => event.trace_id === traceId);
    assert.equal(observations.length, 7);
    assert.equal(observations.filter((event) => event.identity_state === 'active').length, 5);
    assert.ok(observations.every((event) => event.run_id === run && event.action === 'tool.inspect'));
    assert.ok(!JSON.stringify(history).includes(syntheticSecret));
  });

  await t.test('operator dataset uploads ground the local reviewer and appear in run history', async () => {
    assert.ok(networkScenario);
    const original = await until(async () => {
      const row = await workspace(networkScenario);
      return row.agent_job?.completed_at && row.agent_job.id;
    }, 'The original model run did not complete.');
    const csv = {
      name: 'Sign-off CSV', filename: 'reference.csv',
      content: 'title,content\r\n"État, lien","Use the status probe.\r\nReview link events."',
    };
    const title = 'Checkout 503 latency SNMP dependency';
    const marker = 'P0_REFERENCE_' + hex();
    const jsonl = {
      name: 'Sign-off JSONL', filename: 'reference.jsonl',
      content: [
        { title, content: 'Review checkout HTTP 503, latency, dependency and SNMP evidence. ' + marker },
        { title: 'Other topic', content: 'État '.repeat(800).trim() },
      ].map((row) => JSON.stringify(row)).join('\n'),
    };
    const uploaded = [];
    const runTriage = async () => {
      const { id } = await api('incidents/' + networkScenario + '/triage', {
        token: operator, status: 202, body: { request_id: uuid() },
      });
      return until(async () => {
        const { sessions } = await api('agent-monitor');
        const session = sessions.find((row) => row.id === id);
        return session?.delivered_at && session;
      }, 'The model run did not export telemetry.');
    };
    await api('knowledge', { body: csv, status: 401 });
    await api('knowledge', { token: approver, body: csv, status: 403 });
    await api('knowledge', { token: operator, body: { ...csv, content: 'title\nMissing content' }, status: 422 });
    try {
      for (const dataset of [csv, jsonl]) {
        const row = await api('knowledge', { token: operator, body: dataset, status: 201 });
        uploaded.push(row.id);
        assert.equal(row.enabled, false);
        assert.equal(row.row_count, dataset === csv ? 1 : 2);
      }
      const state = (enabled, token = operator, status = 200) =>
        api('knowledge/' + uploaded[1] + '/availability', { token, body: { enabled }, status });
      await state(true, approver, 403);
      assert.equal((await state(true)).enabled, true);
      const listed = (await api('knowledge')).datasets.find((row) => row.id === uploaded[1]);
      assert.equal(listed.enabled, true);
      assert.ok(!JSON.stringify(listed).includes(marker));
      const session = await runTriage();
      assert.equal(session.status, 'succeeded');
      assert.equal(session.scenario_id, networkScenario);
      const [parent, reviewer] = session.runs;
      assert.equal(reviewer.parent_run_id, parent.id);
      assert.ok(reviewer.activity.some((step) => step.kind === 'Retrieval' && step.outcome.includes(title)));
      assert.ok(reviewer.model_calls[0].input_tokens > 0);
      const trace = await until(async () => {
        const response = await fetch(origin + '/api/trace?' + new URLSearchParams({
          id: session.trace_id, range: '7d', scope: 'p0',
        }), { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) return;
        const detail = await response.json();
        return detail.spans.some((span) => span.operation === 'knowledge.lookup') && detail;
      }, 'Knowledge retrieval did not appear in local SigNoz.');
      assert.ok(!JSON.stringify(trace).includes(marker));
      assert.equal(await sql("SELECT count(*) FROM agent_telemetry_outbox WHERE id='" + session.id +
        "' AND payloads::text LIKE '%" + marker + "%'"), '0');
      await state(false);
      const without = await runTriage();
      assert.equal(without.status, 'succeeded');
      assert.ok(without.runs.every((run) => run.activity.every((step) => !step.outcome.includes(title))));
      assert.ok(reviewer.model_calls[0].input_tokens > without.runs[1].model_calls[0].input_tokens);
      const history = (await api('agent-monitor')).sessions;
      assert.ok([original, session.id, without.id].every((id) => history.some((row) => row.id === id)));
    } finally {
      for (const id of uploaded) {
        assert.match(id, /^[0-9a-f-]{36}$/);
        await sql("DELETE FROM knowledge_datasets WHERE id='" + id + "'");
      }
    }
  });

  await t.test('recovery cancellation, rollback escalation and replay after in-flight receipt', async () => {
    assert.ok(networkScenario);
    const requestRecovery = (force_postcheck_failure = false) => api('remediations', {
      token: operator, status: 201, body: { scenario_id: networkScenario, force_postcheck_failure },
    });
    const action = (job, actionName, token, status = 200) => api(`remediations/${job.id}/${actionName}`,
      { token, status, body: { payload_hash: job.payload_hash } });
    const cancelled = await requestRecovery();
    await action(cancelled, 'cancel', approver, 403);
    assert.equal((await action(cancelled, 'cancel', operator)).status, 'cancelled');
    await action(cancelled, 'execute', operator, 409);
    const tampered = await requestRecovery();
    try {
      await sql(`UPDATE remediations SET payload=jsonb_set(payload,'{target}','"outside-sandbox"') WHERE id='${tampered.id}'`);
      await action(tampered, 'approve', approver, 409);
    } finally {
      await sql(`UPDATE remediations SET payload=jsonb_set(payload,'{target}','"bt-pilot-checkout"') WHERE id='${tampered.id}'`);
      await action(tampered, 'cancel', operator);
    }
    const adverse = await requestRecovery(true);
    await action(adverse, 'approve', approver);
    await action(adverse, 'execute', operator, 202);
    await until(async () => (await workspace(networkScenario)).job.status === 'rolled back', 'Fallback did not roll back.');
    assert.equal((await action(adverse, 'escalate', operator)).status, 'escalated');

    const approved = await requestRecovery();
    await action(approved, 'approve', approver);
    try {
      await compose('stop', '-t', '2', 'worker');
      await action(approved, 'execute', operator, 202);
      const crash = [
        'import os, sys, worker',
        'worker.execute_once(sys.argv[1])',
        'original = worker.reserve_effect',
        'def lost_response(job):',
        '    original(job)',
        '    print("Sandbox effect committed before worker exit", flush=True)',
        '    os._exit(17)',
        'worker.reserve_effect = lost_response',
        'worker.execute_once(sys.argv[1])',
        'raise SystemExit(99)',
      ].join('\n');
      await assert.rejects(compose('run', '--rm', '--no-deps', 'worker', 'python', '-c', crash, approved.id),
        (error) => error.code === 17 && error.stdout.includes('effect committed before worker exit'));
      assert.equal((await workspace(networkScenario)).job.status, 'executing');
    } finally {
      await compose('start', 'worker');
    }
    const recovered = await until(async () => {
      const row = await workspace(networkScenario);
      return row.job.status === 'succeeded' && row;
    }, 'The restarted worker did not reconcile the receipt.');
    assert.equal(recovered.job.result.receipt_id, approved.id);
    assert.equal(recovered.job.result.replayed, true);
    const { stdout } = await compose('exec', '-T', 'sandbox-service', 'python', '-c',
      'import sqlite3,sys; c=sqlite3.connect("/var/lib/pulse-effects/receipts.sqlite"); ' +
      'print(c.execute("SELECT count(*),max(deliveries) FROM receipts WHERE id=?", (sys.argv[1],)).fetchone())', approved.id);
    assert.equal(stdout.trim(), '(1, 2)');
    assert.equal(recovered.incident.status, 'recovered');
    assert.equal(recovered.alarms[0].status, 'open');
    await send([trap(localDevice, 'up')]);
    await api(`incidents/${networkScenario}/resolve`, { token: operator, body: {} });
  });

  await t.test('suspended reviewer cannot perform the protected local tool call', async () => {
    const { agents } = await api('workspace');
    const reviewer = agents.find((row) => row.policy_version === 'p0-evidence-review-v1' && row.status === 'active');
    assert.ok(reviewer);
    const path = `agents/${reviewer.agent_id}/versions/${reviewer.version}/transition`;
    const transition = (operation, expected_status, token) =>
      api(path, { token, body: { operation, expected_status, reason: 'P0 suspension acceptance' } });
    await until(async () => (await workspace(networkScenario)).agent_job?.completed_at, 'Original triage is still pending.');
    await transition('suspend', 'active', approver);
    try {
      const { id } = await api(`incidents/${networkScenario}/triage`,
        { token: operator, status: 202, body: { request_id: uuid() } });
      const row = await until(async () => {
        const current = await workspace(networkScenario);
        return current.agent_job?.id === id && current.agent_job.completed_at && current;
      }, 'The suspension test run did not finish.');
      assert.equal(row.agent_job.status, 'denied');
      assert.equal(row.agent_runs.length, 1);
      assert.ok(row.agent_runs.every((run) => run.activity.every((item) => item.kind !== 'Tool')));
    } finally {
      await transition('submit', 'suspended', operator);
      await transition('activate', 'pending approval', approver);
    }
  });

  await t.test('alarm storm, matching clear, dedupe and pre-storage redaction under mixed load', async (subtest) => {
    const device = 'lab-router-15';
    const started = performance.now();
    const base = Date.now() - 2600;
    const storm = Array.from({ length: 100 }, (_, i) => trap(device, 'down', iso(base + i)));
    const poll = Array.from({ length: 20 }, () => ({ id: uuid(), source: 'poll', device, at: iso(base + 300),
      reading: { interface_state: 'up', uptime_ticks: 20, in_octets: 100, out_octets: 100, in_errors: 0 } }));
    const marker = 'P0_SYSLOG_REDACTION_' + hex();
    const syslog = { id: uuid(), source: 'syslog', device, at: iso(base + 250), severity: 13, facility: 1,
      message: marker };
    const first = await Promise.all([send(storm.slice(0, 50)), send([...poll, syslog]), api('applications')]);
    assert.equal(first[0].accepted + first[1].accepted, 71);
    assert.equal((await send(storm.slice(50))).accepted, 50);
    assert.equal((await send(storm.slice(0, 50))).duplicates, 50);
    assert.equal((await send(storm.slice(50))).duplicates, 50);
    const id = await deviceIncident(device);
    assert.equal((await workspace(id)).alarms[0].occurrence_count, 100);
    await send([trap(device, 'up', iso(base - 100))]);
    assert.equal((await workspace(id)).alarms[0].status, 'open');
    await send([trap(device, 'up')]);
    assert.equal((await workspace(id)).alarms[0].status, 'cleared');
    assert.equal(await sql(`SELECT detail->>'message' FROM network_observations WHERE id='${syslog.id}'`),
      'Syslog received (message omitted by the sandbox allowlist)');
    const unreadable = await http(internal, '/api/v1/internal/network/observations',
      { token: process.env.PULSE_COLLECTOR_KEY, body: { tenant_id: uuid(), items: [syslog] }, status: 422 });
    assert.ok(unreadable.detail.length);
    await api(`incidents/${id}/acknowledge`, { token: operator, body: {} });
    await api(`incidents/${id}/resolve`, { token: operator, body: {} });
    subtest.diagnostic(`121 unique observations, 100 replayed frames, 2 clears and concurrent health reads in ${Math.round(performance.now() - started)} ms`);
  });

  await t.test('measured cost arithmetic and durable spool reopen', async () => {
    const { stdout } = await compose('exec', '-T', 'agent-worker', 'python', '-c', [
      'from decimal import Decimal',
      'from tempfile import TemporaryDirectory',
      'from pathlib import Path',
      'from agent_runtime import estimate_cost',
      'from network_collector import Spool',
      'price = {"input_usd_per_million": Decimal("2.50"), "output_usd_per_million": Decimal("10")}',
      'assert estimate_cost(400, 200, price) == Decimal("0.003")',
      'assert estimate_cost(None, 200, price) is None',
      'with TemporaryDirectory() as tmp:',
      '    name = Path(tmp) / "spool.sqlite"',
      '    item = {"id": "replay-fixture", "at": "2026-01-01T00:00:00Z"}',
      '    spool = Spool(name)',
      '    spool.add([item,item])',
      '    spool.db.close()',
      '    reopened = Spool(name)',
      '    assert reopened.next_batch() == [item]',
      '    reopened.acknowledge([item])',
      '    assert reopened.depth() == 0',
      'print("usage and durable replay verified")',
    ].join('\n'));
    assert.match(stdout, /usage and durable replay verified/);
  });

  await t.test('collector outage reports stale and recovers without stopping Signal or SigNoz', async () => {
    try {
      await compose('stop', '-t', '2', 'network-collector');
      await until(async () => {
        const { collector, devices } = await api('network');
        return collector.status === 'stale' && devices.length === 20 && devices.every((row) => row.status === 'stale');
      }, 'Collector outage did not mark the inventory stale.');
      const responses = await Promise.all([origin, 'http://127.0.0.1:8080/'].map((url) =>
        fetch(url, { signal: AbortSignal.timeout(12_000) })));
      assert.ok(responses.every((response) => response.ok));
    } finally {
      // The one-shot topic initializer may have been removed since this stack booted.
      // The running API and broker were deliberately left in place for this drill.
      await compose('up', '-d', '--no-deps', '--wait', 'network-collector');
    }
    await until(async () => {
      const { collector, devices } = await api('network');
      return collector.status === 'online' && devices.length === 20 && devices.every((row) => row.status === 'reachable');
    }, 'Collector did not resume fresh polling.');
  });

  await t.test('fresh schema can seed twice and the operational backup restores in isolation', async (subtest) => {
    const fresh = 'pulse_fresh_' + hex().slice(0, 12);
    const restore = 'pulse_restore_' + hex().slice(0, 12);
    const started = performance.now();
    try {
      await compose('exec', '-T', 'database', 'createdb', '-U', 'pulse', fresh);
      const result = await compose('exec', '-T', '-e', `PULSE_DB_NAME=${fresh}`, 'api', 'python', '-c', [
        'from storage import initialize, connect, TENANT',
        'initialize(); initialize()',
        'with connect() as db:',
        '    print(db.execute("SELECT count(*) AS n FROM resources WHERE tenant_id=%s AND kind<>%s", (TENANT,"application")).fetchone()["n"])',
      ].join('\n'));
      assert.equal(result.stdout.trim(), '20');
      const backup = await compose('exec', '-T', 'database', 'sh', '-eu', '-c', [
        'dump=$(mktemp)',
        'trap \'rm -f "$dump"\' EXIT',
        'createdb -U pulse "$1"',
        'pg_dump -U pulse -Fc -d pulse -f "$dump"',
        'wc -c < "$dump"',
        'pg_restore -U pulse --exit-on-error -d "$1" "$dump"',
        'psql -XqAt -U pulse -d "$1" -c "SELECT name FROM schema_migrations ORDER BY name"',
      ].join('\n'), 'p0-restore', restore);
      const [bytes, ...migrations] = backup.stdout.trim().split('\n');
      assert.ok(Number(bytes) > 0);
      assert.deepEqual(migrations, readdirSync(new URL('./migrations/', import.meta.url))
        .filter((name) => name.endsWith('.sql')).sort());
      subtest.diagnostic(`Restored ${bytes.trim()} bytes and ${migrations.length} migrations in ${Math.round(performance.now() - started)} ms including fresh seed verification`);
    } finally {
      for (const name of [fresh, restore]) await compose('exec', '-T', 'database', 'dropdb', '-U', 'pulse', '--if-exists', name);
    }
  });
});
