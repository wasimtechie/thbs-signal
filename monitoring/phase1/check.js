// Runs against loopback only. Requires the synthetic Field Assist seed accounts.
import assert from 'node:assert/strict';
import { verifyVisitMetrics } from './metrics.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';

const app = 'http://127.0.0.1:3000';
const dashboard = 'http://127.0.0.1:4173';
const fieldRoot = process.env.FIELD_ASSIST_ROOT || fileURLToPath(new URL('../../../field-assist/', import.meta.url));
const env = parseEnv(await readFile(fieldRoot + '/.env', 'utf8'));

async function request(url, options = {}, status = 200) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, status, 'Unexpected HTTP status from ' + new URL(url).pathname.split('/').slice(0, 4).join('/'));
  return response;
}

async function view() {
  return (await request(dashboard + '/api/p0/field-assist')).json();
}

function findVisit(rows) {
  return rows.find((event) => {
    if (event.operation !== 'visit.submit' || Date.parse(event.started_at) < Number(process.env.SIGNAL_VISIT_STARTED || 0)) return false;
    const events = rows.filter(other => other.journey === event.journey);
    // The Mac recovery drill also replays a success but starts with a rejected submission.
    const attempts = events.filter(other => other.operation === 'visit.submit');
    return attempts.length === 2 && attempts.every(other => other.outcome === '201') &&
      ['visit.outcome', 'visit.test'].every(op => events.some(other => other.operation === op && other.outcome === 'succeeded'));
  });
}
let before = await view();
for (let i = 0; i < 15 && !findVisit(before.events); i++) {
  await delay(500);
  before = await view();
}
const visit = findVisit(before.events);
assert(visit, 'Run the mobile signal_visit_test on a seeded local database first.');
const admin = await request(app + '/api/v1/auth/login', {
  method: 'POST', headers: { origin: app, 'Content-Type': 'application/json' },
  body: JSON.stringify({ audience: 'web', email: 'admin@fieldassist.demo', password: env.SEED_ADMIN_PASSWORD }),
});
const headers = { origin: app, cookie: admin.headers.get('set-cookie').split(';')[0] };
let openTrace;
try {
  const list = await (await request(app + '/api/v1/admin/visit-summaries', { headers })).json();
  const rows = list.items.filter((item) =>
    createHash('sha256').update('field-assist/visit/' + item.clientReportId).digest('hex').slice(0, 32) === visit.journey);
  assert.equal(rows.length, 1, 'Expected one stored summary for the replayed visit.');
  const detail = await request(app + '/api/v1/admin/visit-summaries/' + rows[0].id, { headers });
  openTrace = detail.headers.get('x-signal-trace-id');
  assert.equal((await detail.json()).operationalClosureApproved, false);
} finally {
  await request(app + '/api/v1/auth/logout', { method: 'POST', headers });
}

const failure = await request(app + '/api/v1/visit-summaries', { method: 'POST' }, 401);
const deniedTrace = failure.headers.get('x-signal-trace-id');
await request('http://127.0.0.1:4180/api/v1/internal/field-assist/requests', { method: 'POST' }, 401);
await request(dashboard + '/api/p0/field-assist', { method: 'POST' }, 404);
const ids = [openTrace, deniedTrace, ...before.events.filter(e => e.journey === visit.journey).map(e => e.trace_id)];
assert(ids.every(id => /^[0-9a-f]{32}$/.test(id)));
for (const id of ids) {
  let data;
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await fetch(dashboard + '/api/trace?scope=p0&range=24h&id=' + id);
    if (result.ok) {
      data = await result.json();
      if (data.trace?.service === 'field-assist-mobile' || data.logs.length) break;
    }
    await delay(1000);
  }
  assert.equal(data?.trace?.id, id);
  assert.doesNotMatch(JSON.stringify(data), /The job is completed|fieldassist\.demo|clientReportId|passwordHash|authorization/i);
  if (data.trace.service === 'field-assist-mobile') {
    assert(data.needleCall.confidence > 0);
    assert.equal(data.needleCall.details, null);
  } else {
    assert.equal(data.trace.service, 'field-assist-api');
    assert(data.logs.some(log => log.traceId === id));
    if (id === deniedTrace) assert.equal(data.trace.status, 'Error');
    else assert(data.spans.some(s => s.service === 'field-assist-postgres' && s.parentSpanId === data.trace.spanId));
  }
  console.log(data.trace.operation, data.trace.status, data.spans.length, 'spans');
}
const after = await view();
assert(after.events.some(event => event.journey === visit.journey && event.trace_id === openTrace));
assert(after.health.fresh && after.probe.ready);
assert(after.requests.some(row => row.trace_id === deniedTrace && row.status === 401));
console.log('Verified the visit, supervisor access, correlated traces, health probe and rejected request.');

await verifyVisitMetrics(visit.started_at);
