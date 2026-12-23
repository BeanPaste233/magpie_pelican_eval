import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, startRunAndWait, waitFor } from './helpers/harness.mjs';
import { createEvalService } from '../lib/service.mjs';
import { Store, defaultAccountRecord } from '../lib/store.mjs';
import { withTestPort } from './helpers/ports.mjs';

const A = 'codex/acct-a', B = 'codex/acct-b';
const user = 'a@example.com', laneKey = 'codex@' + user;
const manual = { accounts: [A], modelId: 'codex/gpt-5.5', effort: 'high', count: 1 };
const account = state => state.accounts.find(a => a.pin === A);
const writes = h => h.fake.concurrencyCalls.filter(c => c.method === 'POST').map(c => c.body);
const change = limit => ({ id: 'codex', account: user, limit });
const overrides = h => h.fake.state.providers[0].accountConcurrency;

async function setup(t, settings = {}, options = {}) {
  const h = await makeHarness(t, { scheduleSweepMs: 86_400_000, ...options });
  h.fake.state.lanes = { [laneKey]: { busy: 2, limit: 2, waiting: 0 } };
  await h.call('/api/config', { minSeconds: 0, boostConcurrency: true, ...settings });
  return h;
}

function answer(res) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
}

// Hold the first request at the gateway while inspecting or changing live state.
async function duringChat(h, request, inspect) {
  let release;
  h.fake.setChatHandler((_, res) => {
    h.fake.setChatHandler(null);
    release = () => { if (!res.destroyed) answer(res); };
  });
  const { runIds } = await h.call('/api/runs', request);
  await waitFor(() => release);
  try { await inspect(runIds); }
  finally { release(); }
  return runIds;
}

// A terminal run may become visible just before the worker finishes cleanup.
async function waitAccount(h, ready) {
  return waitFor(async () => {
    const a = account(await h.getState());
    return ready(a) ? a : null;
  });
}

async function checkRestored(h, original = 2) {
  const a = await waitAccount(h, a => a.boostLimit === null && !a.testingOff);
  assert.equal(a.boostError, null);
  assert.equal(a.on, true);
  if (original === null) assert.equal(Object.hasOwn(overrides(h), user), false);
  else assert.equal(overrides(h)[user], original);
}

test('boost defaults off, rejects non-booleans and can unblock a busy account when enabled', async (t) => {
  const h = await makeHarness(t);
  const before = await h.getState();
  assert.equal(before.boostConcurrency, false);
  assert.equal(account(before).boostLimit, null);
  assert.equal(account(before).boostError, null);
  assert.equal((await h.request('/api/config', { boostConcurrency: 'false' })).status, 400);
  h.fake.state.lanes = { [laneKey]: { busy: 2, limit: 2, waiting: 0 } };
  const { runIds: [id] } = await h.call('/api/runs', manual);
  assert.equal((await h.getState()).runs[0].status, 'queued');
  assert.equal(h.fake.chatCalls.length, 0);
  assert.equal(h.fake.concurrencyCalls.length, 0);
  await h.call('/api/config', { boostConcurrency: true, minSeconds: 0 });
  assert.equal((await h.getState()).boostConcurrency, true);
  assert.equal((await h.waitRun(id)).boostLimit, 3);
  await checkRestored(h);
});

test('without an admin key a busy rolling run waits for idle without sending management requests', async (t) => {
  const h = await setup(t, {}, { adminKey: null });
  const { runIds: [id] } = await h.call('/api/runs', manual);
  assert.equal((await h.getState()).runs[0].status, 'queued');
  assert.equal(h.fake.chatCalls.length, 0);
  h.fake.state.lanes = {};
  await h.svc.tickSchedule();
  const run = await h.waitRun(id);
  assert.equal(run.status, 'done');
  assert.equal(run.boostLimit, null);
  assert.equal(h.fake.concurrencyCalls.length, 0);
  assert.equal(h.fake.adminAttempts.length, 0);
});

