import { randomUUID } from 'node:crypto';

// Magpie provider ids that the first release may test. A ChatGPT sign-in can be
// a Codex subscription (provider 'codex') or 'Sign in with ChatGPT'
// (provider 'chatgpt-api'). Only subscription accounts (kind=account) are in
// scope. Pure API-key providers such as 'openai' are deliberately absent.
export const CHATGPT_PROVIDERS = Object.freeze(new Set(['codex', 'chatgpt-api']));

export class GatewayError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
  }
}

export function normalizeGatewayBase(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return 'http://127.0.0.1:3425';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text;
  let url;
  try { url = new URL(text); } catch { throw new Error('MAGPIE_ADDR 不是有效的网关地址'); }
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]' || url.hostname === '::') url.hostname = '127.0.0.1';
  return url.origin + (url.pathname && url.pathname !== '/' ? url.pathname.replace(/\/+$/, '') : '');
}

export function gatewayBaseFromEnv(env = process.env) {
  return normalizeGatewayBase(env.MAGPIE_ADDR);
}

export function isSupportedAccount(raw) {
  return !!raw && typeof raw === 'object' && CHATGPT_PROVIDERS.has(raw.provider) && raw.kind === 'account';
}

function strings(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string' && x) : [];
}

function reasoningLevels(model) {
  if (Array.isArray(model.reasoning_levels)) return [...new Set(strings(model.reasoning_levels))];
  if (Array.isArray(model.supported_reasoning_levels)) {
    const raw = model.supported_reasoning_levels.map((x) => (typeof x === 'string' ? x : x && x.effort));
    return [...new Set(strings(raw))];
  }
  return [];
}

export function normalizeModels(value) {
  const out = new Map();
  if (!Array.isArray(value)) return [];
  for (const item of value) {
    const model = typeof item === 'string' ? { id: item } : item;
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id) continue;
    const levels = reasoningLevels(model);
    const prior = out.get(model.id);
    if (prior) { prior.reasoningLevels = [...new Set([...prior.reasoningLevels, ...levels])]; continue; }
    out.set(model.id, {
      id: model.id,
      name: String(model.display_name || model.name || model.id),
      reasoningLevels: levels,
    });
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function normalizeAccount(raw) {
  const provider = String(raw.provider);
  const id = String(raw.id ?? '');
  const pin = typeof raw.pin === 'string' && raw.pin ? raw.pin : (provider + '/' + id);
  return {
    pin,
    provider,
    providerName: String(raw.providerName || provider),
    id,
    kind: 'account',
    label: String(raw.label || raw.user || id || pin),
    user: typeof raw.user === 'string' ? raw.user : '',
    plan: typeof raw.plan === 'string' ? raw.plan : '',
    on: Boolean(raw.on),
    models: normalizeModels(raw.models),
  };
}

function clip(text, max = 500) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

async function errorText(response) {
  try { return clip(await response.text(), 500); } catch { return ''; }
}

export async function fetchAccounts({ baseUrl, fetchImpl = globalThis.fetch, signal } = {}) {
  let res;
  try {
    res = await fetchImpl(baseUrl + '/v1/magpie/accounts?models=full', {
      headers: { accept: 'application/json' },
      signal,
      redirect: 'error',
    });
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
    throw new GatewayError('无法连接本机 Magpie 网关：' + clip(error?.message || error, 300), { status: 0 });
  }
  if (!res.ok) {
    const detail = await errorText(res);
    throw new GatewayError('Magpie 账号清单返回 HTTP ' + res.status + (detail ? '：' + detail : ''), { status: res.status });
  }
  let doc;
  try { doc = await res.json(); } catch { throw new GatewayError('Magpie 账号清单不是 JSON', { status: res.status }); }
  if (!doc || !Array.isArray(doc.data)) throw new GatewayError('Magpie 账号清单格式不正确', { status: res.status });
  return doc.data.filter(isSupportedAccount).map(normalizeAccount);
}

// Header values must be ASCII; the documented way to pin a non-ASCII account is
// percent-encoding, which Magpie decodes.
export function headerPin(pin) {
  const s = String(pin ?? '');
  return /^[\x20-\x7e]*$/.test(s) ? s : encodeURIComponent(s);
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : null);
  const usage = {
    input: num(raw.prompt_tokens ?? raw.input_tokens ?? raw.input),
    output: num(raw.completion_tokens ?? raw.output_tokens ?? raw.output),
    total: num(raw.total_tokens ?? raw.total),
  };
  if (usage.input === null && usage.output === null && usage.total === null) return null;
  return usage;
}

