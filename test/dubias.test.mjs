import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';
import { answerProbe, fingerprintId, samples, successfulProbes } from './helpers/probes.mjs';
import { DUBIAS } from '../lib/prompt.mjs';
import { fingerprintBank } from '../lib/fingerprints.mjs';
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
  assert.equal(result.reviewScore, 0);
  const a = (await h.getState()).accounts[0];
  assert.deepEqual([a.state, a.on, a.manualRetests], ['degraded', true, 0]);
  assert.ok(a.retestAt && a.gate.applyError);
  assert.equal(h.fake.adminCalls.length, 0);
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

test('manual mismatch holds immediately, then three independent retests precede long suspension', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { threshold: 0, capacityProtection: false, rolling: true });
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h);
  const first = await h.waitRun(id);
  assert.equal(first.fingerprint.status, 'suspected');
  assert.deepEqual([first.reviewSource, first.reviewState, first.reviewScore], ['joint', 'degraded', 0]);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off']);
  const account = async () => (await h.getState()).accounts.find(a => a.pin === pin);
  assert.equal((await account()).gate.ownedOff, true);
  for (const [index, minutes] of [[0, 30], [1, 120], [2, 120]]) {
    const a = await account();
    assert.deepEqual([a.on, a.state, a.score, a.suspendedUntil], [false, 'degraded', 0, null]);
    assert.equal(a.degradedStreak, index + 1);
    assert.equal(a.manualRetests, index);
    assert.equal(a.retestAt, clock + minutes * 60000);
    clock = a.retestAt - 1;
    assert.equal((await h.svc.tickSchedule()).cooldown, 0);
    clock++;
    h.fake.setProbeHandler(successfulProbes());
    assert.equal((await h.svc.tickSchedule()).cooldown, 1);
    assert.equal((await h.svc.tickSchedule()).cooldown, 0);
    const next = (await h.getState()).runs.find(r => r.source === 'cooldown' && r.createdAt === clock);
    const run = await h.waitRun(next.id);
    assert.deepEqual([run.model, run.effort, run.reviewScore], [modelId, 'low', 0]);
  }
  const until = clock + 2 * 86400000;
  const a = await account();
  assert.deepEqual([a.manualRetests, a.degradedStreak, a.suspendedUntil, a.retestAt], [3, 4, until, until]);
  assert.equal(h.fake.state.probeCalls.length, 12);
  assert.equal((await h.request('/api/runs', request)).status, 409);
  h.fake.setProbeHandler(successfulProbes());
  clock = until;
  assert.equal((await h.svc.tickSchedule()).cooldown, 1);
  const expiry = (await h.getState()).runs.find(r => r.createdAt === until);
  assert.equal((await h.waitRun(expiry.id)).reviewScore, 0);
  assert.equal((await account()).suspendedUntil, clock + 2 * 86400000);
  assert.equal((await account()).manualRetests, 3);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off']);
});

test('the same model can recover early or after suspension, without enabling a user-disabled account', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, firstRetryMinutes: 1, streakLimit: 1, suspensionDays: 4, threshold: 95 });
  const engine = await fingerprintBank();
  const originalScore = engine.score;
  const probe = async (matches, auto) => {
    h.fake.setProbeHandler(successfulProbes());
    // The holdout set contains only Astra. Simulate a confident 5.5 recovery.
    if (matches) engine.score = () => ({ prediction: 'gpt-5.5', probability: 0.99, used_outputs: 3 });
    try {
      if (!auto) return await h.waitRun(await create(h));
      assert.equal((await h.svc.tickSchedule()).cooldown, 1);
      const next = (await h.getState()).runs.find(r => r.createdAt === clock && r.source === 'cooldown');
      return await h.waitRun(next.id);
    } finally { engine.score = originalScore; }
  };
  const first = await probe(false, false);
  await h.call('/api/scores', { runId: first.id, score: 0 });
  assert.equal((await h.getState()).accounts[0].manualRetests, 0);
  clock += 60000;
  const matched = await probe(true, true);
  assert.deepEqual([matched.reviewScore, matched.reviewState], [60, 'schedulable']);
  const restored = (await h.getState()).accounts[0];
  assert.deepEqual([restored.on, restored.degradedStreak, restored.manualRetests, restored.retestAt], [true, 0, null, null]);
  h.fake.setOn(pin, false);
  await probe(false, false);
  clock += 60000;
  await probe(false, true);
  clock += 4 * 86400000;
  assert.equal((await h.getState()).accounts[0].suspendedUntil, clock);
  assert.equal((await probe(true, true)).reviewScore, 60);
  const off = (await h.getState()).accounts[0];
  assert.deepEqual([off.on, off.state, off.suspendedUntil, off.retestAt], [false, 'schedulable', null, null]);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
});

