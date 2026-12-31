import test from 'node:test';
import assert from 'node:assert/strict';
import { createEvalService } from '../lib/service.mjs';
import { Store, defaultAccountRecord } from '../lib/store.mjs';
import { makeHarness, startRunAndWait, waitFor } from './helpers/harness.mjs';
import { withTestPort } from './helpers/ports.mjs';

const A = 'codex/acct-a', B = 'codex/acct-b';
const minute = 60_000, day = 1440 * minute;
const model = { modelId: 'codex/gpt-5.5', effort: 'high', count: 1 };
const manual = { ...model, accounts: [A] };
const schedule = { ...model, enabled: true, targets: [A], intervalMinutes: 1 };
const account = (state, pin = A) => state.accounts.find((a) => a.pin === pin);

async function setup(t, options) {
  const clock = { ms: Date.UTC(2026, 11, 22) };
  const h = await makeHarness(t, { ...options, now: () => clock.ms, scheduleSweepMs: day });
  return { ...h, clock };
}

// Run a second sweep before advancing time to catch duplicate probes.
async function retest(h, at) {
  const prior = new Set((await h.getState()).runs.map((r) => r.id));
  h.clock.ms = at;
  await h.svc.tickSchedule();
  await h.svc.tickSchedule();
  const added = (await h.getState()).runs.filter((r) => !prior.has(r.id));
  assert.equal(added.length, 1);
  assert.equal(added[0].source, 'cooldown');
  assert.equal(added[0].accountPin, A);
  return added[0].id;
}

