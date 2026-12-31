import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';
import { answerProbe, fingerprintId, samples, successfulProbes } from './helpers/probes.mjs';
import { DUBIAS } from '../lib/prompt.mjs';
import { requestProbe, SampleError } from '../lib/probe.mjs';
import { normaliseState } from '../lib/store.mjs';

const pin = 'codex/acct-a', modelId = 'codex/gpt-5.5';
const request = { accounts: [pin], modelId, promptId: fingerprintId, effort: 'high', count: 9 };
async function create(h, body = request) {
  const { runIds } = await h.call('/api/runs', body);
  assert.equal(runIds.length, 1);
  return runIds[0];
}

test('one fixed preset governs manual, scheduled, migrated and direct requests', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/queue', { paused: true });
  const schedule = { ...request, targets: [pin], intervalMinutes: 60, enabled: true };
  await h.call('/api/config', { ...request, schedule, concurrency: 7 });
  const initial = await h.getState();
  assert.deepEqual(initial.dubiasPreset, { defaultModel: 'gpt-6.3-astra', effort: 'low', concurrency: 2, samples: 3,
    maxRetries: 2, confidence: 0.95, requestMs: 360000, idleMs: 75000, maxBytes: 524288, maxChars: 16384 });
  for (const cfg of [initial, initial.schedule]) assert.deepEqual([cfg.count, cfg.effort], [1, 'low']);
  assert.equal(initial.concurrency, 7);
  assert.equal(initial.executionConcurrency, 2);
  await create(h);
  clock = initial.schedule.nextRunAt;
  await h.svc.tickSchedule();
  const queued = (await h.getState()).runs;
  assert.equal(queued.length, 2);
  assert.ok(queued.every(r => r.effort === 'low' && r.batchSize === 1));
  const old = { settings: request, schedule, runs: ['one', 'two'].map(id => ({ id, accountPin: pin, batchId: 'old',
    promptId: fingerprintId, effort: 'high', status: 'queued' })) };
  for (let i = 0; i < 2; i++) {
    const migrated = normaliseState(old);
    assert.equal(migrated.settings.count, 1);
    assert.equal(migrated.schedule.effort, 'low');
    assert.deepEqual(migrated.runs.map(r => r.status), ['queued', 'cancelled']);
    assert.equal(migrated.runs[0].effort, 'low');
  }
});

test('the two retries are shared across groups, not reset after each good sample', async t => {
  const h = await makeHarness(t, { adminKey: '', runTimeoutMs: 1 });
  const replies = ['12', samples[0].text, samples[0].text, samples[1].text, samples[2].text];
  h.fake.setProbeHandler((_, res) => answerProbe(res, replies.shift()));
  const result = await h.waitRun(await create(h));
  assert.equal(result.status, 'done', result.error);
  assert.equal(result.fingerprint.status, 'suspected');
  assert.equal(result.fingerprint.attempts, 5);
  assert.equal(result.fingerprint.retries, 2);
  assert.equal(result.usage.total, 35);
  const calls = h.fake.state.probeCalls;
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls.map(c => c.headers['x-magpie-session'])).size, 5);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.deepEqual(calls[2].body, calls[3].body);
  assert.ok(calls.every(c => c.body.reasoning.effort === 'low'));
  assert.equal(result.reviewScore, null);
  assert.equal((await h.getState()).accounts[0].state, 'schedulable');
});

test('throttle and quota failures stop immediately, recovery retains the original fingerprint model', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, recovery: { enabled: true, modelId: 'codex/gpt-6.1-sol', effort: 'high' } });
  h.fake.setProbeHandler((_, res) => res.writeHead(429).end('Too many requests'));
  assert.equal((await h.waitRun(await create(h))).fingerprint.attempts, 1);
  h.fake.setProbeHandler((_, res) => res.writeHead(429, { 'retry-after': '30' }).end(JSON.stringify({ error: { type: 'usage_limit_reached' } })));
  assert.equal((await h.waitRun(await create(h))).failureKind, 'rate_limit');
  assert.equal(h.fake.state.probeCalls.length, 2);
  h.fake.setProbeHandler(successfulProbes());
  clock += 30000;
  const { runIds } = await h.svc.tickRecovery();
  const probe = await h.waitRun(runIds[0]);
  assert.equal(probe.promptId, fingerprintId);
  assert.equal(probe.model, modelId);
  assert.equal(probe.effort, 'low');
  assert.equal(probe.reviewScore, null);
  assert.equal(h.fake.state.probeCalls.length, 5);
  assert.equal((await h.getState()).accounts[0].rateLimited, false);
});

