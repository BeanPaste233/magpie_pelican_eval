import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, waitFor } from './helpers/harness.mjs';
import { sampleAccounts } from './helpers/fake-gateway.mjs';
import { audioId, fingerprintId, answerProbe, successfulProbes, samples } from './helpers/probes.mjs';
import { correctAnswer, heardDigits } from '../lib/joint.mjs';
import { fingerprintVerdict, fingerprintBank } from '../lib/fingerprints.mjs';
import { normaliseState } from '../lib/store.mjs';
import { requestProbe } from '../lib/probe.mjs';
import { DUBIAS } from '../lib/prompt.mjs';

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

test('manual audio failures get three full retests on the original model, then recover on expiry', async t => {
  let clock = Date.now();
  const h = await setup(t, { now: () => clock });
  h.fake.setProbeHandler(({ body }, res) => answerProbe(res, body.input[0].content.length === 2 ? '742' : '22'));
  const first = await h.waitRun(await create(h, audioId));
  assert.equal(first.reviewScore, 0);
  // Changing manual defaults must not alter an existing retest.
  await h.call('/api/config', { promptId: fingerprintId, modelId: 'codex/gpt-5.5' });
  for (const [completed, minutes] of [[0, 30], [1, 120], [2, 120], [3, 2880]]) {
    const account = (await h.getState()).accounts[0];
    assert.deepEqual([account.on, account.manualRetests, account.degradedStreak], [false, completed, completed + 1]);
    assert.equal(account.retestAt, clock + minutes * 60000);
    assert.equal(account.suspendedUntil, completed === 3 ? account.retestAt : null);
    if (completed === 3) h.fake.setProbeHandler(successfulProbes());
    clock = account.retestAt;
    assert.equal((await h.svc.tickSchedule()).cooldown, 1);
    const next = (await h.getState()).runs.find(r => r.source === 'cooldown' && r.createdAt === clock);
    const run = await h.waitRun(next.id);
    assert.deepEqual([run.promptId, run.model, run.effort], [audioId, modelId, 'low']);
    assert.equal(run.reviewScore, completed === 3 ? 60 : 0);
  }
  const account = (await h.getState()).accounts[0];
  assert.deepEqual([account.on, account.manualRetests, account.retestAt, account.suspendedUntil], [true, null, null, null]);
  assert.deepEqual(h.fake.adminCalls.map(c => c.action), ['off', 'on']);
  assert.equal(h.fake.state.probeCalls.length, 10);
});

test('scheduled audio still counts the first verdict toward its own threshold', async t => {
  let clock = Date.now();
  const h = await setup(t, { now: () => clock });
  await h.call('/api/config', { streakLimit: 1, schedule: { enabled: true, intervalMinutes: 1, targets: [pin],
    modelId, promptId: audioId, count: 1, effort: 'low' } });
  h.fake.setProbeHandler(({ body }, res) => answerProbe(res, body.input[0].content.length === 2 ? '742' : '22'));
  clock += 60000;
  assert.equal((await h.svc.tickSchedule()).created, 1);
  const run = await h.waitRun((await h.getState()).runs[0].id);
  assert.equal(run.source, 'schedule');
  const a = (await h.getState()).accounts[0];
  assert.deepEqual([a.manualRetests, a.degradedStreak, a.suspendedUntil], [null, 1, clock + 2 * 86400000]);
});

test('Dubias identifies held-out Astra samples in three requests and records a match without an automatic score', async t => {
  const h = await setup(t);
  h.fake.setProbeHandler(successfulProbes());
  const id = await create(h, fingerprintId);
  const run = await h.waitRun(id);
  assert.equal(run.fingerprint.status, 'normal', run.error);
  assert.equal(run.fingerprint.attempts, 3);
  assert.equal(run.fingerprint.retries, 0);
  assert.equal(run.reviewScore, null);
  assert.equal(run.usage.total, 21);
  assert.equal(run.reviewState, null);
  assert.equal(h.fake.adminCalls.length, 0);
  assert.deepEqual(run.checks.map(c => c.label), ['Dubias']);
  assert.ok(run.checks.every(c => c.status === 'pass' && c.detail.includes('gpt-6.3-astra')));
  assert.equal(new Set(h.fake.state.probeCalls.map(c => c.headers['x-magpie-session'])).size, 3);
  assert.equal(new Set(h.fake.state.probeCalls.map(c => c.headers['x-magpie-account'])).size, 1);
  assert.equal(h.fake.chatCalls.length, 0);
  assert.ok(!(await h.call('/api/runs/' + id)).content.includes(samples[0].text));
  assert.equal((await fingerprintBank()).bank.models.length, 89);
});

