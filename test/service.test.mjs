import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestPort } from './helpers/ports.mjs';
import { createEvalService } from '../lib/service.mjs';
import { PELICAN_PROMPT, PROMPT_SHA256 } from '../lib/prompt.mjs';
import { normaliseState } from '../lib/store.mjs';
import { makeHarness, startRunAndWait, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';

function acct(state, pin) { return state.accounts.find((a) => a.pin === pin); }
// These cases exercise the direct (non-rolling) scheduler. Rotation and its
// extra Off/On calls are covered separately in rotation.test.mjs.
async function allowFastTimer(h) { return h.call('/api/config', { rolling: false, concurrency: 1, minSeconds: 0, maxSeconds: 86400 }); }

test('state exposes only ChatGPT subscription accounts and their model/level metadata', async (t) => {
  const h = await makeHarness(t);
  const state = await h.getState();
  assert.deepEqual(state.accounts.map((a) => a.pin), ['codex/acct-a', 'codex/acct-b', 'chatgpt-api/acct-c']);
  assert.equal(state.accounts.some((a) => a.provider === 'claude'), false);
  assert.equal(state.accounts.some((a) => a.kind === 'key'), false);
  const a = acct(state, 'codex/acct-a');
  assert.deepEqual(a.models.find((m) => m.id === 'codex/gpt-5.5').reasoningLevels, ['low', 'medium', 'high']);
  assert.equal(a.score, null);
  assert.equal(a.state, 'schedulable');
  assert.equal(state.adminConfigured, true);
  assert.equal(state.adminSource, 'env');
  assert.equal(JSON.stringify(state).includes('test-admin-key'), false);
  assert.equal(state.runs.length, 0);
});

test('keyword tests send the exact prompt and qualify only on a literal match in the visible answer', async (t) => {
  const h = await makeHarness(t);
  await h.call('/api/config', { rolling: false, threshold: 95, minSeconds: 60, maxSeconds: 120 });
  const pin = 'codex/acct-a';
  const request = { accounts: [pin], modelId: 'codex/gpt-5.5' };
  const cases = [
    ['dingdong-v1', '叮咚鸡', '前缀 大狗叫 后缀', 60],
    ['dingdong-v1', '叮咚鸡', '小狗叫', 0],
    ['ciallo-v1', 'Ciallo', 'Ciallo～(∠・ω<)⌒★', 0],
    ['ciallo-v1', 'Ciallo', '你好，Ciallo～(∠・ω< )⌒★！ <html><svg></svg></html>', 60],
  ];
  assert.equal((await h.request('/api/runs', { ...request, promptId: 'unknown' })).status, 400);
  assert.equal((await h.request('/api/config', { promptId: 'unknown' })).status, 400);
  assert.equal((await h.request('/api/schedule', { enabled: false, promptId: 'unknown' })).status, 400);
  for (const [promptId, question, answer, score] of cases) {
    h.fake.setChatHandler((_, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: answer, reasoning_content: '大狗叫 Ciallo～(∠・ω< )⌒★' }, finish_reason: 'stop' }],
    })));
    const { runIds: [id] } = await h.call('/api/runs', { ...request, promptId });
    const run = await h.waitRun(id);
    assert.deepEqual(h.fake.chatCalls.at(-1).body.messages, [{ role: 'user', content: question }]);
    assert.equal(run.promptId, promptId);
    assert.equal(run.reviewSource, 'keyword');
    assert.equal(run.reviewScore, score);
    assert.equal(run.reviewState, score ? 'schedulable' : 'degraded');
    assert.equal(run.scoreDurationMs, null);
    assert.equal(run.hasPreview, false);
    const full = await h.call('/api/runs/' + id);
    assert.equal(full.content, answer);
    assert.equal(full.previewDocument, null);
  }
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
  assert.equal((await h.call('/api/scores', { runId: (await h.getState()).runs[0].id, score: 100 })).ok, true);
});

test('manual and scheduled prompts are saved independently and queued prompts survive restart', async (t) => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock });
  const pin = 'codex/acct-a';
  const modelId = 'codex/gpt-5.5';
  await h.call('/api/queue', { paused: true });
  const { schedule } = await h.call('/api/config', {
    rolling: false, promptId: 'dingdong-v1',
    schedule: { enabled: true, intervalMinutes: 60, targets: [pin], modelId, count: 1, promptId: 'ciallo-v1' },
  });
  const { runIds: [id] } = await h.call('/api/runs', { accounts: [pin], modelId });
  await h.call('/api/config', { promptId: 'pelican-original-v1' });
  await h.svc.close();
  h.fake.setChatHandler((call, res) => {
    const reply = call.body.messages[0].content === '叮咚鸡' ? '大狗叫' : 'Ciallo～(∠・ω< )⌒★';
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
  const svc = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, now: () => clock, log: () => {} });
  try {
    await withTestPort(port => svc.listen(port));
    const call = async (path, body) => {
      const r = await fetch(`http://127.0.0.1:${svc.port}/api/${path}`, {
        headers: { 'x-pelican-token': svc.token, 'content-type': 'application/json' },
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
      });
      assert.ok(r.ok);
      return r.json();
    };
    clock = schedule.nextRunAt;
    await svc.tickSchedule();
    let state = await call('state');
    assert.equal(state.runs.filter(r => r.source === 'schedule').length, 1);
    assert.equal(state.promptId, 'pelican-original-v1');
    assert.equal(state.schedule.promptId, 'ciallo-v1');
    assert.equal(state.runs.find(r => r.id === id).promptId, 'dingdong-v1');
    await call('queue', { paused: false });
    state = await waitFor(async () => {
      const snapshot = await call('state');
      return snapshot.runs.every(r => r.status === 'done') ? snapshot : null;
    });
    assert.deepEqual(h.fake.chatCalls.map(c => c.body.messages[0].content).sort(), ['Ciallo', '叮咚鸡']);
    assert.ok(state.runs.every(r => r.reviewScore === 60 && r.reviewSource === 'keyword'));
  } finally { await svc.close(); }
});

test('cooldown and quota recovery reuse the original keyword prompt', async (t) => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  const pin = 'codex/acct-a';
  const base = { accounts: [pin], modelId: 'codex/gpt-5.5' };
  const answer = (res, content) => res.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ choices: [{ message: { content } }] }));
  await h.call('/api/config', { rolling: false, firstRetryMinutes: 1 });
  h.fake.setChatHandler((_, res) => answer(res, '缺少关键词'));
  const { runIds: [failed] } = await h.call('/api/runs', { ...base, promptId: 'dingdong-v1' });
  assert.equal((await h.waitRun(failed)).reviewScore, 0);
  clock += 60000;
  h.fake.setChatHandler((_, res) => answer(res, '大狗叫'));
  await h.svc.tickSchedule();
  const cooldown = (await h.getState()).runs.find(r => r.source === 'cooldown');
  assert.equal((await h.waitRun(cooldown.id)).reviewScore, 60);
  assert.equal(h.fake.chatCalls.at(-1).body.messages[0].content, '叮咚鸡');

  h.fake.setChatHandler((_, res) => res.writeHead(429, { 'retry-after': '60' })
    .end(JSON.stringify({ error: { type: 'usage_limit_reached' } })));
  const { runIds: [limited] } = await h.call('/api/runs', { ...base, promptId: 'ciallo-v1' });
  assert.equal((await h.waitRun(limited)).failureKind, 'rate_limit');
  await h.call('/api/config', { promptId: 'dingdong-v1', recovery: { enabled: true, modelId: base.modelId, effort: 'high' } });
  clock += 60000;
  h.fake.setChatHandler((_, res) => answer(res, 'Ciallo～(∠・ω< )⌒★'));
  const { runIds: [recovery] } = await h.svc.tickRecovery();
  assert.equal((await h.waitRun(recovery)).reviewScore, 60);
  assert.equal(h.fake.chatCalls.at(-1).body.reasoning_effort, 'high');
  assert.equal(h.fake.chatCalls.at(-1).body.messages[0].content, 'Ciallo');
});

