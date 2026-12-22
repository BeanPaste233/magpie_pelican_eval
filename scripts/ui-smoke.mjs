// Optional local browser smoke test for the page UI. It is not part of the
// default node:test suite because it needs Chrome and playwright-core.
// Usage: node scripts/ui-smoke.mjs [chrome path] [--screenshots]
import { chromium } from 'playwright-core';
import http from 'node:http';
import { listenHTTP } from '../test/helpers/ports.mjs';
import { makeHarness, waitFor } from '../test/helpers/harness.mjs';

const args = process.argv.slice(2);
const chrome = args.find((arg) => !arg.startsWith('--')) || process.env.CHROME_PATH ||
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');
const screenshots = args.includes('--screenshots');
const cleanups = [];
const t = { after: (fn) => cleanups.push(fn) };
let browser;
try {
  const h = await makeHarness(t);
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 890 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(h.base + '/?theme=light', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#account-list input[type=checkbox]').length === 3);
  const headings = await page.locator('main h2, .threshold-row h3').allTextContents();
  if (headings.join('/') !== '调度联动/鹈鹕测试配置/评分阈值/周期测试/测试结果/账号状态') throw new Error('unexpected layout: ' + headings.join('/'));
  if (await page.locator('#test-config input[type=checkbox]').count()) throw new Error('account checkboxes in configuration');
  if (await page.locator('#model-select').isDisabled()) throw new Error('model selection requires an account');
  if (await page.locator('#admin-fields').isVisible()) throw new Error('configured key field should be collapsed');
  await page.click('#admin-toggle');
  await page.locator('#admin-key').waitFor();
  await page.click('#admin-toggle');
  const badge = await page.locator('#admin-badge').textContent();
  if (!badge.includes('已配置')) throw new Error('admin badge: ' + badge);

  const checks = page.locator('#account-list input');
  if (await checks.nth(2).isEnabled()) throw new Error('wrong provider allowed');
  await page.check('#select-all');
  if (await page.locator('#account-list input:checked').count() !== 2) throw new Error('matching selection failed');
  await page.selectOption('#effort-select', 'medium');
  if (await checks.nth(1).isEnabled() || await checks.nth(1).isChecked()) throw new Error('incompatible effort allowed');
  await page.selectOption('#model-select', 'chatgpt-api/gpt-5.5');
  if (await checks.first().isChecked() || await checks.nth(2).isDisabled() || await page.isEnabled('#start-btn')) throw new Error('stale selection');
  await page.selectOption('#model-select', 'codex/gpt-5.5');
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

  await page.keyboard.press('Escape');
  await page.waitForSelector('#review-panel', { state: 'hidden' });
  // Simulate a manual re-enable in Magpie; the page polls every 2 seconds.
  h.fake.setOn('codex/acct-a', true);
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  await page.getByRole('button', { name: '重新应用' }).click();
  await page.waitForFunction(() => !document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('reapply did not turn acct-a off');

  // Open the same result again and restore the official On flag.
  await page.getByRole('button', { name: '查看 / 评分' }).click();
  await page.frameLocator('#review-preview').locator('svg circle').waitFor();
  await page.screenshot({ path: '.test-tmp/ui-dialog.png' });
  await page.fill('#score-number', '90');
  await page.fill('#score-note', '复测通过');
  await page.click('#score-save');
  await page.waitForFunction(() => document.querySelector('#score-feedback')?.textContent.includes('评分已保存'), null, { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('可调度'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== true) throw new Error('score 90 did not restore account');
  if (h.fake.adminCalls.at(-1).action !== 'on') throw new Error('admin on not called');

  await page.click('#review-close');
  await page.waitForSelector('#review-panel', { state: 'hidden' });
  await page.fill('#threshold-input', '');
  await page.click('#threshold-save');
  if (await page.getAttribute('#threshold-save', 'data-armed') === '1') throw new Error('empty threshold accepted');
  await page.fill('#threshold-input', '65');
  await page.click('#threshold-save');
  if ((await h.getState()).threshold !== 60) throw new Error('threshold changed without confirmation');
  await page.fill('#threshold-input', '70');
  if (await page.getAttribute('#threshold-save', 'data-armed') === '1') throw new Error('confirmation carried over');
  if (await page.inputValue('#threshold-range') !== '70') throw new Error('threshold controls out of sync');
  await page.click('#threshold-save');
  await page.click('#threshold-save');
  await page.waitForFunction(() => document.querySelector('#threshold-feedback').textContent.includes('阈值已保存'));
  if ((await h.getState()).threshold !== 70) throw new Error('threshold not persisted');
  await page.check('#select-all');
  await page.click('#start-btn');
  await page.waitForFunction(() => document.querySelector('#run-summary').textContent === '2 项待评分');
  if (h.fake.chatCalls.length !== 3) throw new Error('batch did not run on both matched accounts');
  await page.click('#refresh');
  await page.waitForSelector('#threshold-feedback', { state: 'hidden' });
  if (screenshots) {
    // Mock replies take milliseconds: use a demo timing range for normal badges.
    await page.fill('#expected-seconds', '30');
    await page.locator('#expected-seconds').press('Tab');
    await waitFor(async () => (await h.getState()).expectedSeconds === 30);
    await page.waitForFunction(() => [...document.querySelectorAll('.run-item .pill')].filter((el) => el.textContent === '耗时正常').length >= 2);
    await page.click('#refresh');
    await page.waitForSelector('#timing-feedback', { state: 'hidden' });
    await page.screenshot({ path: 'docs/screenshots/ui-smoke.png', fullPage: true });
  }
  await page.goto(h.base + '/?theme=dark');
  await page.waitForSelector('.account-item');
  if (screenshots) {
    await page.selectOption('#effort-select', 'high');
    await page.check('#select-all');
    await page.screenshot({ path: 'docs/screenshots/ui-dark.png', fullPage: true });
    await page.uncheck('#select-all');
  }
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 860 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('horizontal overflow at ' + width);
    if (width === 390) await page.screenshot({ path: '.test-tmp/ui-mobile.png', fullPage: true });
  }
  await page.locator('.run-item button').first().click();
  await page.frameLocator('#review-preview').locator('svg circle').waitFor();
  if (await page.locator('#review-panel').evaluate((el) => el.scrollWidth > el.clientWidth)) throw new Error('mobile dialog overflow');
  await page.click('#review-close');
  await page.check('#select-all');
  await page.click('#start-btn');
  await page.click('#toggle-runs');
  if (await page.locator('.run-item').count() !== 5) throw new Error('history was not expanded');
  await page.click('#toggle-runs');
  if (await page.locator('.run-item').count() !== 3) throw new Error('history was not collapsed');
  if (errors.length) throw new Error('browser console errors: ' + errors.join(' | '));

  // A fresh installation has no key, no test history and may have no accounts.
  const empty = await makeHarness(t, { accounts: [], adminKey: '' });
  const first = await browser.newPage({ viewport: { width: 320, height: 720 } });
  await first.emulateMedia({ colorScheme: 'light' });
  await first.goto(empty.base);
  await first.locator('html[data-theme=light]').waitFor({ timeout: 3000 });
  await first.emulateMedia({ colorScheme: 'dark' });
  await first.locator('html[data-theme=dark]').waitFor({ timeout: 3000 });
  await first.locator('#admin-key').waitFor({ timeout: 8000 });
  await first.locator('#admin-fields summary').click();
  if (await first.isEnabled('#start-btn') || await first.isEnabled('#model-select') || await first.isEnabled('#select-all')) throw new Error('empty state controls active');
  if (await first.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('key setup overflow');
  await first.fill('#admin-key', 'test-admin-key');
  await first.click('#admin-save');
  await first.locator('#admin-fields').waitFor({ state: 'hidden', timeout: 8000 });
  await first.close();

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
    // The launcher has already navigated to the service. Its URL can have
    // an older theme than the host by the time the new document is ready.
    window.hostTheme = { dark: true, tokens: { accent: '#c2b3ff' } };
    window.addEventListener('message', ({ source, data }) => {
      if (source !== iframe.contentWindow || data?.magpie !== 1 || data.method !== 'theme') return;
      source.postMessage({ magpie: 1, id: data.id, result: window.hostTheme }, '*');
    });
    iframe.src = '/?theme=light';
    iframe.style.width = '1200px';
    iframe.style.height = '900px';
    document.body.append(iframe);
  });
  const sandbox = parent.frameLocator('#sandboxed');
  await sandbox.locator('#account-list input').first().waitFor({ timeout: 8000 });
  const sandboxAccounts = await sandbox.locator('#account-list input').count();
  if (sandboxAccounts !== 3) throw new Error('sandboxed page account count: ' + sandboxAccounts);
  const root = sandbox.locator('html');
  const expectTheme = async (name, accent) => {
    await sandbox.locator('html[data-theme=' + name + ']').waitFor({ timeout: 3000 });
    const actual = await root.evaluate((el) => getComputedStyle(el).getPropertyValue('--accent').trim());
    if (actual !== accent) throw new Error('incorrect theme accent: ' + actual);
  };
  const pushTheme = (theme) => parent.evaluate((data) => {
    window.hostTheme = data;
    document.querySelector('iframe').contentWindow.postMessage({ magpie: 1, event: 'theme', data }, '*');
  }, theme);
  await expectTheme('dark', '#c2b3ff');
  await sandbox.locator('#select-all').check();
  await sandbox.locator('#run-count').fill('3');
  await pushTheme({ dark: false, wall: true, tokens: { accent: '#336699', pane: '#ffffffcc' } });
  await expectTheme('light', '#336699');
  if (await sandbox.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)')) throw new Error('host wallpaper hidden');
  if (!(await sandbox.locator('#select-all').isChecked()) || await sandbox.locator('#run-count').inputValue() !== '3') throw new Error('theme reset configuration');
  await sandbox.getByRole('button', { name: '查看 / 评分' }).first().click({ timeout: 8000 });
  await sandbox.frameLocator('#review-preview').locator('svg circle').waitFor({ timeout: 8000 });
  await sandbox.locator('#score-note').fill('未保存的评分备注');
  await pushTheme({ dark: true });
  await expectTheme('dark', '#a5b4fc');
  if (await sandbox.locator('#score-note').inputValue() !== '未保存的评分备注') throw new Error('theme reset active review');
  // Only the hosting window may supply themes, never the model preview.
  await sandbox.frameLocator('#review-preview').locator('body').evaluate(() => {
    window.parent.postMessage({ magpie: 1, event: 'theme', data: { dark: false } }, '*');
  });
  await root.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expectTheme('dark', '#a5b4fc');
  // A sandbox without allow-forms blocks native form submits in real Magpie.
  // Saving must work from a script action and must apply the score to the gateway.
  await sandbox.locator('#score-number').fill('30');
  const adminBeforeSandbox = h.fake.adminCalls.length;
  await sandbox.locator('#score-save').click({ timeout: 8000 });
  await sandbox.locator('#score-feedback').filter({ hasText: '评分已保存' }).waitFor({ timeout: 8000 });
  await sandbox.locator('#account-list').filter({ hasText: '已退出调度' }).waitFor({ timeout: 8000 });
  const sandboxState = await h.getState();
  const scoredInSandbox = sandboxState.runs.find((r) => r.reviewScore === 30 && r.reviewState === 'degraded');
  if (!scoredInSandbox) throw new Error('sandbox save did not persist score');
  const scoredAccount = sandboxState.accounts.find((a) => a.pin === scoredInSandbox.accountPin);
  if (!scoredAccount || scoredAccount.on !== false || scoredAccount.note !== '未保存的评分备注') throw new Error('sandbox score did not apply');
  if (h.fake.adminCalls.length !== adminBeforeSandbox + 1 || h.fake.adminCalls.at(-1).action !== 'off') throw new Error('sandbox save did not switch the gateway account');
  await sandbox.locator('#review-close').click({ timeout: 8000 });
  await parent.evaluate(() => {
    window.hostTheme = { dark: false };
    document.querySelector('iframe').contentWindow.postMessage({ magpie: 1, event: 'visibility', data: { visible: true } }, '*');
  });
  await expectTheme('light', '#4f46e5');
  if (await sandbox.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor !== 'rgb(244, 244, 246)')) throw new Error('stale theme after returning');
  await parent.close();

  // A reasoning model may think for a long time before its first visible token.
  const slow = await makeHarness(t);
  let releaseThinking, releaseAnswer;
  const thinkingGate = new Promise((resolve) => { releaseThinking = resolve; });
  const answerGate = new Promise((resolve) => { releaseAnswer = resolve; });
  t.after(() => { releaseThinking(); releaseAnswer(); });
  let routedNow = false;
  slow.fake.setChatHandler(async (call, res) => {
    routedNow = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' });
    res.write(': waiting for the model\n\n');
    await thinkingGate;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '正在思考' } }] }) + '\n\n');
    await answerGate;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '模拟回答' }, finish_reason: 'stop' }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  slow.fake.setRouteHandler((req, res, url) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ session: url.searchParams.get('session'), seq: 2, route: routedNow ? {
      id: 8, asked: 'codex/gpt-5.5', model: 'codex/gpt-5.5', effort: 'high', ttft_ms: 0, done: false,
      tries: [{ model: 'codex/gpt-5.5', effort: 'high', done: false, who: 'private@example.com' }],
    } : null }));
  });
  const slowPage = await browser.newPage({ viewport: { width: 900, height: 700 } });
  slowPage.setDefaultTimeout(8000);
  await slowPage.goto(slow.base + '/?theme=light');
  await slowPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await slowPage.click('#start-btn');
  await slowPage.waitForFunction(() => document.querySelector('.run-progress')?.textContent.includes('已路由至 codex/gpt-5.5'));
  const routedText = await slowPage.locator('.run-progress').textContent();
  if (!routedText.includes('等待模型首字') || !routedText.includes('已用时')) throw new Error('missing routed progress: ' + routedText);
  if (await slowPage.locator('.run-progress').textContent().then((x) => x.includes('private@example.com'))) throw new Error('leaked route identity');
  releaseThinking();
  await slowPage.waitForFunction(() => document.querySelector('.run-progress')?.textContent.includes('模型思考中'));
  await slowPage.screenshot({ path: '.test-tmp/ui-progress.png' });
  if (await slowPage.getByRole('button', { name: '查看 / 评分' }).count()) throw new Error('run finished before visible output');
  releaseAnswer();
  await slowPage.waitForFunction(() => document.querySelector('#runs-list')?.textContent.includes('待评分'));
  if (await slowPage.locator('.run-progress').count()) throw new Error('progress not cleared after completion');
  await slowPage.close();

  // Concurrency is adjustable in the top card; timing warnings are advisory.
  const parallel = await makeHarness(t);
  const releaseParallel = [];
  let parallelStarted = 0;
  let bothArrived;
  const bothStreams = new Promise((resolve) => { bothArrived = resolve; });
  t.after(() => { for (const release of releaseParallel.splice(0)) release(); });
  parallel.fake.setChatHandler(async (call, res) => {
    parallelStarted++;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' });
    res.write(': waiting for the model\n\n');
    if (parallelStarted === 2) bothArrived();
    await new Promise((resolve) => releaseParallel.push(resolve));
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '模拟并发回答' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    res.end();
  });
  const parallelPage = await browser.newPage({ viewport: { width: 1280, height: 980 } });
  parallelPage.setDefaultTimeout(8000);
  await parallelPage.goto(parallel.base + '/?theme=light');
  await parallelPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  const changeSetting = async (selector, value) => {
    await parallelPage.locator(selector).fill(String(value));
    await parallelPage.locator(selector).press('Tab');
  };
  await changeSetting('#concurrency-input', 2);
  await waitFor(async () => (await parallel.getState()).concurrency === 2);
  await parallelPage.waitForFunction(() => document.querySelector('#execution-feedback').textContent.includes('并发数已保存'));
  await changeSetting('#expected-seconds', 2);
  await waitFor(async () => (await parallel.getState()).expectedSeconds === 2);
  await changeSetting('#tolerance-seconds', 1);
  await waitFor(async () => (await parallel.getState()).toleranceSeconds === 1);
  await parallelPage.waitForFunction(() => document.querySelector('#timing-help').textContent.includes('1–3 秒内初判正常'));
  await parallelPage.selectOption('#model-select', 'codex/gpt-5.5');
  await parallelPage.check('#select-all');
  if (await parallelPage.locator('#account-list input:checked').count() !== 2) throw new Error('concurrency selection count');
  await parallelPage.click('#start-btn');
  await bothStreams;
  await parallelPage.waitForFunction(() => document.querySelectorAll('.run-progress').length === 2);
  if (parallelStarted !== 2) throw new Error('requests did not run concurrently');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  for (const release of releaseParallel.splice(0)) release();
  await parallelPage.waitForFunction(() => [...document.querySelectorAll('.run-item .pill')].filter((el) => el.textContent === '耗时正常').length === 2);
  let parallelState = await parallel.getState();
  if (parallel.fake.adminCalls.length !== 0 || parallelState.accounts.some((a) => a.score !== null || a.state !== 'schedulable')) throw new Error('timing hint changed an account automatically');
  await changeSetting('#expected-seconds', 1);
  await waitFor(async () => (await parallel.getState()).expectedSeconds === 1);
  await changeSetting('#tolerance-seconds', 0);
  await waitFor(async () => (await parallel.getState()).toleranceSeconds === 0);
  await parallelPage.waitForFunction(() => [...document.querySelectorAll('.run-item .pill')].filter((el) => el.textContent === '疑似降智 · 偏慢').length === 2);
  await parallelPage.screenshot({ path: '.test-tmp/ui-concurrency-timing.png' });
  parallelState = await parallel.getState();
  if (parallel.fake.adminCalls.length !== 0 || parallelState.accounts.some((a) => a.score !== null || a.state !== 'schedulable')) throw new Error('slow timing hint should not auto-switch accounts');
  await parallelPage.locator('.run-item').filter({ hasText: '疑似降智 · 偏慢' }).first().getByRole('button', { name: '查看 / 评分' }).click();
  await parallelPage.locator('#review-panel').waitFor({ state: 'visible' });
  const timingMeta = await parallelPage.locator('#review-meta').textContent();
  if (!timingMeta.includes('耗时初判') || !timingMeta.includes('高于正常范围 1–1 秒')) throw new Error('review missing timing hint: ' + timingMeta);
  await parallelPage.close();

  // Periodic retests are configured at the top, run as pending reviews and stop cleanly.
  const scheduleClock = { now: Date.UTC(2026, 11, 22, 7, 0, 0) };
  const scheduled = await makeHarness(t, { now: () => scheduleClock.now });
  const scheduledPage = await browser.newPage({ viewport: { width: 1280, height: 1180 } });
  scheduledPage.setDefaultTimeout(8000);
  await scheduledPage.goto(scheduled.base + '/?theme=light');
  await scheduledPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  if (await scheduledPage.locator('#schedule-status').textContent() !== '未启用') throw new Error('schedule should default to off');
  if ((await scheduledPage.locator('#schedule-summary').textContent()).includes('每账号')) throw new Error('unconfigured schedule summary');
  await scheduledPage.check('#schedule-enabled');
  await scheduledPage.click('#schedule-save');
  await scheduledPage.waitForFunction(() => document.querySelector('#schedule-feedback').textContent.includes('请先在下方'));
  if ((await scheduled.getState()).schedule.enabled) throw new Error('schedule enabled without targets');
  await scheduledPage.selectOption('#model-select', 'codex/gpt-5.5');
  await scheduledPage.selectOption('#effort-select', 'high');
  await scheduledPage.fill('#run-count', '2');
  await scheduledPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await scheduledPage.fill('#schedule-interval', '1');
  await scheduledPage.click('#schedule-save');
  await waitFor(async () => (await scheduled.getState()).schedule.enabled === true);
  await scheduledPage.waitForFunction(() => document.querySelector('#schedule-feedback').textContent.includes('周期测试已启用'));
  let scheduleState = await scheduled.getState();
  const oneHour = 60 * 60 * 1000;
  if (scheduleState.schedule.intervalMinutes !== 60 || scheduleState.schedule.nextRunAt !== scheduleClock.now + oneHour) throw new Error('schedule deadline saved incorrectly');
  if (scheduleState.schedule.modelId !== 'codex/gpt-5.5' || scheduleState.schedule.effort !== 'high' || scheduleState.schedule.count !== 2) throw new Error('schedule snapshot not saved');
  if (scheduleState.schedule.targets.join(',') !== 'codex/acct-a') throw new Error('schedule targets not saved');
  if (scheduleState.runs.length !== 0 || scheduled.fake.chatCalls.length !== 0) throw new Error('schedule should not run before due');
  const summary = await scheduledPage.locator('#schedule-summary').textContent();
  if (!summary.includes('每 1 小时') || !summary.includes('Codex A') || !summary.includes('GPT-5.5') || !summary.includes('high') || !summary.includes('每账号 2 次')) throw new Error('unexpected schedule summary: ' + summary);
  if (await scheduledPage.locator('#schedule-status').textContent() !== '已启用' || !(await scheduledPage.locator('#schedule-next').textContent()).includes('下次预计')) throw new Error('enabled schedule status missing');
  scheduleClock.now += oneHour;
  const cycle = await scheduled.svc.tickSchedule();
  if (!cycle.ok || cycle.created !== 2) throw new Error('scheduled cycle did not enqueue: ' + JSON.stringify(cycle));
  await scheduledPage.waitForFunction(() => document.querySelector('#run-total').textContent === '2');
  await scheduledPage.waitForFunction(() => [...document.querySelectorAll('.run-item')].length === 2 && [...document.querySelectorAll('.run-item')].every((el) => el.textContent.includes('周期') && el.textContent.includes('待评分')));
  scheduleState = await scheduled.getState();
  if (scheduleState.runs.some((r) => r.source !== 'schedule' || r.reviewedAt !== null || r.reviewScore !== null)) throw new Error('periodic runs should await manual review');
  if (scheduled.fake.adminCalls.length !== 0 || scheduleState.accounts.some((a) => a.score !== null || a.state !== 'schedulable')) throw new Error('periodic runs should not change accounts');
  await scheduledPage.screenshot({ path: '.test-tmp/ui-schedule.png', fullPage: true });
  await scheduledPage.locator('.run-item').first().getByRole('button', { name: '查看 / 评分' }).click();
  await scheduledPage.locator('#review-panel').waitFor({ state: 'visible' });
  const scheduledMeta = await scheduledPage.locator('#review-meta').textContent();
  if (!scheduledMeta.includes('周期测试')) throw new Error('review missing periodic source');
  await scheduledPage.locator('#review-close').click();
  await scheduledPage.uncheck('#schedule-enabled');
  if (!(await scheduledPage.locator('#schedule-save').textContent()).includes('停止周期测试')) throw new Error('stop label not shown');
  await scheduledPage.click('#schedule-save');
  await waitFor(async () => (await scheduled.getState()).schedule.enabled === false);
  await scheduledPage.waitForFunction(() => document.querySelector('#schedule-status').textContent === '未启用' && document.querySelector('#schedule-feedback').textContent.includes('周期测试已停止'));
  scheduleState = await scheduled.getState();
  if (scheduleState.schedule.nextRunAt !== null || scheduleState.runs.length !== 2 || scheduleState.runs.some((r) => r.status !== 'done')) throw new Error('disabling lost completed periodic results');
  // Switching to minutes converts the saved one hour to 60; one minute itself is accepted.
  await scheduledPage.selectOption('#schedule-unit', 'minutes');
  if (await scheduledPage.inputValue('#schedule-interval') !== '60') throw new Error('hour to minute conversion failed');
  await scheduledPage.fill('#schedule-interval', '1');
  await scheduledPage.check('#schedule-enabled');
  await scheduledPage.click('#schedule-save');
  await waitFor(async () => { const s = await scheduled.getState(); return s.schedule.enabled && s.schedule.intervalMinutes === 1 && s.schedule.nextRunAt === scheduleClock.now + 60 * 1000; });
  await scheduledPage.waitForFunction(() => document.querySelector('#schedule-summary').textContent.includes('每 1 分钟'));
  await scheduledPage.uncheck('#schedule-enabled');
  await scheduledPage.click('#schedule-save');
  await waitFor(async () => (await scheduled.getState()).schedule.enabled === false);
  await scheduledPage.close();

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
  await listenHTTP(proxy);
  try {
    const sub = await browser.newPage();
    await sub.goto('http://127.0.0.1:' + proxy.address().port + prefix + '/?theme=light');
    await sub.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3, null, { timeout: 8000 });
    const buttonColor = await sub.evaluate(() => getComputedStyle(document.querySelector('#start-btn')).borderRadius);
    if (buttonColor !== '8px') throw new Error('relative CSS under prefix did not load: ' + buttonColor);
    if (badProxyRequests.length) throw new Error('requests escaped prefix: ' + badProxyRequests.join(', '));
    await sub.close();
  } finally { await new Promise((resolve) => proxy.close(resolve)); }

  console.log('UI smoke passed: key setup, configuration, matching accounts, batch, history, review, gate, threshold, responsive layout, live themes, sandbox, concurrency, timing, periodic schedule, proxy.');
  console.log('Runs:', h.fake.chatCalls.length, 'admin calls:', h.fake.adminCalls.map((x) => x.action).join(','));
} finally {
  try { await browser?.close(); } catch {}
  for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
}
