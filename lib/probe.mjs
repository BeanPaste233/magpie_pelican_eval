import { randomUUID } from 'node:crypto';
import { GatewayError, headerPin, normalizeUsage, upstreamFailure } from './gateway.mjs';

// Native Responses keeps audio_url intact through Magpie. Require a final
// response object: a 200, a delta or a broken stream is not a verdict.
async function terminal(response) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return response.json();
  const decoder = new TextDecoder();
  let buffer = '', size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 4000000) throw new Error('检测响应过长');
    buffer += decoder.decode(chunk, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n').trim();
      if (!data || data === '[DONE]') continue;
      const part = JSON.parse(data);
      if (part.type === 'error' || part.error) return part;
      if (['response.failed', 'response.incomplete', 'response.completed'].includes(part.type)) return part.response;
    }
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