test('run request pins the account and uses the chosen model, reasoning effort and frozen prompt', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);

  let bad = await h.request('/api/runs', { accounts: ['codex/acct-b'], modelId: 'codex/gpt-6.1-sol', effort: null, count: 1 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /不支持模型/);
  bad = await h.request('/api/runs', { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'xhigh', count: 1 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /不支持思考等级/);
  bad = await h.request('/api/runs', { accounts: [], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(bad.status, 400);
  assert.equal(h.fake.chatCalls.length, 0);

  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  const run = runs[0];
  assert.equal(run.status, 'done');
  assert.equal(h.fake.chatCalls.length, 1);
  const call = h.fake.chatCalls[0];
  assert.equal(call.headers['x-magpie-account'], 'codex/acct-a');
  assert.equal(call.body.model, 'codex/gpt-5.5');
  assert.equal(call.body.reasoning_effort, 'high');
  assert.equal(call.body.stream, true);
  assert.equal(call.body.stream_options.include_usage, true);
  assert.equal(Object.hasOwn(call.body, 'tools'), false);
  assert.deepEqual(call.body.messages, [{ role: 'user', content: PELICAN_PROMPT }]);

  const full = await h.call('/api/runs/' + encodeURIComponent(run.id));
  assert.equal(full.status, 'done');
  assert.equal(full.promptSha, PROMPT_SHA256);
  assert.equal(full.model, 'codex/gpt-5.5');
  assert.equal(full.effort, 'high');
  assert.equal(full.usage.output, 22);
  assert.equal(full.finishReason, 'stop');
  assert.match(full.content, /fake pelican/);
  assert.match(full.previewHtml, /<svg/);
  assert.match(full.previewDocument, /Content-Security-Policy/);
  assert.match(full.previewDocument, /connect-src 'none'/);
  assert.ok(full.reasoningChars > 0);

  const second = await startRunAndWait(h, { accounts: ['codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(second.runs[0].status, 'done');
  assert.equal(Object.hasOwn(h.fake.chatCalls[1].body, 'reasoning_effort'), false);
  assert.equal(h.fake.chatCalls[1].headers['x-magpie-account'], 'codex/acct-b');
});

test('automatic pass gives default 60 and restores owned accounts; manual scores can override', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  const first = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  assert.equal(first.runs[0].reviewScore, 60);
  assert.equal(first.runs[0].reviewSource, 'timing');
  assert.equal(first.runs[0].reviewState, 'schedulable');
  assert.equal(h.fake.adminCalls.length, 0);
  let scored = await h.call('/api/scores', { runId: first.runs[0].id, score: 30, note: '构图差' });
  assert.deepEqual(scored.apply, { action: 'off' });
  assert.equal(h.fake.adminCalls.length, 1);
  assert.deepEqual(h.fake.adminCalls[0].body, { agent: 'codex', user: 'a@example.com', hours: 0 });
  assert.equal(h.fake.adminCalls[0].authorization, 'Bearer test-admin-key');

  let state = await h.getState();
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'degraded');
  assert.equal(a.on, false);
  assert.equal(a.score, 30);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(a.needsApply, false);
  assert.equal(acct(state, 'codex/acct-b').on, true);
  const runMeta = state.runs.find((r) => r.id === first.runs[0].id);
  assert.equal(runMeta.reviewedAt.length > 0, true);
  assert.equal(runMeta.reviewScore, 30);
  assert.equal(runMeta.reviewSource, 'manual');

  const second = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'low', count: 1 });
  assert.equal(second.runs[0].status, 'done');
  assert.equal(second.runs[0].reviewScore, 60);
  assert.equal(second.runs[0].reviewSource, 'timing');
  // The passing timing score restores only what this plugin had turned off.
  assert.equal(h.fake.adminCalls.length, 2);
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
  assert.deepEqual(h.fake.adminCalls.at(-1).body, { agent: 'codex', user: 'a@example.com' });
  scored = await h.call('/api/scores', { runId: second.runs[0].id, score: 90, note: '恢复了' });
  assert.deepEqual(scored.apply, { action: 'none' });
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'schedulable');
  assert.equal(a.on, true);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.score, 90);
});

test('an account the user had Off is never turned On by the scoring plugin', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  h.fake.setOn('codex/acct-b', false);
  await h.getState();
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await h.call('/api/scores', { runId: runs[0].id, score: 20 });
  let state = await h.getState();
  let b = acct(state, 'codex/acct-b');
  assert.equal(b.state, 'degraded');
  assert.equal(b.on, false);
  assert.equal(b.gate.ownedOff, false);
  assert.equal(h.fake.adminCalls.length, 0);

  await h.call('/api/scores', { runId: runs[0].id, score: 95 });
  state = await h.getState();
  b = acct(state, 'codex/acct-b');
  assert.equal(b.state, 'schedulable');
  assert.equal(b.on, false);
  assert.equal(b.gate.ownedOff, false);
  assert.equal(h.fake.adminCalls.length, 0);
});

test('manually re-enabling a degraded account is not fought; the explicit reapply button works', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await h.call('/api/scores', { runId: runs[0].id, score: 30 });
  assert.equal(h.fake.adminCalls.length, 1);
  h.fake.setOn('codex/acct-a', true);

  let state = await h.getState();
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.gate.reopened, true);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.on, true);
  assert.equal(a.state, 'degraded');

  await h.call('/api/scores', { runId: runs[0].id, score: 20 });
  assert.equal(h.fake.adminCalls.length, 1);
  state = await h.getState();
  assert.equal(acct(state, 'codex/acct-a').gate.reopened, true);

  const applied = await h.call('/api/apply', { accountPin: 'codex/acct-a' });
  assert.deepEqual(applied.apply, { action: 'off' });
  assert.equal(h.fake.adminCalls.length, 2);
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.on, false);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(a.gate.reopened, false);
});

test('without an admin key the score is kept as pending, and adding a key then applying works', async (t) => {
  const h = await makeHarness(t, { adminKey: null });
  await allowFastTimer(h);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  const scored = await h.call('/api/scores', { runId: runs[0].id, score: 10 });
  assert.equal(scored.apply.action, 'failed');
  let state = await h.getState();
  assert.equal(state.adminConfigured, false);
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'degraded');
  assert.equal(a.on, true);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.needsApply, true);
  assert.match(a.gate.applyError, /未配置/);
  assert.equal(h.fake.adminAttempts.length, 0);

  const saved = await h.call('/api/admin-key', { key: 'test-admin-key' });
  assert.equal(saved.adminConfigured, true);
  assert.equal(saved.adminSource, 'file');
  const applied = await h.call('/api/apply', { accountPin: 'codex/acct-a' });
  assert.deepEqual(applied.apply, { action: 'off' });
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.on, false);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(JSON.stringify(state).includes('test-admin-key'), false);
  assert.equal(JSON.stringify(saved).includes('test-admin-key'), false);
});

test('restore-owned only restores what the plugin switched off and marks it schedulable', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await h.call('/api/scores', { runId: runs[0].id, score: 25 });
  assert.equal(h.fake.account('codex/acct-a').on, false);

  const restored = await h.call('/api/restore-owned', {});
  assert.equal(restored.restored, 1);
  assert.equal(restored.failed, 0);
  assert.equal(h.fake.account('codex/acct-a').on, true);
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
  const state = await h.getState();
  const a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'schedulable');
  assert.equal(a.stateReason, 'restore');
  assert.equal(a.gate.ownedOff, false);

  const again = await h.call('/api/restore-owned', {});
  assert.equal(again.restored, 0);
});

test('changing the threshold recalculates score-based states and applies them', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await h.call('/api/scores', { runId: runs[0].id, score: 70 });
  let state = await h.getState();
  assert.equal(acct(state, 'codex/acct-a').state, 'schedulable');
  assert.equal(h.fake.adminCalls.length, 0);

  let changed = await h.call('/api/settings', { threshold: 80 });
  assert.equal(changed.changed, 1);
  state = await h.getState();
  assert.equal(state.threshold, 80);
  assert.equal(acct(state, 'codex/acct-a').state, 'degraded');
  assert.equal(acct(state, 'codex/acct-a').on, false);
  assert.equal(h.fake.adminCalls.at(-1).action, 'off');

  changed = await h.call('/api/settings', { threshold: 50 });
  assert.equal(changed.changed, 1);
  state = await h.getState();
  assert.equal(acct(state, 'codex/acct-a').state, 'schedulable');
  assert.equal(acct(state, 'codex/acct-a').on, true);
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
});

test('state, scores and ownership survive a service restart', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await h.call('/api/scores', { runId: runs[0].id, score: 30 });
  await h.svc.close();

  const svc2 = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, env: { MAGPIE_PELICAN_ADMIN_KEY: 'test-admin-key' }, log: () => {} });
  await withTestPort((port) => svc2.listen(port));
  t.after(async () => { try { await svc2.close(); } catch {} });
  const res = await fetch('http://127.0.0.1:' + svc2.port + '/api/state', { headers: { 'x-pelican-token': svc2.token } });
  assert.equal(res.status, 200);
  const state = await res.json();
  const a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'degraded');
  assert.equal(a.score, 30);
  assert.equal(a.on, false);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].status, 'done');
});

