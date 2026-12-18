// Creates one synthetic local visit. No simulator reinstall, external client or cloud account.
import assert from 'node:assert/strict';
import { verifyVisitMetrics } from './metrics.js';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

const { values: { needle } } = parseArgs({ options: { needle: { type: 'boolean' } } });
const root = fileURLToPath(new URL('../../', import.meta.url));
const field = process.env.FIELD_ASSIST_ROOT || join(root, '../field-assist');
const env = parseEnv(await readFile(join(field, '.env'), 'utf8'));
const pulse = parseEnv(await readFile(join(root, '.env.network-pulse'), 'utf8'));
const local = parseEnv(await readFile(join(root, '.env.signoz-local'), 'utf8'));
const signal = 'http://127.0.0.1:4173';
const app = 'http://127.0.0.1:3000';
const receiver = 'http://127.0.0.1:4180';
const dashboard = signal + '/api/p0/field-assist';
const fieldApi = app + '/api/v1/';
const isLocal = value => URL.canParse(value) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
assert(isLocal(local.SIGNOZ_URL) && isLocal(pulse.PULSE_API_URL), 'Requires local telemetry and operations.');
assert(isLocal(env.DATABASE_URL), 'Requires the local Field Assist database.');
assert(!env.CLIENT_VISIT_SUMMARY_ORG_ID && !process.env.CLIENT_VISIT_SUMMARY_ORG_ID,
  'Disable external Field Assist client delivery before this synthetic test.');
for (const config of [process.env, pulse]) {
  assert(!config.PULSE_ALERT_WEBHOOK_URL || config.PULSE_ALERT_WEBHOOK_URL === 'http://alert-receiver:8000/webhook',
    'Use the sandbox webhook for this drill.');
}

async function request(url, { headers = {}, body, status = 200 } = {}) {
  const { origin, pathname } = new URL(url);
  assert([signal, app, receiver].includes(origin));
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers: { ...headers, ...(body && { 'Content-Type': 'application/json', Origin: origin }) },
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  assert([status].flat().includes(res.status), `${pathname} returned HTTP ${res.status}, expected ${status}`);
  return res;
}

