// Read-only browser regression checks against this repository's local drill.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const field = process.env.FIELD_ASSIST_ROOT || fileURLToPath(new URL('../../../field-assist', import.meta.url));
const { chromium } = createRequire(resolve(field, 'package.json'))('playwright');
const source = 'http://127.0.0.1:4173/';
const response = await fetch(source + 'api/p0/reliability', { redirect: 'error' });
assert(response.ok);
const { reliability } = await response.json();
const visit = reliability.cases.find(c => c.kind === 'visit' && c.state === 'recovered' && c.acknowledged_at);
assert(visit, 'Complete the local visit recovery drill before checking the UI.');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 930 }, deviceScaleFactor: 1 });
  await page.route('**/*', route => route.request().url().startsWith(source) ? route.continue() : route.abort());
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  page.setDefaultTimeout(12_000);
  const capture = async name => {
    if (process.env.SIGNAL_UI_CHECK_DIR) await page.screenshot({path:resolve(process.env.SIGNAL_UI_CHECK_DIR, name + '.png')});
  };
  const noOverflow = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Page overflows');
  await page.goto(source + '#overview');
  await page.locator('#overview-health .service-strip').waitFor();
  await noOverflow();
  await capture('overview');
  await page.locator('#open-search').click();
  await page.locator('#search-input').fill('lab-router-05');
  await page.locator('.search-result').filter({hasText:'lab-router-05'}).first().waitFor();
  await page.keyboard.press('Escape');
  await page.goto(source + '#alerts?case=' + visit.id);
  const article = page.locator('.case-detail');
  await article.getByText('Recovery verified',{exact:true}).waitFor();
  assert((await article.innerText()).includes('Acknowledged'));
  await noOverflow();
  await capture('alerts');
  await article.getByText('View trace',{exact:false}).first().click();
  await page.locator('#detail-body').getByText(visit.first_trace, {exact:true}).waitFor();
  assert(page.url().includes('trace=' + visit.first_trace));
  await page.reload();
  await page.locator('#detail-body').getByText(visit.first_trace, {exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await article.getByText('Visit journey',{exact:false}).click();
  const card = page.locator('details[open][data-session-ref="' + visit.journey + '"]');
  await card.getByText('Read verified',{exact:true}).waitFor();
  await card.getByText('HTTP 422',{exact:true}).waitFor();
  await card.scrollIntoViewIfNeeded();
  await capture('journey');
  const restored = reliability.cases.find(c => c.kind === 'availability' && c.state === 'recovered' && c.acknowledged_at);
  if (restored) {
    await page.goto(source + '#alerts?case=' + restored.id);
    await article.getByText('Two consecutive API and database checks passed.',{exact:true}).first().waitFor();
    await capture('recovery');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow();
  await page.goto(source + '#alerts?case=' + visit.id);
  await article.getByText('Visit ' + visit.journey.slice(0,8),{exact:true}).waitFor();
  await article.getByText('Recovery verified',{exact:true}).waitFor();
  await noOverflow();
  await capture('mobile');
  assert.deepEqual(errors, []);
  console.log('Passed · overview, device search, alert history, trace reload, linked visit, desktop and mobile layout.');
} finally { await browser.close(); }