test('a suspected downgrade cannot close an account before an operator applies it', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, firstRetryMinutes: 1 });
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h);
  const r = await h.waitRun(id);
  assert.equal(r.fingerprint.status, 'suspected');
  assert.equal(r.reviewSource, null);
  assert.equal(h.fake.adminCalls.length, 0);
  assert.equal((await h.getState()).accounts[0].degradedStreak, 0);
  await h.call('/api/scores', { runId: id, score: 0, state: 'degraded' });
  assert.deepEqual(h.fake.adminCalls.map(x => x.action), ['off']);
  clock += 60000;
  h.fake.setProbeHandler(successfulProbes());
  await h.svc.tickSchedule();
  const cooldown = (await h.getState()).runs.find(x => x.source === 'cooldown');
  assert.equal((await h.waitRun(cooldown.id)).status, 'done');
  await h.svc.tickSchedule();
  const state = await h.getState();
  assert.equal(state.accounts[0].degradedStreak, 1);
  assert.equal(state.accounts[0].on, false);
  assert.equal(state.runs.length, 2);
  await h.call('/api/scores', { runId: cooldown.id, score: 60, state: 'schedulable' });
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
});

for (const concurrency of [1, 8]) {
  test(`Dubias runs two distinct accounts with other-mode concurrency ${concurrency}`, async t => {
    const a = sampleAccounts()[0];
    const accounts = Array.from({ length: 4 }, (_, i) => ({ ...a, pin: `codex/p${i}`, user: `a${i}@example.org` }));
    const h = await makeHarness(t, { accounts });
    await h.call('/api/config', { rolling: false, concurrency });
    const gate = Promise.withResolvers();
    let live = 0, peak = 0;
    h.fake.setProbeHandler(async (_, res) => {
      peak = Math.max(peak, ++live);
      await gate.promise;
      live--;
      res.writeHead(401).end();
    });
    const { runIds } = await h.call('/api/runs', { ...request, accounts: accounts.map(a => a.pin) });
    try {
      await waitFor(() => live >= 2);
      const state = await h.getState();
      assert.equal(state.executionConcurrency, 2);
      assert.equal(state.runs.filter(r => r.status === 'running').length, 2);
      assert.equal(runIds.length, 4);
    } finally { gate.resolve(); }
    for (const id of runIds) await h.waitRun(id);
    assert.equal(peak, 2);
    assert.equal(h.fake.state.probeCalls.length, 4);
  });
}

test('live stage and wait phase follow the current sample session without exposing its ID', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, adminKey: '' });
  let held;
  h.fake.setProbeHandler((call, res) => {
    if (h.fake.state.probeCalls.length === 1) { clock += 180000; return answerProbe(res, samples[0].text); }
    held = res;
    h.fake.state.active = [{ session: call.headers['x-magpie-session'], phase: 'slot' }];
  });
  const id = await create(h);
  await waitFor(() => held);
  const phase = (await h.getState()).runs[0];
  assert.equal(phase.progress.sample, 2);
  assert.equal(phase.progress.sampleStartedAt - phase.startedAt, 180000);
  assert.equal(phase.progress.waitPhase, 'slot');
  assert.ok(!JSON.stringify(phase).includes('pelican-eval/'));
  held.writeHead(200, { 'content-type': 'text/event-stream' });
  held.write('data: {"type":"response.reasoning_text.delta","delta":"thinking"}\n\n');
  await waitFor(async () => (await h.getState()).runs[0].progress?.reasoningChars === 8);
  held.write('data: {"type":"response.output_text.delta","delta":"1234"}\n\n');
  await waitFor(async () => (await h.getState()).runs[0].progress?.contentChars === 4);
  await h.call('/api/runs/' + id + '/cancel', {});
  assert.equal((await h.waitRun(id)).status, 'cancelled');
  assert.equal(h.fake.state.probeCalls.length, 2);
});

test('request deadline covers headers and the idle deadline starts only after headers', async t => {
  const h = await makeHarness(t, { adminKey: '' });
  const opts = { baseUrl: h.fake.url, fetchImpl: fetch, signal: AbortSignal.timeout(4000), content: [],
    run: { accountPin: pin, model: modelId, promptId: fingerprintId } };
  h.fake.setProbeHandler(() => {});
  await assert.rejects(requestProbe(opts, { requestMs: 250, idleMs: 100 }), e => e instanceof SampleError && /360 秒/.test(e.message));
  h.fake.setProbeHandler((_, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': waiting\n\n'));
  await assert.rejects(requestProbe(opts, { requestMs: 1500, idleMs: 150 }), e => e instanceof SampleError && /75 秒/.test(e.message));
  h.fake.setProbeHandler((_, res) => res.writeHead(429).write('Too many requests'));
  await assert.rejects(requestProbe(opts, { requestMs: 1500, idleMs: 150 }), e => e.status === 429 && e.kind === 'throttled');
  assert.equal(h.fake.state.probeCalls.length, 3);
  assert.equal(DUBIAS.requestMs, 360000);
});

test('only a broken successful response is eligible for a replacement sample', async () => {
  const opts = { baseUrl: 'http://localhost', signal: new AbortController().signal, content: [],
    run: { accountPin: pin, model: modelId, promptId: fingerprintId } };
  const broken = () => new ReadableStream({ pull(c) { c.error(new TypeError('terminated')); } });
  await assert.rejects(requestProbe({ ...opts, fetchImpl: () => new Response(broken()) }), SampleError);
  await assert.rejects(requestProbe({ ...opts, fetchImpl: () => new Response(broken(), { status: 403 }) }), e => e.status === 403);
  await assert.rejects(requestProbe({ ...opts, fetchImpl: () => { throw new TypeError('fetch failed'); } }), TypeError);
});