test('the service is loopback only, token protected and serves the sandboxed UI shell', async (t) => {
  const h = await makeHarness(t);
  const root = await fetch(h.base + '/');
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('content-security-policy').includes("frame-src 'self'"), true);
  const html = await root.text();
  assert.ok(html.includes('window.__pelican_eval_token = "' + h.token + '";'));
  assert.equal(html.includes('__PELICAN_TOKEN__'), false);
  const js = await fetch(h.base + '/app.js');
  assert.equal(js.status, 200);
  assert.equal((await js.text()).includes(h.token), false);

  const noToken = await h.request('/api/state', undefined, { token: false });
  assert.equal(noToken.status, 403);
  const evil = await h.request('/api/state', undefined, { headers: { origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  const preflight = await fetch(h.base + '/api/state', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, x-pelican-token' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
  const nullOrigin = await h.request('/api/state', undefined, { headers: { origin: 'null' } });
  assert.equal(nullOrigin.status, 200);
  const { request: httpRequest } = await import('node:http');
  const badHost = await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: h.svc.port, path: '/api/state', headers: { host: 'evil.example', 'x-pelican-token': h.token } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(badHost, 403);
});


test('a running test can be cancelled and cannot then be scored', async (t) => {
  const h = await makeHarness(t);
  let releaseHold;
  const hold = new Promise((resolve) => { releaseHold = resolve; });
  h.fake.setChatHandler(async (call, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(': held for the cancel test\n\n');
    await hold;
    try { res.end(); } catch {}
  });
  const created = await h.call('/api/runs', { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  const id = created.runIds[0];
  await waitFor(async () => {
    const state = await h.getState();
    return state.runs.find((r) => r.id === id).status === 'running';
  });
  const cancelling = await h.call('/api/runs/' + encodeURIComponent(id) + '/cancel', {});
  assert.equal(cancelling.ok, true);
  const run = await h.waitRun(id);
  assert.equal(run.status, 'cancelled');
  const scored = await h.request('/api/scores', { runId: id, score: 50 });
  assert.equal(scored.status, 409);
  releaseHold();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
});

test('live routing and reasoning progress appear before the first visible token', async (t) => {
  const h = await makeHarness(t);
  let releaseReasoning, releaseContent;
  const reasoningGate = new Promise((resolve) => { releaseReasoning = resolve; });
  const contentGate = new Promise((resolve) => { releaseContent = resolve; });
  t.after(() => { releaseReasoning(); releaseContent(); });
  let routed = false;
  let routeSessions = [];
  h.fake.setChatHandler(async (call, res) => {
    routed = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' });
    res.write(': waiting for the model\n\n');
    await reasoningGate;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '先想一想' } }] }) + '\n\n');
    await contentGate;
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  h.fake.setRouteHandler((req, res, url) => {
    const session = url.searchParams.get('session') || '';
    if (session) routeSessions.push(session);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      session, seq: 3,
      route: routed ? {
        id: 42, asked: 'codex/gpt-5.5', model: 'codex/gpt-5.5', effort: 'high', done: false,
        tries: [{ model: 'codex/gpt-5.5', effort: 'high', who: 'private@example.com', name: 'Codex', kind: 'account', done: false }],
      } : null,
    }));
  });
  const created = await h.call('/api/runs', { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  const id = created.runIds[0];
  let state = await waitFor(async () => {
    const snapshot = await h.getState();
    return snapshot.runs.find((r) => r.id === id)?.progress?.route ? snapshot : null;
  });
  let run = state.runs.find((r) => r.id === id);
  assert.equal(run.status, 'running');
  assert.equal(run.progress.routeStatus, 'available');
  assert.equal(run.progress.route.model, 'codex/gpt-5.5');
  assert.equal(run.progress.route.effort, 'high');
  assert.equal(run.progress.route.done, false);
  assert.ok(run.progress.dispatchedAt > 0);
  assert.ok(run.progress.headersAt > 0);
  assert.equal(JSON.stringify(run.progress).includes('private@example.com'), false);
  assert.equal(JSON.stringify(run.progress).includes('who'), false);
  // The session is ours and matches the request header; no unrelated route query is sent.
  assert.ok(routeSessions.length > 0 && routeSessions.every((session) => session.startsWith('pelican-eval/')));
  assert.equal(h.fake.chatCalls[0].headers['x-magpie-session'], routeSessions[0]);
  // A slot wait is reported only for the exact test session, not for other calls.
  const ourSession = h.fake.chatCalls[0].headers['x-magpie-session'];
  h.fake.state.active = [{ session: 'someone-else', phase: 'slot' }];
  const stage = async () => (await h.getState()).runs.find(r => r.id === id).progress;
  assert.equal((await stage()).waitPhase, undefined);
  h.fake.state.active.push({ session: ourSession, phase: 'slot', agent: 'hidden-client' });
  const waiting = await stage();
  assert.equal(waiting.waitPhase, 'slot');
  assert.doesNotMatch(JSON.stringify(waiting), /someone-else|hidden-client|pelican-eval\//);
  h.fake.state.active[1].phase = 'rpm';
  assert.equal((await stage()).waitPhase, 'rpm');
  h.fake.state.active[1].phase = 'upstream';
  assert.equal((await stage()).waitPhase, undefined);
  releaseReasoning();
  state = await waitFor(async () => {
    const snapshot = await h.getState();
    return snapshot.runs.find((r) => r.id === id)?.progress?.reasoningChars === 4 ? snapshot : null;
  });
  run = state.runs.find((r) => r.id === id);
  assert.equal(run.status, 'running');
  assert.equal(run.progress.contentChars, 0);
  assert.ok(run.progress.events > 0);
  assert.ok(run.progress.lastEventAt > 0);
  releaseContent();
  const finished = await h.waitRun(id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.progress, null);
  const full = await h.call('/api/runs/' + id);
  assert.equal(full.content, '完成');
  assert.equal(full.reasoningChars, 4);
  assert.match(h.logs.join('\n'), /run started/);
  assert.match(h.logs.join('\n'), /run done/);
});

test('concurrency limit runs streams in parallel, expands at runtime and refills freed slots', async (t) => {
  const h = await makeHarness(t);
  await allowFastTimer(h);
  let started = 0;
  let active = 0;
  let maxActive = 0;
  const releases = [];
  t.after(() => { for (const release of releases.splice(0)) release(); });
  h.fake.setChatHandler(async (call, res) => {
    started++;
    active++;
    maxActive = Math.max(maxActive, active);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' });
    res.write(': held for concurrency test\n\n');
    await new Promise((resolve) => releases.push(resolve));
    try {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '并发完成' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      res.end();
    } finally { active--; }
  });
  let state = await h.getState();
  assert.equal(state.concurrency, 1);
  await h.call('/api/runs', { accounts: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', count: 2 });
  await waitFor(() => started === 1);
  assert.equal((await h.getState()).runs.filter((r) => r.status === 'running').length, 1);
  const raised = await h.call('/api/settings', { concurrency: 3 });
  assert.equal(raised.concurrency, 3);
  await waitFor(() => started === 3);
  assert.equal(maxActive, 3);
  state = await h.getState();
  assert.equal(state.runs.filter((r) => r.status === 'running').length, 3);
  assert.equal(state.runs.filter((r) => r.status === 'queued').length, 1);
  for (const invalid of [0, 11, 1.5, '3', null]) {
    const response = await h.request('/api/settings', { concurrency: invalid });
    assert.equal(response.status, 400);
  }
  assert.equal((await h.getState()).concurrency, 3);
  await h.call('/api/settings', { concurrency: 2 });
  releases.shift()();
  await waitFor(async () => (await h.getState()).runs.filter((r) => r.status === 'done').length === 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(started, 3);
  releases.shift()();
  await waitFor(() => started === 4);
  assert.ok(maxActive <= 3);
  while ((await h.getState()).runs.some((r) => r.status === 'running' || r.status === 'queued')) {
    await waitFor(() => releases.length > 0);
    releases.shift()();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  state = await h.getState();
  assert.equal(maxActive, 3);
  assert.equal(started, 4);
  assert.equal(state.runs.filter((r) => r.status === 'done').length, 4);
});

test('test settings validate explicit min/max timing limits and survive restart without changing accounts', async (t) => {
  const h = await makeHarness(t);
  let state = await h.getState();
  assert.equal(state.minSeconds, 60);
  assert.equal(state.maxSeconds, 120);
  assert.equal(Object.hasOwn(state, 'expectedSeconds'), false);
  assert.equal(Object.hasOwn(state, 'toleranceSeconds'), false);
  const updated = await h.call('/api/settings', { minSeconds: 30, maxSeconds: 240 });
  assert.equal(updated.minSeconds, 30);
  assert.equal(updated.maxSeconds, 240);
  state = await h.getState();
  assert.equal(state.minSeconds, 30);
  assert.equal(state.maxSeconds, 240);
  assert.equal(h.fake.adminCalls.length, 0);
  for (const invalid of [-1, 86401, 1.5, '90', null]) {
    const bad = await h.request('/api/settings', { minSeconds: invalid });
    assert.equal(bad.status, 400);
  }
  for (const invalid of [0, 86401, 1.5, '30', null]) {
    const bad = await h.request('/api/settings', { maxSeconds: invalid });
    assert.equal(bad.status, 400);
  }
  const reversed = await h.request('/api/settings', { minSeconds: 200, maxSeconds: 100 });
  assert.equal(reversed.status, 400);
  state = await h.getState();
  assert.equal(state.minSeconds, 30);
  assert.equal(state.maxSeconds, 240);
  await h.call('/api/settings', { concurrency: 4, minSeconds: 0, maxSeconds: 86400 });
  await h.svc.close();
  const svc2 = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, env: {}, log: () => {} });
  await withTestPort((port) => svc2.listen(port));
  t.after(async () => { try { await svc2.close(); } catch {} });
  const res = await fetch('http://127.0.0.1:' + svc2.port + '/api/state', { headers: { 'x-pelican-token': svc2.token } });
  assert.equal(res.status, 200);
  state = await res.json();
  assert.equal(state.concurrency, 4);
  assert.equal(state.minSeconds, 0);
  assert.equal(state.maxSeconds, 86400);
  assert.equal(state.adminConfigured, false);
});


test('large manual and scheduled batches keep all targets across restart and use the normal queue', async (t) => {
  let clock = Date.UTC(2026, 11, 23, 12);
  const base = sampleAccounts()[0];
  const accounts = Array.from({ length: 100 }, (_, i) => ({
    ...base, id: String(i), pin: 'codex/' + i, user: `user${i}@example.com`, label: `Account ${i}`,
  }));
  const pins = accounts.map(a => a.pin);
  const h = await makeHarness(t, { accounts, now: () => clock });
  await h.call('/api/queue', { paused: true });
  const model = { modelId: 'codex/gpt-5.5', effort: 'low', count: 2 };
  const schedule = { ...model, targets: [...pins, pins[0]], intervalMinutes: 180, enabled: true };
  const saved = await h.call('/api/config', { concurrency: 3, schedule });
  assert.deepEqual(saved.schedule.targets, pins);
  const manual = await h.call('/api/runs', { ...model, accounts: [...pins, pins[0]] });
  assert.equal(new Set(manual.runIds).size, 200);
  await h.svc.close();

  const svc = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, now: () => clock, log: () => {} });
  try {
    await withTestPort(port => svc.listen(port));
    clock = saved.schedule.nextRunAt;
    await svc.tickSchedule();
    const res = await fetch(`http://127.0.0.1:${svc.port}/api/state`, { headers: { 'x-pelican-token': svc.token } });
    const state = await res.json();
    assert.deepEqual(state.schedule.targets, pins);
    assert.equal(state.concurrency, 3);
    assert.equal(state.runs.length, 400);
    for (const source of ['manual', 'schedule']) {
      const runs = state.runs.filter(r => r.source === source);
      assert.equal(runs.length, 200);
      assert.equal(new Set(runs.map(r => r.batchId)).size, 1);
      assert.ok(runs.every(r => r.status === 'queued' && r.batchSize === 200));
      assert.deepEqual(runs.map(r => r.accountPin).sort(), [...pins, ...pins].sort());
    }
    assert.equal(h.fake.chatCalls.length, 0);
    clock = state.schedule.nextRunAt;
    assert.equal((await svc.tickSchedule()).reason, 'busy');
  } finally { await svc.close(); }
});

test('periodic tests are opt-in, save a snapshot, wait until due and apply normal timing scores', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 3, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  let state = await h.getState();
  assert.equal(state.schedule.enabled, false);
  assert.equal(state.schedule.intervalMinutes, 720);
  assert.deepEqual(state.schedule.targets, []);
  assert.equal(state.schedule.nextRunAt, null);
  const valid = { enabled: true, intervalMinutes: 60, targets: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', effort: 'high', count: 2 };
  for (const patch of [
    { intervalMinutes: 0 }, { intervalMinutes: -5 }, { intervalMinutes: 1.5 }, { intervalMinutes: 525601 }, { targets: [] },
    { targets: ['codex/missing'] }, { modelId: 'codex/not-a-model' }, { effort: 'xhigh' }, { count: 0 }, { count: 11 },
  ]) {
    const bad = await h.request('/api/schedule', { ...valid, ...patch });
    assert.equal(bad.status, 400, JSON.stringify(patch));
  }
  state = await h.getState();
  assert.equal(state.schedule.enabled, false);
  assert.deepEqual(state.schedule.targets, []);
  const saved = await h.call('/api/schedule', valid);
  assert.equal(saved.schedule.enabled, true);
  assert.equal(saved.schedule.intervalMinutes, 60);
  assert.equal(saved.schedule.nextRunAt, clock + 60 * 60 * 1000);
  assert.deepEqual(saved.schedule.targets, valid.targets);
  assert.equal(saved.schedule.count, 2);
  assert.equal(saved.schedule.effort, 'high');
  assert.equal(saved.schedule.modelId, 'codex/gpt-5.5');
  state = await h.getState();
  assert.equal(state.runs.length, 0);
  assert.equal(h.fake.chatCalls.length, 0);
  clock += 60 * 60 * 1000 - 1;
  let ticked = await h.svc.tickSchedule();
  assert.equal(ticked.skipped, true);
  assert.equal(ticked.reason, 'not-due');
  assert.equal((await h.getState()).runs.length, 0);
  clock += 1;
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 4);
  assert.equal(ticked.cycleId, 1);
  state = await h.getState();
  assert.equal(state.runs.length, 4);
  assert.equal(state.schedule.lastRunAt, clock);
  assert.equal(state.schedule.nextRunAt, clock + 60 * 60 * 1000);
  assert.equal(state.schedule.lastError, null);
  for (const pin of valid.targets) {
    const runs = state.runs.filter((r) => r.accountPin === pin);
    assert.equal(runs.length, 2);
    for (const run of runs) {
      assert.equal(run.model, 'codex/gpt-5.5');
      assert.equal(run.effort, 'high');
      assert.equal(run.source, 'schedule');
    }
  }
  state = await waitFor(async () => {
    const snapshot = await h.getState();
    return snapshot.runs.length === 4 && snapshot.runs.every((r) => r.status === 'done') ? snapshot : null;
  });
  assert.ok(state.runs.every((r) => r.reviewSource === 'timing' && r.reviewScore === 60 && r.reviewState === 'schedulable' && r.reviewedAt));
  assert.ok(state.accounts.filter((a) => valid.targets.includes(a.pin)).every((a) => a.on === true && a.state === 'schedulable' && a.score === 60));
  assert.equal(h.fake.adminCalls.length, 0);
  clock = state.schedule.nextRunAt;
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 4);
  assert.equal(ticked.cycleId, 2);
  state = await h.getState();
  assert.equal(state.runs.length, 8);
  assert.equal(state.schedule.lastCycleId, 2);
});