test('non-rolling runs leave full accounts alone', async (t) => {
  const h = await setup(t, { rolling: false });
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'done');
  assert.equal(run.boostLimit, null);
  assert.equal(h.fake.concurrencyCalls.length, 0);
});

test('boost prioritizes idle accounts and honors worker concurrency even with reserve and idle-first disabled', async (t) => {
  const h = await setup(t, { capacityProtection: false, idleFirst: false, concurrency: 1 });
  const [busy, idle] = await duringChat(h, { ...manual, accounts: [A, B] }, async ([first]) => {
    const state = await h.getState();
    assert.equal(state.runs.find(r => r.id === first).status, 'queued');
    assert.deepEqual(h.fake.chatCalls.map(c => c.headers['x-magpie-account']), [B]);
    assert.deepEqual(writes(h), []);
  });
  assert.equal((await h.waitRun(idle)).status, 'done');
  assert.equal((await h.waitRun(busy)).boostLimit, 3);
  await checkRestored(h);
});

test('an occupied account with a free slot needs no change to its limit', async (t) => {
  const h = await setup(t);
  h.fake.state.lanes[laneKey].busy = 1;
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'done');
  assert.equal(run.boostLimit, null);
  assert.deepEqual(writes(h), []);
});

test('a full lane with existing waiters cannot be jumped by adding a slot', async (t) => {
  const h = await setup(t);
  h.fake.state.lanes[laneKey].waiting = 1;
  const { runIds: [id] } = await h.call('/api/runs', manual);
  assert.equal((await h.getState()).runs[0].status, 'queued');
  assert.deepEqual(writes(h), []);
  assert.equal(h.fake.chatCalls.length, 0);
  h.fake.state.lanes[laneKey].waiting = 0;
  await h.svc.tickSchedule();
  assert.equal((await h.waitRun(id)).boostLimit, 3);
  await checkRestored(h);
});

test('a boost cannot spend the reserved last seat of a model', async (t) => {
  const h = await setup(t);
  const { runIds: [id] } = await h.call('/api/runs', { ...manual, modelId: 'codex/gpt-6.1-sol' });
  assert.equal((await h.getState()).runs[0].status, 'queued');
  assert.equal(h.fake.chatCalls.length, 0);
  assert.deepEqual(writes(h), []);
  await h.call('/api/config', { capacityProtection: false });
  assert.equal((await h.waitRun(id)).boostLimit, 3);
  await checkRestored(h);
});

for (const original of [2, null]) {
  const kind = original === null ? 'inherited' : 'explicit';
  test(`a full ${kind} limit gets exactly one extra slot and is restored after the run`, async (t) => {
    const h = await setup(t);
    if (original === null) delete overrides(h)[user];
    const limit = original ?? h.fake.state.providers[0].maxConcurrency;
    h.fake.state.lanes[laneKey] = { busy: limit, limit, waiting: 0 };
    const [id] = await duringChat(h, manual, async () => {
      await h.svc.tickSchedule(); // A live worker still owns the extra slot.
      const state = await h.getState();
      assert.equal(state.runs[0].status, 'running');
      assert.equal(state.runs[0].boostLimit, limit + 1);
      assert.equal(account(state).boostLimit, limit + 1);
      assert.equal(overrides(h)[user], limit + 1);
      assert.deepEqual(writes(h), [change(limit + 1)]);
    });
    const run = await h.waitRun(id);
    assert.equal(run.status, 'done');
    await checkRestored(h, original);
    assert.equal((await h.getState()).runs[0].boostLimit, limit + 1);
    assert.deepEqual(writes(h), [change(limit + 1), change(original)]);
    assert.ok(h.fake.concurrencyCalls.some(c => c.method === 'GET'));
    assert.ok(h.fake.concurrencyCalls.every(c => c.authorization === 'Bearer ' + h.fake.adminKey));
  });
}

