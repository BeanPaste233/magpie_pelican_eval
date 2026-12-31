import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';
import { quotaIndex } from '../lib/quotas.mjs';

const pin = 'codex/acct-a';
const start = Date.UTC(2026, 10, 10, 12);
const iso = ms => new Date(start + ms).toISOString();
const five = { name: '5 hours', remaining: 71.2, resetsAt: iso(3600000) };
const weekly = { name: '7 days', used: 15, resetsAt: iso(86400000) };
const card = { provider: 'codex', kind: 'subscription', pin, user: 'a@example.com', windows: [five, weekly] };
const quota = (state, id = pin) => state.accounts.find(a => a.pin === id).quota;

test('only an unambiguous local subscription is joined to the roster', () => {
  const accounts = sampleAccounts();
  const b = accounts[1], c = accounts[2];
  const index = quotaIndex([card, { ...card, pin: b.pin, user: b.user, windows: [weekly] },
    { ...card, provider: c.provider, pin: c.pin }, { ...card, kind: 'plan' }, { ...card, kind: 'balance' },
    { ...card, from: 'remote' }, { ...card, pin: 'codex/removed' }, { ...card, provider: 'claude' }], accounts);
  assert.deepEqual([...index.keys()], [pin, b.pin, c.pin]);
  assert.deepEqual(index.get(pin).windows.map(w => w.remaining), [71.2, 85]);
  assert.deepEqual(index.get(b.pin).windows.map(w => w.label), ['周额度']);
  assert.equal(index.get(c.pin).windows[0].resetsAt, start + 3600000);
  const legacy = { ...card, pin: undefined, user: ' A@EXAMPLE.COM ' };
  assert.ok(quotaIndex([legacy], accounts).has(pin));
  assert.equal(quotaIndex([legacy], [...accounts, { ...accounts[0], pin: 'codex/duplicate' }]).size, 0);
  assert.equal(quotaIndex([card, card], accounts).get(pin), null);
  assert.equal(quotaIndex([{ ...legacy, provider: 'chatgpt-api' }], accounts).size, 0);
});

test('invalid shares, reset placeholders and non-chat windows never appear as available quota', () => {
  const windows = [{ ...five, notReadSince: iso(-1000), remaining: 100 }, { ...weekly, unlimited: true },
    ...[null, '', '64', NaN, -1, 101, false].map(remaining => ({ ...five, remaining })),
    { ...five, text: true }, { ...five, balance: 4 }, { ...five, lane: 'images' }, { ...five, aside: true },
    { ...five, name: 'PRIVATE_WINDOW' }, { ...weekly, name: 'Spending limit', remaining: 0, credits: true }];
  const summary = quotaIndex([{ ...card, readError: 'PRIVATE_ERROR', asOf: iso(-1000), windows }], sampleAccounts()).get(pin);
  assert.equal(summary.readAt, start - 1000);
  assert.equal(summary.status, 'stale');
  assert.deepEqual(summary.windows, [{ label: '5 小时', pending: true }, { label: '周额度', unlimited: true },
    { label: '支出上限', remaining: 0, resetsAt: start + 86400000, credits: true }]);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE/);
});

test('one kept-only request serves all accounts, refresh bypasses cache and zero never changes routing', async t => {
  let clock = start;
  const h = await makeHarness(t, { now: () => clock, scheduleSweepMs: 86400000 });
  h.fake.state.quotas = [{ ...card, readAt: iso(-20000), actions: ['PRIVATE_ACTION'], balance: 'PRIVATE_BALANCE',
    windows: [{ ...five, remaining: 0, resetsAt: iso(5000) }, weekly] },
    { ...card, pin: 'codex/removed', user: 'PRIVATE_ACCOUNT' }];
  const views = await Promise.all(Array.from({ length: 6 }, () => h.getState()));
  for (const state of views) {
    assert.equal(quota(state).windows[0].remaining, 0);
    assert.equal(quota(state).readAt, clock - 20000);
    assert.equal(quota(state, 'codex/acct-b').status, 'missing');
    assert.doesNotMatch(JSON.stringify(state), /PRIVATE/);
    const a = state.accounts.find(a => a.pin === pin);
    assert.deepEqual([a.on, a.rateLimited, a.score, a.retestAt], [true, false, null, null]);
  }
  assert.deepEqual(h.fake.state.quotaCalls, [{ url: '/v1/magpie/quotas?kept=1&holds=0', authorization: undefined }]);
  clock += 5000;
  assert.deepEqual(quota(await h.getState()).windows[0], { label: '5 小时', pending: true });
  h.fake.state.quotas = [card];
  assert.equal(quota(await h.call('/api/state?quotas=refresh')).windows[0].remaining, 71.2);
  assert.equal(h.fake.state.quotaCalls.length, 2);
  clock += 30000;
  h.fake.state.quotas = [];
  assert.equal(quota(await h.getState()).status, 'missing');
  assert.equal(h.fake.state.quotaCalls.length, 3);
  assert.equal(h.fake.adminCalls.length + h.fake.chatCalls.length + h.fake.state.probeCalls.length, 0);
});

test('a stalled quota read cannot block scoring or merge old balances into a new roster', async t => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const h = await makeHarness(t, { stateTimeoutMs: 600, fetchImpl: async (url, init) => {
    if (!url.includes('/magpie/quotas')) return fetch(url, init);
    assert.equal(init.redirect, 'error');
    reads++;
    await gate.promise;
    return Response.json({ data: [card] });
  } });
  try {
    assert.equal(quota(await h.getState()).status, 'loading');
    await h.call('/api/config', { concurrency: 2 });
    h.fake.accounts[0].pin = 'codex/replacement';
    assert.equal(quota(await h.getState(), 'codex/replacement').status, 'loading');
    assert.equal(reads, 1);
  } finally { gate.resolve(); }
  const view = await waitFor(async () => {
    const v = await h.getState();
    return quota(v, 'codex/replacement').status !== 'loading' && v;
  });
  assert.equal(view.concurrency, 2);
  assert.equal(quota(view, 'codex/replacement').windows.length, 0);
  assert.equal(reads, 2);
});

test('denial, unsupported gateway and malformed quota responses are isolated from account state', async t => {
  const h = await makeHarness(t, { fetchImpl(url, init) {
    if (!url.includes('/magpie/quotas')) return fetch(url, init);
    return Promise.resolve(new Response('PRIVATE_PROVIDER_FAILURE', { status }));
  } });
  let status;
  for (status of [403, 404, 200]) {
    const state = await h.call('/api/state?quotas=refresh');
    assert.equal(state.ok, true);
    assert.equal(quota(state).status, status === 403 ? 'denied' : 'unavailable');
    assert.doesNotMatch(JSON.stringify(state), /PRIVATE_PROVIDER_FAILURE/);
  }
});
