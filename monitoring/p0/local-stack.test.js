import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4173';
const device = 'lab-access-01';
async function request(path, body, token, from = origin) {
  const res = await fetch(origin + '/api/p0/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Origin: from, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function session(role) {
  const signed = await request('session', { role, password: process.env['PULSE_' + role.toUpperCase() + '_PASSWORD'] });
  assert.equal(signed.status, 200);
  return signed.data.token;
}

test('Kafka data, consumer membership, local scrapes and asynchronous database delivery', { timeout: 85000 }, async () => {
  const initial = (await request('platform')).data;
  assert.equal(initial.collector.transport, 'kafka');
  const first = (await request('network')).data;
  const start = Date.now();
  while (Date.now() - start < 72000) {
    const { stream, collector } = (await request('platform')).data;
    if (stream.status === 'online' && stream.topics.length === 2 && stream.topics.every(t => t.partitions === 2 && t.offset > 0 && t.lag === 0)
      && collector.kafka_acked > initial.collector.kafka_acked) {
      const current = (await request('network')).data;
      if (current.devices[0].poll_at > first.devices[0].poll_at && current.events[0]?.id !== first.events[0]?.id) {
        assert.equal(stream.brokers, 1);
        assert.equal(stream.members, 2);
        assert.equal(stream.pg_up, 1);
        assert.equal(Object.keys(stream.jobs).length, 5);
        assert.ok(stream.memory_total > 0);
        assert.equal(current.collector.spool_dropped, first.collector.spool_dropped);
        return;
      }
    }
    await delay(2000);
  }
  assert.fail('Expected new database polls and events with an online Kafka consumer and no backlog');
});

test('device actions require a same-origin operator session and an approved device and command', async () => {
  const body = { device, check: 'interfaces' };
  const viewer = await request('device-access');
  assert.equal(viewer.status, 200);
  assert.deepEqual(viewer.data.devices.map(d => d.device), [device]);
  assert.equal((await request('device-access', body)).status, 401);
  assert.equal((await request('device-access', body, process.env.PULSE_VIEWER_KEY)).status, 403);
  assert.equal((await request('device-access', body, await session('approver'))).status, 403);
  const token = await session('operator');
  assert.equal((await request('device-access', body, token, 'https://example.invalid')).status, 403);
  assert.equal((await request('device-access', { ...body, address: '192.0.2.1' }, token)).status, 422);
  assert.equal((await request('device-access', { ...body, check: 'interfaces\ninvalid' }, token)).status, 422);
  assert.equal((await request('device-access', { ...body, device: 'not-listed-in-lab' }, token)).status, 404);
});

test('SNMPv3 returns local inventory, CDP and LLDP, SSH returns bounded output without storing transcripts', async () => {
  const token = await session('operator');
  const discovery = await request('device-access', { device, check: 'discover' }, token);
  assert.equal(discovery.status, 200, discovery.data.detail);
  assert.equal(discovery.data.name, device);
  assert.deepEqual(discovery.data.neighbors.map(n => n.protocol), ['CDP', 'LLDP']);
  for (const check of ['interfaces', 'counters', 'neighbors', 'routes', 'version', 'clock', 'arp', 'neighbor_detail']) {
    const { data, status } = await request('device-access', { device, check }, token);
    assert.equal(status, 200, check + ' ' + data.detail);
    assert.ok(data.output.length > 0 && data.output.length <= 16384);
    assert.equal(data.truncated, false);
  }
  const after = (await request('device-access', null, token)).data;
  assert.ok(after.snapshots.some(s => s.discovery.name === device));
  assert.ok(after.history.filter(h => h.device === device && h.status === 'succeeded').length >= 7);
  assert.doesNotMatch(JSON.stringify(after), /"output"|host_key|key_file|auth_file|priv_file|PRIVATE KEY/);
});
