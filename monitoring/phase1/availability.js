// Observe and acknowledge a local test outage. This script never stops or starts services.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const origin = 'http://127.0.0.1:4173';
const field = process.env.FIELD_ASSIST_ROOT || fileURLToPath(new URL('../../../field-assist', import.meta.url));
const { chromium } = createRequire(resolve(field, 'package.json'))('playwright');
const env = parseEnv(await readFile(new URL('../../.env.network-pulse', import.meta.url), 'utf8'));
const state = async () => {
  const response = await fetch(origin + '/api/p0/reliability', { redirect:'error', signal:AbortSignal.timeout(5000) });
  assert.equal(response.status,200);
  return (await response.json()).reliability;
};
const prior = await state();
assert.equal(prior.status,'reachable');
assert(!prior.cases.some(c => c.kind === 'availability' && !c.recovered_at));
const seen = new Set(prior.cases.map(c => c.id));
const start = Date.now();
const browser = await chromium.launch({ channel: 'chrome', headless:true });
try {
  const page = await browser.newPage({ viewport: {width:1440,height:960} });
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
  page.setDefaultTimeout(16000);
  await page.goto(origin + '/#overview');
  await page.locator('#overview-health .service-strip').waitFor();
  console.log('Watching the local health checks. Ready for a controlled interruption.');
  let count = -1, id, verifying = false;
  while (Date.now() - start < 180000) {
    const r = await state();
    const incidents = r.cases.filter(c => !seen.has(c.id) && c.kind === 'availability');
    assert(incidents.length <= 1);
    const c = incidents[0];
    if (count !== r.probe.failures) {
      count = r.probe.failures;
      console.log(r.probe.observed_at, r.status, count, 'misses');
    }
    if (count === 1) assert(!c);
    if (count >= 2 && !id && c?.alerts[0]?.status === 'delivered') {
      id = c.id;
      assert.equal(c.alerts.length,1);
      assert.equal(c.opened_at, r.probe.first_failure);
      assert.equal(r.status,'unreachable');
      assert((await (await fetch(origin + '/healthz')).json()).ready);
      const link = page.locator('#overview-health .signal-warning').filter({ hasText:'Field Assist unavailable' });
      await link.waitFor();
      if (process.env.SIGNAL_UI_CHECK_DIR) await page.screenshot({path:resolve(process.env.SIGNAL_UI_CHECK_DIR,'outage.png')});
      await link.click();
      assert(page.url().endsWith('case=' + id));
      await page.locator('.case-detail').getByText('Opening alert delivered',{exact:true}).waitFor();
      await page.locator('#pulse-login input[name="password"]').fill(env.PULSE_OPERATOR_PASSWORD);
      await page.locator('#pulse-login button').click();
      await page.getByRole('button',{name:'Acknowledge',exact:true}).click();
      await page.locator('.case-events').getByText('Acknowledged',{exact:true}).waitFor();
      console.log('Outage visible in Overview and Alerts · delivery and operator acknowledgement verified ·', id);
    }
    if (id && r.probe.successes === 1) {
      assert.equal(c.state,'open');
      if (!verifying) console.log('One passing probe · case still active');
      verifying = true;
    }
    if (id && c.state === 'recovered' && c.alerts.every(a => a.status === 'delivered')) {
      assert.equal(c.id,id);
      assert(verifying && r.probe.successes >= 2 && c.acknowledged_at);
      assert.deepEqual(c.alerts.map(a=>a.phase), ['opened','recovered']);
      await page.locator('.case-events').getByText('Recovery alert delivered',{exact:true}).waitFor();
      if (process.env.SIGNAL_UI_CHECK_DIR) await page.screenshot({path:resolve(process.env.SIGNAL_UI_CHECK_DIR,'recovery.png')});
      console.log('Recovered ·', id, c.opened_at, c.recovered_at, '· opening and recovery delivered once');
      break;
    }
    await delay(800);
  }
  assert(verifying && Date.now() - start < 180000,'Expected a complete outage and two successful probes.');
} finally { await browser.close(); }