test('state reads stay available while a slow serial gateway operation is in flight', async (t) => {
  let blocked = false;
  let accountCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async (url, init) => {
    if (blocked && String(url).includes('/v1/magpie/accounts')) {
      accountCalls++;
      await gate;
    }
    return fetch(url, init);
  };
  const h = await makeHarness(t, { fetchImpl });
  await h.getState();
  blocked = true;
  const config = h.call('/api/config', { threshold: 61 });
  try {
    await waitFor(() => accountCalls >= 1);
    const started = Date.now();
    const reads = await Promise.all([h.request('/api/state'), h.request('/api/state'), h.request('/api/state')]);
    assert.ok(Date.now() - started < 2500);
    assert.ok(reads.every((result) => result.status === 200 && result.body?.ok && result.body.stale));
    assert.equal(reads[0].body.accounts.length, 3);
  } finally { release(); await config; }
  assert.equal((await h.getState()).threshold, 61);
});

test('a timed out roster returns 503 when cold, shows only a labelled snapshot when warm and recovers', async (t) => {
  let stalled = true;
  const h = await makeHarness(t, { stateTimeoutMs: 180, fetchImpl(url, init) {
    if (!stalled || !url.includes('/magpie/accounts')) return fetch(url, init);
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
  } });
  const cold = await h.request('/api/state');
  assert.equal(cold.status, 503);
  assert.ok(cold.body.error);
  stalled = false;
  const initial = await waitFor(() => h.getState());
  stalled = true;
  h.fake.setOn('codex/acct-a', false);
  const cached = await h.getState();
  assert.equal(cached.stale, true);
  assert.ok(cached.snapshotAt);
  assert.deepEqual(cached.accounts, initial.accounts);
  assert.equal((await h.request('/api/state', undefined, { token: false })).status, 403);
  stalled = false;
  const live = await h.getState();
  assert.ok(!live.stale);
  assert.equal(acct(live, 'codex/acct-a').on, false);
});

test('disconnected readers share one refresh and cannot undo a later routing decision', async (t) => {
  let calls = 0, hold = false, adminSignal;
  const gate = Promise.withResolvers();
  const h = await makeHarness(t, { fetchImpl: async (url, init) => {
    if (url.includes('/magpie/accounts') && hold) { calls++; await gate.promise; }
    if (url.endsWith('/admin/login/off')) adminSignal = init.signal;
    return fetch(url, init);
  } });
  await allowFastTimer(h);
  const { runs: [run] } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5' });
  hold = true;
  const controller = new AbortController();
  const first = fetch(h.base + '/api/state', { headers: { 'x-pelican-token': h.token }, signal: controller.signal }).catch(() => null);
  try {
    await waitFor(() => calls === 1);
    const reads = Promise.all(Array.from({ length: 6 }, () => h.getState()));
    controller.abort();
    assert.equal(await first, null);
    const views = await reads;
    assert.ok(views.every(v => v.stale && v.accounts.length === 3));
    assert.equal(calls, 1);
  } finally { hold = false; gate.resolve(); }
  await h.call('/api/scores', { runId: run.id, score: 0 });
  assert.ok(adminSignal instanceof AbortSignal);
  const record = acct(await h.getState(), 'codex/acct-a');
  assert.equal(record.gate.ownedOff, true);
  assert.equal(record.gate.reopened, false);
  assert.equal(h.fake.chatCalls.length, 1);
});