test('repeats of one busy account take and release slots serially', async (t) => {
  const h = await setup(t, { capacityProtection: false, concurrency: 3 });
  const ids = await duringChat(h, { ...manual, count: 2 }, async () => {
    await h.svc.tickSchedule();
    assert.deepEqual((await h.getState()).runs.map(r => r.status).sort(), ['queued', 'running']);
    assert.equal(h.fake.chatCalls.length, 1);
    assert.deepEqual(writes(h), [change(3)]);
  });
  for (const id of ids) assert.equal((await h.waitRun(id)).status, 'done');
  await checkRestored(h);
  assert.equal(h.fake.chatCalls.length, 2);
  assert.deepEqual(writes(h), [3, 2, 3, 2].map(change));
});

test('an operator change during a run is reported and survives cleanup and the next sweep', async (t) => {
  const h = await setup(t);
  const [id] = await duringChat(h, manual, async () => {
    assert.equal(overrides(h)[user], 3);
    overrides(h)[user] = 7;
    h.fake.state.lanes[laneKey].limit = 7;
  });
  assert.equal((await h.waitRun(id)).status, 'done');
  const a = await waitAccount(h, a => a.boostLimit === null && a.boostError);
  assert.equal(typeof a.boostError, 'string');
  await h.svc.tickSchedule();
  assert.equal(overrides(h)[user], 7);
  assert.deepEqual(writes(h), [change(3)]);
});

for (const method of ['GET', 'POST']) {
  test(`a failed concurrency ${method} leaves the request queued until the account is idle`, async (t) => {
    const h = await setup(t);
    h.fake.setConcurrencyHandler((call, res) => {
      if (call.method === method) res.writeHead(503).end('unavailable');
    });
    const { runIds: [id] } = await h.call('/api/runs', manual);
    const state = await h.getState();
    assert.equal(state.runs[0].status, 'queued');
    assert.equal(account(state).boostLimit, null);
    assert.ok(h.fake.concurrencyCalls.some(c => c.method === method));
    if (method === 'GET') assert.deepEqual(writes(h), []);
    assert.equal(overrides(h)[user], 2);
    assert.equal(h.fake.chatCalls.length, 0);
    assert.equal(h.fake.account(A).on, true);
    h.fake.state.lanes = {};
    await h.svc.tickSchedule();
    const run = await h.waitRun(id);
    assert.equal(run.status, 'done');
    assert.equal(run.boostLimit, null);
    assert.equal(h.fake.chatCalls.length, 1);
  });
}

for (const status of [502, 429, 'cancelled']) {
  test(`the boost is released without a score after ${status}`, async (t) => {
    const h = await setup(t);
    let run;
    if (status === 'cancelled') {
      await duringChat(h, manual, async ([id]) => {
        await h.call('/api/runs/' + id + '/cancel', {});
        run = await h.waitRun(id);
      });
      assert.equal(run.status, 'cancelled');
    } else {
      h.fake.setChatHandler((_, res) => {
        res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '120' });
        res.end(JSON.stringify({ error: { code: status === 429 ? 'usage_limit_reached' : 'upstream_error' } }));
      });
      run = (await startRunAndWait(h, manual)).runs[0];
      assert.equal(run.status, 'failed');
    }
    assert.equal(run.boostLimit, 3);
    assert.equal(run.reviewScore, null);
    await checkRestored(h);
    assert.deepEqual(writes(h), [change(3), change(2)]);
    assert.equal(run.failureKind, status === 429 ? 'rate_limit' : null);
    assert.equal(account(await h.getState()).rateLimited, status === 429);
  });
}

test('a failed restore stays visible and the next sweep retries cleanup without another probe', async (t) => {
  const h = await setup(t);
  h.fake.setConcurrencyHandler((call, res) => {
    if (call.body?.limit === 2) res.writeHead(503).end('unavailable');
  });
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'done');
  const pending = await waitAccount(h, a => a.boostError && a.boostLimit === 3);
  assert.equal(typeof pending.boostError, 'string');
  assert.equal(overrides(h)[user], 3);
  assert.deepEqual(writes(h).at(-1), change(2));
  h.fake.setConcurrencyHandler(null);
  await h.svc.tickSchedule();
  await checkRestored(h);
  await h.svc.tickSchedule();
  assert.equal(h.fake.chatCalls.length, 1);
  assert.equal((await h.getState()).runs[0].boostLimit, 3);
});

