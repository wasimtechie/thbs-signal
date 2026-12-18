import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';

const base = 'http://127.0.0.1:4173';
const device = 'lab-access-01';
const policy = { device, enabled: true, failures: 2, successes: 2, critical: true };
async function api(path, body, token, expected = 200) {
  const response = await fetch(base + '/api/p0/' + path, {
    headers: { Origin: base, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, expected, path + ' HTTP ' + response.status);
  return response.json();
}
async function until(view, check, message) {
  for (let i=0; i<34; i++) {
    const report = await api('operations?minutes=10&view=' + view);
    const found = check(report);
    if (found) return found;
    await delay(2000);
  }
  assert.fail(message);
}

test('operator enrolment, dedicated ICMP, encrypted polling and topology', async () => {
  const token = (await api('session',{ role:'operator', password:process.env.PULSE_OPERATOR_PASSWORD })).token;
  await api('monitoring',policy,process.env.PULSE_VIEWER_KEY,403);
  await api('monitoring',{...policy,failures:0},token,422);
  await api('monitoring',{...policy,device:'unlisted-fixture'},token,404);
  await api('monitoring',policy,token);
  const d = await until('performance', r => r.devices.find(d => d.name===device && d.probe?.icmp_status==='reachable'
    && d.reading?.interface==='Eth1' && d.stats.in_bps>0 && d.stats.out_bps>0),'No dedicated device samples');
  assert.ok(d.probe.icmp_ms>=0);
  const report = await api('operations?view=topology');
  assert.equal(report.links.filter(l=>l.device===device && l.status==='mapped').length,2);
  assert.equal(report.devices.find(d=>d.name===device).upstream,'north-aggregation-01');
});

test('isolated SNMP outage while ICMP works opens and resolves exactly one incident', async () => {
  const action = op => execFileSync('docker',['compose','--env-file','.env.network-pulse','-f','monitoring/p0/compose.yaml',op,'lab-appliance'],{stdio:'inherit'});
  const started=Date.now();
  const candidate = row => row.device===device && +new Date(row.created_at)>=started;
  let incident;
  action('pause');
  try {
    incident=await until('incidents',r=>r.incidents.find(i=>candidate(i)&&i.status==='open'),'No confirmed outage');
    const report=await api('operations?view=performance&device='+device);
    const row=report.devices.find(d=>d.name===device);
    assert.equal(row.probe.icmp_status,'reachable');
    assert.equal(row.reading,null);
    assert.ok(incident.detection_id);
  } finally {
    action('unpause');
  }
  const recovered=await until('incidents',r=>r.incidents.find(i=>i.id===incident.id&&i.status==='resolved'),'Recovery missing');
  assert.ok(recovered.resolution_id && recovered.duration_s>0);
  assert.deepEqual(recovered.history.map(t=>t.state),['pending','open','recovering','cleared']);
  const after=await api('operations?view=incidents');
  assert.ok(after.mttr_s>0);
  assert.equal(after.incidents.filter(candidate).length,1);
});