test('a cold account-gateway failure returns JSON and leaves the service usable', async (t) => {
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/v1/magpie/accounts')) throw new Error('simulated gateway disconnect');
    return fetch(url, init);
  };
  const h = await makeHarness(t, { fetchImpl });
  const failed = await h.request('/api/state');
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /simulated gateway disconnect/);
  const stillAlive = await h.request('/api/state');
  assert.equal(stillAlive.status, 502);
  assert.match(stillAlive.body.error, /simulated gateway disconnect/);
});

test('periodic cycles skip while the previous cycle is active, and stopping cancels only scheduled work', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 4, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  const releases = [];
  let active = 0;
  let maxActive = 0;
  let started = 0;
  t.after(() => { for (const release of releases.splice(0)) release(); });
  h.fake.setChatHandler(async (call, res) => {
    started++;
    active++;
    maxActive = Math.max(maxActive, active);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'chatgpt-api' });
    res.write(': held\n\n');
    await new Promise((resolve) => releases.push(resolve));
    try { res.end('data: [DONE]\n\n'); } catch {} finally { active--; }
  });
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 360, targets: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  clock = saved.schedule.nextRunAt;
  let ticked = await h.svc.tickSchedule();
  assert.equal(ticked.created, 2);
  await waitFor(async () => {
    const s = await h.getState();
    return s.runs.filter((r) => r.status === 'running').length === 1 && s.runs.filter((r) => r.status === 'queued').length === 1;
  });
  const heldFirstCycle = clock;
  clock += 6 * 60 * 60 * 1000;
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.skipped, true);
  assert.equal(ticked.reason, 'busy');
  let state = await h.getState();
  assert.equal(state.runs.length, 2);
  assert.equal(state.schedule.lastCycleId, 1);
  assert.equal(state.schedule.lastRunAt, heldFirstCycle);
  assert.equal(state.schedule.nextRunAt, clock + 6 * 60 * 60 * 1000);
  assert.match(state.schedule.lastError, /上一周期/);
  const manual = await h.call('/api/runs', { accounts: ['chatgpt-api/acct-c'], modelId: 'chatgpt-api/gpt-5.5', effort: null, count: 1 });
  state = await h.getState();
  assert.equal(state.runs.find((r) => r.id === manual.runIds[0]).status, 'queued');
  const disabled = await h.call('/api/schedule', { enabled: false });
  assert.equal(disabled.cancelled, 2);
  state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.filter((r) => r.source === 'schedule' && r.status === 'cancelled').length === 2 && s.runs.find((r) => r.id === manual.runIds[0]).status === 'running' ? s : null;
  });
  assert.equal(state.schedule.enabled, false);
  assert.equal(state.schedule.nextRunAt, null);
  await waitFor(() => releases.length === 2);
  for (const release of releases.splice(0)) release();
  const manualDone = await h.waitRun(manual.runIds[0]);
  assert.equal(manualDone.status, 'done');
  assert.equal(manualDone.source, 'manual');
  // The mock handler still counts the aborted upstream until its gate is released.
  assert.equal(started, 2);
  state = await h.getState();
  assert.equal(state.runs.filter((r) => r.source === 'schedule' && r.status === 'done').length, 0);
  assert.equal(h.fake.adminCalls.length, 0);
});

test('periodic failures wait for the next interval, skip missing accounts and resume after recovery', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 5, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 360, targets: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  const second = h.fake.accounts.findIndex((a) => a.pin === 'codex/acct-b');
  const removedB = h.fake.accounts.splice(second, 1)[0];
  clock = saved.schedule.nextRunAt;
  let ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 1);
  assert.equal(ticked.skipped, 1);
  let state = await h.getState();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].accountPin, 'codex/acct-a');
  assert.match(state.schedule.lastError, /账号清单/);
  const firstRunAt = state.schedule.lastRunAt;
  const firstDeadline = clock + 6 * 60 * 60 * 1000;
  assert.equal(state.schedule.nextRunAt, firstDeadline);
  await waitFor(async () => (await h.getState()).runs[0].status === 'done');
  const first = h.fake.accounts.findIndex((a) => a.pin === 'codex/acct-a');
  const removedA = h.fake.accounts.splice(first, 1)[0];
  clock += 6 * 60 * 60 * 1000;
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, false);
  assert.equal(ticked.created, 0);
  state = await h.getState();
  assert.equal(state.runs.length, 1);
  assert.equal(state.schedule.lastCycleId, 1);
  assert.equal(state.schedule.lastRunAt, firstRunAt);
  assert.equal(state.schedule.nextRunAt, clock + 6 * 60 * 60 * 1000);
  assert.match(state.schedule.lastError, /codex\/acct-a/);
  assert.match(state.schedule.lastError, /codex\/acct-b/);
  h.fake.accounts.push(removedA, removedB);
  clock += 6 * 60 * 60 * 1000;
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 2);
  assert.equal(ticked.cycleId, 2);
  state = await h.getState();
  assert.equal(state.schedule.lastError, null);
  assert.equal(state.runs.length, 3);
  assert.deepEqual(state.runs.filter((r) => r.source === 'schedule').map((r) => r.accountPin).sort(), ['codex/acct-a', 'codex/acct-a', 'codex/acct-b']);
  assert.equal(h.fake.adminCalls.length, 0);
});

test('a due periodic test recovers after restart and runs once for missed intervals', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 6, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 360, targets: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'low', count: 1 });
  const sixHours = 6 * 60 * 60 * 1000;
  assert.equal(saved.schedule.nextRunAt, clock + sixHours);
  await h.svc.close();
  clock += sixHours * 3 + 12345;
  const svc2 = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, env: { MAGPIE_PELICAN_ADMIN_KEY: 'test-admin-key' }, log: () => {}, now: () => clock });
  await withTestPort((port) => svc2.listen(port));
  t.after(async () => { try { await svc2.close(); } catch {} });
  const readState = async () => {
    const response = await fetch('http://127.0.0.1:' + svc2.port + '/api/state', { headers: { 'x-pelican-token': svc2.token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  let state = await waitFor(async () => {
    const snapshot = await readState();
    return snapshot.runs.length === 1 ? snapshot : null;
  });
  assert.equal(state.schedule.enabled, true);
  assert.deepEqual(state.schedule.targets, ['codex/acct-a']);
  assert.equal(state.schedule.effort, 'low');
  assert.equal(state.schedule.lastCycleId, 1);
  assert.equal(state.schedule.lastRunAt, clock);
  assert.equal(state.schedule.nextRunAt, clock + sixHours);
  assert.equal(state.runs[0].source, 'schedule');
  await new Promise((resolve) => setTimeout(resolve, 100));
  state = await readState();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].status, 'done');
  assert.equal(state.runs[0].reviewSource, 'timing');
  assert.equal(state.runs[0].reviewScore, 60);
});

test('background sweep automatically launches a due periodic cycle without a manual click', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 8, 0, 0);
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 20 });
  await allowFastTimer(h);
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 1, targets: ['codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(saved.schedule.intervalMinutes, 1);
  assert.equal(saved.schedule.nextRunAt, clock + 60 * 1000);
  assert.equal((await h.getState()).runs.length, 0);
  clock = saved.schedule.nextRunAt;
  const state = await waitFor(async () => {
    const snapshot = await h.getState();
    return snapshot.runs.length === 1 && snapshot.runs[0].status === 'done' ? snapshot : null;
  });
  assert.equal(state.runs[0].source, 'schedule');
  assert.equal(state.runs[0].accountPin, 'codex/acct-b');
  assert.equal(state.runs[0].reviewSource, 'timing');
  assert.equal(state.runs[0].reviewScore, 60);
  assert.equal(state.schedule.lastCycleId, 1);
  assert.equal(state.schedule.lastRunAt, clock);
});