test('the final session route determines the net scoring time while total duration stays intact', async (t) => {
  let clock = Date.UTC(2026, 11, 22);
  const h = await setup(t, { minSeconds: 60, maxSeconds: 120 }, { now: () => clock });
  for (const [total, queued, expectedScore, boostConcurrency] of [
    [150_000, 30_000, 60, false], // The wait alone put the raw time above the maximum.
    [90_000, 0, 60, false],
    [90_000, null, 60, true], // Older gateways do not expose the route endpoint.
    [90_000, 30_001, 0, true], // The net time is one millisecond below the minimum.
  ]) {
    h.fake.state.lanes[laneKey].busy = boostConcurrency ? 2 : 0;
    await h.call('/api/config', { boostConcurrency });
    let session;
    h.fake.setChatHandler((call, res) => {
      session = call.headers['x-magpie-session'];
      clock += total;
      answer(res);
    });
    h.fake.setRouteHandler(queued === null ? null : (_, res, url) => {
      const requested = url.searchParams.get('session');
      const route = requested === session ? { done: true, queued, tries: [{ model: manual.modelId, done: true }] } : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ session: requested, route }));
    });
    const { runs: [run] } = await startRunAndWait(h, manual);
    assert.equal(run.status, 'done');
    assert.equal(run.boostLimit, boostConcurrency ? 3 : null);
    assert.equal(run.durationMs, total);
    assert.equal(run.queueMs, queued);
    assert.equal(run.scoreDurationMs, total - (queued ?? 0));
    assert.equal(run.reviewScore, expectedScore);
    const a = await waitAccount(h, a => a.boostLimit === null && !a.testingOff);
    assert.equal(a.score, expectedScore);
    assert.equal(a.on, expectedScore === 60);
    assert.equal(overrides(h)[user], 2);
  }
});

test('the gateway ledger is matched by session and route, including delayed usage writes', async (t) => {
  let clock = Date.UTC(2026, 11, 23), session, lookups = 0;
  const h = await setup(t, { minSeconds: 60, boostConcurrency: false }, { now: () => clock });
  h.fake.state.lanes = {};
  h.fake.setChatHandler((call, res) => {
    session = call.headers['x-magpie-session']; clock += 150000; answer(res);
  });
  h.fake.setRouteHandler((_, res, url) => {
    res.end(JSON.stringify({ session: url.searchParams.get('session'), route: { id: 51, done: true, ms: 150000, ttft_ms: 98000 } }));
  });
  const queries = [];
  h.fake.state.usage = q => {
    queries.push([q.get('q'), q.get('route')]);
    if (++lookups === 1) return [];
    return [
      { session: 'other-user', route_id: 51, queued_ms: 99000 },
      { session, route_id: 52, queued_ms: 80000 },
      { session, route_id: 51, status: 503, queued_ms: 42000 },
      { session, route_id: 51, status: 200, queued_ms: 70000, account: 'private-data' },
    ];
  };
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.deepEqual(queries, [[session, '51'], [session, '51']]);
  assert.equal(run.durationMs, 150000);
  assert.equal(run.queueMs, 70000);
  assert.equal(run.scoreDurationMs, 80000);
  assert.equal(run.reviewScore, 60);
  const saved = await new Store(h.dataDir).init();
  assert.equal(saved.runs[0].scoreDurationMs, 80000);
  assert.doesNotMatch(JSON.stringify(saved), /private-data|other-user/);
});