async function readProbeChunks(chunks, type = 'text/event-stream') {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return requestProbe({
    run: { accountPin: pin, model: modelId }, content: [], baseUrl: 'http://magpie.test',
    signal: new AbortController().signal, fetchImpl: async () => new Response(body, { headers: { 'content-type': type } }),
  });
}

test('probe framing handles split UTF-8, CRLF, comments, multiline data and a final event at EOF', async () => {
  const response = { status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: '七、四、二' }] }] };
  const json = JSON.stringify(response);
  const input = Buffer.from(`: keepalive\r\n\r\ndata: {"type":"response.created"}\r\n\r\nevent: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":${json}}`);
  const split = [...input].map(byte => Uint8Array.of(byte));
  assert.equal(await readProbeChunks(split), '七、四、二');
  assert.equal(await readProbeChunks([Buffer.from(json)], 'application/json'), '七、四、二');
  await assert.rejects(readProbeChunks([Buffer.from('data: [DONE]\n\n')]), /未收到完整/);
  await assert.rejects(readProbeChunks([Buffer.from('data: {"type":"response.completed"')]), /格式无效/);
});

test('a single oversized event or JSON body is rejected without scoring partial output', async () => {
  const chunks = Array(129).fill(Buffer.alloc(65536, 120));
  await assert.rejects(readProbeChunks(chunks), /单条流式事件超过 8 MiB/);
  await assert.rejects(readProbeChunks(chunks, 'application/json'), /单次 JSON 响应超过 8 MiB/);
});

test('a final Dubias answer exceeding the sample limit remains unscored', async t => {
  const h = await setup(t);
  h.fake.setProbeHandler((_, res) => answerProbe(res, '123 '.repeat(5000)));
  const run = await h.waitRun(await create(h, fingerprintId));
  assert.equal(run.status, 'failed');
  assert.match(run.error, /Dubias 采样回答过长/);
  assert.equal(run.reviewScore, null);
  assert.equal(h.fake.state.probeCalls.length, 3);
  assert.equal(run.fingerprint.retries, 2);
  assert.equal(h.fake.adminCalls.length, 0);
});

test('a stream over 512 KiB retries the third challenge alone with a new session', async t => {
  const h = await setup(t);
  const delta = 'data: ' + JSON.stringify({ type: 'response.reasoning_text.delta', delta: 'x'.repeat(1024) }) + '\r\n\r\n';
  const padding = delta.repeat(500);
  assert.ok(Buffer.byteLength(padding) > DUBIAS.maxBytes);
  h.fake.setProbeHandler((_, res) => {
    const index = h.fake.state.probeCalls.length - 1;
    if (index !== 2) return answerProbe(res, samples[Math.min(index, 2)].text);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(padding);
  });
  const run = await h.waitRun(await create(h, fingerprintId));
  assert.equal(run.status, 'done', run.error);
  assert.equal(run.fingerprint.status, 'normal');
  assert.equal(run.fingerprint.retries, 1);
  assert.equal(run.usage.total, 21);
  const calls = h.fake.state.probeCalls;
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[2].body, calls[3].body);
  assert.equal(new Set(calls.map(c => c.headers['x-magpie-session'])).size, 4);
  assert.ok(!JSON.stringify(await h.call('/api/runs/' + run.id)).includes('x'.repeat(128)));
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
  assert.equal(fingerprintVerdict('gpt-a', row('gpt-b')), false);
  assert.equal(fingerprintVerdict('gpt-a', row('claude-b')), null);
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
