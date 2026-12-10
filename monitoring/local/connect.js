import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

const configFile = new URL('../../.env.signoz-local', import.meta.url);
const configText = await readFile(configFile, 'utf8');
const config = parseEnv(configText);
const url = new URL(config.SIGNOZ_URL);
if (url.origin !== 'http://127.0.0.1:8080') {
  throw new Error('The local bootstrap only provisions http://127.0.0.1:8080.');
}

let token;
async function api(path, body) {
  const response = await fetch(new URL(path, url), {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${path.split('?')[0]} returned HTTP ${response.status} (${result.error?.code ?? 'unknown error'}).`);
  return result.data;
}

async function keyWorks(key) {
  const response = await fetch(new URL('/api/v1/service_accounts/me', url), {
    headers: { 'SIGNOZ-API-KEY': key },
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  await response.body?.cancel();
  return response.ok;
}

if (config.SIGNOZ_API_KEY && await keyWorks(config.SIGNOZ_API_KEY)) {
  console.log('The local Signal service account key is valid.');
} else {
  const email = config.SIGNOZ_LOCAL_ADMIN_EMAIL;
  const password = config.SIGNOZ_LOCAL_ADMIN_PASSWORD;
  const params = new URLSearchParams({ email, ref: url.origin });
  const context = await api(`/api/v2/sessions/context?${params}`);
  const org = context.orgs?.find(({ name }) => name === 'BT Signal local');
  if (!org) throw new Error('Allow SigNoz to finish starting the BT Signal local workspace.');
  const session = await api('/api/v2/sessions/email_password', { email, password, orgId: org.id });
  token = session.accessToken;

  const name = 'signal-local-reader';
  const list = await api(`/api/v1/service_accounts?${new URLSearchParams({ query: `name = '${name}'` })}`);
  const account = list.serviceAccounts.find((item) => item.name === name) ?? await api('/api/v1/service_accounts', { name });
  const assigned = await api(`/api/v1/service_accounts/${account.id}/roles`);
  if (!assigned.some((role) => role.name === 'signoz-viewer')) {
    const roles = await api('/api/v1/roles');
    const role = roles.find(({ name }) => name === 'signoz-viewer');
    if (!role) throw new Error('SigNoz viewer role is unavailable.');
    await api('/api/v1/service_account_roles', { serviceAccountId: account.id, roleId: role.id });
  }

  const { key } = await api(`/api/v1/service_accounts/${account.id}/keys`, { name: `signal-${Date.now()}`, expiresAt: 0 });
  if (!key || !await keyWorks(key)) throw new Error('SigNoz rejected the new service account key.');
  const unkeyed = configText.split('\n').filter((line) => !/^SIGNOZ_API_KEY=/.test(line)).join('\n');
  const temporary = new URL(`../../.env.signoz-local.${process.pid}`, import.meta.url);
  await writeFile(temporary, `${unkeyed.trimEnd()}\nSIGNOZ_API_KEY=${key}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, configFile);
  console.log('Created a read-only SigNoz key for Signal in .env.signoz-local.');
}