test('invalid or unrelated queue metadata cannot change scoring', async (t) => {
  let clock = Date.UTC(2026, 11, 23);
  const h = await setup(t, { minSeconds: 60, boostConcurrency: false }, { now: () => clock });
  h.fake.state.lanes = {};
  h.fake.setChatHandler((_, res) => { clock += 90000; answer(res); });
  h.fake.setRouteHandler((_, res) => res.end(JSON.stringify({ session: 'unrelated', route: { done: true, queued: 80000 } })));
  for (const ms of [-1, '70000', 90001, null]) {
    h.fake.state.usage = q => [{ session: q.get('q'), queued_ms: ms }];
    const { runs: [run] } = await startRunAndWait(h, manual);
    assert.equal(run.queueMs, null);
    assert.equal(run.scoreDurationMs, 90000);
    assert.equal(run.reviewScore, 60);
  }
});

test('startup repairs an interrupted boost even when disabled, retaining the new inherited limit', async (t) => {
  const h = await setup(t);
  await h.svc.close();
  const store = new Store(h.dataDir);
  const state = await store.init();
  state.settings.boostConcurrency = false;
  state.paused = true;
  h.fake.setOn(A, false);
  overrides(h)[user] = 4;
  h.fake.state.providers[0].maxConcurrency = 6;
  const rec = state.accounts[A] = defaultAccountRecord({ pin: A });
  rec.boost = { baseUrl: h.fake.url, provider: 'codex', user, original: null, limit: 4 };
  rec.testingOff = true;
  state.runs.push({ id: 'interrupted', accountPin: A, status: 'running', createdAt: Date.now() });
  await store.save();
  const svc = await createEvalService({ dataDir: h.dataDir, gatewayBase: h.fake.url,
    env: { MAGPIE_PELICAN_ADMIN_KEY: h.fake.adminKey }, log: () => {} });
  try {
    await withTestPort(p => svc.listen(p));
    await svc.tickSchedule();
    const saved = await store.init();
    assert.equal(saved.accounts[A].boost, null);
    assert.equal(saved.accounts[A].testingOff, false);
    assert.equal(h.fake.account(A).on, true);
    assert.deepEqual(writes(h), [change(null)]);
    assert.equal(h.fake.state.lanes[laneKey].limit, 6);
    assert.equal(h.fake.chatCalls.length, 0);
  } finally { await svc.close(); }
});

test('a timeout restores both concurrency and original routing, without scoring', async (t) => {
  const h = await setup(t, {}, { runTimeoutMs: 160 });
  h.fake.setChatHandler((_, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': wait\n\n'); });
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /超时/);
  assert.equal(run.reviewScore, null);
  await checkRestored(h);
  assert.deepEqual(writes(h), [change(3), change(2)]);
});

test('a request finishing during isolation avoids raising an already free limit', async (t) => {
  const h = await setup(t);
  h.fake.setConcurrencyHandler(call => {
    if (call.method === 'GET') h.fake.state.lanes[laneKey].busy = 1;
  });
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'done');
  assert.equal(run.boostLimit, null);
  assert.equal(h.fake.account(A).on, true);
  assert.deepEqual(writes(h), []);
});

test('an inherited plugin default is removed again even if the provider changed mid-test', async (t) => {
  const h = await setup(t);
  const p = h.fake.state.providers[0];
  delete p.accountConcurrency[user];
  p.maxConcurrency = null; p.pluginConcurrency = 2;
  const [id] = await duringChat(h, manual, async () => {
    assert.equal(overrides(h)[user], 3);
    p.maxConcurrency = 5;
  });
  await h.waitRun(id);
  await checkRestored(h, null);
  assert.deepEqual(writes(h), [change(3), change(null)]);
});

test('an unlimited account is never assigned an artificial cap', async (t) => {
  const h = await setup(t);
  overrides(h)[user] = 0;
  h.fake.state.lanes[laneKey].limit = 0;
  const { runs: [run] } = await startRunAndWait(h, manual);
  assert.equal(run.status, 'done');
  assert.equal(run.boostLimit, null);
  assert.deepEqual(writes(h), []);
});