test('inconclusive retests do not increment the counter and a manual correction stops retesting', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, firstRetryMinutes: 1 });
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h);
  await h.waitRun(id);
  clock += 60000;
  h.fake.setProbeHandler((_, res) => res.writeHead(401).end());
  assert.equal((await h.svc.tickSchedule()).cooldown, 1);
  const next = (await h.getState()).runs.find(r => r.source === 'cooldown');
  assert.equal((await h.waitRun(next.id)).reviewScore, null);
  const held = (await h.getState()).accounts[0];
  assert.deepEqual([held.state, held.on, held.manualRetests, held.degradedStreak], ['degraded', false, 0, 1]);
  assert.ok(held.retestAt > clock);
  await h.call('/api/scores', { runId: id, score: 60 });
  clock = held.retestAt;
  assert.equal((await h.svc.tickSchedule()).cooldown, 0);
  assert.equal((await h.getState()).accounts[0].on, true);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
});

test('quota delays a follow-up, then a single recovery verdict continues the same hold', async t => {
  let clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, firstRetryMinutes: 1, secondRetryMinutes: 5,
    recovery: { enabled: true, modelId: '', effort: null } });
  h.fake.setProbeHandler(successfulProbes());
  await h.waitRun(await create(h));
  clock += 60000;
  h.fake.setProbeHandler((_, res) => res.writeHead(429, { 'retry-after': '90' })
    .end(JSON.stringify({ error: { type: 'usage_limit_reached' } })));
  assert.equal((await h.svc.tickSchedule()).cooldown, 1);
  const next = (await h.getState()).runs.find(r => r.source === 'cooldown');
  assert.equal((await h.waitRun(next.id)).failureKind, 'rate_limit');
  assert.equal((await h.getState()).accounts[0].manualRetests, 0);
  clock += 90000;
  h.fake.setProbeHandler(successfulProbes());
  const { cooldown, recovery } = await h.svc.tickSchedule();
  assert.equal(cooldown, 0);
  assert.equal(recovery.created, 1);
  assert.equal((await h.waitRun(recovery.runIds[0])).reviewScore, 0);
  const a = (await h.getState()).accounts[0];
  assert.deepEqual([a.manualRetests, a.retestAt, a.rateLimited, a.on], [1, clock + 300000, false, false]);
  assert.equal((await h.svc.tickSchedule()).cooldown, 0);
  assert.equal(h.fake.state.probeCalls.length, 7);
});

test('an early manual retest follows the configured limit even if short cooldown is disabled', async t => {
  const clock = Date.now();
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  await h.call('/api/config', { rolling: false, cooldownEnabled: false, streakLimit: 1, suspensionDays: 5 });
  h.fake.setProbeHandler(successfulProbes());
  await h.waitRun(await create(h));
  const a = (await h.getState()).accounts[0];
  assert.deepEqual([a.retestAt, a.manualRetests, a.on], [null, 0, false]);
  await h.call('/api/config', { cooldownEnabled: true, firstRetryMinutes: 7 });
  assert.equal((await h.getState()).accounts[0].retestAt, clock + 420000);
  await h.call('/api/config', { cooldownEnabled: false });
  h.fake.setProbeHandler(successfulProbes());
  await h.waitRun(await create(h));
  const b = (await h.getState()).accounts[0];
  assert.equal(b.manualRetests, 1);
  assert.equal(b.suspendedUntil, clock + 5 * 86400000);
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