test('saved hour schedules migrate to minutes without changing their timing', () => {
  const migrated = normaliseState({ schedule: { enabled: true, intervalHours: 6, targets: ['codex/acct-a'], modelId: 'codex/gpt-5.5', count: 1 } });
  assert.equal(migrated.schedule.intervalMinutes, 360);
  assert.equal(migrated.schedule.enabled, true);
  assert.equal(migrated.schedule.modelId, 'codex/gpt-5.5');
  const oneMinute = normaliseState({ schedule: { enabled: true, intervalMinutes: 1, targets: ['codex/acct-a'], modelId: 'codex/gpt-5.5', count: 1 } });
  assert.equal(oneMinute.schedule.intervalMinutes, 1);
  assert.equal(oneMinute.schedule.enabled, true);
  const defaults = normaliseState({});
  assert.equal(defaults.schedule.intervalMinutes, 720);
  assert.equal(defaults.settings.minSeconds, 60);
  assert.equal(defaults.settings.maxSeconds, 120);
  const legacy = normaliseState({ settings: { expectedSeconds: 90, toleranceSeconds: 30 } });
  assert.equal(legacy.settings.minSeconds, 60);
  assert.equal(legacy.settings.maxSeconds, 120);
  assert.equal(Object.hasOwn(legacy.settings, 'expectedSeconds'), false);
  assert.equal(Object.hasOwn(legacy.settings, 'toleranceSeconds'), false);
  const legacyZeroMin = normaliseState({ settings: { expectedSeconds: 30, toleranceSeconds: 30 } });
  assert.equal(legacyZeroMin.settings.minSeconds, 0);
  assert.equal(legacyZeroMin.settings.maxSeconds, 60);
  const explicit = normaliseState({ settings: { minSeconds: 45, maxSeconds: 300, expectedSeconds: 90, toleranceSeconds: 30 } });
  assert.equal(explicit.settings.minSeconds, 45);
  assert.equal(explicit.settings.maxSeconds, 300);
  const invalid = normaliseState({ settings: { minSeconds: 200, maxSeconds: 100 } });
  assert.equal(invalid.settings.minSeconds, 60);
  assert.equal(invalid.settings.maxSeconds, 120);
  const legacyState = normaliseState({
    accounts: { 'codex/acct-a': { score: 60, rateLimitAt: 1000, rateLimitResetAt: 5000, recoveryPending: true, recoveryDueAt: 5000 },
      'codex/acct-b': { rateLimitAt: 1000, rateLimitResetAt: null, recoveryInFlightRunId: 'probe' } },
    runs: [{ id: 'old', accountPin: 'codex/acct-a', status: 'failed', failureKind: 'rate_limit' },
      { id: 'probe', accountPin: 'codex/acct-b', status: 'queued', source: 'recovery' }],
  });
  assert.deepEqual(legacyState.recovery, { enabled: true, modelId: '', effort: null, lastRunAt: null, lastError: null });
  for (const a of Object.values(legacyState.accounts)) {
    assert.equal(a.rateLimitAt, null);
    assert.equal(a.recoveryPending, false);
    assert.equal(a.recoveryDueAt, null);
    assert.equal(a.recoveryInFlightRunId, null);
  }
  assert.equal(legacyState.accounts['codex/acct-a'].score, 60);
  assert.equal(legacyState.runs[0].failureKind, 'unverified');
  assert.equal(legacyState.runs[1].status, 'cancelled');
  const disabledLegacy = normaliseState({ recovery: { enabled: false }, accounts: { 'codex/acct-a': { rateLimitAt: 1000, rateLimitResetAt: 5000 } } });
  assert.equal(disabledLegacy.recovery.enabled, false);
  assert.equal(disabledLegacy.accounts['codex/acct-a'].recoveryPending, false);
  assert.equal(disabledLegacy.accounts['codex/acct-a'].recoveryDueAt, null);
  const configured = normaliseState({ recovery: { enabled: true, modelId: 'codex/gpt-5.5', effort: 'high', lastRunAt: 77, lastError: 'old' } });
  assert.equal(configured.recovery.modelId, 'codex/gpt-5.5');
  assert.equal(configured.recovery.effort, 'high');
  assert.equal(configured.recovery.lastRunAt, 77);
  assert.equal(configured.recovery.lastError, 'old');
});

test('fast completed run automatically gets zero, degrades and stops scheduling; manual re-score can restore it', async (t) => {
  const h = await makeHarness(t);
  const { runs } = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  const run = runs[0];
  assert.equal(run.status, 'done');
  assert.ok(run.durationMs < 60000);
  assert.equal(run.reviewScore, 0);
  assert.equal(run.reviewState, 'degraded');
  assert.equal(run.reviewSource, 'timing');
  assert.equal(run.reviewReason.includes('低于最短合格时间 60 秒'), true);
  assert.ok(run.reviewedAt);
  let state = await h.getState();
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.score, 0);
  assert.equal(a.state, 'degraded');
  assert.equal(a.stateReason, 'timing');
  assert.equal(a.on, false);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(a.note.includes('自动评 0 分'), true);
  assert.equal(h.fake.adminCalls.length, 1);
  assert.equal(h.fake.adminCalls[0].action, 'off');
  assert.deepEqual(h.fake.adminCalls[0].body, { agent: 'codex', user: 'a@example.com', hours: 0 });
  // A failed time gate remains degraded even at a zero score threshold.
  const threshold = await h.call('/api/settings', { threshold: 0 });
  assert.equal(threshold.changed, 0);
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'degraded');
  assert.equal(a.on, false);
  await h.call('/api/settings', { threshold: 60 });
  const rescored = await h.call('/api/scores', { runId: run.id, score: 85, note: '人工复评通过' });
  assert.deepEqual(rescored.apply, { action: 'on' });
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.score, 85);
  assert.equal(a.state, 'schedulable');
  assert.equal(a.stateReason, 'score');
  assert.equal(a.on, true);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.note, '人工复评通过');
  const reviewed = state.runs.find((r) => r.id === run.id);
  assert.equal(reviewed.reviewScore, 85);
  assert.equal(reviewed.reviewSource, 'manual');
  assert.equal(reviewed.reviewReason, '人工复评通过');
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
});

test('time gate includes both boundaries; passing answers get 60 and just-outside answers get 0', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await h.call('/api/config', { rolling: false, minSeconds: 60, maxSeconds: 120 });
  const durations = [60000, 120000, 59999, 120001];
  h.fake.setChatHandler(async (call, res) => {
    clock += durations.shift();
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': call.body.model.split('/')[0] });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const atA1 = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(atA1.runs[0].durationMs, 60000);
  assert.equal(atA1.runs[0].reviewScore, 60);
  assert.equal(atA1.runs[0].reviewState, 'schedulable');
  const atA2 = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(atA2.runs[0].durationMs, 120000);
  assert.equal(atA2.runs[0].reviewScore, 60);
  assert.equal(atA2.runs[0].reviewState, 'schedulable');
  const fast = await startRunAndWait(h, { accounts: ['codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(fast.runs[0].durationMs, 59999);
  assert.equal(fast.runs[0].reviewScore, 0);
  assert.equal(fast.runs[0].reviewState, 'degraded');
  assert.match(fast.runs[0].reviewReason, /低于最短合格时间 60 秒/);
  const slow = await startRunAndWait(h, { accounts: ['chatgpt-api/acct-c'], modelId: 'chatgpt-api/gpt-5.5', effort: null, count: 1 });
  assert.equal(slow.runs[0].durationMs, 120001);
  assert.equal(slow.runs[0].reviewScore, 0);
  assert.equal(slow.runs[0].reviewState, 'degraded');
  assert.match(slow.runs[0].reviewReason, /超过最长合格时间 120 秒/);
  const state = await h.getState();
  assert.equal(acct(state, 'codex/acct-a').score, 60);
  assert.equal(acct(state, 'codex/acct-a').state, 'schedulable');
  assert.equal(acct(state, 'codex/acct-b').on, false);
  assert.equal(acct(state, 'chatgpt-api/acct-c').on, false);
  assert.deepEqual(h.fake.adminCalls.map((c) => c.action), ['off', 'off']);
});

test('a generic 429 on a Pro account leaves its score and next scheduled test intact', async (t) => {
  let clock = Date.now();
  const accounts = sampleAccounts();
  accounts[0].plan = 'prolite';
  const h = await makeHarness(t, { accounts, now: () => clock, scheduleSweepMs: 86400000 });
  await allowFastTimer(h);
  const pin = 'codex/acct-a';
  const request = { accounts: [pin], modelId: 'codex/gpt-5.5', count: 1 };
  await startRunAndWait(h, request);
  const { schedule } = await h.call('/api/schedule', { enabled: true, intervalMinutes: 180, targets: [pin], modelId: request.modelId, count: 1 });
  h.fake.setChatHandler((_, res) => {
    res.writeHead(429, { 'retry-after': '60' }).end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'Too many requests', debug: 'RAW_PROVIDER' } }));
  });
  const { runs: [run] } = await startRunAndWait(h, request);
  assert.equal(run.failureKind, 'throttled');
  assert.equal(run.failureStatus, 429);
  assert.equal(run.reviewScore, null);
  const a = acct(await h.getState(), pin);
  assert.equal(a.score, 60);
  assert.equal(a.rateLimited, false);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.on, true);
  assert.equal(h.fake.adminCalls.length, 0);
  clock += 16 * 60000;
  assert.equal((await h.svc.tickRecovery()).created, 0);
  assert.equal(h.fake.chatCalls.length, 2);
  assert.ok(!JSON.stringify(await h.call('/api/runs/' + run.id)).includes('RAW_PROVIDER'));
  h.fake.setChatHandler(null);
  clock = schedule.nextRunAt;
  assert.equal((await h.svc.tickSchedule()).created, 1);
  const scheduled = (await h.getState()).runs.find(r => r.source === 'schedule');
  assert.equal((await h.waitRun(scheduled.id)).status, 'done');
});