function holdNextChat(h) {
  let release;
  h.fake.setChatHandler((_, res) => {
    h.fake.setChatHandler(null);
    release = () => res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  return () => waitFor(() => release);
}

test('one manual timing failure and three follow-ups suspend for two days, then one independent passing probe restores routing', async (t) => {
  const h = await setup(t);
  const { runs: [first] } = await startRunAndWait(h, manual);
  assert.equal(first.reviewSource, 'timing');
  assert.equal(first.reviewScore, 0);
  for (const [streak, minutes] of [[1, 30], [2, 120], [3, 120]]) {
    const a = account(await h.getState());
    assert.equal(a.degradedStreak, streak);
    assert.equal(a.manualRetests, streak - 1);
    assert.equal(a.suspendedUntil, null);
    assert.equal(a.retestAt, h.clock.ms + minutes * minute);
    const probe = await h.waitRun(await retest(h, a.retestAt));
    assert.equal(probe.reviewState, 'degraded');
  }

  const until = h.clock.ms + 2 * day;
  const suspended = account(await h.getState());
  assert.equal(suspended.degradedStreak, 4);
  assert.equal(suspended.manualRetests, 3);
  assert.equal(suspended.suspendedUntil, until);
  assert.equal(suspended.retestAt, until);
  assert.equal(suspended.gate.ownedOff, true);
  await h.call('/api/config', { schedule, cooldownEnabled: false, recovery: { enabled: false, modelId: '', effort: null } });
  h.clock.ms = until - 1;
  assert.equal((await h.request('/api/runs', { ...manual, accounts: [B, A] })).status, 409);
  await h.svc.tickSchedule();
  const before = await h.getState();
  assert.ok(before.schedule.nextRunAt > h.clock.ms);
  assert.equal(before.runs.length, 4);

  await h.call('/api/config', { schedule: { ...schedule, enabled: false }, minSeconds: 0 });
  const started = holdNextChat(h);
  const id = await retest(h, until);
  const release = await started();
  assert.equal(account(await h.getState()).suspendedUntil, until);
  assert.equal(h.fake.account(A).on, false);
  release();
  assert.equal((await h.waitRun(id)).reviewState, 'schedulable');
  const a = account(await h.getState());
  assert.equal(a.degradedStreak, 0);
  assert.equal(a.suspendedUntil, null);
  assert.equal(a.retestAt, null);
  assert.equal(a.gate.ownedOff, false);
  assert.equal(a.on, true);
  assert.deepEqual(h.fake.adminCalls.map((c) => c.action), ['off', 'on']);
});

test('short cooldown skips periodic work but permits early manual testing; another low score renews suspension', async (t) => {
  const h = await setup(t);
  await h.call('/api/config', { schedule, firstRetryMinutes: 7, streakLimit: 2, suspensionDays: 4 });
  await startRunAndWait(h, manual);
  assert.equal(account(await h.getState()).retestAt, h.clock.ms + 7 * minute);
  h.clock.ms += minute;
  await h.svc.tickSchedule();
  const state = await h.getState();
  assert.ok(state.schedule.nextRunAt > h.clock.ms);
  assert.equal(state.runs.length, 1);
  await h.call('/api/config', { schedule: { ...schedule, enabled: false } });
  await startRunAndWait(h, manual);
  assert.equal(account(await h.getState()).manualRetests, 1);
  assert.equal(account(await h.getState()).suspendedUntil, null);
  await startRunAndWait(h, manual);
  const until = h.clock.ms + 4 * day;
  assert.equal(account(await h.getState()).suspendedUntil, until);
  assert.equal((await h.waitRun(await retest(h, until))).reviewScore, 0);
  const again = account(await h.getState());
  assert.equal(again.suspendedUntil, until + 4 * day);
  assert.equal(again.retestAt, again.suspendedUntil);

  h.fake.setChatHandler((_, res) => res.writeHead(502).end('upstream unavailable'));
  const failed = await h.waitRun(await retest(h, again.retestAt));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reviewScore, null);
  const a = account(await h.getState());
  assert.equal(a.degradedStreak, again.degradedStreak);
  assert.ok(a.suspendedUntil);
  assert.equal(a.gate.ownedOff, true);
  assert.equal(a.on, false);
  assert.ok(h.fake.adminCalls.every((c) => c.action === 'off'));
});

test('suspension survives restart and a successful probe leaves a user-disabled account off', async (t) => {
  const h = await setup(t);
  h.fake.setOn(A, false);
  await h.call('/api/config', { streakLimit: 1, cooldownEnabled: false, concurrency: 2 });
  await startRunAndWait(h, manual);
  assert.equal(account(await h.getState()).retestAt, null);
  await startRunAndWait(h, manual);
  const until = h.clock.ms + 2 * day;
  await h.call('/api/config', { minSeconds: 0 });
  await h.svc.close();

  const svc = await createEvalService({
    dataDir: h.dataDir, gatewayBase: h.fake.url, env: { MAGPIE_PELICAN_ADMIN_KEY: h.fake.adminKey },
    now: () => h.clock.ms, scheduleSweepMs: day, log: () => {},
  });
  try {
    await withTestPort((port) => svc.listen(port));
    const getState = async () => {
      const res = await fetch(`http://127.0.0.1:${svc.port}/api/state`, { headers: { 'x-pelican-token': svc.token } });
      assert.equal(res.status, 200);
      return res.json();
    };
    const state = await getState();
    assert.equal(state.concurrency, 2);
    assert.equal(state.streakLimit, 1);
    assert.equal(account(state).suspendedUntil, until);
    assert.equal(account(state).manualRetests, 1);
    assert.equal(account(state).gate.ownedOff, false);
    const id = await retest({ svc, getState, clock: h.clock }, until);
    await waitFor(async () => (await getState()).runs.some((r) => r.id === id && r.status === 'done'));
    const a = account(await getState());
    assert.equal(a.state, 'schedulable');
    assert.equal(a.suspendedUntil, null);
    assert.equal(a.on, false);
    assert.equal(h.fake.adminCalls.length, 0);
  } finally { await svc.close(); }
});

test('repeated manual reviews count a single run once and a passing review clears its cooldown', async (t) => {
  const h = await setup(t);
  const { runs: [run] } = await startRunAndWait(h, manual);
  for (const score of [15, 25]) {
    await h.call('/api/scores', { runId: run.id, score });
    const a = account(await h.getState());
    assert.equal(a.degradedStreak, 1);
    assert.equal(a.suspendedUntil, null);
  }
  await h.call('/api/scores', { runId: run.id, score: 90 });
  const a = account(await h.getState());
  assert.equal(a.degradedStreak, 0);
  assert.equal(a.retestAt, null);
  assert.equal(a.on, true);
});

test('config validates the entire save before applying fields, credentials or schedule changes', async (t) => {
  const h = await setup(t, { adminKey: null });
  const saved = await h.call('/api/config', { schedule: { ...schedule, targets: [B] }, minSeconds: 0 });
  assert.equal(saved.ok, true);
  assert.equal(typeof saved.changed, 'number');
  const before = await h.getState();
  assert.deepEqual(before.schedule.targets, [B]);
  for (const invalid of [
    { capacityProtection: 'false' }, { reservePercent: 101 }, { streakLimit: 0 }, { suspensionDays: 366 }, { secondRetryMinutes: 1.5 },
    { schedule: { ...schedule, targets: [B], effort: 'medium' } }, // B does not support medium.
  ]) {
    const result = await h.request('/api/config', {
      threshold: 75, rolling: false, adminKey: h.fake.adminKey, recovery: { enabled: false, modelId: '', effort: null }, ...invalid,
    });
    assert.equal(result.status, 400, JSON.stringify(invalid));
    const state = await h.getState();
    for (const key of ['threshold', 'rolling', 'adminConfigured', 'adminSource', 'recovery', 'schedule']) {
      assert.deepEqual(state[key], before[key], key);
    }
  }
  await h.call('/api/config', { ...model, count: 2 });
  assert.equal((await startRunAndWait(h, manual)).runs[0].reviewScore, 60);
  assert.equal(h.fake.adminAttempts.length, 0);
  assert.deepEqual((await h.getState()).schedule, before.schedule);
});

test('capacity protection alone can unblock a queued run and be re-enabled with the saved percentage', async (t) => {
  const h = await setup(t);
  const single = { ...manual, modelId: 'codex/gpt-6.1-sol' }; // only A supports this model
  await h.call('/api/config', { minSeconds: 0, reservePercent: 65 });
  const { runIds: [id] } = await h.call('/api/runs', single);
  const blocked = await h.getState();
  assert.equal(blocked.capacityProtection, true);
  assert.match(blocked.queueReason, /保留量/);
  assert.equal(blocked.runs[0].status, 'queued');
  assert.equal(h.fake.chatCalls.length, 0);

  const started = holdNextChat(h);
  await h.call('/api/config', { capacityProtection: false });
  const release = await started();
  try {
    const active = await h.getState();
    assert.equal(active.queueReason, null);
    assert.equal(active.rolling, true);
    assert.equal(active.idleFirst, true);
    assert.equal(active.runs[0].id, id);
    assert.equal(active.runs[0].status, 'running');
    assert.equal(account(active).testingOff, true);
    await h.call('/api/config', { concurrency: 2 });
    const persisted = await new Store(h.dataDir).init();
    assert.equal(persisted.settings.capacityProtection, false);
    assert.equal(persisted.settings.reservePercent, 65);
    await h.call('/api/config', { capacityProtection: true });
  } finally { release(); }
  assert.equal((await h.waitRun(id)).reviewScore, 60);
  assert.equal(h.fake.account(A).on, true);
  const { runIds: [next] } = await h.call('/api/runs', single);
  const again = await h.getState();
  assert.equal(again.capacityProtection, true);
  assert.equal(again.reservePercent, 65);
  assert.match(again.queueReason, /保留量/);
  assert.equal(again.runs.find(r => r.id === next).status, 'queued');
  assert.equal(h.fake.chatCalls.length, 1);
});

test('rolling tests reserve one of two accounts, restore the active one on pause and refill on resume', async (t) => {
  const h = await setup(t);
  await h.call('/api/config', { minSeconds: 0 });
  const started = holdNextChat(h);
  await h.call('/api/runs', { ...manual, accounts: [A, B] });
  const release = await started();
  const active = await h.getState();
  assert.equal(active.concurrency, 3);
  assert.equal(active.rolling, true);
  assert.equal(active.reservePercent, 80);
  assert.ok(active.batchId && active.runs.every((r) => r.batchId === active.batchId));
  const running = active.runs.find((r) => r.status === 'running');
  const queued = active.runs.find((r) => r.status === 'queued');
  assert.ok(running && queued);
  assert.equal(account(active, running.accountPin).testingOff, true);
  assert.equal(h.fake.account(running.accountPin).on, false);
  assert.equal(h.fake.account(queued.accountPin).on, true);
  await h.call('/api/queue', { paused: true });
  release();
  assert.equal((await h.waitRun(running.id)).reviewScore, 60);
  const paused = await h.getState();
  assert.equal(paused.paused, true);
  assert.equal(paused.runs.find((r) => r.id === queued.id).status, 'queued');
  assert.equal(account(paused, running.accountPin).testingOff, false);
  assert.equal(h.fake.account(running.accountPin).on, true);
  assert.equal(h.fake.chatCalls.length, 1);
  await h.call('/api/queue', { paused: false });
  assert.equal((await h.waitRun(queued.id)).reviewScore, 60);
  assert.equal(h.fake.account(queued.accountPin).on, true);
  assert.deepEqual(h.fake.adminCalls.map((c) => c.action), ['off', 'on', 'off', 'on']);
});

test('state returns every queued run across batches even above 80', async (t) => {
  const h = await setup(t);
  await h.call('/api/queue', { paused: true });
  for (let i = 0; i < 5; i++) await h.call('/api/runs', { ...manual, accounts: [A, B], count: 10 });
  const state = await h.getState();
  assert.equal(state.runs.length, 100);
  assert.equal(new Set(state.runs.map((r) => r.batchId)).size, 5);
  assert.ok(state.runs.every((r) => r.status === 'queued'));
  assert.equal(h.fake.chatCalls.length, 0);
});

test('busy subscriptions wait while the free seat tests first, then a sweep fills the slot', async (t) => {
  const h = await setup(t);
  await h.call('/api/config', { minSeconds: 0 });
  h.fake.state.lanes = { 'codex@a@example.com': { busy: 1, waiting: 0, limit: 0 } };
  const { runIds } = await h.call('/api/runs', { ...manual, accounts: [A, B] });
  await h.waitRun(runIds[1]);
  const state = await h.getState();
  assert.equal(state.runs.find(r => r.id === runIds[0]).status, 'queued');
  assert.equal(h.fake.chatCalls.length, 1);
  assert.equal(h.fake.account(A).on, true);
  h.fake.state.lanes = {};
  await h.svc.tickSchedule();
  assert.equal((await h.waitRun(runIds[0])).reviewScore, 60);
  assert.equal(h.fake.account(A).on, true);
});

test('a long suspension cancels leftover repeats and a quota error on expiry cannot bypass it', async (t) => {
  const h = await setup(t);
  await h.call('/api/config', { streakLimit: 1 });
  const { runs } = await startRunAndWait(h, { ...manual, count: 4 });
  assert.deepEqual(runs.map(r => r.status), ['done', 'done', 'cancelled', 'cancelled']);
  assert.equal(h.fake.chatCalls.length, 2);
  h.fake.setChatHandler((_, res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '180' });
    res.end(JSON.stringify({ error: { code: 'usage_limit_reached', message: 'quota' } }));
  });
  await h.waitRun(await retest(h, h.clock.ms + 2 * day));
  const a = await waitFor(async () => {
    const current = account(await h.getState());
    return current.retestAt > h.clock.ms ? current : null;
  });
  assert.equal(a.degradedStreak, 2);
  assert.equal(a.manualRetests, 1);
  assert.equal(a.on, false);
  assert.equal(a.retestAt, h.clock.ms + 3 * minute);
  h.fake.setChatHandler(null);
  await h.call('/api/config', { minSeconds: 0 });
  await h.waitRun(await retest(h, a.retestAt));
  const next = account(await h.getState());
  assert.equal(next.suspendedUntil, null);
  assert.equal(next.rateLimited, false);
  assert.equal(next.on, true);
  assert.equal(h.fake.chatCalls.length, 4);
});

