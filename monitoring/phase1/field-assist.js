import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = process.env.FIELD_ASSIST_ROOT || fileURLToPath(new URL('../../../field-assist/', import.meta.url));
const config = parseEnv(await readFile(new URL('../../.env.network-pulse', import.meta.url), 'utf8'));
if (!config.PULSE_SESSION_KEY) throw new Error('Initialise Signal first.');
const token = createHmac('sha256', config.PULSE_SESSION_KEY).update('field-assist-api-v1').digest('hex');
const app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', 'apps/admin', '--webpack',
  '--hostname', '127.0.0.1', '--port', '3000'], {
  cwd: root, stdio: 'inherit',
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', SIGNAL_RECEIVER_URL: 'http://127.0.0.1:4180',
    SIGNAL_RECEIVER_TOKEN: token, APP_ORIGIN: 'http://127.0.0.1:3000' },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.kill(signal));
app.on('exit', (code) => { process.exitCode = code ?? 1; });
