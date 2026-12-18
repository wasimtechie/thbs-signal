import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

const config = new URL('../../.env.network-pulse', import.meta.url);
const defaults = {
  PULSE_METRICS_KEY: () => randomBytes(32).toString('hex'),
  PULSE_EXPORTER_PASSWORD: () => randomBytes(32).toString('hex'),
  PULSE_DEVICE_KEY: () => randomBytes(32).toString('hex'),
  PULSE_LAB_AUTH: () => randomBytes(24).toString('hex'),
  PULSE_LAB_PRIV: () => randomBytes(24).toString('hex'),
  PULSE_API_URL: () => 'http://127.0.0.1:4180',
  PULSE_DB_PASSWORD: () => randomBytes(32).toString('hex'),
  PULSE_VIEWER_KEY: () => randomBytes(32).toString('hex'),
  PULSE_SESSION_KEY: () => randomBytes(32).toString('hex'),
  PULSE_OPERATOR_PASSWORD: () => randomBytes(9).toString('hex'),
  PULSE_APPROVER_PASSWORD: () => randomBytes(9).toString('hex'),
  PULSE_COLLECTOR_KEY: () => randomBytes(32).toString('hex'),
  PULSE_WORKLOAD_KEY: () => randomBytes(32).toString('hex'),
  PULSE_RECOVERY_KEY: () => randomBytes(32).toString('hex'),
  PULSE_ALERT_SIGNING_KEY: () => randomBytes(32).toString('hex'),
  PULSE_SNMP_COMMUNITY: () => randomBytes(20).toString('hex'),
};

await mkdir(new URL('../../.pulse-hardware/', import.meta.url), { mode: 0o700, recursive: true });
let current;
try {
  current = await readFile(config, 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const values = parseEnv(current ?? '');
const additions = Object.entries(defaults).filter(([key]) => !Object.hasOwn(values, key));
if (!additions.length) {
  console.log('Using existing .env.network-pulse.');
} else {
  const newLines = additions.map(([key, generate]) => `${key}=${generate()}`).join('\n') + '\n';
  if (current === undefined) {
    await writeFile(config, newLines, { mode: 0o600, flag: 'wx' });
    console.log('Created .env.network-pulse with local demo credentials.');
  } else {
    const temporary = new URL(`../../.env.network-pulse.${process.pid}`, import.meta.url);
    await writeFile(temporary, current.trimEnd() + '\n' + newLines, { mode: 0o600, flag: 'wx' });
    await rename(temporary, config);
    console.log('Added missing configuration to .env.network-pulse.');
  }
}
