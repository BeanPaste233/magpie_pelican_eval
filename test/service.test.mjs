import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestPort } from './helpers/ports.mjs';
import { createEvalService } from '../lib/service.mjs';
import { PELICAN_PROMPT, PROMPT_SHA256 } from '../lib/prompt.mjs';
import { makeHarness, startRunAndWait, waitFor } from './helpers/harness.mjs';

function acct(state, pin) { return state.accounts.find((a) => a.pin === pin); }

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

test('run request pins the account and uses the chosen model, reasoning effort and frozen prompt', async (t) => {
  const h = await makeHarness(t);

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

test('manual score switches the official On/Off gate; a high score restores only what the plugin owns', async (t) => {
  const h = await makeHarness(t);
  const first = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 });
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

  const second = await startRunAndWait(h, { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', effort: 'low', count: 1 });
  assert.equal(second.runs[0].status, 'done');
  scored = await h.call('/api/scores', { runId: second.runs[0].id, score: 90, note: '恢复了' });
  assert.deepEqual(scored.apply, { action: 'on' });
  assert.equal(h.fake.adminCalls.at(-1).action, 'on');
  assert.deepEqual(h.fake.adminCalls.at(-1).body, { agent: 'codex', user: 'a@example.com' });
  state = await h.getState();
  a = acct(state, 'codex/acct-a');
  assert.equal(a.state, 'schedulable');
  assert.equal(a.on, true);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.score, 90);
});

test('an account the user had Off is never turned On by the scoring plugin', async (t) => {
  const h = await makeHarness(t);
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
  assert.equal(h.fake.adminCalls.length, 0);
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

test('test settings validate timing tolerance and survive restart without changing accounts', async (t) => {
  const h = await makeHarness(t);
  let state = await h.getState();
  assert.equal(state.expectedSeconds, 90);
  assert.equal(state.toleranceSeconds, 30);
  const updated = await h.call('/api/settings', { expectedSeconds: 120, toleranceSeconds: 45 });
  assert.equal(updated.expectedSeconds, 120);
  assert.equal(updated.toleranceSeconds, 45);
  state = await h.getState();
  assert.equal(state.expectedSeconds, 120);
  assert.equal(state.toleranceSeconds, 45);
  assert.equal(h.fake.adminCalls.length, 0);
  for (const invalid of [0, 3601, 1.5, '90', null]) {
    const bad = await h.request('/api/settings', { expectedSeconds: invalid });
    assert.equal(bad.status, 400);
  }
  for (const invalid of [-1, 3601, 1.5, '30', null]) {
    const bad = await h.request('/api/settings', { toleranceSeconds: invalid });
    assert.equal(bad.status, 400);
  }
  await h.call('/api/settings', { concurrency: 4, expectedSeconds: 105, toleranceSeconds: 15 });
  await h.svc.close();
  const svc2 = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url, env: {}, log: () => {} });
  await withTestPort((port) => svc2.listen(port));
  t.after(async () => { try { await svc2.close(); } catch {} });
  const res = await fetch('http://127.0.0.1:' + svc2.port + '/api/state', { headers: { 'x-pelican-token': svc2.token } });
  assert.equal(res.status, 200);
  state = await res.json();
  assert.equal(state.concurrency, 4);
  assert.equal(state.expectedSeconds, 105);
  assert.equal(state.toleranceSeconds, 15);
  assert.equal(state.adminConfigured, false);
});
