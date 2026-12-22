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
const allowFastTimer = (h) => h.call('/api/settings', { minSeconds: 0, maxSeconds: 86400 });
const acct = (state, pin) => state.accounts.find((a) => a.pin === pin);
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
  if (headings.join('/') !== '调度联动/鹈鹕测试配置/评分阈值/限额恢复复测/周期测试/测试结果/账号状态') throw new Error('unexpected layout: ' + headings.join('/'));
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
  await page.waitForFunction(() => {
    const runs = document.querySelector('#runs-list')?.textContent || '';
    const accounts = document.querySelector('#account-list')?.textContent || '';
    return runs.includes('已评分 · 0 分') && runs.includes('耗时超限 · 已降智') && accounts.includes('已退出调度');
  });
  const runCall = h.fake.chatCalls[0];
  if (runCall.headers['x-magpie-account'] !== 'codex/acct-a' || runCall.body.reasoning_effort !== 'high') throw new Error('bad run call');
  let mainState = await h.getState();
  let mainRun = mainState.runs.find((r) => r.id === mainState.runs[0].id);
  if (mainRun.reviewScore !== 0 || mainRun.reviewSource !== 'timing' || mainRun.reviewState !== 'degraded') throw new Error('automatic timing failure missing');
  if (h.fake.adminCalls.length !== 1 || h.fake.adminCalls[0].action !== 'off' || h.fake.account('codex/acct-a').on !== false) throw new Error('automatic timing failure did not stop scheduling');
  await page.locator('#runs-list .result-entry').first().getByRole('button', { name: '查看 / 评分' }).click();
  await page.waitForSelector('#review-panel:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#review-preview')?.srcdoc?.includes('<svg'));
  if (await page.inputValue('#score-number') !== '0') throw new Error('failed timing run should default to zero');
  if (!(await page.locator('#review-status').textContent()).includes('自动评 0 分')) throw new Error('missing automatic degradation explanation');
  if (!(await page.inputValue('#score-note')).includes('自动评 0 分')) throw new Error('missing automatic zero note');
  if (!(await page.locator('#review-meta').textContent()).includes('最短合格时间 60 秒')) throw new Error('review missing threshold reason');
  await page.screenshot({ path: '.test-tmp/ui-auto-time.png' });
  await page.fill('#score-number', '30');
  await page.fill('#score-note', 'UI smoke: low');
  await page.click('#score-save');
  await page.waitForFunction(() => document.querySelector('#score-feedback')?.textContent.includes('评分已保存'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('manual re-score 30 should keep account off');
  if (h.fake.adminCalls.length !== 1) throw new Error('already-off account should not receive another off call');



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
  await page.waitForFunction(() => document.querySelector('#run-total').textContent === '2' && [...document.querySelectorAll('.result-entry .result-main')].filter((el) => el.textContent.includes('已评分 · 0 分')).length === 2);
  if (h.fake.chatCalls.length !== 3) throw new Error('batch did not run on both matched accounts');
  await page.click('#refresh');
  await waitFor(async () => { const s = await h.getState(); return s.runs.length === 3 && s.runs.every((r) => r.status === 'done') && s.runs.filter((r) => r.reviewScore === 0).length === 2 && s.runs.some((r) => r.reviewScore === 90 && r.reviewSource === 'manual'); });
  await page.goto(h.base + '/?theme=dark');
  await page.waitForSelector('.account-item');
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 860 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('horizontal overflow at ' + width);
    if (width === 390) await page.screenshot({ path: '.test-tmp/ui-mobile.png', fullPage: true });
  }
  await page.locator('.result-entry .result-main .result-action button').first().click();
  await page.frameLocator('#review-preview').locator('svg circle').waitFor();
  if (await page.locator('#review-panel').evaluate((el) => el.scrollWidth > el.clientWidth)) throw new Error('mobile dialog overflow');
  await page.click('#review-close');
  await page.check('#select-all');
  await page.click('#start-btn');
  if (await page.locator('.result-entry').count() !== 2) throw new Error('results should be grouped into account entries');
  if (await page.locator('.history-run').count() !== 0) throw new Error('history should start collapsed');
  await page.locator('.result-entry').first().locator('.history-toggle').click();
  if (await page.locator('.history-run').count() !== 2) throw new Error('one account should expand only its own two older runs');
  await page.click('#toggle-runs');
  if (await page.locator('.history-run').count() !== 3 || (await page.getAttribute('#toggle-runs', 'aria-expanded')) !== 'true') throw new Error('expand all history failed');
  await page.click('#toggle-runs');
  if (await page.locator('.history-run').count() !== 0) throw new Error('collapse all history failed');
  if (await page.locator('.result-entry').count() !== 2) throw new Error('account entries changed after history toggles');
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
  await sandbox.locator('#score-number').fill('90');
  const adminBeforeSandbox = h.fake.adminCalls.length;
  await sandbox.locator('#score-save').click({ timeout: 8000 });
  await sandbox.locator('#score-feedback').filter({ hasText: '评分已保存' }).waitFor({ timeout: 8000 });
  await sandbox.locator('#account-list').filter({ hasText: '可调度' }).first().waitFor({ timeout: 8000 });
  await waitFor(async () => {
    const s = await h.getState();
    return s.runs.some((r) => r.reviewScore === 90 && r.reviewSource === 'manual') && h.fake.adminCalls.length === adminBeforeSandbox + 1 ? s : null;
  });
  const sandboxState = await h.getState();
  const scoredInSandbox = sandboxState.runs.find((r) => r.reviewScore === 90 && r.reviewSource === 'manual' && r.reviewState === 'schedulable');
  if (!scoredInSandbox) throw new Error('sandbox save did not persist manual score');
  const scoredAccount = sandboxState.accounts.find((a) => a.pin === scoredInSandbox.accountPin);
  if (!scoredAccount || scoredAccount.on !== true || scoredAccount.note !== '未保存的评分备注') throw new Error('sandbox manual re-score did not restore account');
  if (h.fake.adminCalls.at(-1).action !== 'on') throw new Error('sandbox save did not restore the gateway account');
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
  await allowFastTimer(slow);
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
  await slowPage.waitForFunction(() => document.querySelector('#runs-list')?.textContent.includes('已评分 · 60 分') && document.querySelector('#runs-list')?.textContent.includes('耗时合格 · 默认60分'));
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
  await changeSetting('#min-seconds', 1);
  await waitFor(async () => (await parallel.getState()).minSeconds === 1);
  await changeSetting('#max-seconds', 3);
  await waitFor(async () => (await parallel.getState()).maxSeconds === 3);
  await parallelPage.waitForFunction(() => document.querySelector('#timing-help').textContent.includes('1–3 秒内'));
  await parallelPage.selectOption('#model-select', 'codex/gpt-5.5');
  await parallelPage.check('#select-all');
  if (await parallelPage.locator('#account-list input:checked').count() !== 2) throw new Error('concurrency selection count');
  await parallelPage.click('#start-btn');
  await bothStreams;
  await parallelPage.waitForFunction(() => document.querySelectorAll('.run-progress').length === 2);
  if (parallelStarted !== 2) throw new Error('requests did not run concurrently');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  for (const release of releaseParallel.splice(0)) release();
  await parallelPage.waitForFunction(() => [...document.querySelectorAll('.result-entry .pill')].filter((el) => el.textContent === '耗时合格 · 默认60分').length === 2 && [...document.querySelectorAll('.result-entry .pill')].filter((el) => el.textContent === '已评分 · 60 分').length === 2);
  let parallelState = await parallel.getState();
  if (parallelState.minSeconds !== 1 || parallelState.maxSeconds !== 3) throw new Error('min/max limits not persisted');
  if (parallel.fake.adminCalls.length !== 0 || parallelState.runs.some((r) => r.reviewSource !== 'timing' || r.reviewScore !== 60)) throw new Error('passing durations should auto score 60');
  if (parallelState.accounts.filter((a) => a.score !== null).some((a) => a.score !== 60 || a.state !== 'schedulable' || !a.on)) throw new Error('passing durations should keep accounts schedulable');
  await changeSetting('#min-seconds', 4);
  await parallelPage.waitForFunction(() => document.querySelector('#timing-feedback').textContent.includes('不能小于最短合格时间'));
  if ((await parallel.getState()).maxSeconds !== 3 || (await parallel.getState()).minSeconds !== 1) throw new Error('invalid min/max range was saved');
  await parallelPage.click('#refresh');
  await parallelPage.waitForFunction(() => document.querySelector('#timing-feedback').textContent === '');
  if ((await parallel.getState()).minSeconds !== 1 || await parallelPage.inputValue('#min-seconds') !== '1') throw new Error('refresh should restore saved timing limits after invalid input');
  await parallelPage.screenshot({ path: '.test-tmp/ui-concurrency-timing.png' });
  await parallelPage.locator('.result-entry').filter({ hasText: '耗时合格 · 默认60分' }).first().getByRole('button', { name: '查看 / 评分' }).click();
  await parallelPage.locator('#review-panel').waitFor({ state: 'visible' });
  if (!(await parallelPage.locator('#review-meta').textContent()).includes('默认评 60 分')) throw new Error('review missing automatic pass reason');
  if (await parallelPage.inputValue('#score-number') !== '60') throw new Error('automatic pass should prefill 60');
  await parallelPage.close();

  // Periodic retests are configured at the top, get automatic timing scores and stop cleanly.
  const scheduleClock = { now: Date.UTC(2026, 11, 22, 7, 0, 0) };
  const scheduled = await makeHarness(t, { now: () => scheduleClock.now });
  await allowFastTimer(scheduled);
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
  await scheduledPage.waitForFunction(() => document.querySelector('#run-total').textContent === '1' && document.querySelector('#run-summary').textContent.includes('2 条记录'));
  await scheduledPage.waitForFunction(() => {
    const entries = [...document.querySelectorAll('.result-entry')];
    const main = entries[0]?.querySelector('.result-main');
    const toggle = entries[0]?.querySelector('.history-toggle');
    return entries.length === 1 && main?.textContent.includes('周期') && main?.textContent.includes('已评分 · 60 分') && main?.textContent.includes('耗时合格 · 默认60分') && toggle?.textContent.includes('历史记录 1 条');
  });
  if (await scheduledPage.locator('.history-run').count() !== 0) throw new Error('older periodic run should start collapsed inside the account entry');
  scheduleState = await scheduled.getState();
  if (scheduleState.runs.some((r) => r.source !== 'schedule' || r.reviewSource !== 'timing' || r.reviewScore !== 60 || !r.reviewedAt)) throw new Error('periodic runs should receive normal automatic timing scores');
  if (scheduled.fake.adminCalls.length !== 0 || scheduleState.accounts.filter((a) => a.score !== null).some((a) => a.score !== 60 || a.state !== 'schedulable' || !a.on)) throw new Error('passing periodic runs should keep accounts schedulable');
  await scheduledPage.screenshot({ path: '.test-tmp/ui-schedule.png', fullPage: true });
  await scheduledPage.locator('.result-entry .result-main').first().getByRole('button', { name: '查看 / 评分' }).click();
  await scheduledPage.locator('#review-panel').waitFor({ state: 'visible' });
  const scheduledMeta = await scheduledPage.locator('#review-meta').textContent();
  if (!scheduledMeta.includes('周期测试') || !scheduledMeta.includes('默认评 60 分')) throw new Error('review missing periodic source or automatic score reason');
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

  // A limited account gets compact markers instead of Magpie's raw JSON error.
  const limited = await makeHarness(t);
  await allowFastTimer(limited);
  const rawLimit = 'RAW_BROWSER_LIMIT_JSON';
  let limitedCalls = 0;
  limited.fake.setChatHandler(async (call, res) => {
    limitedCalls++;
    if (limitedCalls === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
      res.end(JSON.stringify({ error: { message: 'Usage limit reached ' + rawLimit, type: 'rate_limit_exceeded', code: 'usage_limit_reached', debug: { raw: rawLimit } } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const limitedPage = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  limitedPage.setDefaultTimeout(8000);
  await limitedPage.goto(limited.base + '/?theme=light');
  await limitedPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  await limitedPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await limitedPage.click('#start-btn');
  await limitedPage.waitForFunction(() => {
    const run = document.querySelector('.result-entry .result-main');
    const account = [...document.querySelectorAll('.account-item')].find((el) => el.textContent.includes('Codex A'));
    return run?.textContent.includes('限额') && account?.querySelector('.account-badges .pill.warn')?.textContent === '限额';
  });
  const limitedText = await limitedPage.locator('body').textContent();
  if (limitedText.includes(rawLimit) || limitedText.includes('usage_limit') || limitedText.includes('rate_limit_exceeded')) throw new Error('raw Magpie limit JSON leaked to the page');
  if (!limitedText.includes('可调度')) throw new Error('limit marker should not replace schedulable badge');
  const limitedState = await limited.getState();
  if (limited.fake.adminCalls.length !== 0 || limitedState.runs[0].failureKind !== 'rate_limit' || limitedState.runs[0].error !== '账号触发限额，本次未完成测试') throw new Error('limit failure should be marked without changing scheduling');
  const limitedAccount = limitedState.accounts.find((a) => a.pin === 'codex/acct-a');
  if (!limitedAccount.rateLimited || limitedAccount.on !== true || limitedAccount.state !== 'schedulable') throw new Error('limited account marker missing or wrongly degraded');
  await limitedPage.screenshot({ path: '.test-tmp/ui-rate-limit.png', fullPage: true });
  await limitedPage.locator('.result-entry .result-main').first().getByRole('button', { name: '查看' }).click();
  await limitedPage.locator('#review-panel').waitFor({ state: 'visible' });
  if (await limitedPage.locator('#review-title').textContent() !== '账号限额') throw new Error('limited review title missing');
  const limitedModal = await limitedPage.locator('#review-panel').textContent();
  if (!limitedModal.includes('本次没有可评分的回答') || limitedModal.includes(rawLimit) || limitedModal.includes('{')) throw new Error('limited review should be compact and clean');
  await limitedPage.locator('#review-close').click();
  await limitedPage.click('#start-btn');
  await limitedPage.waitForFunction(() => {
    const account = [...document.querySelectorAll('.account-item')].find((el) => el.textContent.includes('Codex A'));
    return document.querySelectorAll('.result-entry').length === 1 && document.querySelector('#run-total').textContent === '1' && document.querySelector('.result-entry .result-main')?.textContent.includes('已评分 · 60 分') && document.querySelector('.result-entry .history-toggle')?.textContent.includes('历史记录 1 条') && !account?.querySelector('.account-badges .pill.warn');
  });
  if ((await limited.getState()).accounts.find((a) => a.pin === 'codex/acct-a').rateLimited !== false) throw new Error('successful retest should clear limited marker');
  await limitedPage.close();

  // Recovery configuration is saved and its automatic test runs when the reset arrives.
  const recoveryClock = { now: Date.UTC(2026, 11, 22, 19, 0, 0) };
  const recovery = await makeHarness(t, { now: () => recoveryClock.now, scheduleSweepMs: 25 });
  await allowFastTimer(recovery);
  let recoveryLimited = true;
  let holdRecovery = false;
  let releaseHeldRecovery;
  recovery.fake.setChatHandler(async (call, res) => {
    if (recoveryLimited) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
      res.end(JSON.stringify({ error: { message: 'usage limit RAW_RECOVERY_UI', code: 'usage_limit_reached' } }));
      return;
    }
    if (holdRecovery) await new Promise((resolve) => { releaseHeldRecovery = resolve; });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  t.after(() => { releaseHeldRecovery?.(); });
  const recoveryPage = await browser.newPage({ viewport: { width: 1280, height: 1250 } });
  recoveryPage.setDefaultTimeout(8000);
  await recoveryPage.goto(recovery.base + '/?theme=light');
  await recoveryPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3 && document.querySelector('#recovery-model option')?.value === '');
  if (await recoveryPage.isChecked('#recovery-enabled') !== true) throw new Error('recovery testing should default to enabled');
  if (await recoveryPage.inputValue('#recovery-model') !== '' || !(await recoveryPage.isDisabled('#recovery-effort'))) throw new Error('default auto recovery should inherit last test settings');
  if (!(await recoveryPage.locator('#recovery-summary').textContent()).includes('每个恢复账号自动测 1 次')) throw new Error('missing recovery summary');
  await recoveryPage.selectOption('#recovery-model', 'codex/gpt-5.5');
  await recoveryPage.selectOption('#recovery-effort', 'low');
  await recoveryPage.click('#recovery-save');
  await recoveryPage.waitForFunction(() => document.querySelector('#recovery-feedback')?.textContent.includes('恢复复测配置已保存'));
  let recoveryState = await recovery.getState();
  if (recoveryState.recovery.modelId !== 'codex/gpt-5.5' || recoveryState.recovery.effort !== 'low' || recoveryState.recovery.enabled !== true) throw new Error('recovery configuration did not persist');
  const recoverySummary = await recoveryPage.locator('#recovery-summary').textContent();
  if (!recoverySummary.includes('codex/gpt-5.5') || !recoverySummary.includes('思考等级：low')) throw new Error('saved recovery summary mismatch: ' + recoverySummary);
  await recoveryPage.reload({ waitUntil: 'domcontentloaded' });
  await recoveryPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  await recoveryPage.waitForFunction(() => document.querySelector('#recovery-model')?.value === 'codex/gpt-5.5' && document.querySelector('#recovery-effort')?.value === 'low');
  await recoveryPage.selectOption('#model-select', 'codex/gpt-5.5');
  await recoveryPage.selectOption('#effort-select', 'high');
  await recoveryPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await recoveryPage.click('#start-btn');
  await recoveryPage.waitForFunction(() => {
    const entry = document.querySelector('.result-entry .result-main');
    const account = [...document.querySelectorAll('.account-item')].find((el) => el.textContent.includes('Codex A'));
    const wait = [...(account?.querySelectorAll('.account-badges .pill') || [])].find((el) => el.textContent === '等待自动复测');
    return entry?.textContent.includes('限额') && Boolean(wait);
  });
  const waitingShot = await recoveryPage.screenshot({ path: '.test-tmp/ui-recovery-waiting.png', fullPage: true });
  recoveryState = await recovery.getState();
  if (recoveryState.recovery.pendingCount !== 1 || !acct(recoveryState, 'codex/acct-a').recoveryPending) throw new Error('limited account should wait for automatic recovery');
  recoveryLimited = false;
  holdRecovery = true;
  recoveryClock.now += 60000;
  recoveryState = await waitFor(async () => {
    const s = await recovery.getState();
    const run = s.runs.find((r) => r.source === 'recovery');
    return run?.status === 'running' && acct(s, 'codex/acct-a').recoveryInFlight ? s : null;
  });
  if (recovery.fake.chatCalls.length !== 2) throw new Error('recovery test did not send exactly one extra request');
  await recoveryPage.waitForFunction(() => {
    const account = [...document.querySelectorAll('.account-item')].find((el) => el.textContent.includes('Codex A'));
    const badge = [...(account?.querySelectorAll('.account-badges .pill') || [])].find((el) => el.textContent === '自动复测中');
    return Boolean(badge) && document.querySelector('.result-entry .result-main')?.textContent.includes('自动复测');
  });
  await recoveryPage.screenshot({ path: '.test-tmp/ui-recovery-inflight.png', fullPage: true });
  releaseHeldRecovery();
  await recoveryPage.waitForFunction(() => {
    const account = [...document.querySelectorAll('.account-item')].find((el) => el.textContent.includes('Codex A'));
    const main = document.querySelector('.result-entry .result-main');
    return !account?.querySelector('.account-badges .pill.warn') && !account?.textContent.includes('自动复测中') && main?.textContent.includes('自动复测') && main?.textContent.includes('已评分 · 60 分');
  });
  recoveryState = await recovery.getState();
  const recoveredA = acct(recoveryState, 'codex/acct-a');
  const autoRun = recoveryState.runs.find((r) => r.source === 'recovery');
  if (recoveredA.rateLimited || recoveredA.recoveryAttempts !== 1 || autoRun.status !== 'done' || autoRun.reviewScore !== 60) throw new Error('automatic recovery result did not clear the limit marker');
  const recCalls = recovery.fake.chatCalls;
  if (recCalls.length !== 2 || recCalls[1].body.model !== 'codex/gpt-5.5' || recCalls[1].body.reasoning_effort !== 'low') throw new Error('recovery test did not use the saved model/effort');
  if (recCalls[0].body.reasoning_effort !== 'high') throw new Error('manual test should have used the separately selected high effort');
  if ((await recoveryPage.locator('body').textContent()).includes('RAW_RECOVERY_UI')) throw new Error('raw limited response leaked into recovery UI');
  await recoveryPage.locator('.history-toggle').click();
  if (!(await recoveryPage.locator('.history-run').first().textContent()).includes('限额')) throw new Error('older limited manual run missing from recovery account history');
  await recoveryPage.close();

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

  if (screenshots) {
    // Fresh demo state: the range accommodates millisecond mock responses.
    const visual = await makeHarness(t);
    await visual.call('/api/settings', { minSeconds: 0, maxSeconds: 30 });
    for (const [theme, output] of [['light', 'docs/screenshots/ui-smoke.png'], ['dark', 'docs/screenshots/ui-dark.png']]) {
      const shot = await browser.newPage({ viewport: { width: 1280, height: 980 } });
      shot.setDefaultTimeout(8000);
      await shot.goto(visual.base + '/?theme=' + theme);
      await shot.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
      await shot.selectOption('#model-select', 'codex/gpt-5.5');
      await shot.selectOption('#effort-select', 'high');
      await shot.check('#select-all');
      await shot.click('#start-btn');
      await shot.waitForFunction(() => {
        const items = [...document.querySelectorAll('.result-entry .result-main')];
        return items.length === 2 && items.every((el) => el.textContent.includes('已评分 · 60 分') && el.textContent.includes('耗时合格 · 默认60分'));
      });
      await shot.click('#refresh');
      await shot.waitForFunction(() => document.querySelector('#refresh')?.disabled === false);
      await shot.screenshot({ path: output, fullPage: true });
      await shot.close();
    }
  }

  console.log('UI smoke passed: key setup, configuration, matching accounts, account entries, per-account history, recovery configuration and automatic retest, review, gate, threshold, responsive layout, live themes, sandbox, concurrency, min/max timing, auto scoring, limited accounts, periodic schedule, proxy.');
  console.log('Runs:', h.fake.chatCalls.length, 'admin calls:', h.fake.adminCalls.map((x) => x.action).join(','));
} finally {
  try { await browser?.close(); } catch {}
  for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
}
