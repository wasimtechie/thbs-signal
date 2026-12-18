// Use a booted iOS simulator and a seeded local Field Assist installation.
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const device = process.argv[2];
if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(device ?? '')) {
  throw new Error('Pass the UUID of a booted test iOS simulator.');
}
const root = process.env.FIELD_ASSIST_ROOT || fileURLToPath(new URL('../../../field-assist/', import.meta.url));
const env = parseEnv(await readFile(join(root, '.env'), 'utf8'));
const base = 'http://127.0.0.1:3000/api/v1/auth/';
const login = await fetch(base + 'login', {
  method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'fibre@fieldassist.demo', password: env.SEED_ENGINEER_PASSWORD, audience: 'mobile' }),
});
if (!login.ok) throw new Error('Start the local Field Assist demo with its synthetic engineer account.');
const { token } = await login.json();
process.env.SIGNAL_VISIT_STARTED = String(Date.now());
let dir;
let signedOut = false;
try {
  dir = await mkdtemp(join(tmpdir(), 'signal-visit-'));
  const config = join(dir, 'test.json');
  await writeFile(config, JSON.stringify({ LOCAL_TEST_SESSION: token, ALLOW_INSECURE_LOCAL: true }), { mode: 0o600 });
  const flutter = process.env.FLUTTER_BIN || join(root, '.local/toolchain/flutter/bin/flutter');
  const result = spawnSync(flutter, ['test', '--no-pub', '--no-uninstall', '-d', device,
    '--dart-define-from-file=' + config, 'integration_test/signal_visit_test.dart'], {
    cwd: join(root, 'apps/mobile'), stdio: 'inherit',
    env: { ...process.env, CI: 'true', FLUTTER_SUPPRESS_ANALYTICS: 'true' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('The simulator visit failed.');
  signedOut = true; // The Flutter test verifies logout before reporting success.
} finally {
  if (dir) await rm(dir, { recursive: true, force: true });
  if (!signedOut) {
    const response = await fetch(base + 'logout', {
      method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token },
    });
    if (!response.ok && response.status !== 401) throw new Error('The test session could not be revoked.');
  }
}
// The API sends monitoring receipts after it has returned the mobile response.
await import('./check.js');
