import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGatewayBase, gatewayBaseFromEnv, headerPin, buildPelicanBody, requestPelican, GatewayError, normalizeUsage,
} from '../lib/gateway.mjs';

test('gateway address and pin helpers', () => {
  assert.equal(normalizeGatewayBase('0.0.0.0:3425'), 'http://127.0.0.1:3425');
  assert.equal(normalizeGatewayBase('http://[::]:8999/'), 'http://127.0.0.1:8999');
  assert.equal(normalizeGatewayBase(''), 'http://127.0.0.1:3425');
  assert.equal(gatewayBaseFromEnv({ MAGPIE_ADDR: '127.0.0.1:4000' }), 'http://127.0.0.1:4000');
  assert.equal(headerPin('codex/acct-a'), 'codex/acct-a');
  assert.equal(headerPin('codex/北冥'), 'codex%2F%E5%8C%97%E5%86%A5');
  assert.deepEqual(normalizeUsage({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }), { input: 2, output: 3, total: 5 });
  assert.equal(normalizeUsage({}), null);
});

test('buildPelicanBody includes only declared request fields and optional reasoning_effort', () => {
  const withEffort = buildPelicanBody({ modelId: 'codex/gpt-5.5', effort: 'high', prompt: 'P' });
  assert.deepEqual(withEffort, {
    model: 'codex/gpt-5.5', messages: [{ role: 'user', content: 'P' }], stream: true,
    stream_options: { include_usage: true }, reasoning_effort: 'high',
  });
  const plain = buildPelicanBody({ modelId: 'codex/gpt-5.5', effort: null, prompt: 'P' });
  assert.equal(Object.hasOwn(plain, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(plain, 'tools'), false);
});

test('requestPelican reads SSE, captures usage/finish, and accepts an event without a trailing newline', async () => {
  let captured = null;
  const body = [
    'data: {"choices":[{"delta":{"content":"鹈"}}]}',
    '',
    'data: {"choices":[{"delta":{"content":"鹕","reasoning_content":"think"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}',
  ].join('\n');
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(enc.encode(body)); controller.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-magpie-provider': 'codex', 'x-magpie-model': 'codex/gpt-5.5' } });
  };
  let chars = 0;
  const result = await requestPelican({
    baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'codex/gpt-5.5', effort: 'high', prompt: 'P',
    fetchImpl, onDelta: (n) => { chars = n; },
  });
  assert.equal(result.content, '鹈鹕');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.total, 5);
  assert.equal(result.reasoningChars, 5);
  assert.equal(result.provider, 'codex');
  assert.equal(result.model, 'codex/gpt-5.5');
  assert.equal(chars, 2);
  assert.equal(captured.url, 'http://magpie.test/v1/chat/completions');
  assert.equal(captured.init.headers['X-Magpie-Account'], 'codex/a');
  assert.equal(captured.init.headers['X-Magpie-Session'].startsWith('pelican-eval/'), true);
  assert.equal(JSON.parse(captured.init.body).reasoning_effort, 'high');
});

test('requestPelican accepts a non-stream JSON answer and surfaces upstream errors', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const result = await requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl });
  assert.equal(result.content, 'hi');
  assert.equal(result.usage.output, 2);

  const errFetch = async () => new Response('not allowed', { status: 403 });
  await assert.rejects(
    requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl: errFetch }),
    (error) => error instanceof GatewayError && error.status === 403 && /HTTP 403/.test(error.message),
  );
});

