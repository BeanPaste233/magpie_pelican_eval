import { randomUUID } from 'node:crypto';
import { GatewayError, headerPin, normalizeUsage, upstreamFailure } from './gateway.mjs';
import { DUBIAS, FINGERPRINT_ID } from './prompt.mjs';

// Only these failures may consume the round's two replacement samples.
export class SampleError extends Error {}

// Session IDs are only used inside the server to join Magpie waiting phases.
const sessions = new WeakMap();
export const probeSession = progress => sessions.get(progress);

const retryable = new Set(['stream_timeout', 'gateway_timeout', 'upstream_timeout', 'upstream_stream_idle_timeout',
  'stream_idle_timeout', 'output_overflow', 'response_incomplete', 'response_not_completed', 'no_terminal_event']);

function observePart(part, progress) {
  if (!progress) return;
  progress.events++;
  if (part.type === 'response.output_text.delta') progress.contentChars += part.delta?.length || 0;
  if (part.type?.startsWith('response.reasoning') && part.type.endsWith('.delta')) {
    progress.reasoningChars += part.delta?.length || 0;
  }
}

// Frame size is independent of the additional cumulative limit on Dubias.
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

async function* frames(body, sse, onBytes) {
  let buffer = Buffer.allocUnsafe(8192);
  let size = 0, lineStart = 0, afterCR = false;
  for await (const chunk of body) {
    onBytes(chunk.byteLength);
    // Find blank lines in bytes. Both CRLF and UTF-8 may straddle chunks.
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (sse && afterCR && byte === 10) { afterCR = false; continue; }
      afterCR = byte === 13;
      const newline = sse && (afterCR || byte === 10);
      if (newline && size === lineStart) {
        if (size) yield buffer.toString('utf8', 0, size);
        size = lineStart = 0;
        continue;
      }
      if (size === buffer.length) {
        if (size >= MAX_FRAME_BYTES) {
          throw new Error(sse ? '单条流式事件超过 8 MiB' : '单次 JSON 响应超过 8 MiB');
        }
        const next = Buffer.allocUnsafe(buffer.length * 2);
        buffer.copy(next);
        buffer = next;
      }
      buffer[size++] = byte;
      if (newline) lineStart = size;
    }
  }
  if (size) yield buffer.toString('utf8', 0, size);
}

// Only the final Responses object can be scored. Ignore partial content.
async function terminal(response, progress, onBytes) {
  if (!response.body) throw new SampleError('检测响应没有正文');
  const sse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  for await (const frame of frames(response.body, sse, onBytes)) {
    if (!sse) return JSON.parse(frame);
    const data = frame.split(/[\r\n]/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n').trim();
    if (!data) continue;
    if (data === '[DONE]') break;
    const part = JSON.parse(data);
    observePart(part, progress);
    if (part.type === 'error' || part.error) return part;
    if (['response.failed', 'response.incomplete', 'response.completed'].includes(part.type)) return part.response;
  }
  throw new SampleError('未收到完整的检测响应');
}

export async function requestProbe(options, deadlines = DUBIAS) {
  const { signal, run, progress, now = Date.now } = options;
  signal.throwIfAborted();
  const session = 'pelican-eval/' + randomUUID();
  const fingerprint = run.promptId === FINGERPRINT_ID;
  const controller = new AbortController();
  const requestSignal = AbortSignal.any([signal, controller.signal]);
  let response, total, idle, bytes = 0;
  const timeout = message => controller.abort(new SampleError(message));
  const armIdle = () => {
    if (!fingerprint) return;
    clearTimeout(idle);
    idle = setTimeout(() => timeout('连续 75 秒未收到响应数据'), deadlines.idleMs);
  };
  if (progress) {
    sessions.set(progress, session);
    Object.assign(progress, { dispatchedAt: now(), headersAt: null, receivedAt: null, contentChars: 0, reasoningChars: 0, events: 0 });
  }
  const onBytes = length => {
    requestSignal.throwIfAborted();
    if (!length) return;
    if (progress) progress.receivedAt = now();
    bytes += length;
    if (fingerprint && bytes > DUBIAS.maxBytes) {
      timeout('单次采样响应体超过 512 KiB');
      requestSignal.throwIfAborted();
    }
    armIdle();
  };
  try {
    if (fingerprint) total = setTimeout(() => timeout('单次采样超过 360 秒'), deadlines.requestMs);
    response = await sendProbe({ ...options, signal: requestSignal }, session, fingerprint);
    requestSignal.throwIfAborted();
    if (progress) progress.headersAt = now();
    armIdle();
    return await readProbe(response, run, progress, onBytes, requestSignal);
  } catch (error) {
    signal.throwIfAborted();
    // A timeout reading a rejection body must never turn a 4xx into a new POST.
    if (response && !response.ok && ![408, 504].includes(response.status)) {
      if (error instanceof GatewayError) throw error;
      const { status, headers } = response;
      throw upstreamFailure({ status, headers, value: '' });
    }
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    if (progress) sessions.delete(progress);
  }
}

function sendProbe({ baseUrl, fetchImpl, signal, run, content }, session, fingerprint) {
  const effort = fingerprint ? DUBIAS.effort : run.effort;
  return fetchImpl(baseUrl + '/v1/responses', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', accept: 'text/event-stream',
      'X-Magpie-Account': headerPin(run.accountPin), 'X-Magpie-Session': session },
    body: JSON.stringify({ model: run.model, stream: true, store: false,
      ...(effort && { reasoning: { effort } }),
      input: [{ role: 'user', content }],
    }),
  });
}

