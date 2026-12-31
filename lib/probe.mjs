import { randomUUID } from 'node:crypto';
import { GatewayError, headerPin, normalizeUsage, upstreamFailure } from './gateway.mjs';

// The stream can contain thousands of reasoning and output deltas. Bound the
// current event (or single JSON document), not the bytes already consumed.
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

async function* frames(body, sse) {
  let buffer = Buffer.allocUnsafe(8192);
  let size = 0, lineStart = 0, afterCR = false;
  for await (const chunk of body) {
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
async function terminal(response) {
  if (!response.body) throw new Error('检测响应没有正文');
  const sse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  for await (const frame of frames(response.body, sse)) {
    if (!sse) return JSON.parse(frame);
    const data = frame.split(/[\r\n]/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n').trim();
    if (!data) continue;
    if (data === '[DONE]') break;
    const part = JSON.parse(data);
    if (part.type === 'error' || part.error) return part;
    if (['response.failed', 'response.incomplete', 'response.completed'].includes(part.type)) return part.response;
  }
  throw new Error('未收到完整的检测响应');
}

export async function requestProbe({ baseUrl, fetchImpl, signal, run, content }) {
  signal.throwIfAborted();
  const session = 'pelican-eval/' + randomUUID();
  const response = await fetchImpl(baseUrl + '/v1/responses', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json', accept: 'text/event-stream',
      'X-Magpie-Account': headerPin(run.accountPin), 'X-Magpie-Session': session },
    body: JSON.stringify({ model: run.model, stream: true, store: false,
      ...(run.effort && { reasoning: { effort: run.effort } }),
      input: [{ role: 'user', content }],
    }),
  });
  if (response.status === 401) {
    // An auth error can come from the gateway or the provider it relays.
    // Avoid returning credential-bearing response bodies or replaying the POST.
    try { await response.body?.cancel(); } catch {}
    throw new GatewayError('Magpie /v1/responses 返回 HTTP 401，鉴权未通过。请核对该账号的登录状态及网关鉴权配置', { status: 401 });
  }
  if (!response.ok) {
    const error = upstreamFailure({ status: response.status, headers: response.headers, value: await response.text() });
    if (error.kind) throw error;
    throw new GatewayError(`检测请求失败（HTTP ${response.status}），请核对网关版本和模型输入能力`, { status: response.status });
  }
  let result;
  try { result = await terminal(response); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('检测响应格式无效');
    throw error;
  }
  if (result?.error || result?.type === 'error') {
    const error = upstreamFailure({ status: response.status, headers: response.headers, value: result });
    if (error.kind) throw error;
    throw new Error('上游返回检测错误，请核对所选模型的输入能力');
  }
  if (result?.status !== 'completed' || !Array.isArray(result.output)) throw new Error('上游响应未完成');
  const text = result.output.filter(m => m.type === 'message' && m.role === 'assistant')
    .flatMap(m => m.content || []).filter(p => p.type === 'output_text').map(p => p.text).join('').trim();
  if (!text) throw new Error('缺少有效的最终回答');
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