test('isolation denied leaves the account enabled and does not run a live probe', async (t) => {
  const h = await setup(t, { adminKey: 'rejected-test-key' });
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /无法暂停普通调度/);
  assert.equal(h.fake.account(A).on, true);
  assert.equal(h.fake.chatCalls.length, 0);
  const a = account(await h.getState());
  assert.equal(a.testingOff, false);
  assert.equal(a.degradedStreak, 0);
  assert.equal(a.gate.ownedOff, false);
});

test('a network failure restores a temporary hold without changing the last score', async (t) => {
  const h = await setup(t);
  await h.call('/api/config', { minSeconds: 0 });
  await startRunAndWait(h, manual);
  h.fake.setChatHandler((_, res) => res.writeHead(502).end('temporarily unavailable'));
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'failed');
  const a = await waitFor(async () => {
    const current = account(await h.getState());
    return current.on && !current.testingOff ? current : null;
  });
  assert.equal(a.degradedStreak, 0);
  assert.equal(a.score, 60);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on', 'off', 'on']);
});

test('startup releases interrupted temporary holds and resumes a saved passing probe without rerunning it', async (t) => {
  const h = await setup(t);
  await h.svc.close();
  const store = new Store(h.dataDir);
  const state = await store.init();
  for (const pin of [A, B]) {
    h.fake.setOn(pin, false);
    const rec = defaultAccountRecord({ pin });
    state.accounts[pin] = rec;
    const run = { id: 'interrupted-' + pin, status: 'running', accountPin: pin, createdAt: h.clock.ms };
    if (pin === A) rec.testingOff = true;
    else {
      Object.assign(run, { reviewSource: 'timing', reviewScore: 60, reviewState: 'schedulable', source: 'cooldown' });
      rec.score = 60; rec.scoreContext = { runId: run.id }; rec.gate.ownedOff = true;
    }
    state.runs.push(run);
  }
  await store.save();
  const restarted = await createEvalService({ dataDir: h.dataDir, port: 0, gatewayBase: h.fake.url,
    env: { MAGPIE_PELICAN_ADMIN_KEY: h.fake.adminKey }, now: () => h.clock.ms, log: () => {} });
  try {
    await withTestPort(port => restarted.listen(port));
    await restarted.tickSchedule();
    assert.equal(h.fake.account(A).on, true);
    assert.equal(h.fake.account(B).on, true);
    assert.equal(h.fake.chatCalls.length, 0);
    const saved = await store.init();
    assert.deepEqual(saved.runs.map(r => r.status), ['failed', 'done']);
    assert.ok([A, B].every(pin => !saved.accounts[pin].testingOff));
  } finally { await restarted.close(); }
});