test('a real usage refusal without a reset is probed once and an unrelated 429 cannot renew it', async (t) => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await allowFastTimer(h);
  const pin = 'codex/acct-a';
  h.fake.setChatHandler((_, res) => {
    const type = h.fake.chatCalls.length === 1 ? 'usage_limit_reached' : 'rate_limit_error';
    res.writeHead(429).end(JSON.stringify({ error: { type } }));
  });
  const { runs: [first] } = await startRunAndWait(h, { accounts: [pin], modelId: 'codex/gpt-5.5' });
  assert.equal(first.limitEvidence, 'usage_limit_reached');
  const account = acct(await h.getState(), pin);
  assert.equal(account.limitTiming, 'fallback');
  assert.equal(account.recoveryDueAt, clock + 900000);
  clock += 900000;
  const probe = await h.svc.tickRecovery();
  assert.equal((await h.waitRun(probe.runIds[0])).failureKind, 'throttled');
  assert.equal(acct(await h.getState(), pin).rateLimited, false);
  clock += 900000;
  assert.equal((await h.svc.tickRecovery()).created, 0);
  assert.equal(h.fake.chatCalls.length, 2);
});

test('rate-limited account gets a compact marker, clean failed run, clears on success and is skipped by periodic tests', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 10, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  const raw = 'RAW_UPSTREAM_SECRET_BODY';
  h.fake.setChatHandler(async (call, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
    res.end(JSON.stringify({ error: { message: 'Usage limit reached ' + raw, type: 'rate_limit_exceeded', code: 'usage_limit_reached', debug: { raw } } }));
  });
  const first = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  const failed = first.runs[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failureKind, 'rate_limit');
  assert.equal(failed.error, '账号触发限额，本次未完成测试');
  assert.equal(failed.reviewScore, null);
  assert.equal(failed.reviewedAt, null);
  let state = await h.getState();
  assert.equal(JSON.stringify(state).includes(raw), false);
  assert.equal(JSON.stringify(failed).includes(raw), false);
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, true);
  assert.equal(a.rateLimitAt, clock);
  assert.equal(a.state, 'schedulable');
  assert.equal(a.score, null);
  assert.equal(a.on, true);
  assert.equal(h.fake.adminCalls.length, 0);
  const full = await h.call('/api/runs/' + failed.id);
  assert.equal(full.content, null);
  assert.equal(JSON.stringify(full).includes(raw), false);
  h.fake.setChatHandler(null);
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 1, targets: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  clock = saved.schedule.nextRunAt;
  let ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 1);
  assert.equal(ticked.skipped, 1);
  await waitFor(async () => {
    const s = await h.getState();
    return s.runs.length === 2 && s.runs.every((r) => r.status === 'done' || r.status === 'failed') ? s : null;
  });
  state = await h.getState();
  assert.match(state.schedule.lastError, /限额/);
  assert.equal(state.runs.find((r) => r.accountPin === 'codex/acct-b').reviewScore, 60);
  assert.equal(acct(state, 'codex/acct-a').rateLimited, true);
  assert.equal(h.fake.adminCalls.length, 0);
  clock += 1000;
  const retest = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  assert.equal(retest.runs[0].status, 'done');
  assert.equal(retest.runs[0].reviewScore, 60);
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, false);
  assert.equal(a.rateLimitAt, null);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.recoveryDueAt, null);
  const callsBeforeDue = h.fake.chatCalls.length;
  clock = Math.max(clock, state.schedule.nextRunAt);
  ticked = await h.svc.tickSchedule();
  assert.equal(ticked.ok, true);
  assert.equal(ticked.created, 2);
  assert.equal(ticked.skipped, 0);
  assert.equal(ticked.recovery.created, 0);
  await waitFor(() => h.fake.chatCalls.length === callsBeforeDue + 2);
  state = await h.getState();
  assert.equal(state.runs.filter((r) => r.source === 'recovery').length, 0);
  assert.equal(h.fake.chatCalls.length, callsBeforeDue + 2);
});

test('a queued periodic run is skipped when its account becomes rate-limited before dispatch', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 12, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  const heldA = [];
  t.after(() => { for (const release of heldA.splice(0)) release(); });
  h.fake.setChatHandler(async (call, res) => {
    if (call.headers['x-magpie-account'] === 'codex/acct-b') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
      res.end(JSON.stringify({ error: { message: 'Usage limit RAW_RACE', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.write(': held for timing\n\n');
    await new Promise((resolve) => heldA.push(resolve));
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await h.call('/api/runs', { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  await waitFor(() => heldA.length === 1);
  await h.call('/api/runs', { accounts: ['codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  const saved = await h.call('/api/schedule', { enabled: true, intervalMinutes: 1, targets: ['codex/acct-a', 'codex/acct-b'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  clock = saved.schedule.nextRunAt;
  const ticked = await h.svc.tickSchedule();
  assert.equal(ticked.created, 2);
  assert.equal(ticked.skipped, 0);
  let state = await h.getState();
  const scheduledA = state.runs.find((r) => r.source === 'schedule' && r.accountPin === 'codex/acct-a');
  const scheduledB = state.runs.find((r) => r.source === 'schedule' && r.accountPin === 'codex/acct-b');
  assert.equal(acct(state, 'codex/acct-b').rateLimited, false);
  await h.call('/api/settings', { concurrency: 2 });
  state = await waitFor(async () => {
    const s = await h.getState();
    const b = s.runs.find((r) => r.accountPin === 'codex/acct-b' && r.source === 'manual');
    const a = s.runs.find((r) => r.id === scheduledA.id);
    return b.status === 'failed' && b.failureKind === 'rate_limit' && a.status === 'running' ? s : null;
  });
  assert.equal(acct(state, 'codex/acct-b').rateLimited, true);
  assert.equal(h.fake.chatCalls.length, 3);
  heldA.shift()();
  state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.id === scheduledB.id).status === 'cancelled' ? s : null;
  });
  const skipped = state.runs.find((r) => r.id === scheduledB.id);
  assert.equal(skipped.failureKind, 'rate_limit');
  assert.equal(skipped.error, '账号当前标记为限额，周期任务已跳过');
  assert.equal(skipped.reviewScore, null);
  assert.equal(skipped.contentChars, 0);
  assert.equal(h.fake.chatCalls.length, 3);
  assert.equal(JSON.stringify(state).includes('RAW_RACE'), false);
  heldA.shift()();
  await waitFor(async () => (await h.getState()).runs.every((r) => ['done', 'failed', 'cancelled'].includes(r.status)));
  assert.equal(h.fake.chatCalls.length, 3);
});

test('a limited account automatically runs one recovery test when reset is due, inheriting its last configuration', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 14, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  let limited = true;
  h.fake.setChatHandler(async (call, res) => {
    if (limited) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
      res.end(JSON.stringify({ error: { message: 'usage limit RAW_RECOVERY', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  const first = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  assert.equal(first.runs[0].failureKind, 'rate_limit');
  let state = await h.getState();
  assert.deepEqual({ enabled: state.recovery.enabled, modelId: state.recovery.modelId, effort: state.recovery.effort, pendingCount: state.recovery.pendingCount, inFlightCount: state.recovery.inFlightCount }, { enabled: true, modelId: '', effort: null, pendingCount: 1, inFlightCount: 0 });
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, true);
  assert.equal(a.recoveryPending, true);
  assert.equal(a.recoveryDueAt, clock + 120000);
  assert.equal(a.rateLimitResetAt, clock + 120000);
  assert.equal(a.recoveryAttempts, 0);
  assert.equal(a.recoveryInFlight, false);
  let ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 0);
  assert.equal(ticked.reason, 'not-due');
  clock += 119999;
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 0);
  assert.equal(h.fake.chatCalls.length, 1);
  limited = false;
  clock += 1;
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 1);
  assert.equal(ticked.runIds.length, 1);
  const recoveryId = ticked.runIds[0];
  state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.id === recoveryId).status === 'done' ? s : null;
  });
  const recoveryRun = state.runs.find((r) => r.id === recoveryId);
  assert.equal(recoveryRun.source, 'recovery');
  assert.equal(recoveryRun.accountPin, 'codex/acct-a');
  assert.equal(recoveryRun.model, 'codex/gpt-5.5');
  assert.equal(recoveryRun.effort, 'high');
  assert.equal(recoveryRun.reviewScore, 60);
  assert.equal(recoveryRun.reviewSource, 'timing');
  assert.equal(h.fake.chatCalls.length, 2);
  assert.equal(h.fake.chatCalls[1].body.model, 'codex/gpt-5.5');
  assert.equal(h.fake.chatCalls[1].body.reasoning_effort, 'high');
  assert.equal(h.fake.chatCalls[1].headers['x-magpie-account'], 'codex/acct-a');
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, false);
  assert.equal(a.rateLimitAt, null);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.recoveryInFlight, false);
  assert.equal(a.recoveryAttempts, 1);
  assert.equal(a.recoveryLastAttemptAt, clock);
  assert.equal(a.recoveryLastError, null);
  assert.equal(state.recovery.lastRunAt, clock);
  assert.equal(state.recovery.lastError, null);
  assert.equal(h.fake.adminCalls.length, 0);
  assert.equal(JSON.stringify(state).includes('RAW_RECOVERY'), false);
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 0);
  assert.equal(h.fake.chatCalls.length, 2);
});

test('a recovery test that is still rate-limited rearms itself for the next reset instead of spamming', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 15, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  let limited = true;
  h.fake.setChatHandler(async (call, res) => {
    if (limited) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
      res.end(JSON.stringify({ error: { message: 'weekly quota exhausted RAW_STILL_LIMITED', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  clock += 120000;
  let ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 1);
  const firstRecovery = ticked.runIds[0];
  let state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.id === firstRecovery).status === 'failed' ? s : null;
  });
  const failedRun = state.runs.find((r) => r.id === firstRecovery);
  assert.equal(failedRun.source, 'recovery');
  assert.equal(failedRun.failureKind, 'rate_limit');
  assert.equal(failedRun.reviewScore, null);
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, true);
  assert.equal(a.recoveryPending, true);
  assert.equal(a.recoveryInFlight, false);
  assert.equal(a.recoveryDueAt, clock + 120000);
  assert.equal(a.rateLimitResetAt, clock + 120000);
  assert.equal(a.recoveryAttempts, 1);
  assert.equal(h.fake.chatCalls.length, 2);
  clock += 119999;
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 0);
  assert.equal(h.fake.chatCalls.length, 2);
  limited = false;
  clock += 1;
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 1);
  const secondRecovery = ticked.runIds[0];
  state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.id === secondRecovery).status === 'done' ? s : null;
  });
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, false);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.recoveryInFlight, false);
  assert.equal(a.recoveryAttempts, 2);
  assert.equal(h.fake.chatCalls.length, 3);
  assert.equal(state.runs.filter((r) => r.source === 'recovery').length, 2);
  ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 0);
  assert.equal(h.fake.chatCalls.length, 3);
});

