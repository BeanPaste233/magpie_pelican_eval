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