async function readProbe(response, run, progress, onBytes, signal) {
  if (response.status === 401) {
    // An auth error can come from the gateway or the provider it relays.
    // Avoid returning credential-bearing response bodies or replaying the POST.
    try { await response.body?.cancel(); } catch {}
    throw new GatewayError('Magpie /v1/responses 返回 HTTP 401，鉴权未通过。请核对该账号的登录状态及网关鉴权配置', { status: 401 });
  }
  if (!response.ok) {
    // Keep error bodies bounded too. HTTP failures never trigger blind replays.
    const parts = [];
    let size = 0;
    if (response.body) for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > DUBIAS.maxBytes) break;
      onBytes(chunk.byteLength);
      parts.push(chunk);
    }
    const error = upstreamFailure({ status: response.status, headers: response.headers, value: Buffer.concat(parts).toString('utf8') });
    if (error.kind) throw error;
    if ([408, 504].includes(response.status)) throw new SampleError(`采样请求超时（HTTP ${response.status}）`);
    throw new GatewayError(`检测请求失败（HTTP ${response.status}），请核对网关版本和模型输入能力`, { status: response.status });
  }
  let result;
  try { result = await terminal(response, progress, onBytes); }
  catch (error) {
    if (error instanceof SyntaxError) throw new SampleError('检测响应格式无效');
    if (error instanceof TypeError || ['ECONNRESET', 'ConnectionClosed'].includes(error?.code)) {
      throw new SampleError('检测响应中途断开');
    }
    throw error;
  }
  signal.throwIfAborted();
  if (result?.error || result?.type === 'error') {
    const error = upstreamFailure({ status: response.status, headers: response.headers, value: result });
    if (error.kind) throw error;
    if (retryable.has(result.error?.code ?? result.code)) throw new SampleError('上游采样超时或未完整返回');
    throw new Error('上游返回检测错误，请核对所选模型的输入能力');
  }
  if (result?.status !== 'completed' || !Array.isArray(result.output)) throw new SampleError('上游响应未完成');
  const text = result.output.filter(m => m.type === 'message' && m.role === 'assistant')
    .flatMap(m => m.content || []).filter(p => p.type === 'output_text').map(p => p.text).join('').trim();
  if (!text) throw new SampleError('缺少有效的最终回答');
  const usage = normalizeUsage(result.usage);
  if (usage) {
    run.usage ??= {};
    for (const [key, value] of Object.entries(usage)) {
      if (Number.isFinite(value)) run.usage[key] = (run.usage[key] || 0) + value;
    }
  }
  const model = result.model || response.headers.get('x-magpie-model');
  if (model && run.responseModel && model !== run.responseModel) throw new Error('检测期间响应型号发生变化，本轮不计分');
  if (model) run.responseModel = model;
  run.responseProvider = response.headers.get('x-magpie-provider') || run.responseProvider;
  return text;
}
