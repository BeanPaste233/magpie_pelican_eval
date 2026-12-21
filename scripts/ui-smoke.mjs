// Optional local browser smoke test for the page UI. It is not part of the
// default node:test suite because it needs Chrome and playwright-core.
// Usage: node scripts/ui-smoke.mjs [chrome.exe path]
import { chromium } from 'playwright-core';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import { makeHarness } from '../test/helpers/harness.mjs';

const chrome = process.argv[2] || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const cleanups = [];
const t = { after: (fn) => cleanups.push(fn) };
let browser;
try {
  const h = await makeHarness(t);
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1320, height: 1100 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(h.base + '/?theme=light', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#account-checks input[type=checkbox]').length === 3);
  const badge = await page.locator('#admin-badge').textContent();
  if (!badge.includes('已配置')) throw new Error('admin badge: ' + badge);

  await page.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  const modelOptions = await page.locator('#model-select option').allTextContents();
  if (!modelOptions.some((x) => x.includes('codex/gpt-5.5'))) throw new Error('model options missing: ' + JSON.stringify(modelOptions));
  await page.selectOption('#model-select', 'codex/gpt-5.5');
  const efforts = await page.locator('#effort-select option').allTextContents();
  if (!efforts.includes('high')) throw new Error('effort options missing: ' + JSON.stringify(efforts));
  await page.selectOption('#effort-select', 'high');
  await page.click('#start-btn');
  await page.waitForFunction(() => document.querySelector('#runs-list')?.textContent.includes('待评分'), null, { timeout: 8000 });

  const runCall = h.fake.chatCalls[0];
  if (runCall.headers['x-magpie-account'] !== 'codex/acct-a' || runCall.body.reasoning_effort !== 'high') throw new Error('bad run call');
  await page.locator('#runs-list .run-item', { hasText: '待评分' }).getByRole('button', { name: '查看 / 评分' }).click();
  await page.waitForSelector('#review-panel:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#review-preview')?.srcdoc?.includes('<svg'));
  await page.fill('#score-number', '30');
  await page.fill('#score-note', 'UI smoke: low');
  await page.click('#score-save');
  await page.waitForFunction(() => document.querySelector('#score-feedback')?.textContent.includes('评分已保存'), null, { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('已退出调度'), null, { timeout: 8000 });
  if (h.fake.adminCalls.length !== 1 || h.fake.adminCalls[0].action !== 'off') throw new Error('admin off was not called');
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('fake account should be off');

  // Simulate a manual re-enable in Magpie; the page polls every 2 seconds.
  h.fake.setOn('codex/acct-a', true);
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  await page.getByRole('button', { name: '重新应用' }).click();
  await page.waitForFunction(() => !document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('reapply did not turn acct-a off');

  // Score high through the same review form: it should restore the official On flag.
  await page.fill('#score-number', '90');
  await page.fill('#score-note', 'UI smoke: good');
  await page.click('#score-save');
  await page.waitForFunction(() => document.querySelector('#score-feedback')?.textContent.includes('评分已保存'), null, { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('可调度'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== true) throw new Error('score 90 did not restore account');
  if (h.fake.adminCalls.at(-1).action !== 'on') throw new Error('admin on not called');

  await page.screenshot({ path: 'docs/screenshots/ui-smoke.png', fullPage: true });
  if (errors.length) throw new Error('browser console errors: ' + errors.join(' | '));

  // Magpie frames a page-service page in <iframe sandbox="allow-scripts">,
  // giving it an opaque origin (Origin: null) and keeping its CSP. Verify this
  // mode against a same-origin 404 document used only as a parent.
  const parent = await browser.newPage();
  await parent.goto(h.base + '/__sandbox_parent__');
  await parent.evaluate(() => {
    document.body.replaceChildren();
    const iframe = document.createElement('iframe');
    iframe.id = 'sandboxed';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.src = '/?theme=light';
    document.body.append(iframe);
  });
  const sandbox = parent.frameLocator('#sandboxed');
  await sandbox.locator('#account-checks input').first().waitFor({ timeout: 8000 });
  const sandboxAccounts = await sandbox.locator('#account-checks input').count();
  if (sandboxAccounts !== 3) throw new Error('sandboxed page account count: ' + sandboxAccounts);
  await parent.close();

  // Simulate the magpie web page.service proxy under a path prefix. Every
  // asset and API call must stay relative to the service URL.
  const prefix = '/magpie/_magpie/service/proxytoken';
  const badProxyRequests = [];
  const proxy = http.createServer((req, res) => {
    if (!req.url.startsWith(prefix + '/')) { badProxyRequests.push(req.url); res.writeHead(404); res.end('outside prefix'); return; }
    const upstreamPath = req.url.slice(prefix.length) || '/';
    const headers = { ...req.headers, host: '127.0.0.1:' + h.svc.port };
    if (headers.origin) headers.origin = 'null';
    const up = http.request({ host: '127.0.0.1', port: h.svc.port, path: upstreamPath, method: req.method, headers }, (uro) => {
      res.writeHead(uro.statusCode, uro.headers); uro.pipe(res);
    });
    up.on('error', (error) => { res.writeHead(502); res.end(String(error)); });
    req.pipe(up);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const sub = await browser.newPage();
    await sub.goto('http://127.0.0.1:' + proxy.address().port + prefix + '/?theme=light');
    await sub.waitForFunction(() => document.querySelectorAll('#account-checks input').length === 3, null, { timeout: 8000 });
    const buttonColor = await sub.evaluate(() => getComputedStyle(document.querySelector('#start-btn')).borderRadius);
    if (buttonColor !== '8px') throw new Error('relative CSS under prefix did not load: ' + buttonColor);
    if (badProxyRequests.length) throw new Error('requests escaped prefix: ' + badProxyRequests.join(', '));
    await sub.close();
  } finally { await new Promise((resolve) => proxy.close(resolve)); }

  console.log('UI smoke passed: accounts, model/effort options, run, manual score, off, reapply, restore-on, sandbox-origin page, subpath proxy.');
  console.log('Runs:', h.fake.chatCalls.length, 'admin calls:', h.fake.adminCalls.map((x) => x.action).join(','));
} finally {
  try { await browser?.close(); } catch {}
  for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
}
