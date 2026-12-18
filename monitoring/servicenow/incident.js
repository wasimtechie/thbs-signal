import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const stateDir = fileURLToPath(new URL('../../.signal-servicenow/', import.meta.url));
const fields = 'sys_id,number,correlation_id,state,priority';
export const testIncident = Object.freeze({
  correlation_id: 'signal-field-assist-sandbox-v1',
  short_description: '[Signal test] Field Assist visit submission check',
  description: 'Synthetic connectivity test from Signal. A simulated visit submission was rejected. No customer impact or action required.',
  impact: '3',
  urgency: '3',
});
const receipt = z.object({
  number: z.string().regex(/^INC[0-9]{4,16}$/),
  sys_id: z.string().regex(/^[a-f0-9]{32}$/),
  correlation_id: z.literal(testIncident.correlation_id),
  state: z.string().regex(/^-?[0-9]{1,3}$/),
  priority: z.string().regex(/^[1-5]$/),
});
const sourceName = z.enum(['mcp', 'explorer']);
const credentials = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('basic'), username: z.string().regex(/^[a-zA-Z0-9_@.-]{1,120}$/),
    password: z.string().min(1).max(1024).regex(/^[^\0\r\n]+$/) }),
  z.strictObject({ type: z.literal('bearer'), token: z.string().min(1).max(4096).regex(/^[!-~]+$/) }),
]);
export const instanceName = z.string().regex(/^dev[0-9]{4,10}$/);
export class ServiceNowError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function authorization(input) {
  const auth = credentials.safeParse(input);
  if (!auth.success) throw new ServiceNowError('credentials', 'Provide valid developer instance credentials.');
  const data = auth.data;
  return data.type === 'basic'
    ? 'Basic ' + Buffer.from(data.username + ':' + data.password).toString('base64')
    : 'Bearer ' + data.token;
}

export function environmentAuth(env) {
  if (env.SERVICENOW_TOKEN) return { type: 'bearer', token: env.SERVICENOW_TOKEN };
  if (env.SERVICENOW_USERNAME && env.SERVICENOW_PASSWORD) {
    return { type: 'basic', username: env.SERVICENOW_USERNAME, password: env.SERVICENOW_PASSWORD };
  }
}

export function incidentStore(instance, directory = stateDir) {
  const name = instanceName.parse(instance);
  const marker = join(directory, name + '.pending');
  const saved = join(directory, name + '.json');
  return {
    async read() {
      try {
        const data = JSON.parse(await readFile(saved, 'utf8'));
        return { ticket: receipt.parse(data.ticket), verified: z.iso.datetime().parse(data.verified),
          source: sourceName.parse(data.source) };
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
      }
    },
    async claim() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(marker, testIncident.correlation_id, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw new ServiceNowError('uncertain', 'A previous create is pending. Use Check status to reconcile it.');
      }
    },
    async release() {
      await unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error; });
    },
    async record(ticket, source = 'mcp') {
      const data = { ticket: receipt.parse(ticket), verified: new Date().toISOString(), source: sourceName.parse(source) };
      const prior = await this.read();
      if (prior && prior.ticket.sys_id !== data.ticket.sys_id) {
        throw new ServiceNowError('conflict', 'A different incident is already linked to this developer instance.');
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = saved + '.' + randomUUID();
      await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
      await rename(temp, saved);
      await this.release();
      return data;
    },
  };
}

// All requests use the configured developer hostname. Tool callers cannot supply a URL, query or ticket text.
export function incidentApi({ instance, auth, directory, request = fetch }) {
  const endpoint = new URL('https://' + instanceName.parse(instance) + '.service-now.com/api/now/table/incident');
  const store = incidentStore(instance, directory);

  async function call(create = false) {
    const url = new URL(endpoint);
    url.searchParams.set('sysparm_fields', fields);
    url.searchParams.set('sysparm_display_value', 'false');
    url.searchParams.set('sysparm_exclude_reference_link', 'true');
    if (!create) {
      url.searchParams.set('sysparm_query', 'correlation_id=' + testIncident.correlation_id);
      url.searchParams.set('sysparm_limit', '2');
    }
    const headers = { Accept: 'application/json' };
    if (auth) headers.Authorization = authorization(auth);
    if (create) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await request(url, { method: create ? 'POST' : 'GET', headers, redirect: 'error',
        signal: AbortSignal.timeout(10000), body: create ? JSON.stringify(testIncident) : undefined });
    } catch {
      throw new ServiceNowError('network', 'The developer API was unreachable. Check whether the instance is awake.');
    }
    if (response.status === 401) throw new ServiceNowError('unauthorized', 'ServiceNow requires valid instance credentials (HTTP 401).');
    if (response.status === 403) throw new ServiceNowError('forbidden', 'The instance denied incident access (HTTP 403).');
    if (!response.ok) throw new ServiceNowError('upstream', 'ServiceNow returned HTTP ' + response.status + '.');
    if (!auth) throw new ServiceNowError('credentials', 'The test requires authenticated instance access.');
    const data = await response.json().catch(() => null);
    const parsed = (create ? receipt : z.array(receipt).max(2)).safeParse(data?.result);
    if (!parsed.success) throw new ServiceNowError('invalid', 'Could not verify the incident fields or correlation ID.');
    if (create) return parsed.data;
    if (parsed.data.length > 1) throw new ServiceNowError('conflict', 'Multiple test incidents matched. Review them in ServiceNow.');
    return parsed.data[0] ?? null;
  }

  async function lookup() {
    const ticket = await call();
    const prior = await store.read();
    if (prior && prior.ticket.sys_id !== ticket?.sys_id) {
      throw new ServiceNowError('conflict', 'The saved test incident no longer matches. Check access before retrying.');
    }
    if (!ticket) return { action: 'absent', ticket: null };
    return { action: 'found', ...await store.record(ticket) };
  }

  async function ensure() {
    const current = await lookup();
    if (current.ticket) return current;
    await store.claim();
    // Recheck if another process completed between our initial lookup and lock acquisition.
    const next = await lookup().catch(async error => {
      await store.release();
      throw error;
    });
    if (next.ticket) return next;
    let created;
    try {
      created = await call(true);
    } catch (error) {
      if (['unauthorized', 'forbidden'].includes(error.code)) {
        await store.release();
        throw error;
      }
      // A timed-out write may have committed. Never blindly issue a second POST.
      const check = await lookup();
      if (check.ticket) return check;
      throw new ServiceNowError('uncertain', 'Creation could not be verified. Use Check status before any further writes.');
    }
    const result = await lookup();
    if (result.ticket?.sys_id !== created.sys_id) {
      throw new ServiceNowError('uncertain', 'The write was accepted but could not be verified. Check status again.');
    }
    return { ...result, action: 'created' };
  }
  return { lookup, ensure };
}