function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => (typeof part === 'string' ? part : part?.text || part?.content_text || '')).join('');
  return '';
}

export function buildPelicanBody({ modelId, effort, prompt }) {
  const body = {
    model: modelId,
    messages: [{ role: 'user', content: prompt }],
    stream: true,
    stream_options: { include_usage: true },
  };
  if (effort) body.reasoning_effort = effort;
  return body;
}

async function readSse(response, { onDelta, onProgress } = {}) {
  if (!response.body) throw new GatewayError('流式响应没有正文', { status: response.status });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];
  let content = '';
  let finishReason = null;
  let usage = null;
  let reasoningChars = 0;
  let events = 0;
  let stop = false;
  const dispatch = () => {
    if (!dataLines.length) return false;
    const data = dataLines.join('\n');
    dataLines = [];
    if (!data || data === '[DONE]') return data === '[DONE]';
    let event;
    try { event = JSON.parse(data); } catch { throw new GatewayError('Magpie 流式响应中有无效的 JSON 事件', { status: response.status }); }
    events++;
    if (event && event.error) {
      const message = event.error.message || event.error.code || JSON.stringify(event.error);
      throw new GatewayError('上游流式响应报错：' + clip(message, 500), { status: response.status });
    }
    if (event && event.usage) usage = normalizeUsage(event.usage);
    const choice = Array.isArray(event?.choices) ? event.choices[0] : null;
    if (choice) {
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = choice.delta || choice.message;
      if (delta) {
        const piece = contentText(delta.content);
        if (piece) { content += piece; if (onDelta) onDelta(content.length); }
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string') reasoningChars += reasoning.length;
      }
      if (onProgress) onProgress({ contentChars: content.length, reasoningChars, events });
    }
    return false;
  };
  const line = (text) => {
    if (text === '') return dispatch();
    if (text.startsWith(':')) return false;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
    return false;
  };
  try {
    while (!stop) {
      const read = await reader.read();
      if (read.value) buffer += decoder.decode(read.value, { stream: true });
      const eof = read.done;
      if (eof) buffer += decoder.decode();
      let match;
      while (!stop && (match = /\r?\n/.exec(buffer))) {
        const part = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line(part)) stop = true;
      }
      if (eof) {
        if (!stop && buffer) if (line(buffer)) stop = true;
        buffer = '';
        if (!stop && dataLines.length) if (dispatch()) stop = true;
        break;
      }
    }
  } catch (error) {
    try { await reader.cancel(); } catch {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return { content, finishReason, usage, reasoningChars, events };
}

export async function requestPelican({
  baseUrl, pin, modelId, effort = null, prompt, fetchImpl = globalThis.fetch,
  signal, sessionId, onDelta, onProgress, onDispatch, onResponse,
}) {
  const body = buildPelicanBody({ modelId, effort, prompt });
  const headers = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'X-Magpie-Account': headerPin(pin),
    'X-Magpie-Session': sessionId || ('pelican-eval/' + randomUUID()),
  };
  let res;
  try {
    if (onDispatch) onDispatch();
    res = await fetchImpl(baseUrl + '/v1/chat/completions', {
      method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error',
    });
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
    throw new GatewayError('无法连接 Magpie 网关：' + clip(error?.message || error, 300));
  }
  if (!res.ok) {
    const detail = await errorText(res);
    throw new GatewayError('Magpie 返回 HTTP ' + res.status + (detail ? '：' + detail : ''), { status: res.status });
  }
  const meta = {
    provider: res.headers.get('x-magpie-provider') || null,
    model: res.headers.get('x-magpie-model') || null,
    contentType: res.headers.get('content-type') || '',
  };
  if (onResponse) onResponse(meta);
  const contentType = meta.contentType.toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    let doc;
    try { doc = await res.json(); } catch { throw new GatewayError('Magpie 返回了无法解析的正文', { status: res.status }); }
    if (doc && doc.error) throw new GatewayError('上游响应报错：' + clip(doc.error.message || doc.error, 500), { status: res.status });
    const choice = doc?.choices?.[0];
    const content = contentText(choice?.message?.content);
    const reason = choice?.message?.reasoning_content;
    const reasoningChars = typeof reason === 'string' ? reason.length : 0;
    if (onProgress) onProgress({ contentChars: content.length, reasoningChars, events: 0 });
    return {
      ...meta, content, finishReason: choice?.finish_reason || null, usage: normalizeUsage(doc?.usage),
      reasoningChars, events: 0,
    };
  }
  const stream = await readSse(res, { onDelta, onProgress });
  return { ...meta, ...stream };
}
