import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import * as gateway from './gateway.mjs';
import * as prompt from './prompt.mjs';
import { setAccountOnOff } from './admin.mjs';
import {
  Store, defaultAccountRecord, normaliseState, pruneRuns, readAdminSecret, writeAdminSecret, MAX_CONCURRENCY,
  MIN_SCHEDULE_INTERVAL_MINUTES, MAX_SCHEDULE_INTERVAL_MINUTES, MAX_SCHEDULE_TARGETS, MAX_TIMING_SECONDS,
} from './store.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(THIS_DIR, '../ui');
const MAX_BODY = 1_000_000;
const MAX_RUN_COUNT = 10;
const MAX_ACCOUNTS_PER_BATCH = 32;
const MAX_CREATED_RUNS = 60;
const GATEWAY_TIMEOUT_MS = 20_000;
const SCHEDULE_SWEEP_MS = 15_000;
const DEFAULT_RECOVERY_PROBE_MS = 15 * 60 * 1000;

export class HttpError extends Error {
  constructor(status, message) { super(message); this.name = 'HttpError'; this.status = status; }
}

const STATIC = new Map([
  ['/',                ['index.html', 'text/html; charset=utf-8', true]],
  ['/index.html',      ['index.html', 'text/html; charset=utf-8', true]],
  ['/app.js',          ['app.js', 'text/javascript; charset=utf-8', false]],
  ['/style.css',       ['style.css', 'text/css; charset=utf-8', false]],
]);

const UI_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' wails:";

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function nowIso(now) { return new Date(now()).toISOString(); }

function withCors(req, headers) {
  if (!req.headers.origin) return headers;
  return {
    ...headers,
    'access-control-allow-origin': req.headers.origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-pelican-token',
    vary: 'Origin',
  };
}