async function waitFor(label, poll) {
  const deadline = Date.now() + 45_000;
  do {
    const value = await poll();
    if (value) return value;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

const bearer = token => ({ Authorization: 'Bearer ' + token });
const snapshot = async () => (await request(dashboard)).json();
const clientReportId = randomUUID();
const clientSummaryId = randomUUID();
const journey = createHash('sha256').update('field-assist/visit/' + clientReportId).digest('hex').slice(0, 32);
const events = data => data.events.filter(event => event.journey === journey);
const cases = data => data.reliability.cases.filter(item => item.kind === 'visit' && item.journey === journey);
const delivered = (item, phase) => item.alerts.some(alert =>
  alert.phase === phase && alert.status === 'delivered' && alert.delivered_at && alert.attempts > 0);

async function state(expected, ready = () => true) {
  return waitFor('visit state ' + expected, async () => {
    const data = await snapshot();
    const summary = data.journeys[journey];
    return summary?.state === expected && ready(data, summary) && data;
  });
}

async function inferVisit() {
  if (!needle) return { actual_work: 'Synthetic recovery drill', claimed_outcome: 'completed', operational_test: 'passed' };
  const { transcript, calls } = JSON.parse(execFileSync(join(root, '.pulse-needle/venv/bin/python'),
    ['-I', '-B', join(root, 'monitoring/phase1/recovery_needle.py'), field], { timeout: 30_000, encoding: 'utf8' }));
  assert(calls.every(call => call.valid && call.confidence > 0));
  assert.deepEqual(calls.map(call => call.prediction), ['completed', 'passed']);
  const token = createHmac('sha256', pulse.PULSE_SESSION_KEY).update('field-assist-needle-mobile-v1').digest('hex');
  for (const [index, call] of calls.entries()) {
    const operation = index ? 'visit.test' : 'visit.outcome';
    const name = index ? 'record_operational_test' : 'record_claimed_outcome';
    // Only the hard-coded test phrase is allowed in this loopback-only simulator trace.
    const body = {
      id: randomUUID(), platform: 'macos-test', operation, outcome: 'succeeded', journey,
      confidence: call.confidence, proposals: 1, duration_us: Math.round(call.duration_ms * 1000),
      details: { input: transcript, output: [{ name, arguments: { result: call.prediction } }] },
    };
    await request(receiver + '/api/v1/internal/field-assist/needle', { headers: bearer(token), body, status: 202 });
    console.log('Needle 3 · macOS test ·', operation, call.prediction, call.confidence);
  }
  const pending = await state('pending', (data, summary) => summary.calls === 2);
  assert.equal(cases(pending).length, 0, 'Extraction alone should not open an incident.');
  return { actual_work: 'Synthetic recovery drill. ' + transcript,
    claimed_outcome: calls[0].prediction, operational_test: calls[1].prediction };
}

function traceId(response) {
  const id = response.headers.get('x-signal-trace-id');
  assert.match(id, /^[a-f0-9]{32}$/);
  return id;
}

async function verifyTelemetry(event) {
  const id = event.trace_id;
  assert.match(id, /^[a-f0-9]{32}$/);
  const mobile = ['visit.outcome', 'visit.test'].includes(event.operation);
  const data = await waitFor('local trace ' + id, async () => {
    const response = await request(signal + '/api/trace?scope=p0&range=15m&id=' + id, { status: [200, 404] });
    if (!response.ok) return false;
    const result = await response.json();
    return (mobile || result.logs.length) && result;
  });
  assert.equal(data.trace.id, id);
  assert.equal(data.trace.service, mobile ? 'field-assist-mobile' : 'field-assist-api');
  assert.equal(data.trace.status, event.outcome === '422' ? 'Error' : 'OK');
  const exported = JSON.stringify({ spans: data.spans, logs: data.logs });
  for (const secret of [clientReportId, clientSummaryId, 'fieldassist.demo', 'The job is completed', 'Synthetic recovery drill']) {
    assert(!exported.includes(secret), 'Local trace contains an unexpected identifier or visit text.');
  }
  if (mobile) {
    assert.equal(data.needleCall.confidence, event.confidence);
    assert.equal(data.needleCall.details.output[0].arguments.result, event.operation === 'visit.test' ? 'passed' : 'completed');
  } else {
    assert(data.logs.some(log => log.traceId === id && log.message.includes('HTTP ' + event.outcome)));
    assert(data.spans.some(s => s.service === 'field-assist-postgres' && s.parentSpanId === data.trace.spanId));
  }
  console.log(event.operation, event.outcome, id);
}

await waitFor('a healthy Field Assist probe', async () => {
  const start = await snapshot();
  assert(start.reliability?.cases && start.journeys, 'Rebuild Signal with Field Assist reliability support first.');
  return start.probe?.ready && start.reliability.status === 'reachable';
});
const operator = await (await request(signal + '/api/p0/session', {
  body: { role: 'operator', password: pulse.PULSE_OPERATOR_PASSWORD },
})).json();
const values = await inferVisit();
const summary = { clientReportId, clientSummaryId, values, sources: {}, workOrderId: null };
const mobile = await (await request(fieldApi + 'auth/login', {
  body: { audience: 'mobile', email: 'fibre@fieldassist.demo', password: env.SEED_ENGINEER_PASSWORD },
})).json();
const engineer = bearer(mobile.token);
let supervisor;
let recovered;
try {
  const login = await request(fieldApi + 'auth/login', {
    body: { audience: 'web', email: 'admin@fieldassist.demo', password: env.SEED_ADMIN_PASSWORD },
  });
  supervisor = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const receipts = async () => (await (await request(fieldApi + 'admin/visit-summaries', {
    headers: supervisor,
  })).json()).items.filter(item => item.clientReportId === clientReportId);

  // This specific validation happens after Field Assist links the report to its journey.
  const rejected = await request(fieldApi + 'visit-summaries', { headers: engineer, status: 422,
    body: { ...summary, confirmedAt: new Date(Date.now() + 600_000).toISOString() } });
  assert.equal((await rejected.json()).error.code, 'INVALID_CONFIRMATION');
  assert.equal((await receipts()).length, 0);
  const failed = await state('submit_failed', data => cases(data).some(item => item.state === 'open' && delivered(item, 'opened')));
  assert(events(failed).some(event => event.trace_id === traceId(rejected) && event.outcome === '422'));
  assert.equal(cases(failed).length, 1);
  const [incident] = cases(failed);
  assert.equal(incident.first_trace, traceId(rejected));
  assert.equal(incident.alerts.length, 1);
  assert(!incident.acknowledged_at && !incident.recovered_at);
  console.log('Visit', journey, '· submission rejected · incident', incident.id, '· opening alert delivered');

  const acknowledge = dashboard + '/cases/' + incident.id + '/acknowledge';
  await request(acknowledge, { headers: bearer(pulse.PULSE_VIEWER_KEY), body: {}, status: 403 });
  await request(acknowledge, { headers: bearer(operator.token), body: {} });
  await state('submit_failed', data => cases(data).some(item => item.id === incident.id && item.acknowledged_at));
  console.log('Viewer denied · operator acknowledged the incident');

  const body = { ...summary, confirmedAt: new Date().toISOString() };
  const submit = () => request(fieldApi + 'visit-summaries', { headers: engineer, body, status: 201 });
  const accepted = await submit();
  const receipt = await accepted.json();
  assert(receipt.id && receipt.clientSummaryId === clientSummaryId && !receipt.clientPersistence);
  assert.equal(receipt.operationalClosureApproved, false);
  const replay = await submit();
  assert.deepEqual(await replay.json(), receipt, 'An idempotent retry must return the original receipt.');
  const waiting = await state('accepted', (data, visit) => visit.attempts === 3 && cases(data)[0]?.state === 'verifying');
  assert.equal(cases(waiting)[0].alerts.length, 1, 'Submission acceptance alone cannot prove supervisor visibility.');
  const rows = await receipts();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, receipt.id);
  console.log('Corrected submit and replay · one receipt · awaiting supervisor verification');

  const detail = await request(fieldApi + 'admin/visit-summaries/' + receipt.id, { headers: supervisor });
  const opened = await detail.json();
  assert.equal(opened.clientReportId, clientReportId);
  assert.equal(opened.operationalClosureApproved, false);
  assert.deepEqual(opened.values, values);
  recovered = await state('verified', data => cases(data).some(item => item.state === 'recovered' && delivered(item, 'recovered')));
  const visit = recovered.journeys[journey];
  assert.equal(visit.attempts, 3);
  assert.equal(visit.failures, 1);
  assert(visit.submitted_at && visit.verified_at);
  assert.equal(cases(recovered).length, 1);
  const [resolved] = cases(recovered);
  assert.equal(resolved.id, incident.id);
  assert.equal(resolved.final_trace, traceId(detail));
  assert(resolved.acknowledged_at && resolved.recovered_at);
  assert.equal(resolved.alerts.length, 2);
  assert(delivered(resolved, 'opened'));
  for (const response of [rejected, accepted, replay, detail]) {
    assert(events(recovered).some(event => event.trace_id === traceId(response)));
  }
  console.log('Supervisor read verified · same incident recovered · one opening and one recovery alert delivered');
} finally {
  const sessions = [engineer, supervisor].filter(Boolean);
  await Promise.all(sessions.map(headers => request(fieldApi + 'auth/logout', { headers, body: {} })));
}

const observations = events(recovered);
assert.equal(observations.length, needle ? 6 : 4);
for (const event of observations) await verifyTelemetry(event);
console.log('Verified local request logs, database spans and visit traces in Signal.');
await verifyVisitMetrics(observations.at(-1).started_at, { includeNeedle: Boolean(needle), drill: true });
