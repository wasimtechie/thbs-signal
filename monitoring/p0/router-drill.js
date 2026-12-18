// Local demonstration. Only the simulator can omit replies. Signal receives real collector data.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const base = 'http://127.0.0.1:4173';
const root = 'lab-router-01', child = 'lab-router-05', control = 'lab-router-06';
const targets = [root, child];
const view = 'operations?view=incidents&minutes=10';
const action = op => execFileSync('docker', ['compose', '--env-file', '.env.network-pulse', '-f',
  'monitoring/p0/compose.yaml', 'exec', '-T', 'device-simulator', 'python', 'device_simulator.py', op],
  { stdio: 'inherit', timeout: 10000 });
async function read(path = view) {
  const response = await fetch(base + '/api/p0/' + path, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  assert.equal(response.status, 200, path + ' returned ' + response.status);
  return response.json();
}
const device = (report, name) => report.devices.find(d => d.name === name);
const before = await read();
assert.equal(before.collector.status, 'online');
for (const name of [...targets, control]) {
  const row = device(before, name);
  assert.equal(row.profile.source, 'inventory fixture');
  assert.equal(row.status, 'reachable', name);
  assert.ok(!row.maintenance_until);
  assert.ok(!before.alarms.some(a => a.device === name && !a.cleared_at));
}
assert.equal(device(before, child).upstream, root);
assert.ok(device(before, child).neighbor_fresh);
console.log(before.at, 'Baseline healthy.', root, '→', child, '· control', control);
const seen = new Set();
const fresh = item => targets.includes(item.device) && Date.parse(item.started_at ?? item.created_at) >= Date.parse(before.at);
async function waitFor(seconds, condition) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const report = await read();
    assert.equal(report.collector.status, 'online');
    assert.equal(device(report, control).status, 'reachable');
    for (const alarm of report.alarms.filter(fresh)) {
      for (const event of alarm.history) {
        if (seen.has(event.event_id)) continue;
        seen.add(event.event_id);
        console.log(event.observed_at, alarm.device, event.state, event.severity, '·', alarm.id);
      }
    }
    const result = condition(report);
    if (result) return result;
    await sleep(2000);
  }
  assert.fail('Timed out waiting for ' + condition.name);
}

let capture;
action('drill-start');
try {
  capture = await waitFor(90, function correlated(report) {
    const group = report.groups.find(g => g.root === root && g.members.some(m => m.device === child));
    if (!group) return;
    const incidents = report.incidents.filter(fresh);
    assert.deepEqual(incidents.map(i => i.device).sort(), targets);
    assert.ok(incidents.every(i => i.status === 'open' && i.detection_id));
    assert.deepEqual(group.members.find(m => m.device === child).path, targets);
    return { group, incidents, at: report.at };
  });
  console.log('Live correlation', JSON.stringify(capture.group));
  console.log(base + '/#operations?tab=incidents&device=' + root + '&replay=' + encodeURIComponent(capture.at));
  console.log('Holding the fault for 55 seconds to review the live group.');
  await sleep(55000);
} finally {
  action('drill-stop');
}
const after = await waitFor(65, function resolved(report) {
  const records = report.incidents.filter(fresh);
  return records.length === 2 && records.every(i => i.status === 'resolved') && report;
});
const replay = await read('operations?' + new URLSearchParams({ view: 'incidents', device: root, replay: capture.at }));
assert.equal(replay.group.root, root);
assert.deepEqual(replay.group.members.map(({ device, fault, delay_s, path }) => ({ device, fault, delay_s, path })),
  capture.group.members);
for (const original of capture.incidents) {
  const name = original.device;
  const final = after.incidents.find(i => i.id === original.id);
  const recorded = replay.group.members.find(m => m.device === name);
  assert.equal(device(after, name).status, 'reachable');
  assert.ok(!after.groups.some(g => g.members.some(m => m.device === name)));
  assert.ok(final.resolution_id);
  assert.equal(recorded.incident.id, original.id);
  assert.equal(recorded.incident.resolution_id, final.resolution_id);
  assert.deepEqual(recorded.history.map(t => t.event_id), final.history.map(t => t.event_id));
  assert.deepEqual(final.history.map(t => t.state), ['pending', 'open', 'recovering', 'cleared']);
  console.log(name, 'resolved after', final.duration_s, 'seconds ·', final.id);
}
const samples = await read('history?' + new URLSearchParams({
  device: control, start: before.at, end: after.at, source: 'poll',
}));
assert.ok(samples.rows.length >= 2 && !samples.more && samples.rows.every(r => r.detail.reading));
console.log(control, 'answered', samples.rows.length, 'of', samples.rows.length, 'polls. Replay matched the live group and both incident histories.');