test('requestPelican rejects malformed SSE JSON events', async () => {
  const fetchImpl = async () => new Response('data: not-json\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  await assert.rejects(requestPelican({ baseUrl: 'http://x', pin: 'p', modelId: 'm', prompt: 'p', fetchImpl }), /无效的 JSON 事件/);
});

test('rate-limited responses become a compact marker across HTTP, JSON, SSE and embedded content', async () => {
  const failure = async (response) => {
    try {
      await requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl: async () => response });
      assert.fail('expected a gateway failure');
    } catch (error) {
      assert.ok(error instanceof GatewayError);
      return error;
    }
  };
  const raw = 'RAW_UPSTREAM_SENTINEL';
  const jsonHeaders = { 'content-type': 'application/json' };
  const cases = [
    new Response(JSON.stringify({ error: { message: 'Usage limit reached ' + raw, type: 'rate_limit_exceeded', code: 'usage_limit_reached', retry_after: 30 } }), { status: 429, headers: { ...jsonHeaders, 'retry-after': '45' } }),
    new Response(JSON.stringify({ error: { message: 'Weekly quota exhausted ' + raw, code: 'quota_exceeded' } }), { status: 403, headers: jsonHeaders }),
    new Response(JSON.stringify({ error: { message: 'You have hit your usage limit ' + raw, type: 'rate_limit_error' } }), { status: 200, headers: jsonHeaders }),
    new Response('data: ' + JSON.stringify({ error: { message: 'usage limit ' + raw, code: 'usage_limit_reached' } }) + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ error: { message: '本周额度已用尽 ' + raw, code: 'quota_exceeded' }, type: 'error' }), finish_reason: 'stop' } }] }), { status: 200, headers: jsonHeaders }),
  ];
  for (const response of cases) {
    const error = await failure(response);
    if (response === cases[0]) assert.equal(error.retryAfterMs, 45000);
    assert.equal(error.rateLimited, true);
    assert.equal(error.message, '账号触发限额，本次未完成测试');
    assert.equal(error.message.includes(raw), false);
    assert.equal(error.message.includes('{'), false);
  }
});

test('gateway traffic controls and incidental quota text cannot park an account', async () => {
  for (const [status, error, kind] of [
    [429, {}, 'throttled'],
    [429, { code: 'quota_exceeded', message: 'Tokens per minute quota exceeded' }, 'throttled'],
    [429, { code: 'account_sessions' }, 'busy'],
    [429, { message: '2 requests at once is its limit, and its queue is full (3 waiting); try again shortly' }, 'busy'],
    [429, { message: 'usage limit reached: 30 requests per minute' }, 'throttled'],
    [503, { message: 'Model at capacity. Try again later' }, 'busy'],
    [503, { message: '容量不足，请稍后重试' }, 'busy'],
    [502, { message: 'Please try again later', debug: { type: 'usage_limit_reached' } }, null],
    [400, { message: 'context length limit exceeded' }, null],
    [403, { message: '没有权限读取配额' }, null],
    [200, { message: 'Too many requests', type: 'rate_limit_error' }, 'throttled'],
  ]) {
    const fetchImpl = async () => Response.json({ error }, { status, headers: { 'retry-after': '60' } });
    await assert.rejects(requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl }),
      e => e instanceof GatewayError && !e.rateLimited && e.kind === kind && !e.evidence && e.status === status, JSON.stringify(error));
  }
});

test('other upstream JSON errors keep only their message and status, not the raw envelope', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'Upstream broke somewhere', type: 'server_error', code: 'internal_error' } }), { status: 500, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl }),
    (error) => error instanceof GatewayError && error.rateLimited === false && error.status === 500 && /HTTP 500/.test(error.message) && error.message.includes('Upstream broke somewhere') && !error.message.includes('{') && !error.message.includes('server_error'),
  );
});

test('provider reset timestamps take priority over coarse retry hints', async () => {
  const resetAt = Math.ceil((Date.now() + 120000) / 1000) * 1000;
  const fetchImpl = async () => new Response(JSON.stringify({ error: {
    message: 'Usage limit reached', type: 'rate_limit_exceeded', retry_after: 5, resets_at: new Date(resetAt).toISOString(),
  } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '10' } });
  await assert.rejects(
    requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl }),
    (error) => error instanceof GatewayError && error.rateLimited && error.resetAt === resetAt && error.retryAfterMs > 110000 && error.retryAfterMs <= 122000,
  );
  const secondsReset = Math.ceil((Date.now() + 60000) / 1000);
  const fetchSeconds = async () => new Response(JSON.stringify({ error: { message: 'weekly quota exceeded', resetAt: secondsReset } }), { status: 429, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    requestPelican({ baseUrl: 'http://magpie.test', pin: 'codex/a', modelId: 'm', prompt: 'p', fetchImpl: fetchSeconds }),
    (error) => error instanceof GatewayError && error.resetAt === secondsReset * 1000,
  );
});
