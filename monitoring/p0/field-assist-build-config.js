import { createHmac } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const key = process.env.PULSE_SESSION_KEY;
if (!key) throw new Error('Load .env.network-pulse before generating the Field Assist configuration.');
const directory = new URL('../../.pulse-needle/', import.meta.url);
const output = new URL('field-assist-telemetry.json', directory);
await mkdir(directory, { recursive: true, mode: 0o700 });
await writeFile(output, JSON.stringify({
  FIELD_ASSIST_NEEDLE_TELEMETRY_URL: 'http://127.0.0.1:4180/api/v1/internal/field-assist/needle',
  FIELD_ASSIST_NEEDLE_TELEMETRY_TOKEN: createHmac('sha256', key).update('field-assist-needle-mobile-v1').digest('hex'),
  FIELD_ASSIST_NEEDLE_CAPTURE_DETAILS: process.argv.includes('--capture-details'),
}) + '\n', { mode: 0o600 });
console.log(fileURLToPath(output));
