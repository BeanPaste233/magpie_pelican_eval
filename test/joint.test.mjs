import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';
import { audioId, fingerprintId, answerProbe, successfulProbes, samples } from './helpers/probes.mjs';
import { correctAnswer, heardDigits } from '../lib/joint.mjs';
import { fingerprintVerdict, fingerprintBank } from '../lib/fingerprints.mjs';
import { normaliseState } from '../lib/store.mjs';

const pin = 'codex/acct-a';
const modelId = 'codex/gpt-6.3-astra';
async function setup(t, opts = {}) {
  const accounts = sampleAccounts();
  accounts[0].models.push({ id: modelId, reasoning_levels: ['low'] });
  const h = await makeHarness(t, { accounts, runTimeoutMs: 30000, scheduleSweepMs: 86400000, ...opts });
  await h.call('/api/config', { rolling: false, threshold: 95 });
  return h;
}
async function create(h, promptId, model = modelId) {
  const { runIds } = await h.call('/api/runs', { accounts: [pin], modelId: model, promptId, effort: model === modelId ? 'low' : 'high' });
  return runIds[0];
}

test('spoken digits and the final line of the quiz must be unambiguous', () => {
  for (const answer of ['742', '七、四、二', '７４２', 'seven four two', '三个数字是 742。']) assert.ok(heardDigits(answer));
  for (const answer of ['none', '1742', '7421', '742 或 724', '74', '']) assert.ok(!heardDigits(answer));
  for (const answer of ['21', '最终答案：**21** 颗。', '过程\n答案为 21 个糖果']) assert.ok(correctAnswer(answer));
  for (const answer of ['121', '210', '21.5', '-21', '21 或 22', '21\n答案是 22', '']) assert.ok(!correctAnswer(answer));
});

test('audio and quiz use independent pinned sessions, no answer hint, and a single joint verdict', async t => {
  const h = await setup(t);
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h, audioId);
  const run = await h.waitRun(id);
  assert.equal(run.reviewScore, 60);
  assert.equal(run.reviewState, 'schedulable');
  assert.equal(run.reviewSource, 'joint');
  assert.deepEqual(run.checks.map(c => c.status), ['pass', 'pass']);
  assert.equal(run.usage.total, 14);
  const [first, second] = h.fake.state.probeCalls;
  assert.equal(h.fake.state.probeCalls.length, 2);
  assert.notEqual(first.headers['x-magpie-session'], second.headers['x-magpie-session']);
  for (const x of [first, second]) {
    assert.equal(x.headers['x-magpie-account'], pin);
    assert.equal(x.body.model, modelId);
    assert.equal(x.body.reasoning.effort, 'low');
    assert.equal(x.body.input.length, 1);
    assert.equal(x.body.store, false);
  }
  const [text, audio] = first.body.input[0].content;
  assert.ok(!text.text.includes('742'));
  assert.equal(audio.type, 'input_audio');
  assert.match(audio.audio_url, /^data:audio[/]wav;base64,UklGR/);
  assert.equal(second.body.input[0].content.length, 1);
  assert.match(second.body.input[0].content[0].text, /糖果/);
  const detail = await h.call('/api/runs/' + id);
  assert.ok(!JSON.stringify(detail).includes('data:audio'));
  assert.equal(detail.previewDocument, null);
  await h.call('/api/scores', { runId: id, score: 100 });
  assert.deepEqual((await h.call('/api/runs/' + id)).checks, run.checks);
});

test('wrong quiz, truncated SSE, transport limits and missing audio are different outcomes', async t => {
  const h = await setup(t);
  h.fake.setProbeHandler(({body}, res) => answerProbe(res, body.input[0].content.length === 2 ? '742' : '22'));
  const run = await h.waitRun(await create(h, audioId));
  assert.equal(run.reviewScore, 0);
  assert.deepEqual(run.checks.map(c => c.status), ['pass', 'fail']);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off']);
  h.fake.setProbeHandler((_, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"type":"response.output_text.delta","delta":"742"}\n\n'));
  const cut = await h.waitRun(await create(h, audioId));
  assert.equal(cut.reviewScore, null);
  assert.equal(cut.status, 'failed');
  h.fake.setProbeHandler((_, res) => res.writeHead(429).end('Too many requests'));
  const limited = await h.waitRun(await create(h, audioId));
  assert.equal(limited.failureKind, 'throttled');
  assert.equal(limited.reviewScore, null);
  h.fake.state.inputs = ['text'];
  const absent = await h.waitRun(await create(h, audioId));
  assert.equal(absent.reviewScore, null);
  assert.equal(h.fake.state.probeCalls.length, 4);
  assert.equal((await h.getState()).accounts[0].degradedStreak, 1);
});

test('Dubias identifies held-out Astra samples in three requests and produces one score', async t => {
  const h = await setup(t);
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h, fingerprintId);
  const run = await h.waitRun(id);
  assert.equal(run.reviewScore, 60, run.error);
  assert.equal(run.usage.total, 21);
  assert.equal(run.reviewState, 'schedulable');
  assert.deepEqual(run.checks.map(c => c.label), ['Dubias']);
  assert.ok(run.checks.every(c => c.status === 'pass' && c.detail.includes('gpt-6.3-astra')));
  assert.equal(new Set(h.fake.state.probeCalls.map(c => c.headers['x-magpie-session'])).size, 3);
  assert.equal(new Set(h.fake.state.probeCalls.map(c => c.headers['x-magpie-account'])).size, 1);
  assert.equal(h.fake.chatCalls.length, 0);
  assert.ok(!(await h.call('/api/runs/' + id)).content.includes(samples[0].text));
  assert.equal((await fingerprintBank()).bank.models.length, 89);
});