function sendJson(req, res, status, body) {
  if (res.headersSent) return;
  const headers = withCors(req, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8' });
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function sendPlain(res, status, text) {
  if (res.headersSent) return;
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object');
    return value;
  } catch { throw new HttpError(400, '请求必须是 JSON 对象'); }
}

function cloneGate(gate) {
  return {
    ownedOff: Boolean(gate?.ownedOff),
    reopened: Boolean(gate?.reopened),
    applyError: typeof gate?.applyError === 'string' ? gate.applyError : null,
    lastAppliedAt: Number.isFinite(gate?.lastAppliedAt) ? gate.lastAppliedAt : null,
    lastAction: gate?.lastAction === 'off' || gate?.lastAction === 'on' ? gate.lastAction : null,
  };
}

function publicRun(run, progress = null) {
  return {
    id: run.id,
    accountPin: run.accountPin,
    accountLabel: run.accountLabel,
    provider: run.provider,
    model: run.model,
    modelName: run.modelName,
    effort: run.effort ?? null,
    promptId: run.promptId,
    promptSha: run.promptSha,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    durationMs: run.durationMs ?? null,
    error: run.error ?? null,
    finishReason: run.finishReason ?? null,
    usage: run.usage ?? null,
    contentChars: run.content?.length ?? 0,
    reasoningChars: run.reasoningChars ?? 0,
    hasPreview: Boolean(run.content && prompt.extractHtml(run.content)),
    contentTruncated: Boolean(run.contentTruncated),
    responseProvider: run.responseProvider ?? null,
    responseModel: run.responseModel ?? null,
    reviewedAt: run.reviewedAt ?? null,
    reviewScore: run.reviewScore ?? null,
    reviewState: run.reviewState ?? null,
    reviewSource: run.reviewSource ?? null,
    reviewReason: run.reviewReason ?? null,
    failureKind: run.failureKind ?? null,
    source: ['schedule', 'recovery'].includes(run.source) ? run.source : 'manual',
    progress,
  };
}

function shortText(value, max = 240) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function clearRateLimitMarker(rec) {
  rec.rateLimitAt = null;
  rec.rateLimitResetAt = null;
  rec.recoveryPending = false;
  rec.recoveryDueAt = null;
  rec.recoveryInFlightRunId = null;
  rec.recoveryLastError = null;
}

function rateLimitActive(rec, at) {
  if (!rec?.rateLimitAt) return false;
  // While an automatic recovery probe is armed or running, expiry of the
  // provider's reset hint is the trigger to test, not proof of recovery.
  const autoProbe = rec.recoveryPending === true || Boolean(rec.recoveryInFlightRunId);
  if (!autoProbe && rec.rateLimitResetAt && rec.rateLimitResetAt <= at) {
    clearRateLimitMarker(rec);
    return false;
  }
  return true;
}

// Inclusive boundaries, evaluated only after a completed answer. Failed or
// cancelled requests are not scored by time. Both results remain editable.
function scoreFromDuration(durationMs, settings) {
  const ms = Math.max(0, durationMs);
  const seconds = ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`;
  if (durationMs < settings.minSeconds * 1000) {
    return { score: 0, passed: false, note: `耗时 ${seconds}，低于最短合格时间 ${settings.minSeconds} 秒；自动评 0 分并标记降智。` };
  }
  if (durationMs > settings.maxSeconds * 1000) {
    return { score: 0, passed: false, note: `耗时 ${seconds}，超过最长合格时间 ${settings.maxSeconds} 秒；自动评 0 分并标记降智。` };
  }
  return { score: 60, passed: true, note: `耗时 ${seconds}，在合格范围 ${settings.minSeconds}–${settings.maxSeconds} 秒内；默认评 60 分。` };
}

// Transient, sanitized routing progress for one test (never a full trace).
function routeProgress(route) {
  if (!route || typeof route !== 'object') return null;
  const tries = Array.isArray(route.tries) ? route.tries : [];
  const last = tries.length ? tries[tries.length - 1] : null;
  return {
    asked: shortText(route.asked, 120),
    model: shortText(route.model || last?.model, 160),
    effort: shortText(route.effort || route.asked_effort, 32),
    served: shortText(route.served, 160),
    tries: Math.min(tries.length, 32),
    done: route.done === true,
    status: Number.isInteger(route.status) ? route.status : null,
    failure: shortText(last?.done ? last?.fail : '', 240) || shortText(route.error, 240),
    ttftMs: Number.isFinite(route.ttft_ms) && route.ttft_ms > 0 ? Math.round(route.ttft_ms) : null,
  };
}

function decoratedAccount(account, rec) {
  const gate = cloneGate(rec?.gate);
  const state = rec?.state === 'degraded' ? 'degraded' : 'schedulable';
  let needsApply = false;
  if (state === 'degraded') needsApply = Boolean(account.on && !gate.ownedOff && !gate.reopened);
  else needsApply = Boolean(gate.ownedOff && !account.on);
  return {
    ...account,
    score: rec?.score ?? null,
    state,
    stateReason: rec?.stateReason ?? null,
    note: rec?.note ?? '',
    scoredAt: rec?.scoredAt ?? null,
    scoreContext: rec?.scoreContext ?? null,
    rateLimited: Boolean(rec?.rateLimitAt),
    rateLimitAt: rec?.rateLimitAt ?? null,
    rateLimitResetAt: rec?.rateLimitResetAt ?? null,
    recoveryPending: Boolean(rec?.rateLimitAt && rec?.recoveryPending),
    recoveryDueAt: rec?.recoveryDueAt ?? null,
    recoveryInFlight: Boolean(rec?.rateLimitAt && rec?.recoveryInFlightRunId),
    recoveryAttempts: rec?.recoveryAttempts ?? 0,
    recoveryLastAttemptAt: rec?.recoveryLastAttemptAt ?? null,
    recoveryLastError: rec?.recoveryLastError ?? null,
    gate,
    needsApply,
  };
}

export async function createEvalService({
  dataDir,
  port = 3491,
  gatewayBase,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = () => Date.now(),
  runTimeoutMs = 600_000,
  scheduleSweepMs = SCHEDULE_SWEEP_MS,
  log = (...args) => console.error(...args),
} = {}) {
  if (!dataDir) throw new Error('createEvalService 需要 dataDir');
  const baseUrl = gateway.normalizeGatewayBase(gatewayBase ?? env.MAGPIE_ADDR);
  const store = new Store(dataDir);
  await store.init();
  const state = store.state;
  let adminKeyFile = await readAdminSecret(dataDir);
  const adminKeyEnv = typeof env.MAGPIE_PELICAN_ADMIN_KEY === 'string' ? env.MAGPIE_PELICAN_ADMIN_KEY.trim() : '';
  const adminKey = () => adminKeyEnv || adminKeyFile;
  const adminSource = () => adminKeyEnv ? 'env' : adminKeyFile ? 'file' : null;
  const token = randomBytes(24).toString('hex');
  const tokenBuffer = Buffer.from(token, 'utf8');
  const serverId = randomUUID().slice(0, 8);

  let serialTail = Promise.resolve();
  const serial = (fn) => {
    const task = serialTail.then(fn, fn);
    serialTail = task.catch(() => {});
    return task;
  };

  const controllers = new Map(); // runId -> AbortController
  const liveRuns = new Map(); // transient progress, never persisted with answer text
  const activeRuns = new Set();
  const activeWorkers = new Map();
  const maxAccounts = MAX_ACCOUNTS_PER_BATCH;
  let scheduleTimer = null;
  let closing = false;
  const maxCreated = MAX_CREATED_RUNS;

  // A previous process can have died in the middle of a test. Its results are
  // not known: fail those rows loudly instead of showing them as in progress.
  let repaired = false;
  for (const run of state.runs) {
    if (run.status === 'running') {
      run.status = 'failed';
      run.error = '插件宿主重启，上一轮测试已中断';
      run.finishedAt = now();
      repaired = true;
    }
  }
  if (repaired) await store.save();

  function accountMap(accounts) { return new Map(accounts.map((a) => [a.pin, a])); }

  async function getFreshAccounts() {
    return gateway.fetchAccounts({
      baseUrl, fetchImpl, signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
  }

  function getOrCreateRecord(account) {
    let rec = state.accounts[account.pin];
    if (!rec) { rec = defaultAccountRecord(account); state.accounts[account.pin] = rec; }
    return rec;
  }

  function syncObservedRecord(rec, account) {
    const g = rec.gate;
    let changed = false;
    if (g.ownedOff && account.on) {
      g.ownedOff = false;
      g.reopened = rec.state === 'degraded';
      changed = true;
    }
    if (g.reopened && !account.on) { g.reopened = false; changed = true; }
    if (rateLimitActive(rec, now())) changed = true;
    return changed;
  }

  async function syncObserved(accounts) {
    const map = accountMap(accounts);
    let changed = false;
    for (const rec of Object.values(state.accounts)) {
      const account = map.get(rec.pin);
      if (account) changed = syncObservedRecord(rec, account) || changed;
    }
    if (changed) await store.save();
  }

  function publicSchedule() {
    const schedule = state.schedule;
    return {
      enabled: schedule.enabled, intervalMinutes: schedule.intervalMinutes, targets: [...schedule.targets],
      modelId: schedule.modelId, effort: schedule.effort, count: schedule.count,
      nextRunAt: schedule.nextRunAt, lastRunAt: schedule.lastRunAt, lastError: schedule.lastError, lastCycleId: schedule.lastCycleId,
    };
  }

  function publicRecovery() {
    const recovery = state.recovery;
    const records = Object.values(state.accounts).filter((rec) => rec.rateLimitAt);
    return {
      enabled: recovery.enabled, modelId: recovery.modelId, effort: recovery.effort,
      lastRunAt: recovery.lastRunAt, lastError: recovery.lastError,
      pendingCount: records.filter((rec) => rec.recoveryPending).length,
      inFlightCount: records.filter((rec) => rec.recoveryInFlightRunId).length,
    };
  }

  function publicState(accounts) {
    const map = accountMap(accounts);
    const runs = [...state.runs].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return {
      ok: true,
      threshold: state.settings.threshold,
      concurrency: state.settings.concurrency,
      minSeconds: state.settings.minSeconds,
      maxSeconds: state.settings.maxSeconds,
      schedule: publicSchedule(),
      recovery: publicRecovery(),
      adminConfigured: Boolean(adminKey()),
      adminSource: adminSource(),
      accounts: accounts.map((a) => decoratedAccount(a, state.accounts[a.pin])),
      runs: runs.slice(0, 80).map((run) => publicRun(run, liveRuns.get(run.id) || null)),
      limits: { maxRunCount: MAX_RUN_COUNT, maxConcurrency: MAX_CONCURRENCY, timeoutMs: runTimeoutMs },
    };
  }

  function labelOf(account) { return account.label || account.user || account.id || account.pin; }

  function modelFor(account, modelId) { return account.models.find((m) => m.id === modelId) || null; }

  function markRateLimited(rec, error, at, currentRun = null) {
    if (!rec.rateLimitAt) rec.recoveryAttempts = 0;
    const retry = Number.isFinite(error?.retryAfterMs) ? Math.max(0, error.retryAfterMs) : null;
    const reset = Number.isFinite(error?.resetAt) ? Math.max(at, Math.round(error.resetAt)) : null;
    rec.rateLimitAt = at;
    rec.rateLimitResetAt = reset !== null ? reset : (retry !== null ? at + retry : null);
    if (currentRun?.source === 'recovery' && rec.recoveryInFlightRunId === currentRun.id) rec.recoveryInFlightRunId = null;
    const otherRecoveryActive = state.runs.some((r) => r.id !== currentRun?.id && r.accountPin === rec.pin
      && r.source === 'recovery' && (r.status === 'queued' || r.status === 'running'));
    if (!state.recovery.enabled || otherRecoveryActive || rec.recoveryInFlightRunId) {
      rec.recoveryPending = false;
      rec.recoveryDueAt = null;
    } else {
      rec.recoveryPending = true;
      const delay = reset !== null ? Math.max(0, reset - at) : (retry !== null ? retry : DEFAULT_RECOVERY_PROBE_MS);
      rec.recoveryDueAt = at + delay;
    }
    rec.recoveryLastError = null;
  }

  // Explicit saved settings win. The default "auto" choice reuses the latest
  // model/effort for that account, which is normally the run that hit the limit.
  function recoveryPlan(account, pin) {
    const settings = state.recovery;
    if (settings.modelId) {
      const model = modelFor(account, settings.modelId);
      if (!model) return { error: labelOf(account) + ' 不支持已保存的恢复复测模型 ' + settings.modelId };
      if (settings.effort && !model.reasoningLevels.includes(settings.effort)) {
        return { error: labelOf(account) + ' 不支持已保存的恢复复测思考等级 ' + settings.effort };
      }
      return { modelId: model.id, modelName: model.name || model.id, effort: settings.effort || null };
    }
    const latest = state.runs.filter((run) => run.accountPin === pin && run.model)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    if (latest) {
      const model = modelFor(account, latest.model);
      if (model) return {
        modelId: model.id, modelName: model.name || model.id,
        effort: latest.effort && model.reasoningLevels.includes(latest.effort) ? latest.effort : null,
      };
    }
    const model = account.models[0];
    if (!model) return { error: labelOf(account) + ' 没有可用模型' };
    return { modelId: model.id, modelName: model.name || model.id, effort: null };
  }

  async function applyForAccount(rec, account, { forceReopened = false } = {}) {
    const g = rec.gate;
    const key = adminKey();
    const fail = (message, action = 'failed') => { g.applyError = message; return { action }; };

    if (rec.state === 'degraded') {
      if (g.reopened && !forceReopened) return { action: 'skip', reason: 'reopened' };
      if (forceReopened) g.reopened = false;
      if (!account.on) { g.applyError = null; return { action: 'none' }; }
      if (!key) return fail('未配置本机管理 gateway key，无法关闭账号');
      try {
        await setAccountOnOff({ baseUrl, adminKey: key, account, on: false, fetchImpl });
      } catch (error) { return fail(error?.message || String(error)); }
      let fresh;
      try { fresh = await getFreshAccounts(); } catch (error) {
        return fail('已调用管理 API，但无法确认账号状态：' + (error?.message || String(error)), 'unknown');
      }
      const current = fresh.find((a) => a.pin === account.pin);
      if (!current || current.on) return fail('管理 API 返回成功，但账号仍显示为开启');
      g.ownedOff = true;
      g.reopened = false;
      g.applyError = null;
      g.lastAction = 'off';
      g.lastAppliedAt = now();
      return { action: 'off' };
    }

    // schedulable
    g.reopened = false;
    if (g.ownedOff) {
      if (account.on) {
        g.ownedOff = false; g.applyError = null; return { action: 'none' };
      }
      if (!key) return fail('未配置本机管理 gateway key，无法恢复账号');
      try {
        await setAccountOnOff({ baseUrl, adminKey: key, account, on: true, fetchImpl });
      } catch (error) { return fail(error?.message || String(error)); }
      let fresh;
      try { fresh = await getFreshAccounts(); } catch (error) {
        return fail('已调用管理 API，但无法确认账号状态：' + (error?.message || String(error)), 'unknown');
      }
      const current = fresh.find((a) => a.pin === account.pin);
      if (!current || !current.on) return fail('管理 API 返回成功，但账号仍显示为关闭');
      g.ownedOff = false;
      g.applyError = null;
      g.lastAction = 'on';
      g.lastAppliedAt = now();
      return { action: 'on' };
    }
    g.applyError = null;
    return { action: 'none' };
  }

  // --- run queue ---------------------------------------------------------

  async function watchLiveRoute(run, progress, isActive) {
    // Magpie exposes session-specific routing state before the first token.
    // Older versions answer 404: the actual model request still proceeds.
    let failures = 0;
    while (isActive()) {
      try {
        const response = await fetchImpl(baseUrl + '/v1/magpie/route?session=' + encodeURIComponent(run.sessionId), {
          headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500),
        });
        if (response.status === 404 || response.status === 405) {
          try { await response.body?.cancel?.(); } catch {}
          if (isActive()) progress.routeStatus = 'unsupported';
          return;
        }
        if (!response.ok) { try { await response.body?.cancel?.(); } catch {} throw new Error('HTTP ' + response.status); }
        const doc = await response.json();
        if (!isActive()) return;
        const route = routeProgress(doc?.route);
        if (route) {
          const firstRoute = !progress.route;
          progress.route = route;
          progress.routeStatus = 'available';
          failures = 0;
          if (firstRoute) log('[pelican-eval]', 'route observed', run.id, route.model || run.model, route.effort || 'default');
        }
      } catch (error) {
        if (!isActive()) return;
        failures++;
        if (failures >= 3) progress.routeStatus = 'unavailable';
      }
      if (!isActive()) return;
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  }

  function kickWorkers() {
    if (closing) return;
    const limit = state.settings.concurrency || 1;
    while (activeRuns.size < limit) {
      const run = state.runs.find((r) => r.status === 'queued');
      if (!run) break;
      activeRuns.add(run.id);
      const task = runWorker(run).catch((error) => log('[pelican-eval] worker error:', error?.message || error)).finally(() => {
        activeRuns.delete(run.id);
        activeWorkers.delete(run.id);
        kickWorkers();
      });
      activeWorkers.set(run.id, task);
    }
  }

  async function runWorker(run) {
    // A queued periodic run can wait behind other work. Check the account
    // marker again immediately before it would call the gateway.
    if (run.source === 'schedule' && rateLimitActive(state.accounts[run.accountPin], now())) {
      run.status = 'cancelled';
      run.failureKind = 'rate_limit';
      run.error = '账号当前标记为限额，周期任务已跳过';
      run.finishedAt = now();
      log('[pelican-eval]', 'scheduled run skipped: account is rate-limited', run.id, run.accountPin);
      await store.save();
      return;
    }
    if (run.source === 'recovery') {
      const rec = state.accounts[run.accountPin];
      if (!rec?.rateLimitAt || rec.recoveryInFlightRunId !== run.id) {
        run.status = 'cancelled';
        run.failureKind = null;
        run.error = '账号已恢复或复测已被替换，跳过重复自动复测';
        run.finishedAt = now();
        if (rec?.recoveryInFlightRunId === run.id) rec.recoveryInFlightRunId = null;
        log('[pelican-eval]', 'recovery run skipped: account already recovered', run.id, run.accountPin);
        await store.save();
        return;
      }
    }
    run.status = 'running';
    run.startedAt = now();
    const controller = new AbortController();
    controllers.set(run.id, controller); // before the save await: cancel can arrive at any time
    const progress = {
      dispatchedAt: null, headersAt: null, contentChars: 0, reasoningChars: 0, events: 0, lastEventAt: null,
      route: null, routeStatus: 'pending',
    };
    liveRuns.set(run.id, progress);
    const watching = { active: true };
    void watchLiveRoute(run, progress, () => watching.active);
    await store.save();
    // Do not record the prompt, response or credentials in container logs.
    log('[pelican-eval]', 'run started', run.id, run.provider, run.model, run.effort || 'default');
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, runTimeoutMs);
    try {
      const response = await gateway.requestPelican({
        baseUrl, pin: run.accountPin, modelId: run.model, effort: run.effort,
        prompt: prompt.PELICAN_PROMPT, fetchImpl, signal: controller.signal,
        sessionId: run.sessionId,
        onDelta: (chars) => { progress.contentChars = chars; },
        onProgress: (p) => {
          progress.contentChars = p.contentChars;
          progress.reasoningChars = p.reasoningChars;
          progress.events = p.events;
          progress.lastEventAt = now();
        },
        onDispatch: () => {
          progress.dispatchedAt = now();
          log('[pelican-eval]', 'request dispatched', run.id);
        },
        onResponse: (meta) => {
          progress.headersAt = now();
          progress.responseProvider = meta.provider;
          progress.responseModel = meta.model;
          log('[pelican-eval]', 'response headers', run.id, (progress.headersAt - run.startedAt) + 'ms', meta.provider || '?', meta.model || '?');
        },
      });
      const clipped = prompt.clipContent(response.content || '');
      run.content = clipped.text;
      run.contentTruncated = clipped.truncated;
      run.finishReason = response.finishReason || null;
      run.usage = response.usage || null;
      run.reasoningChars = response.reasoningChars || 0;
      run.responseProvider = response.provider || null;
      run.responseModel = response.model || null;
      run.error = null;
      run.failureKind = null;
      run.finishedAt = now();
      run.durationMs = run.finishedAt - (run.startedAt || run.finishedAt);
      const accountRecord = state.accounts[run.accountPin];
      if (accountRecord && (accountRecord.rateLimitAt || accountRecord.recoveryPending || accountRecord.recoveryInFlightRunId || accountRecord.recoveryLastError)) {
        clearRateLimitMarker(accountRecord);
      }
      // Apply the automatic score before this worker releases its concurrency slot.
      await serial(() => applyTimingScore(run));
    } catch (error) {
      run.finishedAt = now();
      run.durationMs = run.finishedAt - (run.startedAt || run.finishedAt);
      if (controller.signal.aborted) {
        if (timedOut) { run.status = 'failed'; run.error = '测试超时（' + Math.round(runTimeoutMs / 60000) + ' 分钟）'; }
        else { run.status = 'cancelled'; run.error = '已取消'; }
        if (run.source === 'recovery') {
          const rec = state.accounts[run.accountPin];
          if (rec?.recoveryInFlightRunId === run.id) {
            rec.recoveryInFlightRunId = null;
            if (closing && rec.rateLimitAt) {
              rec.recoveryPending = true;
              rec.recoveryDueAt = now();
              rec.recoveryLastError = '插件正在重启，恢复后重新自动复测';
            } else {
              rec.recoveryPending = false;
              rec.recoveryDueAt = null;
              rec.recoveryLastError = '自动复测未完成：' + (timedOut ? '测试超时' : '已取消');
            }
          }
        }
      } else {
        run.status = 'failed';
        run.failureKind = error?.rateLimited === true ? 'rate_limit' : null;
        run.error = run.failureKind === 'rate_limit'
          ? '账号触发限额，本次未完成测试'
          : String(error?.message || error).slice(0, 500);
        if (run.failureKind === 'rate_limit') {
          const rec = getOrCreateRecord({ pin: run.accountPin });
          markRateLimited(rec, error, now(), run);
        } else if (run.source === 'recovery') {
          const rec = state.accounts[run.accountPin];
          if (rec?.recoveryInFlightRunId === run.id) {
            rec.recoveryInFlightRunId = null;
            rec.recoveryPending = false;
            rec.recoveryDueAt = null;
            rec.recoveryLastError = '自动复测未完成：' + run.error.slice(0, 220);
          }
        }
      }
    } finally {
      clearTimeout(timer);
      watching.active = false;
      controllers.delete(run.id);
      liveRuns.delete(run.id);
      pruneRuns(state);
      log('[pelican-eval]', 'run ' + run.status, run.id, (run.durationMs ?? 0) + 'ms', (run.content?.length ?? 0) + ' chars' + (run.error ? ' — ' + run.error : ''));
      await store.save();
    }
  }

  // --- automatic recovery tests ------------------------------------------

  async function runRecoveryCycle() {
    const settings = state.recovery;
    const at = now();
    if (!settings.enabled) return { ok: true, skipped: true, reason: 'disabled', created: 0 };
    if (closing) return { ok: false, skipped: true, reason: 'closing', created: 0 };
    let changed = false;
    // A host crash can leave an in-flight pointer to a repaired failed run.
    // Re-arm it once instead of silently stranding the account's recovery.
    for (const rec of Object.values(state.accounts)) {
      if (!rec.rateLimitAt || !rec.recoveryInFlightRunId) continue;
      const linked = state.runs.find((run) => run.id === rec.recoveryInFlightRunId);
      if (!linked || (linked.status !== 'queued' && linked.status !== 'running')) {
        rec.recoveryInFlightRunId = null;
        rec.recoveryPending = true;
        rec.recoveryDueAt = at;
        rec.recoveryLastError = '上次自动复测中断，重新安排检查';
        changed = true;
      }
    }
    const due = Object.entries(state.accounts).filter(([, rec]) => rec.rateLimitAt && rec.recoveryPending
      && Number.isFinite(rec.recoveryDueAt) && rec.recoveryDueAt <= at && !rec.recoveryInFlightRunId);
    if (!due.length) {
      if (changed) await store.save();
      return { ok: true, skipped: true, reason: 'not-due', created: 0 };
    }
    let accounts;
    try {
      accounts = await getFreshAccounts();
    } catch (error) {
      settings.lastError = '读取账号清单失败，等待下次恢复检查：' + String(error?.message || error).slice(0, 220);
      await store.save();
      return { ok: false, created: 0, error: settings.lastError };
    }
    if (closing) return { ok: false, skipped: true, reason: 'closing', created: 0 };
    const map = accountMap(accounts);
    const runIds = [];
    const skipped = [];
    settings.lastRunAt = at;
    for (const [pin, rec] of due) {
      const account = map.get(pin);
      if (!account) {
        rec.recoveryPending = false;
        rec.recoveryDueAt = null;
        rec.recoveryLastError = '账号已不在当前账号清单中，无法自动复测';
        skipped.push(rec.recoveryLastError);
        changed = true;
        continue;
      }
      const active = state.runs.find((run) => run.accountPin === pin && run.source === 'recovery'
        && (run.status === 'queued' || run.status === 'running'));
      if (active) {
        rec.recoveryInFlightRunId = active.id;
        rec.recoveryPending = false;
        rec.recoveryDueAt = null;
        changed = true;
        continue;
      }
      const plan = recoveryPlan(account, pin);
      if (plan.error) {
        rec.recoveryPending = false;
        rec.recoveryDueAt = null;
        rec.recoveryLastError = '无法自动复测：' + plan.error;
        skipped.push(labelOf(account) + '：' + plan.error);
        changed = true;
        continue;
      }
      const [runId] = appendRuns({ pins: [pin], count: 1, modelId: plan.modelId, modelName: plan.modelName, effort: plan.effort, map, source: 'recovery' });
      const recoveryRun = state.runs.find((run) => run.id === runId);
      recoveryRun.recoveryForLimitAt = rec.rateLimitAt;
      recoveryRun.recoveryAttempt = (rec.recoveryAttempts || 0) + 1;
      rec.recoveryAttempts = recoveryRun.recoveryAttempt;
      rec.recoveryLastAttemptAt = at;
      rec.recoveryPending = false;
      rec.recoveryDueAt = null;
      rec.recoveryInFlightRunId = runId;
      rec.recoveryLastError = null;
      runIds.push(runId);
      changed = true;
      log('[pelican-eval]', 'recovery test queued', runId, pin, plan.modelId, plan.effort || 'default');
    }
    settings.lastError = skipped.length ? skipped.join('；').slice(0, 500) : null;
    if (changed) await store.save();
    if (runIds.length) kickWorkers();
    return { ok: skipped.length === 0 || runIds.length > 0, created: runIds.length, runIds, skipped: skipped.length, error: settings.lastError };
  }

  // --- periodic tests ---------------------------------------------------


  async function runScheduleCycle() {
    const schedule = state.schedule;
    const at = now();
    if (!schedule.enabled || !Number.isFinite(schedule.nextRunAt) || schedule.nextRunAt > at) {
      return { ok: true, skipped: true, reason: 'not-due', created: 0 };
    }
    // Advance the deadline before touching the gateway. A failure still waits
    // for the next interval instead of retrying or backfilling every sweep.
    schedule.nextRunAt = at + schedule.intervalMinutes * 60 * 1000;
    const previousStillActive = state.runs.some((run) => run.source === 'schedule' && run.scheduleCycleId === schedule.lastCycleId
      && (run.status === 'queued' || run.status === 'running'));
    if (previousStillActive) {
      schedule.lastError = '上一周期仍有排队或运行中的任务，本周期跳过';
      await store.save();
      log('[pelican-eval]', 'scheduled cycle skipped: previous cycle still active');
      return { ok: true, skipped: true, reason: 'busy', created: 0 };
    }
    try {
      const accounts = await getFreshAccounts();
      if (closing) return { ok: false, skipped: true, reason: 'closing', created: 0 };
      const map = accountMap(accounts);
      const pins = [];
      const skipped = [];
      let modelName = null;
      for (const pin of schedule.targets) {
        const account = map.get(pin);
        if (!account) { skipped.push(pin + ' 已不在账号清单中'); continue; }
        if (rateLimitActive(state.accounts[pin], at)) { skipped.push(labelOf(account) + ' 当前标记为限额'); continue; }
        const model = modelFor(account, schedule.modelId);
        if (!model) { skipped.push(labelOf(account) + ' 不支持模型 ' + schedule.modelId); continue; }
        if (schedule.effort && !model.reasoningLevels.includes(schedule.effort)) { skipped.push(labelOf(account) + ' 不支持思考等级 ' + schedule.effort); continue; }
        pins.push(pin);
        if (!modelName) modelName = model.name;
      }
      if (!pins.length) throw new Error(skipped.join('；') || '周期测试没有可执行的账号');
      if (pins.length * schedule.count > maxCreated) throw new Error('周期测试的账号与次数超过单批上限 ' + maxCreated);
      const cycleId = schedule.lastCycleId + 1;
      const created = appendRuns({ pins, count: schedule.count, modelId: schedule.modelId, modelName, effort: schedule.effort, map, source: 'schedule', cycleId });
      schedule.lastCycleId = cycleId;
      schedule.lastRunAt = at;
      schedule.lastError = skipped.length ? skipped.join('；').slice(0, 500) : null;
      await store.save();
      log('[pelican-eval]', 'scheduled cycle queued', cycleId, created.length, 'run(s)', skipped.length ? '(' + skipped.length + ' target(s) skipped)' : '');
      kickWorkers();
      return { ok: true, created: created.length, cycleId, skipped: skipped.length };
    } catch (error) {
      schedule.lastError = String(error?.message || error).slice(0, 500);
      await store.save();
      log('[pelican-eval]', 'scheduled cycle skipped:', schedule.lastError);
      return { ok: false, created: 0, error: schedule.lastError };
    }
  }

  async function tickSchedule() {
    if (closing) return { ok: false, skipped: true, reason: 'closing', created: 0 };
    return serial(async () => {
      if (closing) return { ok: false, skipped: true, reason: 'closing', created: 0 };
      const recovery = await runRecoveryCycle();
      const schedule = await runScheduleCycle();
      return { ...schedule, recovery };
    });
  }

  async function updateSchedule(body) {
    const enabled = body.enabled === true;
    const schedule = state.schedule;
    if (!enabled) {
      schedule.enabled = false;
      schedule.nextRunAt = null;
      schedule.lastError = null;
      let cancelled = 0;
      for (const run of state.runs) {
        if (run.source !== 'schedule') continue;
        if (run.status === 'queued') { run.status = 'cancelled'; run.error = '周期测试已停止'; run.finishedAt = now(); cancelled++; }
        else if (run.status === 'running' && controllers.get(run.id)) { controllers.get(run.id).abort(); cancelled++; }
      }
      await store.save();
      log('[pelican-eval]', 'schedule disabled', cancelled ? '(' + cancelled + ' active run(s) cancelled)' : '');
      kickWorkers();
      return { ok: true, cancelled, schedule: publicSchedule() };
    }
    const intervalMinutes = body.intervalMinutes;
    const targets = Array.isArray(body.targets) ? [...new Set(body.targets.filter((pin) => typeof pin === 'string' && pin))] : [];
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    const count = body.count;
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_SCHEDULE_INTERVAL_MINUTES || intervalMinutes > MAX_SCHEDULE_INTERVAL_MINUTES) {
      throw new HttpError(400, '测试周期必须是 ' + MIN_SCHEDULE_INTERVAL_MINUTES + '–' + MAX_SCHEDULE_INTERVAL_MINUTES + ' 分钟的整数');
    }
    if (!targets.length) throw new HttpError(400, '请先在下方勾选参与周期测试的账号');
    if (targets.length > MAX_SCHEDULE_TARGETS) throw new HttpError(400, '周期测试账号不能超过 ' + MAX_SCHEDULE_TARGETS + ' 个');
    if (!modelId) throw new HttpError(400, '请先选择模型');
    if (!Number.isInteger(count) || count < 1 || count > MAX_RUN_COUNT) throw new HttpError(400, '次数必须是 1–' + MAX_RUN_COUNT + ' 的整数');
    if (targets.length * count > maxCreated) throw new HttpError(400, '一个周期的测试总数不能超过 ' + maxCreated);
    const accounts = await getFreshAccounts();
    const map = accountMap(accounts);
    for (const pin of targets) {
      const account = map.get(pin);
      if (!account) throw new HttpError(400, '账号不在当前 ChatGPT 账号清单中：' + pin);
      const model = modelFor(account, modelId);
      if (!model) throw new HttpError(400, labelOf(account) + ' 不支持模型 ' + modelId);
      if (effort && !model.reasoningLevels.includes(effort)) throw new HttpError(400, labelOf(account) + ' 不支持思考等级 ' + effort);
    }
    const at = now();
    const wasEnabled = schedule.enabled;
    const intervalChanged = schedule.intervalMinutes !== intervalMinutes;
    schedule.enabled = true;
    schedule.intervalMinutes = intervalMinutes;
    schedule.targets = targets;
    schedule.modelId = modelId;
    schedule.effort = effort;
    schedule.count = count;
    schedule.lastError = null;
    if (!wasEnabled || intervalChanged || !Number.isFinite(schedule.nextRunAt)) {
      schedule.nextRunAt = at + intervalMinutes * 60 * 1000;
    }
    await store.save();
    log('[pelican-eval]', 'schedule saved', intervalMinutes + 'min', targets.length + ' account(s)', count + ' run(s) each');
    return { ok: true, schedule: publicSchedule() };
  }

  async function updateRecovery(body) {
    const enabled = body.enabled === true;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    let effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    if (modelId.length > 256 || (effort && effort.length > 128)) throw new HttpError(400, '恢复复测配置过长');
    if (modelId && enabled) {
      const accounts = await getFreshAccounts();
      const candidates = accounts.filter((account) => modelFor(account, modelId));
      if (!candidates.length) throw new HttpError(400, '当前账号不支持所选恢复复测模型');
      if (effort && !candidates.some((account) => modelFor(account, modelId).reasoningLevels.includes(effort))) {
        throw new HttpError(400, '所选恢复复测模型不支持思考等级 ' + effort);
      }
    } else {
      effort = null;
    }
    const at = now();
    const settings = state.recovery;
    settings.enabled = enabled;
    settings.modelId = modelId;
    settings.effort = effort;
    let changed = 0;
    for (const rec of Object.values(state.accounts)) {
      if (!rec.rateLimitAt) continue;
      if (enabled) {
        if (rec.recoveryInFlightRunId) continue;
        if (!rec.recoveryPending) {
          rec.recoveryPending = true;
          rec.recoveryDueAt = Math.max(at, rec.rateLimitResetAt ?? at);
          rec.recoveryLastError = null;
          changed++;
        }
      } else if (rec.recoveryPending) {
        rec.recoveryPending = false;
        rec.recoveryDueAt = null;
        changed++;
      }
    }
    settings.lastError = null;
    await store.save();
    log('[pelican-eval]', 'recovery test settings saved', enabled ? 'enabled' : 'disabled', modelId || 'auto', effort || 'default');
    return { ok: true, recovery: publicRecovery(), changed };
  }

  // --- request action helpers --------------------------------------------

  function appendRuns({ pins, count, modelId, modelName, effort, map, source = 'manual', cycleId = null }) {
    const created = [];
    const stamp = now();
    for (const pin of pins) {
      const account = map.get(pin);
      for (let i = 0; i < count; i++) {
        const run = {
          id: 'run_' + randomUUID().replaceAll('-', '').slice(0, 20),
          accountPin: pin, accountLabel: labelOf(account), provider: account.provider,
          model: modelId, modelName: modelName || modelId, effort, source, scheduleCycleId: cycleId,
          promptId: prompt.PROMPT_ID, promptSha: prompt.PROMPT_SHA256,
          sessionId: 'pelican-eval/' + randomUUID(), status: 'queued', createdAt: stamp + created.length,
          startedAt: null, finishedAt: null, durationMs: null, error: null, finishReason: null, usage: null,
          content: null, contentChars: 0, reasoningChars: 0, contentTruncated: false,
          responseProvider: null, responseModel: null, reviewedAt: null, reviewScore: null, reviewState: null, reviewOverride: null,
          reviewSource: null, reviewReason: null, failureKind: null,
        };
        state.runs.push(run);
        created.push(run.id);
      }
    }
    return created;
  }

  async function createRuns(body) {
    const pins = Array.isArray(body.accounts) ? [...new Set(body.accounts.filter((x) => typeof x === 'string'))] : [];
    const count = body.count === undefined ? 1 : body.count;
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    if (!pins.length) throw new HttpError(400, '请至少选择一个账号');
    if (pins.length > maxAccounts) throw new HttpError(400, '一次选择的账号太多');
    if (!Number.isInteger(count) || count < 1 || count > MAX_RUN_COUNT) throw new HttpError(400, '次数必须是 1–' + MAX_RUN_COUNT + ' 的整数');
    if (pins.length * count > maxCreated) throw new HttpError(400, '这一批创建的测试太多，请减少账号或次数');
    if (!modelId) throw new HttpError(400, '请选择模型');
    const accounts = await getFreshAccounts();
    const map = accountMap(accounts);
    let modelName = null;
    for (const pin of pins) {
      const account = map.get(pin);
      if (!account) throw new HttpError(400, '账号不在当前 ChatGPT 账号清单中：' + pin);
      const model = modelFor(account, modelId);
      if (!model) throw new HttpError(400, labelOf(account) + ' 不支持模型 ' + modelId);
      if (effort && !model.reasoningLevels.includes(effort)) throw new HttpError(400, labelOf(account) + ' 的模型不支持思考等级 ' + effort);
      if (!modelName) modelName = model.name;
    }
    const ids = appendRuns({ pins, count, modelId, modelName, effort, map });
    await store.save();
    log('[pelican-eval]', 'queued', ids.length, 'run(s)');
    kickWorkers();
    return { ok: true, runIds: ids };
  }

  async function cancelRun(id) {
    const run = state.runs.find((r) => r.id === id);
    if (!run) throw new HttpError(404, '测试不存在');
    if (run.status === 'queued') {
      run.status = 'cancelled'; run.error = '已取消'; run.finishedAt = now();
      if (run.source === 'recovery') {
        const rec = state.accounts[run.accountPin];
        if (rec?.recoveryInFlightRunId === run.id) {
          rec.recoveryInFlightRunId = null;
          rec.recoveryPending = false;
          rec.recoveryDueAt = null;
          rec.recoveryLastError = '自动复测已取消，可手动复测';
        }
      }
      await store.save();
    } else if (run.status === 'running') {
      const controller = controllers.get(id);
      if (controller) controller.abort();
    }
    return { ok: true };
  }

  async function applyTimingScore(run) {
    if (run.status !== 'running' || run.durationMs === null || run.durationMs === undefined || run.reviewSource) return null;
    const rating = scoreFromDuration(run.durationMs, state.settings);
    const rec = getOrCreateRecord({ pin: run.accountPin });
    rec.score = rating.score;
    rec.state = rating.passed ? (rating.score >= state.settings.threshold ? 'schedulable' : 'degraded') : 'degraded';
    // A failed time gate must stay degraded regardless of score threshold changes.
    rec.stateReason = rating.passed ? 'score' : 'timing';
    rec.scoredAt = nowIso(now);
    rec.note = rating.note;
    rec.scoreContext = {
      runId: run.id, model: run.model, modelName: run.modelName, effort: run.effort,
      promptId: run.promptId, promptSha: run.promptSha, source: 'timing',
    };
    run.reviewedAt = rec.scoredAt;
    run.reviewScore = rating.score;
    run.reviewState = rec.state;
    run.reviewOverride = null;
    run.reviewSource = 'timing';
    run.reviewReason = rating.note;
    await store.save();
    let account = null;
    try {
      const accounts = await getFreshAccounts();
      account = accounts.find((a) => a.pin === run.accountPin) || null;
    } catch (error) {
      rec.gate.applyError = '耗时已自动判分，但无法读取账号状态：' + String(error?.message || error).slice(0, 260);
      run.status = 'done';
      await store.save();
      log('[pelican-eval]', 'timing score saved; account lookup failed', run.id);
      return { score: rating.score, state: rec.state, apply: { action: 'failed', reason: rec.gate.applyError } };
    }
    if (!account) {
      rec.gate.applyError = '耗时已自动判分，但账号已不在当前账号清单中';
      run.status = 'done';
      await store.save();
      log('[pelican-eval]', 'timing score saved; account missing', run.id);
      return { score: rating.score, state: rec.state, apply: { action: 'failed', reason: rec.gate.applyError } };
    }
    syncObservedRecord(rec, account);
    const result = await applyForAccount(rec, account, { forceReopened: !rating.passed });
    run.status = 'done';
    run.error = null;
    run.failureKind = null;
    await store.save();
    log('[pelican-eval]', rating.passed ? 'timing pass' : 'timing fail', run.id, 'score=' + rating.score, 'state=' + rec.state, 'apply=' + result.action);
    return { score: rating.score, state: rec.state, apply: result };
  }

  async function scoreRun(body) {
    const runId = typeof body.runId === 'string' ? body.runId : '';
    const run = state.runs.find((r) => r.id === runId);
    if (!run) throw new HttpError(404, '测试不存在');
    if (run.status !== 'done') throw new HttpError(409, '只有已完成的鹈鹕输出可以评分');
    const score = body.score;
    if (!Number.isInteger(score) || score < 0 || score > 100) throw new HttpError(400, '评分必须是 0–100 的整数');
    const override = body.state === undefined || body.state === null || body.state === '' ? null : body.state;
    if (override !== null && !['schedulable', 'degraded'].includes(override)) throw new HttpError(400, 'state 只能是 schedulable 或 degraded');
    const note = typeof body.note === 'string' ? body.note.slice(0, 1000) : '';
    const accounts = await getFreshAccounts();
    const account = accounts.find((a) => a.pin === run.accountPin);
    if (!account) throw new HttpError(409, '该账号已经不在受支持的 ChatGPT 账号清单中');
    const rec = getOrCreateRecord(account);
    syncObservedRecord(rec, account);
    rec.score = score;
    rec.state = override || (score >= state.settings.threshold ? 'schedulable' : 'degraded');
    rec.stateReason = override ? 'override' : 'score';
    rec.scoredAt = nowIso(now);
    rec.note = note;
    rec.scoreContext = {
      runId: run.id, model: run.model, modelName: run.modelName, effort: run.effort,
      promptId: run.promptId, promptSha: run.promptSha,
    };
    run.reviewedAt = rec.scoredAt;
    run.reviewScore = score;
    run.reviewState = rec.state;
    run.reviewOverride = override;
    run.reviewSource = 'manual';
    run.reviewReason = note;
    await store.save();
    const result = await applyForAccount(rec, account);
    pruneRuns(state);
    await store.save();
    return { ok: true, apply: result };
  }

  async function setAdminKey(body) {
    if (body.clear === true) {
      await writeAdminSecret(dataDir, '');
      adminKeyFile = '';
      await store.save();
      return { ok: true, adminConfigured: Boolean(adminKey()), adminSource: adminSource() };
    }
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!key) throw new HttpError(400, '管理 gateway key 不能为空');
    if (key.length > 4096 || /[\r\n]/.test(key)) throw new HttpError(400, '管理 gateway key 格式不正确');
    await writeAdminSecret(dataDir, key);
    adminKeyFile = key;
    await store.save();
    return { ok: true, adminConfigured: Boolean(adminKey()), adminSource: adminSource() };
  }

  async function reapplyAccount(body) {
    const pin = typeof body.accountPin === 'string' ? body.accountPin : '';
    const rec = state.accounts[pin];
    if (!rec) throw new HttpError(404, '该账号没有保存的状态');
    const accounts = await getFreshAccounts();
    const account = accounts.find((a) => a.pin === pin);
    if (!account) throw new HttpError(404, '账号不在当前 ChatGPT 账号清单中');
    syncObservedRecord(rec, account);
    const result = await applyForAccount(rec, account, { forceReopened: true });
    await store.save();
    return { ok: true, apply: result };
  }

  async function restoreOwned() {
    const accounts = await getFreshAccounts();
    let map = accountMap(accounts);
    let restored = 0, failed = 0;
    for (const rec of Object.values(state.accounts)) {
      const g = rec.gate;
      if (!g.ownedOff) continue;
      let account = map.get(rec.pin);
      if (!account) { g.applyError = '账号不在当前 ChatGPT 账号清单中'; failed++; continue; }
      if (!account.on) {
        const key = adminKey();
        if (!key) { g.applyError = '未配置本机管理 gateway key，无法恢复账号'; failed++; continue; }
        try { await setAccountOnOff({ baseUrl, adminKey: key, account, on: true, fetchImpl }); }
        catch (error) { g.applyError = error?.message || String(error); failed++; continue; }
        try {
          const fresh = await getFreshAccounts();
          map = accountMap(fresh);
          account = map.get(rec.pin);
          if (!account || !account.on) { g.applyError = '管理 API 返回成功，但账号仍显示为关闭'; failed++; continue; }
        } catch (error) { g.applyError = '已调用管理 API，但无法确认账号状态：' + (error?.message || String(error)); failed++; continue; }
      }
      g.ownedOff = false;
      g.reopened = false;
      g.applyError = null;
      g.lastAction = 'on';
      g.lastAppliedAt = now();
      rec.state = 'schedulable';
      rec.stateReason = 'restore';
      restored++;
    }
    pruneRuns(state);
    await store.save();
    return { ok: true, restored, failed };
  }

  async function updateSettings(body) {
    const hasThreshold = body.threshold !== undefined;
    const hasConcurrency = body.concurrency !== undefined;
    const hasMin = body.minSeconds !== undefined;
    const hasMax = body.maxSeconds !== undefined;
    if (!hasThreshold && !hasConcurrency && !hasMin && !hasMax) throw new HttpError(400, '没有可保存的设置');
    const threshold = hasThreshold ? body.threshold : state.settings.threshold;
    const concurrency = hasConcurrency ? body.concurrency : state.settings.concurrency;
    const minSeconds = hasMin ? body.minSeconds : state.settings.minSeconds;
    const maxSeconds = hasMax ? body.maxSeconds : state.settings.maxSeconds;
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new HttpError(400, '阈值必须是 0–100 的整数');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) throw new HttpError(400, '并发数必须是 1–' + MAX_CONCURRENCY + ' 的整数');
    if (!Number.isInteger(minSeconds) || minSeconds < 0 || minSeconds > MAX_TIMING_SECONDS) throw new HttpError(400, '最短合格耗时必须是 0–' + MAX_TIMING_SECONDS + ' 秒的整数');
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > MAX_TIMING_SECONDS) throw new HttpError(400, '最长合格耗时必须是 1–' + MAX_TIMING_SECONDS + ' 秒的整数');
    if (minSeconds > maxSeconds) throw new HttpError(400, '最长合格耗时不能小于最短合格耗时');
    const thresholdChanged = hasThreshold && threshold !== state.settings.threshold;
    let accounts = null;
    let map = null;
    if (thresholdChanged) {
      accounts = await getFreshAccounts();
      await syncObserved(accounts);
      map = accountMap(accounts);
    }
    const previous = { ...state.settings };
    state.settings.threshold = threshold;
    state.settings.concurrency = concurrency;
    state.settings.minSeconds = minSeconds;
    state.settings.maxSeconds = maxSeconds;
    const changed = [];
    if (thresholdChanged) {
      for (const rec of Object.values(state.accounts)) {
        if (rec.stateReason !== 'score' || rec.score === null) continue;
        const next = rec.score >= threshold ? 'schedulable' : 'degraded';
        if (next !== rec.state) { rec.state = next; changed.push(rec.pin); }
      }
    }
    const changedSettings = Object.keys(state.settings).some((key) => previous[key] !== state.settings[key]);
    if (changedSettings) await store.save();
    if (thresholdChanged) {
      for (const pin of changed) {
        const rec = state.accounts[pin];
        const account = map.get(pin);
        if (account) await applyForAccount(rec, account);
      }
      await store.save();
    }
    if (hasConcurrency) kickWorkers();
    return { ok: true, threshold, concurrency, minSeconds, maxSeconds, changed: changed.length };
  }



  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/api/state') {
      const accounts = await getFreshAccounts();
      await syncObserved(accounts);
      return sendJson(req, res, 200, publicState(accounts));
    }
    if (req.method === 'POST' && pathname === '/api/admin-key') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => setAdminKey(body)));
    }
    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => updateSettings(body)));
    }
    if (req.method === 'POST' && pathname === '/api/schedule') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => updateSchedule(body)));
    }
    if (req.method === 'POST' && pathname === '/api/recovery') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => updateRecovery(body)));
    }
    if (req.method === 'POST' && pathname === '/api/runs') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 202, await serial(() => createRuns(body)));
    }
    if (req.method === 'POST' && pathname === '/api/scores') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => scoreRun(body)));
    }
    if (req.method === 'POST' && pathname === '/api/restore-owned') {
      await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => restoreOwned()));
    }
    if (req.method === 'POST' && pathname === '/api/apply') {
      const body = await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => reapplyAccount(body)));
    }
    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
    if (runMatch) {
      const id = decodeURIComponent(runMatch[1]);
      const run = state.runs.find((r) => r.id === id);
      if (!run) throw new HttpError(404, '测试不存在');
      if (req.method === 'GET') {
        const previewHtml = run.content ? prompt.extractHtml(run.content) : null;
        return sendJson(req, res, 200, { ...run, previewHtml, previewDocument: previewHtml ? prompt.previewDocument(previewHtml) : null });
      }
    }
    const cancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(pathname);
    if (req.method === 'POST' && cancelMatch) {
      await readJsonBody(req);
      return sendJson(req, res, 200, await serial(() => cancelRun(decodeURIComponent(cancelMatch[1]))));
    }
    throw new HttpError(404, '不存在的接口');
  }

  async function handleRequest(req, res) {
    try {
      const addr = server.address();
      const portNow = addr && typeof addr === 'object' ? addr.port : port;
      const ownHosts = new Set(['127.0.0.1:' + portNow, 'localhost:' + portNow]);
      const host = String(req.headers.host || '').toLowerCase();
      if (!ownHosts.has(host)) return sendPlain(res, 403, '仅允许本机 Magpie 页面访问。');
      const origin = req.headers.origin || '';
      if (origin && origin !== 'null' && origin !== ('http://' + host)) {
        return sendJson(req, res, 403, { error: '请求来源不被允许。' });
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, withCors(req, { ...BASE_HEADERS }));
        return res.end();
      }
      const url = new URL(req.url, 'http://' + host);
      if (url.pathname.startsWith('/api/')) {
        const supplied = Buffer.from(String(req.headers['x-pelican-token'] || ''), 'utf8');
        if (supplied.length !== tokenBuffer.length || !timingSafeEqual(supplied, tokenBuffer)) {
          return sendJson(req, res, 403, { error: '插件页面凭证已失效，请重新打开「鹈鹕测评」页面。' });
        }
        return await handleApi(req, res, url);
      }
      if (req.method === 'GET' && url.pathname === '/favicon.svg') {
        const icon = await readFile(path.join(UI_DIR, '../page/icon.svg'));
        res.writeHead(200, { ...BASE_HEADERS, 'content-type': 'image/svg+xml; charset=utf-8' });
        res.end(icon);
        return;
      }
      const resource = STATIC.get(url.pathname);
      if (req.method !== 'GET' || !resource) return sendPlain(res, 404, '页面不存在。');
      const [file, mime, isHtml] = resource;
      let body = await readFile(path.join(UI_DIR, file));
      if (isHtml) body = Buffer.from(body.toString('utf8').replaceAll('__PELICAN_TOKEN__', token), 'utf8');
      const headers = { ...BASE_HEADERS, 'content-type': mime };
      if (isHtml) headers['content-security-policy'] = UI_CSP;
      res.writeHead(200, headers);
      res.end(body);
    } catch (error) {
      if (res.headersSent) { try { res.end(); } catch {} return; }
      const status = error instanceof HttpError ? error.status : (error?.name === 'GatewayError' ? 502 : 500);
      if (status >= 500) log('[pelican-eval]', error?.message || error);
      sendJson(req, res, status, { error: error?.message || String(error) });
    }
  }

  const server = http.createServer((req, res) => { void handleRequest(req, res); });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  const service = {
    server,
    token,
    dataDir,
    baseUrl,
    get port() { const a = server.address(); return a && typeof a === 'object' ? a.port : port; },
    tickSchedule: () => tickSchedule(),
    tickRecovery: () => serial(() => closing ? { ok: false, skipped: true, reason: 'closing', created: 0 } : runRecoveryCycle()),
    async listen(listenPort = port) {
      if (server.listening) return service.port;
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, '127.0.0.1');
      });
      closing = false;
      if (state.schedule.enabled && !Number.isFinite(state.schedule.nextRunAt)) {
        state.schedule.nextRunAt = now() + state.schedule.intervalMinutes * 60 * 1000;
        await store.save();
      }
      kickWorkers();
      const sweep = () => { void tickSchedule().catch((error) => log('[pelican-eval]', 'schedule sweep error:', error?.message || error)); };
      clearInterval(scheduleTimer);
      scheduleTimer = setInterval(sweep, scheduleSweepMs);
      sweep();
      return service.port;
    },
    async close() {
      closing = true;
      clearInterval(scheduleTimer);
      scheduleTimer = null;
      for (const c of controllers.values()) { try { c.abort(); } catch {} }
      if (server.listening) await new Promise((resolve) => server.close(() => resolve()));
      // Let aborted requests finish their final state save before a caller
      // removes a temporary data directory or starts another host.
      await serialTail.catch(() => {});
      await Promise.allSettled([...activeWorkers.values()]);
    },
  };
  return service;
}
