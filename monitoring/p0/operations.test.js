import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csv } from '../public/operations.js';

const origin = 'http://127.0.0.1:4173';
const api = path => fetch(origin + '/api/p0/' + path, { redirect: 'error' });
const question = (body, from = origin) => fetch(origin + '/api/p0/copilot', {
  method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('export quotes values and neutralizes spreadsheet formulas', () => {
  const result = csv([{ device: '=1+2', message: 'red, "alarm"' }, { device: ' @x', message: 'ok' }]);
  assert.ok(result.includes(`"'=1+2","red, ""alarm"""`));
  assert.ok(result.includes(`"' @x"`));
});

test('local platform and live 20-device network reports', async () => {
  const platform = await (await api('platform')).json();
  assert.equal(platform.collector.status, 'online');
  assert.equal(platform.collector.icmp_status, 'reachable');
  assert.ok(platform.database.connections > 0);
  assert.ok(platform.api.uptime_s > 0);
  const changes = await (await api('operations?view=changes&minutes=30')).json();
  assert.ok(changes.changes.some(c => c.link !== c.old_link && c.prior === 'reachable'));
  const overview = await (await api('operations?view=overview')).json();
  assert.ok(overview.event_count >= overview.events.length);
  assert.ok(overview.devices.every(d => d.origin || d.series?.length));
  for (const minutes of [10, 30, 60, 360, 1440]) {
    const response = await api('operations?minutes=' + minutes + '&device=lab-router-05');
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.minutes, minutes);
    assert.equal(report.devices.filter(d => !d.origin).length, 20);
    const d = report.devices.find(d => d.name === 'lab-router-05');
    assert.equal(d.upstream, 'lab-router-01');
    assert.ok(d.last_reading.remote_port);
    assert.ok(d.stats.p95_ms > 0);
    assert.ok(d.stats.min_ms <= d.stats.p95_ms && d.stats.p95_ms <= d.stats.max_ms);
    assert.ok(d.stats.in_bps > 0 && d.stats.out_bps > 0);
    assert.ok(d.series.length && d.series.length <= 97);
    assert.ok(d.series.every(p => Date.parse(p.bucket) >= Date.parse(report.since) &&
      p.availability >= 0 && p.availability <= 100 && (p.in_bps == null || p.in_bps >= 0)));
    assert.ok(report.events.some(e => e.source === 'syslog') && report.events.some(e => e.source === 'trap'));
    assert.ok(report.alarms.some(a => a.state === 'cleared' && a.started_at <= a.cleared_at));
    assert.ok(report.incidents.some(i => i.scenario_id));
    assert.ok(report.groups.every(g => g.members.every(m => m.path[0] === g.root && m.path.at(-1) === m.device)));
  }
});

test('reject unsupported targets, windows, untrusted origins and malformed questions', async () => {
  assert.equal((await api('operations?minutes=0')).status, 422);
  assert.equal((await api('operations?device=other')).status, 422);
  assert.equal((await question({ question: 'health' }, 'https://other.invalid')).status, 403);
  assert.equal((await question({ question: '   ' })).status, 422);
  assert.equal((await question({ question: 'x'.repeat(281) })).status, 422);
  assert.equal((await question({ question: 'hello', command: 'anything' })).status, 422);
});

test('replay accepts only recent simulator incidents with timezone-aware timestamps', async () => {
  const now = new Date().toISOString();
  const path = 'operations?view=incidents&device=lab-router-01&replay=';
  const snapshot = await api(path + now);
  assert.equal(snapshot.status, 200);
  const result = await snapshot.json();
  assert.equal(Date.parse(result.replay_at), Date.parse(now));
  assert.ok(Object.hasOwn(result, 'group'));
  for (const invalid of [path + now.slice(0, -1), path + new Date(Date.now() + 60000).toISOString(),
    path + '2020-01-01T10:00:00Z', path.replace('lab-router-01', 'lab-access-01') + now,
    path.replace('incidents', 'overview') + now]) {
    assert.equal((await api(invalid)).status, 422);
  }
});

test('history filters time, source and paging and standby only serves the lab', async () => {
  const q = new URLSearchParams({start:new Date(Date.now()-3600000).toISOString(),
    end:new Date().toISOString(),source:'poll',limit:'3'});
  const first = await (await api('history?'+q)).json();
  assert.ok(first.more && first.rows.length===3);
  assert.ok(first.rows.every(r=>r.source==='poll' && r.kafka_topic==='signal.polls' && r.kafka_offset>=0));
  const second = await (await api('history?'+q+'&offset=3')).json();
  assert.ok(second.rows.every(row=>!first.rows.some(r=>r.id===row.id)));
  q.set('start', q.get('end'));
  assert.equal((await api('history?'+q)).status,422);
  const standby = await fetch('http://127.0.0.1:4181/');
  assert.match(await standby.text(),/north-aggregation-01/);
  assert.equal((await fetch('http://127.0.0.1:4181/',{method:'POST'})).status,405);
});

test('local inference returns a measured, bounded report and enforces cooldown', async () => {
  const body = { question: 'Which devices have the most traffic?', minutes: 10 };
  const response = await question(body);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.match(report.model, /^qwen/);
  assert.match(report.model_focus, /^traffic/);
  assert.match(report.recommendation, /traffic|inbound|throughput/i);
  assert.ok(report.input_tokens > 0 && report.output_tokens > 0);
  assert.ok(report.evidence.some(line => line.includes('kbit/s')));
  assert.equal((await question(body)).status, 429);
});
