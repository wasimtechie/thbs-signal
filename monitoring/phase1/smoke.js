// Run the three pilot images in a temporary, network-isolated task.
// No credentials or data are taken from either development installation.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const random = () => randomBytes(32).toString('hex');
const active = [];
function docker(args, env = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
}
function run(image, config, command = []) {
  const network = active.length ? 'container:' + active[0] : 'none';
  const id = docker(['run', '--detach', '--network', network, '--pull=never',
    ...Object.keys(config).flatMap(key => ['--env', key]), image, ...command], config);
  active.push(id);
  return id;
}
async function check(id, args) {
  for (let i = 0; i < 40; i++) {
    try { return docker(['exec', id, ...args]); } catch (err) {
      if (i === 39) throw err;
      await delay(500);
    }
  }
}
try {
  const password = random();
  const base = 'postgresql://postgres:' + password + '@127.0.0.1:5432/';
  const db = run('postgres:17.11-alpine', { POSTGRES_PASSWORD: password, POSTGRES_DB: 'field' });
  await check(db, ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'field']);
  docker(['exec', db, 'createdb', '-U', 'postgres', 'pulse']);
  const viewer = random(), receiver = random();
  const api = run(process.env.SIGNAL_TEST_API_IMAGE || 'signal-api:phase1', {
    PULSE_INTERNAL_PILOT: '1', PULSE_DATABASE_URL: base + 'pulse',
    PULSE_VIEWER_KEY: viewer, PULSE_FIELD_ASSIST_TOKEN: receiver,
  }, ['uvicorn', 'api:app', '--host', '127.0.0.1', '--port', '8000', '--no-access-log']);
  await check(api, ['python', '-c', "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/health')"]);
  docker(['exec', api, 'python', '-c', `
import json, os, uuid
from urllib.request import Request, urlopen
from urllib.error import HTTPError
call = dict(id=str(uuid.uuid4()), platform='ios', operation='visit.test',
            outcome='succeeded', duration_us=300, confidence=0.8)
def ingest(body):
    req = Request('http://127.0.0.1:8000/api/v1/internal/field-assist/needle',
                  data=json.dumps(body).encode(),
                  headers={'Authorization': 'Bearer '+os.environ['PULSE_FIELD_ASSIST_TOKEN']})
    try:
        return urlopen(req).status
    except HTTPError as err:
        return err.code
assert ingest(dict(call, details={'input': 'synthetic'})) == 422
assert ingest(dict(call, extra='unexpected')) == 422
assert ingest(dict(call, platform='macos-test')) == 422
`]);
  const field = run('field-assist:phase1', {
    DATABASE_URL: base + 'field', SIGNAL_RECEIVER_URL: 'http://127.0.0.1:8000',
    SIGNAL_RECEIVER_TOKEN: receiver, APP_ORIGIN: 'https://field.example.test',
  });
  await check(field, ['node', '-e', `fetch('http://127.0.0.1:3000/api/v1/health').then(async r=>{
    if (!r.ok || (await r.json()).database!=='postgresql' || !r.headers.get('x-signal-trace-id')) process.exit(1);
  })`]);
  const web = run(process.env.SIGNAL_TEST_WEB_IMAGE || 'signal-web:phase1', {
    PULSE_API_URL: 'http://127.0.0.1:8000', PULSE_VIEWER_KEY: viewer,
    SIGNOZ_URL: 'https://unconnected.example.test', SIGNOZ_API_KEY: random(),
    FIELD_ASSIST_HEALTH_URL: 'http://127.0.0.1:3000/api/v1/health',
  });
  await check(web, ['node', '-e', `(async()=>{
    const assert = require('node:assert/strict');
    const get = path => fetch('http://127.0.0.1:4173' + path);
    assert.match(await (await get('/')).text(), /data-internal/);
    assert.equal((await get('/healthz')).status, 200);
    for (const path of ['/api/snapshot','/api/p0/knowledge','/api/p0/workspace','/api/p0/reliability'])
      assert.equal((await get(path)).status,404);
    assert.equal((await fetch('http://127.0.0.1:8000/api/v1/p0/workspace')).status,404);
    assert.equal((await fetch('http://127.0.0.1:8000/api/v1/p0/field-assist')).status,401);
    const data=await (await get('/api/p0/field-assist')).json();
    assert.equal(data.probe.ready,true);
    assert(!('reliability' in data));
    assert.equal((await fetch('http://127.0.0.1:8000/api/v1/internal/field-assist/probe',{method:'POST'})).status,404);
    assert(data.health.fresh && data.health.db_calls > 0);
    assert(data.delivery.pending > 0 && data.delivery.retrying === 0);
    assert.equal(data.totals.requests,0);
    assert.deepEqual(await (await get('/api/p0/field-assist/needle')).json(),{calls:[]});
  })()`]);
  console.log('Pilot images passed. Health, PostgreSQL spans, ingestion, access and demo isolation verified.');
} catch (error) {
  for (const id of active) {
    try { console.error(docker(['logs', '--tail', '8', id])); } catch {}
  }
  throw error;
} finally {
  for (const id of active.reverse()) docker(['rm', '--force', '--volumes', id]);
}
