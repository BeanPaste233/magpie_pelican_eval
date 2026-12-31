// Optional local browser smoke test for the page UI. It is not part of the
// default node:test suite because it needs Chrome and playwright-core.
// Usage: node scripts/ui-smoke.mjs [chrome path] [--screenshots]
import { chromium } from 'playwright-core';
import http from 'node:http';
import { sampleAccounts } from '../test/helpers/fake-gateway.mjs';
import { listenHTTP } from '../test/helpers/ports.mjs';
import { makeHarness, waitFor } from '../test/helpers/harness.mjs';
import { answerProbe, audioId, fingerprintId, samples, successfulProbes } from '../test/helpers/probes.mjs';
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const chrome = args.find((arg) => !arg.startsWith('--')) || process.env.CHROME_PATH ||
  (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome');
const screenshots = args.includes('--screenshots');
const allowFastTimer = (h) => h.call('/api/config', { minSeconds: 0, maxSeconds: 86400, rolling: false });
const acct = (state, pin) => state.accounts.find((a) => a.pin === pin);
const cleanups = [];
const t = { after: (fn) => cleanups.push(fn) };
const category = (p, name) => p.locator(`#settings-nav [data-page=${name}]`);
const settingsSection = (p, name) => category(p, name).click();
async function openSettings(p, name = 'manual') {
  await p.locator('#config-toggle').click();
  await p.locator('#config-fields').waitFor();
  await settingsSection(p, name);
}
async function closeSettings(p) {
  await p.locator('#settings-back').click();
  await p.locator('#config-fields').waitFor({ state: 'hidden' });
}
async function refreshSettings(p, name) {
  await closeSettings(p);
  await p.locator('#refresh').click();
  await p.locator('#refresh:enabled').waitFor();
  await openSettings(p, name);
}
const chooseMethod = (p, section, id) => p.locator(`#${section}-methods [data-prompt-id="${id}"]`).click();
const openTargets = async (p) => {
  const toggle = p.locator('#targets-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await p.locator('#targets-search').waitFor();
};
const openRecoveryOptions = async (p) => {
  const details = p.locator('#recovery-settings');
  if (await details.getAttribute('open') === null) await details.locator('summary').click();
};
async function saveSettings(p) {
  await p.locator('#config-save').click();
  await p.locator('#config-fields:not([inert])').waitFor();
  await p.locator('#config-feedback').filter({ hasText: '设置已保存。' }).waitFor();
  await closeSettings(p);
}
const firstCard = (p) => p.locator('#account-A01');
const review = (p) => firstCard(p).getByRole('button', { name: '查看 / 复评' }).first().click();
const reviewDetails = (p) => p.locator('#review-meta dt').evaluateAll((keys) =>
  Object.fromEntries(keys.map((key) => [key.textContent, key.nextElementSibling.textContent])));
const configPosts = (p) => {
  const bodies = [];
  p.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/config')) bodies.push(req.postDataJSON());
  });
  return bodies;
};
let browser;
try {
  const h = await makeHarness(t);
  await h.call('/api/config', { rolling: false, concurrency: 1 });
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
  const joint = await makeHarness(t, { runTimeoutMs: 30000 });
  for (const account of joint.fake.accounts.filter((account) => account.provider === 'codex')) {
    account.models.push({ id: 'codex/gpt-6.3-astra', display_name: 'GPT-6.3 Astra', reasoning_levels: ['high'] });
  }
  await joint.call('/api/config', { rolling: false, concurrency: 1, effort: 'high', count: 1 });
  joint.fake.setProbeHandler(successfulProbes());
  const checkPage = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  checkPage.setDefaultTimeout(15000);
  await checkPage.goto(joint.base);
  assert.equal(await checkPage.locator('h1').innerText(), '账号降级检测');
  await openSettings(checkPage);
  assert.deepEqual(await checkPage.locator('#settings-nav [data-page]').evaluateAll((tabs) => tabs.map((tab) => tab.dataset.page)),
    ['manual', 'schedule', 'queue', 'retest', 'key']);
  assert.deepEqual(await checkPage.locator('#prompt-select option').allTextContents(), ['鹈鹕耗时', '音频 + 答题', 'Dubias 模型指纹']);
  const methodPosts = configPosts(checkPage);
  await checkPage.fill('#min-seconds', '');
  await checkPage.fill('#threshold-input', '91');
  await chooseMethod(checkPage, 'manual', audioId);
  await checkPage.selectOption('#effort-select', 'high');
  await settingsSection(checkPage, 'schedule');
  await chooseMethod(checkPage, 'schedule', fingerprintId);
  assert.equal(await checkPage.inputValue('#schedule-model'), 'codex/gpt-6.3-astra');
  await checkPage.selectOption('#schedule-model', 'codex/gpt-5.5');
  await settingsSection(checkPage, 'manual');
  assert.equal(await checkPage.inputValue('#prompt-select'), audioId);
  await closeSettings(checkPage);
  assert.notEqual((await joint.getState()).promptId, audioId);
  await openSettings(checkPage, 'schedule');
  assert.equal(await checkPage.inputValue('#schedule-model'), 'codex/gpt-5.5');
  await saveSettings(checkPage);
  const initialMethods = await joint.getState();
  assert.equal(methodPosts.length, 1);
  for (const field of ['minSeconds', 'maxSeconds', 'threshold']) assert.ok(!(field in methodPosts[0]));
  assert.equal(initialMethods.threshold, 60);
  assert.equal(initialMethods.promptId, audioId);
  assert.equal(initialMethods.effort, 'high');
  assert.equal(initialMethods.schedule.promptId, fingerprintId);
  assert.equal(initialMethods.schedule.effort, 'low');
  assert.equal(initialMethods.schedule.count, 1);
  await checkPage.reload();
  await openSettings(checkPage);
  assert.equal(await checkPage.inputValue('#prompt-select'), audioId);
  await settingsSection(checkPage, 'schedule');
  assert.equal(await checkPage.inputValue('#schedule-prompt'), fingerprintId);
  assert.equal(await checkPage.inputValue('#schedule-model'), 'codex/gpt-5.5');
  assert.match(await checkPage.innerText('#schedule-prompt-rule'), /3\s*(组|次)/);
  for (const width of [375, 320]) {
    await checkPage.setViewportSize({ width, height: 800 });
    for (const name of ['manual', 'schedule', 'queue', 'retest', 'key']) {
      await settingsSection(checkPage, name);
      assert.ok(await checkPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} overflow at ${width}px`);
    }
  }
  await checkPage.setViewportSize({ width: 1000, height: 900 });
  await closeSettings(checkPage);
  const retestJoint = firstCard(checkPage).getByRole('button', { name: '单账号复测' });
  await retestJoint.click();
  await firstCard(checkPage).locator('.outcome').filter({ hasText: '联合检测通过' }).waitFor();
  await review(checkPage);
  await checkPage.locator('#review-checks').waitFor();
  assert.equal(await checkPage.locator('#review-check-list li').count(), 2);
  assert.match(await checkPage.innerText('#review-checks'), /糖果题/);
  assert.equal(await checkPage.locator('#review-preview').isVisible(), false);
  assert.ok(!('评分耗时' in await reviewDetails(checkPage)));
  await checkPage.click('#review-close');
  await openSettings(checkPage);
  await checkPage.fill('#run-count', '2');
  await chooseMethod(checkPage, 'manual', fingerprintId);
  assert.equal(await checkPage.inputValue('#model-select'), 'codex/gpt-6.3-astra');
  for (const control of ['#run-count', '#effort-select']) {
    assert.ok(!await checkPage.locator(control).isVisible() || await checkPage.locator(control).isDisabled(), `${control} is editable for Dubias`);
  }
  await checkPage.selectOption('#model-select', 'codex/gpt-5.5');
  await chooseMethod(checkPage, 'manual', audioId);
  assert.equal(await checkPage.inputValue('#run-count'), '2');
  assert.equal(await checkPage.inputValue('#effort-select'), 'high');
  await chooseMethod(checkPage, 'manual', fingerprintId);
  assert.equal(await checkPage.inputValue('#model-select'), 'codex/gpt-5.5');
  await saveSettings(checkPage);

  // Hold each response phase until the browser has observed it.
  const allowReasoning = Promise.withResolvers();
  const allowOutput = Promise.withResolvers();
  const finishSample = Promise.withResolvers();
  t.after(() => { allowReasoning.resolve(); allowOutput.resolve(); finishSample.resolve(); });
  let sampleNumber = 0;
  joint.fake.setProbeHandler(async ({ headers }, res) => {
    const sample = samples[sampleNumber++];
    if (sampleNumber > 1) return answerProbe(res, sample.text);
    const send = (type, data) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
    const session = headers['x-magpie-session'];
    joint.fake.state.active = [{ session, phase: 'slot' }];
    await allowReasoning.promise;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send('response.reasoning_summary_text.delta', { delta: '整理思路' });
    await allowOutput.promise;
    send('response.output_text.delta', { delta: sample.text });
    await finishSample.promise;
    send('response.completed', { response: { status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: sample.text }] },
    ] } });
    res.end();
  });
  await retestJoint.click();
  // The first response has been dispatched but the gateway has not sent headers.
  const runningSample = checkPage.locator('.running-item').filter({ hasText: 'Dubias 采样 1/3' });
  const waitPhase = runningSample.locator('.run-wait');
  await waitPhase.filter({ hasText: '等待网关名额' }).waitFor();
  assert.equal((await joint.getState()).runs.find((run) => run.status === 'running').progress.waitPhase, 'slot');
  joint.fake.state.active[0].phase = 'rpm';
  await waitPhase.filter({ hasText: '等待每分钟请求额度' }).waitFor();
  assert.equal((await joint.getState()).runs.find((run) => run.status === 'running').progress.waitPhase, 'rpm');
  joint.fake.state.active = [];
  await waitPhase.filter({ hasText: '等待首包' }).waitFor();
  assert.match(await runningSample.locator('.run-clock').innerText(), /本组.*本轮/s);
  const active = await joint.getState();
  assert.equal(active.concurrency, 1);
  assert.equal(active.executionConcurrency, 2);
  assert.deepEqual(active.schedule, initialMethods.schedule);
  assert.deepEqual(active.dubiasPreset, { effort: 'low', samples: 3, maxRetries: 2, concurrency: 2, confidence: 0.95,
    idleMs: 75000, requestMs: 360000, maxBytes: 524288, maxChars: 16384, defaultModel: 'gpt-6.3-astra' });
  const activeProbe = active.runs.find((run) => run.status === 'running');
  assert.equal(activeProbe.progress.stage, 'Dubias 采样 1/3');
  assert.equal(activeProbe.progress.sample, 1);
  assert.equal(activeProbe.progress.retries, 0);
  assert.ok(Number.isInteger(activeProbe.progress.sampleStartedAt));
  assert.ok(Number.isInteger(activeProbe.progress.dispatchedAt));
  assert.equal(activeProbe.progress.headersAt, null);
  assert.equal(activeProbe.progress.receivedAt, null);
  assert.equal(activeProbe.progress.reasoningChars, 0);
  assert.equal(activeProbe.progress.contentChars, 0);
  allowReasoning.resolve();
  await waitPhase.filter({ hasText: '模型思考中' }).waitFor();
  const thinking = (await joint.getState()).runs.find((run) => run.id === activeProbe.id).progress;
  assert.ok(Number.isInteger(thinking.headersAt) && Number.isInteger(thinking.receivedAt));
  assert.ok(thinking.reasoningChars > 0);
  assert.equal(thinking.contentChars, 0);
  allowOutput.resolve();
  await waitPhase.filter({ hasText: '正在接收输出' }).waitFor();
  const output = (await joint.getState()).runs.find((run) => run.id === activeProbe.id).progress;
  assert.ok(output.contentChars > 0);
  if (screenshots) await checkPage.screenshot({ path: '.test-tmp/ui-dubias-progress.png', fullPage: true });
  finishSample.resolve();
  await firstCard(checkPage).locator('.fingerprint-result').filter({ hasText: '疑似降级' }).waitFor();
  const suspected = (await joint.getState()).runs.find((run) => run.id === activeProbe.id);
  assert.equal(suspected.status, 'done');
  assert.equal(suspected.fingerprint.status, 'suspected');
  assert.equal(suspected.fingerprint.model, 'gpt-6.3-astra');
  assert.equal(suspected.fingerprint.target, 'gpt-5.5');
  assert.ok(suspected.fingerprint.probability >= 0.95 && suspected.fingerprint.probability <= 1);
  assert.equal(suspected.fingerprint.attempts, 3);
  assert.equal(suspected.fingerprint.retries, 0);
  assert.equal(suspected.reviewScore, 0);
  assert.equal(suspected.reviewSource, 'joint');
  assert.equal(suspected.reviewState, 'degraded');
  assert.deepEqual(joint.fake.adminCalls.map(c => c.action), ['off']);
  assert.equal(joint.fake.account('codex/acct-a').on, false);
  assert.equal(await firstCard(checkPage).locator('.account-check .pill').innerText(), '降智');
  assert.equal(await firstCard(checkPage).locator('.outcome .score').innerText(), '0 分');
  assert.match(await firstCard(checkPage).innerText(), /冷却中 · 已补测 0\/3 次 · 复测/);
  if (screenshots) await firstCard(checkPage).screenshot({ path: '.test-tmp/ui-dubias-degraded.png' });
  await review(checkPage);
  await checkPage.locator('#review-checks').filter({ hasText: 'Dubias' }).waitFor();
  assert.equal(await checkPage.locator('#review-check-list li').count(), 1);
  assert.equal(joint.fake.state.probeCalls.length, 5);
  assert.ok(joint.fake.state.probeCalls.slice(2).every(({ body }) => body.reasoning?.effort === 'low'));
  assert.match(await checkPage.innerText('#review-status'), /已自动评 0 分并标记降智/);
  assert.equal((await reviewDetails(checkPage))['自动评分'], '0 分');
  assert.equal(await checkPage.inputValue('#score-number'), '0');
  await checkPage.click('#score-save');
  await checkPage.locator('#score-feedback').filter({ hasText: '评分已保存' }).waitFor();
  const manuallyReviewed = (await joint.getState()).runs.find((run) => run.id === suspected.id);
  assert.equal(manuallyReviewed.reviewSource, 'manual');
  assert.equal(manuallyReviewed.reviewScore, 0);
  assert.equal((await joint.getState()).accounts[0].manualRetests, 0);
  assert.equal(joint.fake.account('codex/acct-a').on, false);
  await checkPage.click('#review-close');

  await openSettings(checkPage);
  await checkPage.selectOption('#model-select', 'codex/gpt-6.3-astra');
  await saveSettings(checkPage);
  const finishRetry = Promise.withResolvers();
  t.after(finishRetry.resolve);
  const retryRequests = [];
  joint.fake.setProbeHandler(async ({ body, headers }, res) => {
    retryRequests.push({ challenge: body.input[0].content[0].text, session: headers['x-magpie-session'] });
    switch (retryRequests.length) {
      case 1: return answerProbe(res, samples[0].text);
      case 2: return answerProbe(res, '42');
      case 3:
        await finishRetry.promise;
        return answerProbe(res, samples[1].text);
      default: return answerProbe(res, samples[2].text);
    }
  });
  await retestJoint.click();
  const retryStage = checkPage.locator('.running-item .run-stage').filter({ hasText: 'Dubias 采样 2/3 · 补采 1/2' });
  await retryStage.waitFor();
  assert.equal(retryRequests[1].challenge, retryRequests[2].challenge);
  assert.notEqual(retryRequests[1].session, retryRequests[2].session);
  finishRetry.resolve();
  await firstCard(checkPage).locator('.fingerprint-result').filter({ hasText: '指纹匹配' }).waitFor();
  const matched = (await joint.getState()).runs.find((run) => run.fingerprint?.status === 'normal');
  assert.equal(matched.status, 'done');
  assert.equal(matched.fingerprint.attempts, 4);
  assert.equal(matched.fingerprint.retries, 1);
  assert.equal(matched.reviewScore, null);
  assert.equal(matched.reviewSource, null);
  assert.deepEqual(joint.fake.adminCalls.map(({ action }) => action), ['off']);
  await review(checkPage);
  await checkPage.locator('#review-checks').filter({ hasText: 'Dubias' }).waitFor();
  assert.match(await checkPage.locator('#review-status').innerText(), /建议 60 分/);
  assert.equal(await checkPage.inputValue('#score-number'), '60');
  await checkPage.click('#score-save');
  await checkPage.locator('#score-feedback').filter({ hasText: '评分已保存' }).waitFor();
  assert.equal(joint.fake.account('codex/acct-a').on, true);
  await checkPage.click('#review-close');
  let attempts = 0;
  joint.fake.setProbeHandler((call, res) => {
    if (++attempts === 1) return successfulProbes()(call, res);
    res.writeHead(401).end('PRIVATE_TOKEN');
  });
  await retestJoint.click();
  await firstCard(checkPage).locator('.fingerprint-result').filter({ hasText: '无法判定' }).waitFor();
  await firstCard(checkPage).getByRole('button', { name: '查看', exact: true }).first().click();
  await checkPage.locator('#review-checks').filter({ hasText: 'Dubias 采样 2/3' }).waitFor();
  assert.match(await checkPage.innerText('#review-checks'), /401/);
  assert.equal(attempts, 2);
  const unknown = (await joint.getState()).runs.find((run) => run.fingerprint?.status === 'unknown');
  assert.equal(unknown.status, 'failed');
  assert.equal(unknown.reviewScore, null);
  assert.equal(unknown.reviewSource, null);
  assert.equal(await checkPage.locator('#score-form').isVisible(), false);
  assert.deepEqual(joint.fake.adminCalls.map(({ action }) => action), ['off', 'on']);
  assert.ok(!(await checkPage.locator('body').textContent()).includes('PRIVATE_TOKEN'));
  await checkPage.click('#review-close');
  await firstCard(checkPage).locator('.history-toggle').click();
  const legacyAudio = firstCard(checkPage).locator('.history-run').filter({ hasText: '联合检测通过' });
  await legacyAudio.getByRole('button', { name: '查看 / 复评' }).click();
  await checkPage.locator('#review-checks').filter({ hasText: '糖果题' }).waitFor();
  assert.equal((await joint.getState()).runs.find((run) => run.promptId === audioId).reviewSource, 'joint');
  await checkPage.click('#review-close');
  await checkPage.setViewportSize({ width: 375, height: 800 });
  assert.ok(await checkPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await checkPage.close();

  const page = await browser.newPage({ viewport: { width: 1280, height: 890 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(h.base + '/?theme=light', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#account-list input[type=checkbox]').length === 3);
  for (const heading of [/当前检测|测试配置/, /账号轮测|正在检测/, /账号状态/]) {
    await page.getByRole('heading', { name: heading, level: 2 }).waitFor();
  }
  assert.equal(await page.locator('main form:visible, #results, #runs-list').count(), 0);
  assert.equal(await page.locator('#config-save').isVisible(), false);
  assert.equal(await page.locator('#config-fields').isVisible(), false);
  assert.equal(await page.locator('#account-list').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length), 3);
  assert.equal(await page.locator('#normal-list .pending').count(), 3);
  await page.fill('#account-search', 'b@ex');
  assert.equal(await page.locator('.account-item:visible').count(), 1);
  await page.locator('.dispatch').first().click();
  assert.equal(await page.inputValue('#account-search'), '');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'account-A01');
  await openSettings(page);
  if (await page.locator('#model-select').isDisabled()) throw new Error('model selection requires an account');
  await settingsSection(page, 'key');
  await page.locator('#admin-key').waitFor();
  await settingsSection(page, 'manual');
  await chooseMethod(page, 'manual', fingerprintId);
  assert.equal(await page.inputValue('#model-select'), 'codex/gpt-5.5');
  await page.click('#config-reset');
  await page.locator('#config-feedback').filter({ hasText: '已放弃修改' }).waitFor();
  await closeSettings(page);
  const badge = await page.locator('#admin-badge').textContent();
  if (!badge.includes('已配置')) throw new Error('admin badge: ' + badge);

  const checks = page.locator('#account-list input');
  if (await checks.nth(2).isEnabled()) throw new Error('wrong provider allowed');
  await page.check('#select-all');
  if (await page.locator('#account-list input:checked').count() !== 2) throw new Error('matching selection failed');
  await openSettings(page);
  await page.selectOption('#effort-select', 'medium');
  await refreshSettings(page, 'manual');
  assert.equal(await page.inputValue('#effort-select'), 'medium');
  assert.equal((await h.getState()).effort, null);
  await saveSettings(page);
  if (await checks.nth(1).isEnabled() || await checks.nth(1).isChecked()) throw new Error('incompatible effort allowed');
  await openSettings(page);
  await page.selectOption('#model-select', 'chatgpt-api/gpt-5.5');
  await saveSettings(page);
  if (await checks.first().isChecked() || await checks.nth(2).isDisabled() || await page.isEnabled('#start-btn')) throw new Error('stale selection');
  await openSettings(page);
  await page.selectOption('#model-select', 'codex/gpt-5.5');
  const modelOptions = await page.locator('#model-select option').allTextContents();
  if (!modelOptions.some((x) => x.includes('codex/gpt-5.5'))) throw new Error('model options missing: ' + JSON.stringify(modelOptions));
  await page.selectOption('#model-select', 'codex/gpt-5.5');
  const efforts = await page.locator('#effort-select option').allTextContents();
  if (!efforts.includes('high')) throw new Error('effort options missing: ' + JSON.stringify(efforts));
  await page.selectOption('#effort-select', 'high');
  await saveSettings(page);
  await page.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await page.click('#start-btn');
  await firstCard(page).filter({ hasText: '耗时超限 · 已降智' }).filter({ hasText: '已退出调度' }).waitFor();
  assert.ok((await firstCard(page).innerText()).includes('已补测 0/3'));
  assert.match(await firstCard(page).innerText(), /有效通过率 0%/);
  const runCall = h.fake.chatCalls[0];
  if (runCall.headers['x-magpie-account'] !== 'codex/acct-a' || runCall.body.reasoning_effort !== 'high') throw new Error('bad run call');
  let mainState = await h.getState();
  let mainRun = mainState.runs.find((r) => r.id === mainState.runs[0].id);
  if (mainRun.reviewScore !== 0 || mainRun.reviewSource !== 'timing' || mainRun.reviewState !== 'degraded') throw new Error('automatic timing failure missing');
  if (h.fake.adminCalls.length !== 1 || h.fake.adminCalls[0].action !== 'off' || h.fake.account('codex/acct-a').on !== false) throw new Error('automatic timing failure did not stop scheduling');
  await firstCard(page).locator('.trend-track button.bad').click();
  await page.waitForSelector('#review-panel:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#review-preview')?.srcdoc?.includes('<svg'));
  if (await page.inputValue('#score-number') !== '0') throw new Error('failed timing run should default to zero');
  if (!(await page.locator('#review-status').textContent()).includes('自动评 0 分')) throw new Error('missing automatic degradation explanation');
  if (!(await page.inputValue('#score-note')).includes('自动评 0 分')) throw new Error('missing automatic zero note');
  if (!(await page.locator('#review-meta').textContent()).includes('最短合格时间 60 秒')) throw new Error('review missing threshold reason');
  const unreported = await reviewDetails(page);
  assert.equal(unreported['Magpie 排队'], '未报告');
  assert.equal(unreported['评分耗时'], unreported['总耗时'] + '（按总耗时）');
  await page.screenshot({ path: '.test-tmp/ui-auto-time.png' });
  await page.fill('#score-number', '30');
  await page.fill('#score-note', 'UI smoke: low');
  await page.click('#score-save');
  await page.waitForFunction(() => document.querySelector('#score-feedback')?.textContent.includes('评分已保存'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('manual re-score 30 should keep account off');
  if (h.fake.adminCalls.length !== 1) throw new Error('already-off account should not receive another off call');
  await page.check('#blind-toggle');
  assert.ok(!(await page.locator('#review-meta').textContent()).includes('Codex A'));
  await page.uncheck('#blind-toggle');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#review-panel', { state: 'hidden' });
  // Simulate a manual re-enable in Magpie; the page polls every 2 seconds.
  h.fake.setOn('codex/acct-a', true);
  await page.waitForFunction(() => document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  await page.getByRole('button', { name: '重新应用' }).click();
  await page.waitForFunction(() => !document.querySelector('#account-list')?.textContent.includes('被手动重新启用'), null, { timeout: 8000 });
  if (h.fake.account('codex/acct-a').on !== false) throw new Error('reapply did not turn acct-a off');

  // Open the same result again and restore the official On flag.
  await review(page);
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
  await openSettings(page);
  await page.fill('#threshold-input', '');
  await page.click('#config-save');
  if (await page.getAttribute('#config-save', 'data-armed') === '1') throw new Error('empty threshold accepted');
  await page.fill('#threshold-input', '65');
  await page.click('#config-save');
  if ((await h.getState()).threshold !== 60) throw new Error('threshold changed without confirmation');
  await page.fill('#threshold-input', '70');
  if (await page.getAttribute('#config-save', 'data-armed') === '1') throw new Error('confirmation carried over');
  if (await page.inputValue('#threshold-range') !== '70') throw new Error('threshold controls out of sync');
  await page.click('#config-save');
  await saveSettings(page);
  if ((await h.getState()).threshold !== 70) throw new Error('threshold not persisted');
  await page.check('#select-all');
  await page.click('#start-btn');
  await page.waitForFunction(() => document.querySelectorAll('#exceptions button').length && document.querySelector('#exceptions').textContent.includes('降智 2'));
  await page.locator('#exceptions button').first().click();
  assert.equal(await page.locator('.account-item:visible').count(), 2);
  await page.locator('[data-filter=all]').click();
  if (h.fake.chatCalls.length !== 3) throw new Error('batch did not run on both matched accounts');
  await page.click('#refresh');
  await waitFor(async () => { const s = await h.getState(); return s.runs.length === 3 && s.runs.every((r) => r.status === 'done') && s.runs.filter((r) => r.reviewScore === 0).length === 2 && s.runs.some((r) => r.reviewScore === 90 && r.reviewSource === 'manual'); });
  await page.goto(h.base + '/?theme=dark');
  await page.waitForSelector('.account-item');
  await openSettings(page);
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 860 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('horizontal overflow at ' + width);
    assert.ok(await page.locator('.threshold-controls').evaluate((el) => el.clientHeight < 60));
    if (width === 390) await page.screenshot({ path: '.test-tmp/ui-mobile.png', fullPage: true });
  }
  await closeSettings(page);
  await review(page);
  await page.frameLocator('#review-preview').locator('svg circle').waitFor();
  if (await page.locator('#review-panel').evaluate((el) => el.scrollWidth > el.clientWidth)) throw new Error('mobile dialog overflow');
  await page.click('#review-close');
  await page.check('#select-all');
  await page.click('#start-btn');
  await firstCard(page).locator('.history-toggle').filter({ hasText: '历史记录 3 条' }).waitFor();
  await page.locator('#account-A02 .history-toggle').filter({ hasText: '历史记录 2 条' }).waitFor();
  await page.locator('#batch-percent').filter({ hasText: '100%' }).waitFor();
  if (await page.locator('.history-run').count() !== 0) throw new Error('history should start collapsed');
  await firstCard(page).locator('.history-toggle').click();
  assert.equal(await page.locator('.history-run').count(), 3);
  await firstCard(page).locator('.history-run').last().getByRole('button', { name: '查看 / 复评' }).click();
  await page.locator('#review-panel').waitFor();
  assert.equal(await page.inputValue('#score-number'), '90');
  assert.equal(await page.inputValue('#score-note'), '复测通过');
  await page.click('#review-close');
  await page.click('#toggle-runs');
  if (await page.locator('.history-run').count() !== 5 || (await page.getAttribute('#toggle-runs', 'aria-expanded')) !== 'true') throw new Error('expand all history failed');
  await page.click('#toggle-runs');
  if (await page.locator('.history-run').count() !== 0) throw new Error('collapse all history failed');
  assert.equal(await page.locator('.account-item').count(), 3);
  if (errors.length) throw new Error('browser console errors: ' + errors.join(' | '));

  // Older results and saved targets must not resurrect a removed account.
  const roster = await makeHarness(t);
  const bothPins = ['codex/acct-a', 'codex/acct-b'];
  const request = { modelId: 'codex/gpt-5.5', count: 1, effort: 'high' };
  await roster.call('/api/config', { minSeconds: 0, rolling: false, schedule: { ...request, enabled: true, intervalMinutes: 720, targets: bothPins } });
  const previousRuns = await roster.call('/api/runs', { ...request, accounts: bothPins });
  for (const id of previousRuns.runIds) await roster.waitRun(id);
  roster.fake.setOn('chatgpt-api/acct-c', false);
  const rosterPage = await browser.newPage();
  rosterPage.setDefaultTimeout(8000);
  await rosterPage.goto(roster.base);
  await firstCard(rosterPage).waitFor();
  await openSettings(rosterPage, 'queue');
  await rosterPage.fill('#concurrency-input', '4');
  await closeSettings(rosterPage);
  await review(rosterPage);
  await rosterPage.locator('#review-panel').waitFor();
  const removed = roster.fake.accounts.splice(0, 1)[0];
  assert.equal(removed.pin, bothPins[0]);
  await rosterPage.locator('#review-panel').waitFor({ state: 'hidden' });
  assert.equal(await rosterPage.locator('.account-item').count(), 2);
  assert.equal(await rosterPage.locator('#account-count').textContent(), '2');
  assert.equal(await rosterPage.locator('#account-A01').count(), 0);
  assert.equal(await rosterPage.locator('#account-A03').count(), 1); // manually Off still exists
  await openSettings(rosterPage, 'schedule');
  await openTargets(rosterPage);
  assert.equal(await rosterPage.locator('#schedule-targets input:checked').count(), 1);
  assert.equal(await rosterPage.locator('#schedule-targets input[value="codex/acct-a"]').count(), 0);
  assert.doesNotMatch(await rosterPage.locator('main').innerText(), /已移除|Codex A|codex\/acct-a|a@example[.]com/);
  assert.match(await rosterPage.locator('#batch-label').textContent(), /1 \/ 1/);
  await settingsSection(rosterPage, 'queue');
  assert.equal(await rosterPage.inputValue('#concurrency-input'), '4');
  await saveSettings(rosterPage);
  assert.deepEqual((await roster.getState()).schedule.targets, bothPins);
  await rosterPage.fill('#account-search', 'a@example.com');
  assert.equal(await rosterPage.locator('.account-item:visible').count(), 0);
  await rosterPage.fill('#account-search', '');
  roster.fake.accounts.unshift(removed);
  await rosterPage.click('#refresh');
  await firstCard(rosterPage).locator('.history-toggle').filter({ hasText: '历史记录 1 条' }).waitFor();
  await rosterPage.close();

  // A fresh installation has no key, no test history and may have no accounts.
  const empty = await makeHarness(t, { accounts: [], adminKey: '' });
  const first = await browser.newPage({ viewport: { width: 320, height: 720 } });
  await first.emulateMedia({ colorScheme: 'light' });
  await first.goto(empty.base);
  await first.locator('html[data-theme=light]').waitFor({ timeout: 3000 });
  await first.emulateMedia({ colorScheme: 'dark' });
  await first.locator('html[data-theme=dark]').waitFor({ timeout: 3000 });
  await first.locator('#admin-status').filter({ hasText: '仅评分' }).waitFor();
  await openSettings(first, 'key');
  const keySummary = first.locator('#admin-fields summary');
  if (await keySummary.count() && !await first.locator('#admin-key').isVisible()) await keySummary.click();
  await first.locator('#admin-key').waitFor();
  if (await first.isEnabled('#start-btn') || await first.isEnabled('#model-select') || await first.isEnabled('#select-all')) throw new Error('empty state controls active');
  if (await first.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('key setup overflow');
  await first.fill('#admin-key', 'test-admin-key');
  await saveSettings(first);
  assert.equal((await empty.getState()).adminConfigured, true);
  await openSettings(first, 'key');
  if (await keySummary.count() && !await first.locator('#admin-key').isVisible()) await keySummary.click();
  assert.equal(await first.inputValue('#admin-key'), '');
  await first.check('#admin-clear');
  await saveSettings(first);
  assert.equal((await empty.getState()).adminConfigured, false);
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
  await openSettings(sandbox);
  await sandbox.locator('#run-count').fill('3');
  await pushTheme({ dark: false, wall: true, tokens: { accent: '#336699', pane: '#ffffffcc' } });
  await expectTheme('light', '#336699');
  if (await sandbox.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)')) throw new Error('host wallpaper hidden');
  if (!(await sandbox.locator('#select-all').isChecked()) || await sandbox.locator('#run-count').inputValue() !== '3') throw new Error('theme reset configuration');
  await saveSettings(sandbox);
  assert.equal((await h.getState()).count, 3);
  await sandbox.getByRole('button', { name: '查看 / 复评' }).first().click({ timeout: 8000 });
  await sandbox.frameLocator('#review-preview').locator('svg circle').waitFor({ timeout: 8000 });
  await sandbox.locator('#score-note').fill('未保存的评分备注');
  await pushTheme({ dark: true });
  await expectTheme('dark', '#60dbc4');
  if (await sandbox.locator('#score-note').inputValue() !== '未保存的评分备注') throw new Error('theme reset active review');
  // Only the hosting window may supply themes, never the model preview.
  await sandbox.frameLocator('#review-preview').locator('body').evaluate(() => {
    window.parent.postMessage({ magpie: 1, event: 'theme', data: { dark: false } }, '*');
  });
  await root.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expectTheme('dark', '#60dbc4');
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
  await expectTheme('light', '#00776c');
  if (await sandbox.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor !== 'rgb(240, 244, 246)')) throw new Error('stale theme after returning');
  await parent.close();

  // A reasoning model may think for a long time before its first visible token.
  const slow = await makeHarness(t, { runTimeoutMs: 15000 });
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
  slow.fake.state.active = [{ session: slow.fake.chatCalls[0].headers['x-magpie-session'], phase: 'slot' }];
  await slowPage.click('#refresh');
  await slowPage.locator('.run-stage').filter({ hasText: '等待并发名额' }).waitFor();
  assert.match(await slowPage.locator('.run-progress').textContent(), /Magpie 正在等待并发名额/);
  slow.fake.state.active[0].phase = 'upstream';
  await slowPage.click('#refresh');
  await slowPage.locator('.run-progress').filter({ hasText: '等待模型首字' }).waitFor();
  releaseThinking();
  await slowPage.waitForFunction(() => document.querySelector('.run-progress')?.textContent.includes('模型思考中'));
  await slowPage.screenshot({ path: '.test-tmp/ui-progress.png' });
  assert.match(await slowPage.locator('.run-stage').innerText(), /思考中 · [0-9]+:[0-9]+/);
  if (await slowPage.getByRole('button', { name: '查看 / 复评' }).count()) throw new Error('run finished before visible output');
  releaseAnswer();
  await firstCard(slowPage).filter({ hasText: '耗时合格 · 默认60分' }).waitFor();
  assert.equal(await firstCard(slowPage).locator('.score').textContent(), '60 分');
  if (await slowPage.locator('.run-progress').count()) throw new Error('progress not cleared after completion');
  await slowPage.close();

  // All execution limits are validated and persisted in a single request.
  const parallel = await makeHarness(t);
  const releaseParallel = [];
  let parallelStarted = 0;
  t.after(() => { for (const release of releaseParallel.splice(0)) release(); });
  parallel.fake.setChatHandler(async (call, res) => {
    parallelStarted++;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' });
    res.write(': waiting for the model\n\n');
    await new Promise((resolve) => releaseParallel.push(resolve));
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '模拟并发回答' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    res.end();
  });
  const parallelPage = await browser.newPage({ viewport: { width: 1280, height: 980 } });
  parallelPage.setDefaultTimeout(8000);
  await parallelPage.goto(parallel.base + '/?theme=light');
  await parallelPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  const posted = configPosts(parallelPage);
  await openSettings(parallelPage, 'queue');
  await parallelPage.fill('#concurrency-input', '2');
  await parallelPage.uncheck('#rolling');
  await settingsSection(parallelPage, 'manual');
  await parallelPage.fill('#min-seconds', '1');
  await parallelPage.fill('#max-seconds', '3');
  assert.equal(posted.length, 0);
  await saveSettings(parallelPage);
  assert.deepEqual(posted, [{ concurrency: 2, minSeconds: 1, maxSeconds: 3, rolling: false }]);
  await openSettings(parallelPage);
  assert.equal(await parallelPage.inputValue('#min-seconds'), '1');
  assert.equal(await parallelPage.inputValue('#max-seconds'), '3');
  await closeSettings(parallelPage);
  await parallelPage.check('#select-all');
  if (await parallelPage.locator('#account-list input:checked').count() !== 2) throw new Error('concurrency selection count');
  await parallelPage.click('#start-btn');
  await waitFor(() => parallelStarted === 2);
  await parallelPage.waitForFunction(() => document.querySelectorAll('.run-progress').length === 2);
  if (parallelStarted !== 2) throw new Error('requests did not run concurrently');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  for (const release of releaseParallel.splice(0)) release();
  await parallelPage.waitForFunction(() => document.querySelectorAll('.dispatch.passed').length === 2);
  assert.deepEqual(await parallelPage.locator('.outcome .score').allTextContents(), ['60 分', '60 分']);
  let parallelState = await parallel.getState();
  if (parallelState.minSeconds !== 1 || parallelState.maxSeconds !== 3) throw new Error('min/max limits not persisted');
  if (parallel.fake.adminCalls.length !== 0 || parallelState.runs.some((r) => r.reviewSource !== 'timing' || r.reviewScore !== 60)) throw new Error('passing durations should auto score 60');
  if (parallelState.accounts.filter((a) => a.score !== null).some((a) => a.score !== 60 || a.state !== 'schedulable' || !a.on)) throw new Error('passing durations should keep accounts schedulable');
  await openSettings(parallelPage);
  await parallelPage.fill('#min-seconds', '4');
  await parallelPage.click('#config-save');
  await parallelPage.locator('#config-feedback').filter({ hasText: '不能小于最短合格时间' }).waitFor();
  if ((await parallel.getState()).maxSeconds !== 3 || (await parallel.getState()).minSeconds !== 1) throw new Error('invalid min/max range was saved');
  await refreshSettings(parallelPage, 'manual');
  assert.equal(await parallelPage.inputValue('#min-seconds'), '4');
  await parallelPage.click('#config-reset');
  assert.equal(await parallelPage.inputValue('#min-seconds'), '1');
  await closeSettings(parallelPage);
  await parallelPage.screenshot({ path: '.test-tmp/ui-concurrency-timing.png' });
  await review(parallelPage);
  await parallelPage.locator('#review-panel').waitFor({ state: 'visible' });
  if (!(await parallelPage.locator('#review-meta').textContent()).includes('默认评 60 分')) throw new Error('review missing automatic pass reason');
  if (await parallelPage.inputValue('#score-number') !== '60') throw new Error('automatic pass should prefill 60');
  await parallelPage.close();

  // Reproduce saving an existing 31-account schedule with all 33 selected.
  const template = sampleAccounts()[0];
  const many = Array.from({ length: 33 }, (_, i) => ({
    ...template, id: `user-${i}`, pin: `codex/user-${i}`, user: `user${i}@example.com`, label: `Demo ${i}`,
  }));
  const large = await makeHarness(t, { accounts: many });
  await large.call('/api/queue', { paused: true });
  const pins = many.map(a => a.pin);
  await large.call('/api/config', { count: 2, schedule: { enabled: true, targets: pins.slice(0, 31),
    intervalMinutes: 180, modelId: 'codex/gpt-5.5', effort: 'low', count: 1 } });
  const largePage = await browser.newPage();
  largePage.setDefaultTimeout(8000);
  await largePage.goto(large.base);
  await openSettings(largePage, 'schedule');
  assert.equal(await largePage.getAttribute('#targets-toggle', 'aria-expanded'), 'false');
  assert.equal(await largePage.locator('#targets-search').isVisible(), false);
  assert.doesNotMatch(await largePage.innerText('#schedule-summary'), /Demo 15/);
  await openTargets(largePage);
  assert.equal(await largePage.locator('#schedule-targets input:checked').count(), 31);
  await largePage.fill('#targets-search', 'user32@example.com');
  assert.equal(await largePage.locator('#schedule-targets input:visible').count(), 1);
  await largePage.fill('#targets-search', 'Demo 32');
  assert.equal(await largePage.locator('#schedule-targets input:visible').count(), 1);
  await largePage.click('#targets-all');
  assert.equal(await largePage.locator('#schedule-targets input:visible:checked').count(), 1);
  await largePage.fill('#targets-search', '');
  assert.equal(await largePage.locator('#schedule-targets input:checked').count(), 32);
  await largePage.click('#targets-all');
  await largePage.click('#targets-toggle');
  assert.equal(await largePage.locator('#targets-search').isVisible(), false);
  await openTargets(largePage);
  assert.equal(await largePage.locator('#schedule-targets input:checked').count(), 33);
  await saveSettings(largePage);
  await largePage.reload();
  await openSettings(largePage, 'schedule');
  await openTargets(largePage);
  assert.equal(await largePage.locator('#schedule-targets input:checked').count(), 33);
  await largePage.fill('#schedule-count', '2');
  await saveSettings(largePage);
  const updated = (await large.getState()).schedule;
  assert.deepEqual(updated.targets, pins);
  assert.equal(updated.intervalMinutes, 180);
  assert.equal(updated.count, 2);
  await largePage.check('#select-all');
  await largePage.click('#start-btn');
  await largePage.locator('#queued-count').filter({ hasText: '排队 66 项' }).waitFor();
  assert.equal(large.fake.chatCalls.length, 0);
  await largePage.close();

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
  const cyclePosts = configPosts(scheduledPage);
  await openSettings(scheduledPage, 'schedule');
  await scheduledPage.check('#schedule-enabled');
  await scheduledPage.click('#config-save');
  await scheduledPage.locator('#config-feedback').filter({ hasText: '请先勾选周期目标' }).waitFor();
  if ((await scheduled.getState()).schedule.enabled) throw new Error('schedule enabled without targets');
  await scheduledPage.selectOption('#schedule-model', 'codex/gpt-5.5');
  await scheduledPage.selectOption('#schedule-effort', 'high');
  await scheduledPage.fill('#schedule-count', '2');
  await closeSettings(scheduledPage);
  await scheduledPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await openSettings(scheduledPage, 'schedule');
  await openTargets(scheduledPage);
  await scheduledPage.click('#targets-import');
  assert.equal(await scheduledPage.locator('#schedule-targets input:checked').count(), 1);
  await scheduledPage.fill('#schedule-interval', '1');
  await saveSettings(scheduledPage);
  let scheduleState = await scheduled.getState();
  const oneHour = 60 * 60 * 1000;
  if (scheduleState.schedule.intervalMinutes !== 60 || scheduleState.schedule.nextRunAt !== scheduleClock.now + oneHour) throw new Error('schedule deadline saved incorrectly');
  if (scheduleState.schedule.modelId !== 'codex/gpt-5.5' || scheduleState.schedule.effort !== 'high' || scheduleState.schedule.count !== 2) throw new Error('schedule snapshot not saved');
  if (scheduleState.schedule.targets.join(',') !== 'codex/acct-a') throw new Error('schedule targets not saved');
  if (scheduleState.runs.length !== 0 || scheduled.fake.chatCalls.length !== 0) throw new Error('schedule should not run before due');
  const summary = await scheduledPage.locator('#schedule-summary').textContent();
  if (!summary.includes('每 1 小时') || !summary.includes('Codex A') || !summary.includes('GPT-5.5') || !summary.includes('high') || !summary.includes('每账号 2 次')) throw new Error('unexpected schedule summary: ' + summary);
  if (await scheduledPage.locator('#schedule-status').textContent() !== '已启用' || !(await scheduledPage.locator('#schedule-next').textContent()).includes('下次预计')) throw new Error('enabled schedule status missing');
  // Manual selections must not overwrite targets or reset the current timer.
  await scheduledPage.check('#select-all');
  await openSettings(scheduledPage, 'queue');
  await scheduledPage.fill('#concurrency-input', '4');
  await saveSettings(scheduledPage);
  assert.deepEqual(cyclePosts.at(-1), { concurrency: 4 });
  assert.deepEqual((await scheduled.getState()).schedule, scheduleState.schedule);
  scheduleClock.now += oneHour;
  const cycle = await scheduled.svc.tickSchedule();
  if (!cycle.ok || cycle.created !== 2) throw new Error('scheduled cycle did not enqueue: ' + JSON.stringify(cycle));
  await scheduledPage.locator('#batch-label').filter({ hasText: '2 / 2' }).waitFor();
  const cycleCard = firstCard(scheduledPage);
  assert.match(await cycleCard.locator('.outcome').innerText(), /周期/);
  assert.match(await cycleCard.locator('.history-toggle').innerText(), /历史记录 2 条/);
  assert.match(await cycleCard.locator('.pass-rate').innerText(), /100%/);
  if (await scheduledPage.locator('.history-run').count() !== 0) throw new Error('older periodic run should start collapsed inside the account entry');
  scheduleState = await scheduled.getState();
  if (scheduleState.runs.some((r) => r.source !== 'schedule' || r.reviewSource !== 'timing' || r.reviewScore !== 60 || !r.reviewedAt)) throw new Error('periodic runs should receive normal automatic timing scores');
  if (scheduled.fake.adminCalls.length !== 0 || scheduleState.accounts.filter((a) => a.score !== null).some((a) => a.score !== 60 || a.state !== 'schedulable' || !a.on)) throw new Error('passing periodic runs should keep accounts schedulable');
  await scheduledPage.screenshot({ path: '.test-tmp/ui-schedule.png', fullPage: true });
  await review(scheduledPage);
  await scheduledPage.locator('#review-panel').waitFor({ state: 'visible' });
  const scheduledMeta = await scheduledPage.locator('#review-meta').textContent();
  if (!scheduledMeta.includes('周期测试') || !scheduledMeta.includes('默认评 60 分')) throw new Error('review missing periodic source or automatic score reason');
  await scheduledPage.locator('#review-close').click();
  await openSettings(scheduledPage, 'schedule');
  await scheduledPage.uncheck('#schedule-enabled');
  await saveSettings(scheduledPage);
  assert.equal(await scheduledPage.locator('#schedule-status').textContent(), '未启用');
  scheduleState = await scheduled.getState();
  if (scheduleState.schedule.nextRunAt !== null || scheduleState.runs.length !== 2 || scheduleState.runs.some((r) => r.status !== 'done')) throw new Error('disabling lost completed periodic results');
  // Switching to minutes converts the saved one hour to 60; one minute itself is accepted.
  await openSettings(scheduledPage, 'schedule');
  await scheduledPage.selectOption('#schedule-unit', 'minutes');
  if (await scheduledPage.inputValue('#schedule-interval') !== '60') throw new Error('hour to minute conversion failed');
  await scheduledPage.fill('#schedule-interval', '1');
  await scheduledPage.check('#schedule-enabled');
  await saveSettings(scheduledPage);
  await waitFor(async () => { const s = await scheduled.getState(); return s.schedule.enabled && s.schedule.intervalMinutes === 1 && s.schedule.nextRunAt === scheduleClock.now + 60 * 1000; });
  await scheduledPage.waitForFunction(() => document.querySelector('#schedule-summary').textContent.includes('每 1 分钟'));
  await openSettings(scheduledPage, 'schedule');
  await scheduledPage.uncheck('#schedule-enabled');
  await saveSettings(scheduledPage);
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
  await firstCard(limitedPage).locator('.limit-info').waitFor();
  assert.equal(await firstCard(limitedPage).locator('.account-check .pill').textContent(), '限额');
  assert.match(await limitedPage.locator('#exceptions').innerText(), /限额 1/);
  const limitedText = await limitedPage.locator('body').textContent();
  if (limitedText.includes(rawLimit) || limitedText.includes('usage_limit') || limitedText.includes('rate_limit_exceeded')) throw new Error('raw Magpie limit JSON leaked to the page');
  if (!limitedText.includes('可调度')) throw new Error('limit marker should not replace schedulable badge');
  const limitedState = await limited.getState();
  if (limited.fake.adminCalls.length !== 0 || limitedState.runs[0].failureKind !== 'rate_limit' || limitedState.runs[0].error !== '账号触发限额，本次未完成测试') throw new Error('limit failure should be marked without changing scheduling');
  const limitedAccount = limitedState.accounts.find((a) => a.pin === 'codex/acct-a');
  if (!limitedAccount.rateLimited || limitedAccount.on !== true || limitedAccount.state !== 'schedulable') throw new Error('limited account marker missing or wrongly degraded');
  await limitedPage.screenshot({ path: '.test-tmp/ui-rate-limit.png', fullPage: true });
  await firstCard(limitedPage).getByRole('button', { name: '查看', exact: true }).click();
  await limitedPage.locator('#review-panel').waitFor({ state: 'visible' });
  if (await limitedPage.locator('#review-title').textContent() !== '用量受限') throw new Error('limited review title missing');
  assert.equal((await reviewDetails(limitedPage))['网关响应'], 'HTTP 429');
  assert.match((await reviewDetails(limitedPage))['判定依据'], /usage_limit_reached/);
  assert.match(await firstCard(limitedPage).locator('.limit-info').textContent(), /上游建议重试/);
  const limitedModal = await limitedPage.locator('#review-panel').textContent();
  if (!limitedModal.includes('本次没有可评分的回答') || limitedModal.includes(rawLimit) || limitedModal.includes('{')) throw new Error('limited review should be compact and clean');
  await limitedPage.locator('#review-close').click();
  await firstCard(limitedPage).getByRole('button', { name: '单账号复测' }).click();
  await firstCard(limitedPage).locator('.score').filter({ hasText: '60 分' }).waitFor();
  assert.equal(await firstCard(limitedPage).locator('.limit-info').count(), 0);
  assert.equal(await firstCard(limitedPage).locator('.pass-rate').innerText(), '有效通过率 100% (1/1)');
  if ((await limited.getState()).accounts.find((a) => a.pin === 'codex/acct-a').rateLimited !== false) throw new Error('successful retest should clear limited marker');
  limited.fake.setChatHandler((_, res) => {
    res.writeHead(429, { 'retry-after': '30' }).end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'Too many requests ' + rawLimit } }));
  });
  await firstCard(limitedPage).getByRole('button', { name: '单账号复测' }).click();
  await firstCard(limitedPage).locator('.outcome').filter({ hasText: '请求限流' }).waitFor();
  assert.equal(await firstCard(limitedPage).locator('.limit-info').count(), 0);
  assert.match(await firstCard(limitedPage).locator('.score').innerText(), /上次 60 分/);
  assert.ok(!(await limitedPage.locator('body').textContent()).includes(rawLimit));
  assert.equal((await limited.getState()).recovery.pendingCount, 0);
  await firstCard(limitedPage).getByRole('button', { name: '查看', exact: true }).click();
  await limitedPage.locator('#review-panel').waitFor();
  assert.equal(await limitedPage.locator('#review-title').textContent(), '请求限流');
  assert.equal((await reviewDetails(limitedPage))['网关响应'], 'HTTP 429');
  assert.match(await limitedPage.locator('#review-status').textContent(), /无法据此判断账号剩余额度/);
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
  await openSettings(recoveryPage, 'retest');
  await openRecoveryOptions(recoveryPage);
  await recoveryPage.selectOption('#recovery-model', 'codex/gpt-5.5');
  await recoveryPage.selectOption('#recovery-effort', 'low');
  await saveSettings(recoveryPage);
  let recoveryState = await recovery.getState();
  if (recoveryState.recovery.modelId !== 'codex/gpt-5.5' || recoveryState.recovery.effort !== 'low' || recoveryState.recovery.enabled !== true) throw new Error('recovery configuration did not persist');
  const recoverySummary = await recoveryPage.locator('#recovery-summary').textContent();
  if (!recoverySummary.includes('codex/gpt-5.5') || !recoverySummary.includes('思考等级：low')) throw new Error('saved recovery summary mismatch: ' + recoverySummary);
  await recoveryPage.reload({ waitUntil: 'domcontentloaded' });
  await recoveryPage.waitForFunction(() => document.querySelectorAll('#account-list input').length === 3);
  await recoveryPage.waitForFunction(() => document.querySelector('#recovery-model')?.value === 'codex/gpt-5.5' && document.querySelector('#recovery-effort')?.value === 'low');
  await openSettings(recoveryPage);
  await recoveryPage.selectOption('#model-select', 'codex/gpt-5.5');
  await recoveryPage.selectOption('#effort-select', 'high');
  await saveSettings(recoveryPage);
  await recoveryPage.locator('label.account-check', { hasText: 'Codex A' }).locator('input').check();
  await recoveryPage.click('#start-btn');
  await firstCard(recoveryPage).locator('.limit-info').filter({ hasText: '等待自动复测' }).waitFor();
  await recoveryPage.screenshot({ path: '.test-tmp/ui-recovery-waiting.png', fullPage: true });
  recoveryState = await recovery.getState();
  if (recoveryState.recovery.pendingCount !== 1 || !acct(recoveryState, 'codex/acct-a').recoveryPending) throw new Error('limited account should wait for automatic recovery');
  recoveryLimited = false;
  holdRecovery = true;
  recoveryClock.now += 60000;
  recoveryState = await waitFor(async () => {
    const s = await recovery.getState();
    const run = s.runs.find((r) => r.source === 'recovery');
    return releaseHeldRecovery && run?.status === 'running' && acct(s, 'codex/acct-a').recoveryInFlight ? s : null;
  });
  if (recovery.fake.chatCalls.length !== 2) throw new Error('recovery test did not send exactly one extra request');
  await firstCard(recoveryPage).locator('.limit-info').filter({ hasText: '自动复测中' }).waitFor();
  assert.match(await firstCard(recoveryPage).locator('.task').innerText(), /限额自动复测/);
  await recoveryPage.screenshot({ path: '.test-tmp/ui-recovery-inflight.png', fullPage: true });
  releaseHeldRecovery();
  await firstCard(recoveryPage).locator('.outcome').filter({ hasText: '限额自动复测' }).filter({ hasText: '60 分' }).waitFor();
  assert.equal(await firstCard(recoveryPage).locator('.limit-info').count(), 0);
  recoveryState = await recovery.getState();
  const recoveredA = acct(recoveryState, 'codex/acct-a');
  const autoRun = recoveryState.runs.find((r) => r.source === 'recovery');
  if (recoveredA.rateLimited || recoveredA.recoveryAttempts !== 1 || autoRun.status !== 'done' || autoRun.reviewScore !== 60) throw new Error('automatic recovery result did not clear the limit marker');
  const recCalls = recovery.fake.chatCalls;
  if (recCalls.length !== 2 || recCalls[1].body.model !== 'codex/gpt-5.5' || recCalls[1].body.reasoning_effort !== 'low') throw new Error('recovery test did not use the saved model/effort');
  if (recCalls[0].body.reasoning_effort !== 'high') throw new Error('manual test should have used the separately selected high effort');
  if ((await recoveryPage.locator('body').textContent()).includes('RAW_RECOVERY_UI')) throw new Error('raw limited response leaked into recovery UI');
  await recoveryPage.locator('.history-toggle').click();
  assert.match(await recoveryPage.locator('.history-run').last().innerText(), /用量受限/);
  await recoveryPage.close();

  // Rolling isolation and genuine capacity waits use the backend scheduler.
  const rolling = await makeHarness(t, { runTimeoutMs: 20000 });
  await rolling.call('/api/config', { minSeconds: 0 });
  const queue = await browser.newPage({ viewport: { width: 1280, height: 890 } });
  queue.setDefaultTimeout(8000);
  await queue.goto(rolling.base);
  await firstCard(queue).waitFor();
  const defaults = await rolling.getState();
  assert.equal(defaults.rolling, true);
  assert.equal(defaults.concurrency, 3);
  assert.equal(defaults.reservePercent, 80);
  let releaseRolling;
  rolling.fake.setChatHandler((_, res) => {
    releaseRolling = () => res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  t.after(() => releaseRolling?.());
  await queue.check('#select-all');
  await queue.click('#start-btn');
  await queue.locator('.running-row').waitFor();
  await queue.locator('#queue-reason').filter({ hasText: '保留' }).waitFor();
  const holding = await rolling.getState();
  assert.ok(holding.queueReason);
  assert.equal(await queue.locator('#queue-reason').textContent(), holding.queueReason);
  assert.equal(await queue.locator('#normal-list .queued').count(), 1);
  assert.equal(await queue.locator('.account-item').filter({ hasText: '临时停调' }).count(), 1);
  assert.equal(rolling.fake.chatCalls.length, 1);
  await queue.click('#queue-toggle');
  await queue.locator('#queue-toggle[aria-pressed=true]').waitFor();
  assert.equal((await rolling.getState()).paused, true);
  releaseRolling();
  await queue.locator('.dispatch.passed').waitFor();
  assert.equal(rolling.fake.chatCalls.length, 1);
  await queue.locator('#normal-list .queued').click();
  await queue.locator('.account-item:focus .task button').click();
  await queue.locator('.outcome').filter({ hasText: '已取消' }).waitFor();
  assert.equal((await rolling.getState()).runs.filter((r) => r.status === 'cancelled').length, 1);
  await queue.click('#queue-toggle');
  await queue.locator('#queue-toggle[aria-pressed=false]').waitFor();
  assert.equal((await rolling.getState()).paused, false);
  // A single eligible account cannot leave the pool with protection on.
  // The unified save must release that same job without another Start click.
  rolling.fake.setChatHandler(null);
  const posts = configPosts(queue);
  const { runIds: [heldId] } = await rolling.call('/api/runs', {
    accounts: ['codex/acct-a'], modelId: 'codex/gpt-6.1-sol', effort: 'high', count: 1,
  });
  await queue.click('#refresh');
  await queue.locator('#queue-reason').filter({ hasText: '保留量' }).waitFor();
  await openSettings(queue, 'queue');
  assert.ok(await queue.isChecked('#capacity-protection'));
  await queue.uncheck('#capacity-protection');
  assert.ok(await queue.isDisabled('#reserve-percent'));
  assert.equal(posts.length, 0);
  assert.equal(rolling.fake.chatCalls.length, 1);
  await saveSettings(queue);
  assert.deepEqual(posts, [{ capacityProtection: false }]);
  assert.equal((await rolling.waitRun(heldId)).reviewScore, 60);
  assert.equal(rolling.fake.chatCalls.length, 2);
  await queue.reload();
  await queue.locator('#config-toggle:enabled').waitFor();
  await openSettings(queue, 'queue');
  assert.ok(await queue.isChecked('#rolling') && await queue.isChecked('#idle-first'));
  assert.ok(!await queue.isChecked('#capacity-protection') && await queue.isDisabled('#reserve-percent'));
  await queue.check('#capacity-protection');
  assert.ok(await queue.isEnabled('#reserve-percent'));
  assert.equal(await queue.inputValue('#reserve-percent'), '80');
  await saveSettings(queue);
  assert.equal((await rolling.getState()).capacityProtection, true);
  await queue.close();

  // With a full 2-slot account, hold the response long enough to inspect the
  // shared third slot. Only the 80 s net time fits the default 60–120 s range.
  let boostNow = Date.now();
  const boost = await makeHarness(t, { now: () => boostNow, runTimeoutMs: 20000, scheduleSweepMs: 86400000 });
  boost.fake.state.lanes = { 'codex@a@example.com': { busy: 2, limit: 2, waiting: 0 } };
  const answer = Promise.withResolvers();
  t.after(answer.resolve);
  const routes = new Map();
  boost.fake.setChatHandler(async (call, res) => {
    await answer.promise;
    const queued = routes.size ? 0 : 70000;
    boostNow += 80000 + queued;
    routes.set(call.headers['x-magpie-session'], { done: true, queued, tries: [{ model: call.body.model, done: true }] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '模拟回答' } }] }));
  });
  boost.fake.setRouteHandler((req, res, url) => {
    const session = url.searchParams.get('session');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ session, route: routes.get(session) ?? null }));
  });
  const boostPage = await browser.newPage();
  boostPage.setDefaultTimeout(8000);
  const boostPosts = configPosts(boostPage);
  await boostPage.goto(boost.base);
  const boostCard = firstCard(boostPage);
  await boostCard.waitFor();
  await openSettings(boostPage, 'queue');
  assert.equal(await boostPage.isChecked('#boost-concurrency'), false);
  assert.match(await boostPage.locator('#boost-help').innerText(), /滚动轮测.*管理密钥.*共享/);
  await boostPage.check('#boost-concurrency');
  await refreshSettings(boostPage, 'queue');
  assert.ok(await boostPage.isChecked('#boost-concurrency'));
  assert.equal((await boost.getState()).boostConcurrency, false);
  assert.deepEqual(boostPosts, []);
  await saveSettings(boostPage);
  assert.deepEqual(boostPosts, [{ boostConcurrency: true }]);
  await boostPage.reload();
  await openSettings(boostPage, 'queue');
  assert.equal(await boostPage.isChecked('#boost-concurrency'), true);
  await closeSettings(boostPage);
  const runBoost = boostCard.getByRole('button', { name: '单账号复测' });
  await runBoost.click();
  await boostCard.locator('.facts').filter({ hasText: '临时并发 +1 · 上限 3' }).waitFor();
  assert.match(await boostPage.locator('#running-list').innerText(), /并发 \+1/);
  assert.equal(await boostPage.locator('#running-count').textContent(), '1 / 3');
  answer.resolve();
  await boostCard.locator('.outcome').filter({ hasText: '净耗时 80.0 s' }).waitFor();
  await boostCard.locator('.facts .pill.active').waitFor({ state: 'hidden' });
  assert.equal(boost.fake.state.lanes['codex@a@example.com'].limit, 2);
  assert.equal(await boostCard.locator('.score').textContent(), '60 分');
  assert.match(await boostCard.locator('.trend-track button').getAttribute('title'), /净耗时 80[.]0 s/);
  await boostCard.locator('.history-toggle').click();
  assert.match(await boostCard.locator('.history-run .result-meta').innerText(), /净耗时 80[.]0 s.*临时并发上限 3/);
  await review(boostPage);
  await boostPage.locator('#review-panel').waitFor();
  const measured = await reviewDetails(boostPage);
  assert.equal(measured['临时并发上限'], '3');
  assert.equal(measured['总耗时'], '150.0 s');
  assert.equal(measured['Magpie 排队'], '70.0 s');
  assert.equal(measured['评分耗时'], '80.0 s');
  await boostPage.click('#score-save');
  await boostPage.locator('#score-feedback').filter({ hasText: '评分已保存' }).waitFor();
  assert.match((await reviewDetails(boostPage))['耗时判定'], /80[.]0 秒，在当前合格范围/);
  await boostPage.click('#review-close');

  // A failed restoration must stay visible even if the affected card is filtered out.
  boost.fake.setConcurrencyHandler((call, res) => {
    if (call.method === 'POST' && call.body.limit === 2) res.writeHead(503).end('unavailable');
  });
  await runBoost.click();
  const warning = boostCard.locator('[role=alert]');
  await warning.waitFor();
  assert.equal(await boostCard.locator('.account-check .pill').textContent(), '等待恢复');
  assert.match(await boostCard.locator('.facts').innerText(), /临时停调，等待恢复并发上限/);
  assert.equal(await boostPage.locator('.running-row').count(), 0);
  const problem = acct(await boost.getState(), 'codex/acct-a').boostError;
  assert.ok(problem && (await warning.innerText()).includes(problem));
  await boostPage.fill('#account-search', 'b@ex');
  await boostPage.locator('#exceptions button').filter({ hasText: 'A01 并发异常' }).click();
  assert.equal(await boostPage.evaluate(() => document.activeElement.id), 'account-A01');
  await review(boostPage);
  await boostPage.locator('#review-panel').waitFor();
  assert.equal((await reviewDetails(boostPage))['Magpie 排队'], '0 ms');
  assert.ok(await boostPage.isDisabled('#score-save'));
  assert.match(await boostPage.locator('#review-hold').innerText(), /恢复后可保存评分/);
  boost.fake.setConcurrencyHandler(null);
  await boost.svc.tickSchedule();
  await boostPage.locator('#score-save:enabled').waitFor();
  await boostPage.click('#review-close');
  await boostPage.click('#refresh');
  await warning.waitFor({ state: 'hidden' });
  assert.equal(boost.fake.state.lanes['codex@a@example.com'].limit, 2);

  // Older records contain only the raw duration. Exercise both API shapes.
  await boostPage.route('**/api/{state,runs/*}', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const run of json.runs ?? [json]) {
      delete run.queueMs;
      delete run.scoreDurationMs;
      delete run.boostLimit;
    }
    await route.fulfill({ response, json });
  });
  await boostPage.reload();
  await boostCard.locator('.outcome').filter({ hasText: '80.0 s' }).waitFor();
  await review(boostPage);
  await boostPage.locator('#review-panel').waitFor();
  const legacy = await reviewDetails(boostPage);
  assert.equal(legacy['Magpie 排队'], '未报告');
  assert.equal(legacy['评分耗时'], '80.0 s（按总耗时）');
  await boostPage.close();

  // Short cooldown can be overridden manually. Long suspension requires a
  // passing probe, explicit restore or manual review before the next test.
  const suspensionClock = { now: Date.now() };
  const suspension = await makeHarness(t, { now: () => suspensionClock.now, scheduleSweepMs: 86400000 });
  const cooldown = await browser.newPage();
  cooldown.setDefaultTimeout(8000);
  await cooldown.goto(suspension.base);
  await openSettings(cooldown, 'retest');
  await cooldown.fill('#first-retry', '7');
  await cooldown.fill('#second-retry', '15');
  await cooldown.fill('#streak-limit', '2');
  await cooldown.fill('#suspension-days', '4');
  await settingsSection(cooldown, 'queue');
  await cooldown.fill('#reserve-percent', '0');
  await cooldown.uncheck('#idle-first');
  await saveSettings(cooldown);
  const saved = await suspension.getState();
  assert.deepEqual([saved.firstRetryMinutes, saved.secondRetryMinutes, saved.streakLimit, saved.suspensionDays, saved.reservePercent, saved.idleFirst], [7, 15, 2, 4, 0, false]);
  const cooldownCard = firstCard(cooldown);
  const retry = cooldownCard.getByRole('button', { name: '单账号复测' });
  await retry.click();
  await cooldownCard.filter({ hasText: '冷却中 · 已补测 0/2 次 · 复测' }).waitFor();
  await retry.click();
  await cooldownCard.filter({ hasText: '冷却中 · 已补测 1/2 次 · 复测' }).waitFor();
  await retry.click();
  await cooldownCard.filter({ hasText: '长期停调 · 已补测 2/2 次 · 复测' }).waitFor();
  assert.ok(await retry.isDisabled() && await cooldownCard.locator('input').isDisabled());
  await review(cooldown);
  await cooldown.click('#review-close');
  await cooldown.click('#restore-owned');
  assert.ok(acct(await suspension.getState(), 'codex/acct-a').suspendedUntil);
  await cooldown.click('#restore-owned');
  await cooldown.locator('#restore-feedback').filter({ hasText: '已恢复 1 个' }).waitFor();
  await cooldown.locator('#account-A01 input:enabled').waitFor();
  assert.ok(await retry.isEnabled());
  // Deactivating both optional probes must still leave the long probe armed.
  await openSettings(cooldown, 'retest');
  await cooldown.fill('#streak-limit', '1');
  await cooldown.uncheck('#cooldown-enabled');
  await cooldown.uncheck('#recovery-enabled');
  await saveSettings(cooldown);
  suspensionClock.now += 1000;
  await retry.click();
  await cooldownCard.filter({ hasText: '已补测 0/1 次 · 未安排短间隔复测' }).waitFor();
  await retry.click();
  await cooldownCard.filter({ hasText: '长期停调 · 已补测 1/1 次 · 复测' }).waitFor();
  const due = acct(await suspension.getState(), 'codex/acct-a').retestAt;
  assert.equal(due, suspensionClock.now + 4 * 86400000);
  await suspension.call('/api/config', { minSeconds: 0 });
  suspensionClock.now = due;
  await suspension.svc.tickSchedule();
  await cooldownCard.locator('.outcome').filter({ hasText: '降智复测' }).filter({ hasText: '60 分' }).waitFor();
  assert.equal(await cooldownCard.locator('.pass-rate').textContent(), '有效通过率 17% (1/6)');
  assert.ok(await retry.isEnabled());
  assert.equal(acct(await suspension.getState(), 'codex/acct-a').suspendedUntil, null);
  await cooldown.close();

  // Simulate the magpie web page.service proxy under a path prefix. Every
  // asset and API call must stay relative to the service URL.
  const prefix = '/magpie/proxytoken/_magpie/service';
  const badProxyRequests = [];
  let destination = h, sleeping, misses = 0, wakes = 0;
  const proxy = http.createServer((req, res) => {
    if (!req.url.startsWith(prefix + '/')) { badProxyRequests.push(req.url); res.writeHead(404); res.end('outside prefix'); return; }
    const upstreamPath = req.url.slice(prefix.length) || '/';
    if (sleeping) {
      if (req.method !== 'GET' || !upstreamPath.startsWith('/?')) {
        misses++; res.writeHead(502).end('host sleeping'); return;
      }
      wakes++; destination = sleeping; sleeping = null;
    }
    const headers = { ...req.headers, host: '127.0.0.1:' + destination.svc.port };
    if (headers.origin) headers.origin = 'null';
    const up = http.request({ host: '127.0.0.1', port: destination.svc.port, path: upstreamPath, method: req.method, headers }, (uro) => {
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
    await openSettings(sub);
    await sub.fill('#run-count', '4');
    let down = true;
    await sub.route('**/api/state*', route => down ? route.abort() : route.continue());
    await closeSettings(sub);
    await sub.click('#refresh');
    await sub.locator('#connection').filter({ hasText: '正在自动重试' }).waitFor({ timeout: 8000 });
    assert.equal(await sub.locator('#account-list input').count(), 3);
    down = false;
    await sub.locator('#connection').waitFor({ state: 'hidden', timeout: 8000 });
    await openSettings(sub);
    assert.equal(await sub.inputValue('#run-count'), '4');
    let submissions = 0;
    await sub.route('**/api/config', async route => {
      submissions++;
      await route.fetch(); // Write reached the service but the reply was lost.
      await route.abort();
    });
    await sub.click('#config-save');
    await sub.locator('#config-feedback').filter({ hasText: '避免重复提交' }).waitFor({ timeout: 5000 });
    assert.equal(submissions, 1);
    assert.equal((await h.getState()).count, 4);
    await sub.close();

    // A sleeping host returns a 502 without CORS to the opaque iframe. Only
    // a GET of the proxy root starts the replacement service with a new token.
    const framed = await browser.newPage();
    framed.setDefaultTimeout(12000);
    const url = `http://127.0.0.1:${proxy.address().port}${prefix}/?theme=dark`;
    await framed.route('**/__sandbox_parent__', route => route.fulfill({
      contentType: 'text/html', body: `<link rel="icon" href="data:,"><iframe sandbox="allow-scripts" src="${url}"></iframe>`,
    }));
    await framed.goto(url.split('?')[0] + '__sandbox_parent__');
    const panel = framed.frameLocator('iframe');
    await panel.locator('#account-list input').first().waitFor();
    const replacement = await makeHarness(t, { accounts: sampleAccounts().slice(0, 1) });
    sleeping = replacement;
    await panel.locator('#refresh').click();
    await panel.locator('#account-list input').first().waitFor();
    await waitFor(async () => wakes === 1 && (await panel.locator('#account-list input').count()) === 1, { timeout: 12000 });
    assert.ok(misses >= 2);
    assert.equal(await panel.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await panel.locator('#connection').isVisible(), false);
    assert.equal(replacement.fake.chatCalls.length, 0);
    assert.deepEqual(badProxyRequests, []);
    await framed.close();
  } finally { await new Promise((resolve) => proxy.close(resolve)); }

  // Keep both lanes populated with a single batch from the fake gateway.
  // Exercise the same live state in smoke runs and the optional documentation captures.
  const sample = sampleAccounts();
  const examples = ['A', 'B', 'C', 'D', 'E', 'F'].map((name, index) => {
    const id = 'acct-' + name.toLowerCase();
    return { ...sample[index % 2], id, pin: `codex/${id}`, label: `Codex ${name}`, user: `${name.toLowerCase()}@example.com` };
  });
  const visual = await makeHarness(t, { accounts: examples, runTimeoutMs: 30000 });
  const at = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
  const five = remaining => ({ name: '5 hours', remaining, resetsAt: at(132) });
  const week = remaining => ({ name: '7 days', remaining, resetsAt: at(4455) });
  const windows = [[five(82), week(63.5)], [week(42)], [five(0), week(9)],
    [{ ...five(100), notReadSince: at(-5) }, week(75)], [five(23), week(57)]];
  visual.fake.state.quotas = windows.map((spans, i) => ({ provider: 'codex', kind: 'subscription', pin: examples[i].pin,
    readAt: at(-4), windows: spans, ...(i === 4 && { readError: 'PRIVATE_PROVIDER_FAILURE' }) }));
  const preset = { modelId: 'codex/gpt-5.5', effort: 'high', count: 1 };
  await visual.call('/api/config', { ...preset, minSeconds: 0, maxSeconds: 30, reservePercent: 50 });
  const held = [];
  function releaseDemo() {
    visual.fake.setChatHandler(null);
    for (const res of held.splice(0)) res.end('data: [DONE]\n\n');
  }
  t.after(releaseDemo);
  visual.fake.setChatHandler((call, res) => {
    const pin = call.headers['x-magpie-account'];
    if (pin === 'codex/acct-c') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
      res.end(JSON.stringify({ error: { message: 'Usage limit reached', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const delta = pin === 'codex/acct-d' ? { reasoning_content: '整理思路' } : { content: '模拟回答' };
    res.write('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n');
    if (pin === 'codex/acct-a' || pin === 'codex/acct-b') res.end('data: [DONE]\n\n');
    else held.push(res);
  });
  await visual.call('/api/runs', { ...preset, accounts: examples.map((a) => a.pin) });
  await waitFor(() => held.length === 2);
  for (const [theme, output] of [['light', 'docs/screenshots/ui-smoke.png'], ['dark', 'docs/screenshots/ui-dark.png']]) {
    const shot = await browser.newPage({ viewport: { width: 1280, height: 980 } });
    shot.setDefaultTimeout(8000);
    await shot.goto(visual.base + '/?theme=' + theme);
    await shot.locator('.run-stage').filter({ hasText: '思考中' }).waitFor();
    await shot.locator('.run-stage').filter({ hasText: '输出中' }).waitFor();
    assert.equal(await shot.locator('#normal-list .passed').count(), 2);
    assert.equal(await shot.locator('#normal-list .queued').count(), 1);
    assert.equal(await shot.locator('#exceptions').textContent(), '限额 1');
    assert.equal(await shot.locator('#batch-percent').textContent(), '50%');
    const first = firstCard(shot).locator('.quota');
    await first.locator('.quota-left').first().waitFor();
    assert.deepEqual(await first.locator('.quota-left').allTextContents(), ['82%', '63.5%']);
    assert.equal(await first.locator('.quota-bar').first().evaluate(el => el.style.width), '82%');
    assert.equal(await first.locator('.quota-reset').count(), 2);
    assert.match(await first.innerText(), /重置/);
    assert.deepEqual(await shot.locator('#account-A02 .quota-label').allTextContents(), ['周额度']);
    assert.equal(await shot.locator('#account-A03 .quota-left').first().innerText(), '0%');
    assert.match(await shot.locator('#account-A04 .quota').innerText(), /已重置，待读取/);
    assert.doesNotMatch(await shot.locator('#account-A04 .quota').innerText(), /100%/);
    assert.match(await shot.locator('#account-A05 .quota').innerText(), /读取失败/);
    assert.equal(await shot.locator('#account-A06 .quota').innerText(), '暂无额度数据');
    assert.doesNotMatch(await shot.locator('body').innerText(), /PRIVATE_PROVIDER_FAILURE/);
    if (screenshots) await shot.screenshot({ path: output, fullPage: true });
    if (theme === 'dark') {
      windows[0][0].remaining = 6.2;
      await shot.click('#refresh');
      await first.locator('.quota-left').filter({ hasText: '6.2%' }).waitFor();
      for (const width of [390, 320]) {
        await shot.setViewportSize({ width, height: 810 });
        assert.ok(await shot.locator('.quota').evaluateAll(rows => rows.every(row => row.scrollWidth <= row.clientWidth)));
        if (width === 390 && screenshots) await firstCard(shot).screenshot({ path: '.test-tmp/quota-mobile14.png' });
      }
    }
    await shot.close();
  }
  releaseDemo();
  await waitFor(async () => (await visual.getState()).runs.every((r) => r.status !== 'queued' && r.status !== 'running'));

  console.log('UI smoke passed: key setup and removal, unified settings, rolling, capacity, temporary concurrency boost and restore warning, queue-adjusted scoring, pause, cancellation, suspension, manual restore, search, filters, card links, trend, matching accounts, account entries, per-account history, recovery configuration and automatic retest, review, gate, threshold, responsive layout, live themes, sandbox, concurrency, min/max timing, auto scoring, limited accounts, periodic schedule, quota windows and refresh, proxy.');
  console.log('Runs:', h.fake.chatCalls.length, 'admin calls:', h.fake.adminCalls.map((x) => x.action).join(','));
} finally {
  try { await browser?.close(); } catch {}
  for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
}