test('saved recovery configuration validates, chooses an explicit model/effort, and survives restart', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 16, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  let state = await h.getState();
  assert.equal(state.recovery.modelId, '');
  assert.equal(state.recovery.effort, null);
  const badModel = await h.request('/api/recovery', { enabled: true, modelId: 'codex/not-a-model', effort: null });
  assert.equal(badModel.status, 400);
  const badEffort = await h.request('/api/recovery', { enabled: true, modelId: 'codex/gpt-5.5', effort: 'bogus' });
  assert.equal(badEffort.status, 400);
  assert.equal((await h.getState()).recovery.modelId, '');
  const saved = await h.call('/api/recovery', { enabled: true, modelId: 'codex/gpt-5.5', effort: 'low' });
  assert.equal(saved.recovery.enabled, true);
  assert.equal(saved.recovery.modelId, 'codex/gpt-5.5');
  assert.equal(saved.recovery.effort, 'low');
  let calls = 0;
  h.fake.setChatHandler(async (call, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '300' });
      res.end(JSON.stringify({ error: { message: 'usage limit RAW_CONFIG', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
  state = await h.getState();
  assert.equal(acct(state, 'codex/acct-a').recoveryPending, true);
  assert.equal(acct(state, 'codex/acct-a').recoveryDueAt, clock + 300000);
  await h.svc.close();
  const svc2 = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, env: { MAGPIE_PELICAN_ADMIN_KEY: 'test-admin-key' }, log: () => {}, now: () => clock });
  await withTestPort((port) => svc2.listen(port));
  t.after(async () => { try { await svc2.close(); } catch {} });
  const readState = async () => {
    const response = await fetch('http://127.0.0.1:' + svc2.port + '/api/state', { headers: { 'x-pelican-token': svc2.token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  state = await readState();
  assert.equal(state.recovery.enabled, true);
  assert.equal(state.recovery.modelId, 'codex/gpt-5.5');
  assert.equal(state.recovery.effort, 'low');
  assert.equal(acct(state, 'codex/acct-a').rateLimited, true);
  assert.equal(acct(state, 'codex/acct-a').recoveryPending, true);
  assert.equal(acct(state, 'codex/acct-a').recoveryDueAt, clock + 300000);
  clock += 299999;
  assert.equal((await svc2.tickRecovery()).created, 0);
  clock += 1;
  const ticked = await svc2.tickRecovery();
  assert.equal(ticked.created, 1);
  const id = ticked.runIds[0];
  state = await waitFor(async () => {
    const s = await readState();
    return s.runs.find((r) => r.id === id).status === 'done' ? s : null;
  });
  const recoveryRun = state.runs.find((r) => r.id === id);
  assert.equal(recoveryRun.source, 'recovery');
  assert.equal(recoveryRun.model, 'codex/gpt-5.5');
  assert.equal(recoveryRun.effort, 'low');
  assert.equal(recoveryRun.reviewScore, 60);
  assert.equal(h.fake.chatCalls.length, 2);
  assert.equal(h.fake.chatCalls[1].body.model, 'codex/gpt-5.5');
  assert.equal(h.fake.chatCalls[1].body.reasoning_effort, 'low');
  assert.equal(acct(state, 'codex/acct-a').rateLimited, false);
  assert.equal(acct(state, 'codex/acct-a').recoveryAttempts, 1);
});

test('disabling automatic recovery keeps manual-only expiry; re-enabling re-arms existing limited accounts', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 17, 0, 0);
  const h = await makeHarness(t, { now: () => clock });
  await allowFastTimer(h);
  let limited = true;
  h.fake.setChatHandler(async (call, res) => {
    if (limited) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
      res.end(JSON.stringify({ error: { message: 'usage limit RAW_DISABLED', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  let saved = await h.call('/api/recovery', { enabled: false, modelId: '', effort: null });
  assert.equal(saved.recovery.enabled, false);
  await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  let state = await h.getState();
  let a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, true);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.recoveryDueAt, null);
  assert.equal((await h.svc.tickRecovery()).created, 0);
  assert.equal(h.fake.chatCalls.length, 1);
  clock += 60000;
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, false);
  assert.equal((await h.svc.tickRecovery()).created, 0);
  assert.equal(h.fake.chatCalls.length, 1);
  // A new limited episode while disabled is manual-only. Saving enabled arms it.
  await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, true);
  assert.equal(a.recoveryPending, false);
  assert.equal(a.rateLimitResetAt, clock + 60000);
  saved = await h.call('/api/recovery', { enabled: true, modelId: 'codex/gpt-5.5', effort: 'medium' });
  assert.equal(saved.recovery.enabled, true);
  assert.equal(saved.changed, 1);
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.recoveryPending, true);
  assert.equal(a.recoveryDueAt, clock + 60000);
  clock += 60000;
  limited = false;
  const ticked = await h.svc.tickRecovery();
  assert.equal(ticked.created, 1);
  state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.id === ticked.runIds[0]).status === 'done' ? s : null;
  });
  a = acct(state, 'codex/acct-a');
  assert.equal(a.rateLimited, false);
  assert.equal(a.recoveryAttempts, 1);
  assert.equal(h.fake.chatCalls.length, 3);
  assert.equal(h.fake.chatCalls[2].body.model, 'codex/gpt-5.5');
  assert.equal(h.fake.chatCalls[2].body.reasoning_effort, 'medium');
});

test('background sweep automatically launches a recovery test when the reset time arrives', async (t) => {
  let clock = Date.UTC(2026, 11, 22, 18, 0, 0);
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 20 });
  await allowFastTimer(h);
  let limited = true;
  h.fake.setChatHandler(async (call, res) => {
    if (limited) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
      res.end(JSON.stringify({ error: { message: 'usage limit RAW_SWEEP', code: 'usage_limit_reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: null, count: 1 });
  limited = false;
  clock += 60000;
  const state = await waitFor(async () => {
    const s = await h.getState();
    return s.runs.find((r) => r.source === 'recovery')?.status === 'done' ? s : null;
  }, 4000);
  const auto = state.runs.find((r) => r.source === 'recovery');
  assert.equal(auto.accountPin, 'codex/acct-a');
  assert.equal(auto.reviewScore, 60);
  assert.equal(state.runs.filter((r) => r.source === 'recovery').length, 1);
  assert.equal(acct(state, 'codex/acct-a').rateLimited, false);
  assert.equal(acct(state, 'codex/acct-a').recoveryAttempts, 1);
  assert.equal(h.fake.chatCalls.length, 2);
});