test('a 401 on sample two stops Dubias, preserves usage and does not change the account', async t => {
  const destinations = [];
  const h = await setup(t, { fetchImpl(url, init) {
    destinations.push(new URL(url));
    if (url.endsWith('/v1/responses')) {
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).has('authorization'), false);
    }
    return fetch(url, init);
  } });
  const secret = 'PRIVATE_AUTH_BODY';
  h.fake.setProbeHandler((_, res) => {
    if (h.fake.state.probeCalls.length === 1) answerProbe(res, samples[0].text);
    else res.writeHead(401).end(JSON.stringify({ error: { type: 'usage_limit_reached', message: secret } }));
  });
  const run = await h.waitRun(await create(h, fingerprintId));
  assert.equal(run.failureStatus, 401);
  assert.equal(run.failureKind, null);
  assert.equal(run.status, 'failed');
  assert.equal(run.reviewScore, null);
  assert.equal(run.usage.total, 7);
  assert.equal(run.checks.length, 1);
  assert.equal(run.checks[0].status, 'unknown');
  assert.match(run.checks[0].detail, /Dubias 采样 2[/]3.*401.*鉴权/);
  assert.equal(h.fake.state.probeCalls.length, 2);
  assert.ok(destinations.every(u => u.origin === h.fake.url));
  assert.equal(destinations.filter(u => u.pathname === '/v1/responses').length, 2);
  const account = (await h.getState()).accounts[0];
  assert.equal(account.rateLimited, false);
  assert.equal(account.degradedStreak, 0);
  assert.equal(account.on, true);
  assert.equal(h.fake.adminCalls.length, 0);
  const full = await h.call('/api/runs/' + run.id);
  assert.ok(!JSON.stringify([run, full, h.logs]).includes(secret));
});

test('old dual settings, pending work and recovery migrate without rewriting completed reports', () => {
  const old = 'dual-fingerprint-v1';
  const state = normaliseState({
    settings: { promptId: old },
    schedule: { enabled: true, targets: [pin], modelId, promptId: old, nextRunAt: 9999 },
    accounts: { [pin]: { rateLimitAt: 10, rateLimitPromptId: old, limitEvidence: 'usage_message', recoveryPending: true } },
    runs: [{ id: 'pending', status: 'queued', promptId: old },
      { id: 'history', status: 'done', promptId: old, reviewSource: 'joint', reviewScore: 60, checks: [{}, {}] }],
  });
  assert.equal(state.settings.promptId, fingerprintId);
  assert.equal(state.schedule.promptId, fingerprintId);
  assert.equal(state.schedule.enabled, true);
  assert.equal(state.schedule.nextRunAt, 9999);
  assert.equal(state.accounts[pin].rateLimitPromptId, fingerprintId);
  assert.equal(state.runs[0].promptId, fingerprintId);
  assert.equal(state.runs[1].promptId, old);
  assert.equal(state.runs[1].reviewScore, 60);
  assert.equal(state.runs[1].checks.length, 2);
});

test('low confidence, missing models, invalid samples and repeated responses abstain', async t => {
  const row = (prediction, probability = 0.99) => ({ prediction, probability, used_outputs: 3 });
  assert.equal(fingerprintVerdict('a', { ...row('a'), used_outputs: 2 }), null);
  assert.equal(fingerprintVerdict('a', row('b', 0.94)), null);
  assert.equal(fingerprintVerdict('a', row('a', 0.95)), true);
  assert.equal(fingerprintVerdict('a', row('b')), false);
  const h = await setup(t);
  const unsupported = await h.waitRun(await create(h, fingerprintId, 'codex/gpt-6.1-sol'));
  assert.equal(unsupported.reviewScore, null);
  assert.equal(h.fake.state.probeCalls.length, 0);
  for (const text of ['123', samples[0].text]) {
    h.fake.setProbeHandler((_, res) => answerProbe(res, text));
    const run = await h.waitRun(await create(h, fingerprintId));
    assert.equal(run.reviewScore, null);
    assert.match(run.error, /不足|重复/);
  }
  assert.equal(h.fake.adminCalls.length, 0);
});

test('cancelling a joint probe restores a temporary hold and prevents further questions', async t => {
  const h = await setup(t);
  await h.call('/api/config', { rolling: true, capacityProtection: false });
  h.fake.setProbeHandler(() => {});
  const id = await create(h, audioId);
  await waitFor(() => h.fake.state.probeCalls.length === 1);
  await h.call('/api/runs/' + id + '/cancel', {});
  assert.equal((await h.waitRun(id)).status, 'cancelled');
  await waitFor(() => h.fake.account(pin).on);
  assert.equal(h.fake.state.probeCalls.length, 1);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
});
