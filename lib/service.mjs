import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import * as gateway from './gateway.mjs';
import { createQuotaReader } from './quotas.mjs';
import * as prompt from './prompt.mjs';
import { runJoint } from './joint.mjs';
import { probeSession } from './probe.mjs';
import { setAccountOnOff } from './admin.mjs';
import { createBoostManager } from './boost.mjs';
import { readQueueMs } from './timing.mjs';
import { rotationSettings, accountLanes, capacityBlocked, clearCooldown, readConcurrency, recordVerdict, retryMinutes } from './rotation.mjs';
import {
  Store, defaultAccountRecord, pruneRuns, readAdminSecret, writeAdminSecret, MAX_CONCURRENCY,
  MIN_SCHEDULE_INTERVAL_MINUTES, MAX_SCHEDULE_INTERVAL_MINUTES, MAX_TIMING_SECONDS,
} from './store.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(THIS_DIR, '../ui');
const MAX_BODY = 1_000_000;
const MAX_RUN_COUNT = 10;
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
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const json = JSON.stringify(body);
  const headers = withCors(req, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8' });
  res.writeHead(status, headers);
  res.end(json);
}

function sendPlain(res, status, text) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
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
    queueMs: run.queueMs ?? null, scoreDurationMs: run.scoreDurationMs ?? null, boostLimit: run.boostLimit ?? null,
    error: run.error ?? null,
    finishReason: run.finishReason ?? null,
    usage: run.usage ?? null,
    contentChars: run.content?.length ?? 0,
    reasoningChars: run.reasoningChars ?? 0,
    hasPreview: Boolean((run.promptId ?? prompt.PROMPT_ID) === prompt.PROMPT_ID && run.content && prompt.extractHtml(run.content)),
    contentTruncated: Boolean(run.contentTruncated),
    responseProvider: run.responseProvider ?? null,
    responseModel: run.responseModel ?? null,
    reviewedAt: run.reviewedAt ?? null,
    reviewScore: run.reviewScore ?? null,
    reviewState: run.reviewState ?? null,
    reviewSource: run.reviewSource ?? null,
    reviewReason: run.reviewReason ?? null,
    checks: run.checks?.map(c => ({ ...c })),
    fingerprint: run.fingerprint ? { ...run.fingerprint } : null,
    failureKind: run.failureKind ?? null,
    failureStatus: run.failureStatus ?? null, limitEvidence: run.limitEvidence ?? null,
    source: ['schedule', 'recovery', 'cooldown'].includes(run.source) ? run.source : 'manual',
    batchId: run.batchId ?? null,
    batchSize: run.batchSize ?? null,
    progress: run.status === 'running' && progress ? { ...progress } : null,
  };
}

function shortText(value, max = 240) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function clearRateLimitMarker(rec) {
  rec.rateLimitAt = null;
  rec.rateLimitPromptId = null;
  rec.rateLimitModel = null;
  rec.limitEvidence = null;
  rec.limitTiming = null;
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
    degradedStreak: rec?.degradedStreak ?? 0, suspendedUntil: rec?.suspendedUntil ?? null,
    manualRetests: rec?.manualRetests ?? null,
    retestAt: rec?.retestAt ?? null, retestError: rec?.retestError ?? null, testingOff: Boolean(rec?.testingOff),
    boostLimit: rec?.boost?.limit ?? null, boostError: rec?.boostError ?? null,
    rateLimited: Boolean(rec?.rateLimitAt),
    rateLimitAt: rec?.rateLimitAt ?? null,
    limitTiming: rec?.limitTiming ?? null,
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
  stateTimeoutMs = 4_000,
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
  const boost = createBoostManager({ baseUrl, adminKey, fetchImpl, getFreshAccounts, save: () => store.save() });
  const token = randomBytes(24).toString('hex');
  const tokenBuffer = Buffer.from(token, 'utf8');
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
  let scheduleTimer = null;
  let closing = false;
  let sweeping = false;

  // A previous process can have died in the middle of a test. Its results are
  // not known: fail those rows loudly instead of showing them as in progress.
  let repaired = false;
  for (const run of state.runs) {
    if (run.status === 'running') {
      run.status = 'failed';
      run.error = '插件宿主重启，上一轮测试已中断';
      run.finishedAt = now();
      // A crash between persisting a passing verdict and confirming On must
      // not strand a formerly healthy account or repeat a successful probe.
      if (['timing', 'keyword', 'joint'].includes(run.reviewSource)) {
        run.status = 'done';
        run.error = null;
        const rec = state.accounts[run.accountPin];
        if (rec?.scoreContext?.runId === run.id && rec.state === 'schedulable' && rec.gate.ownedOff) {
          rec.testingOff = true;
          rec.gate.ownedOff = false;
        }
      }
      repaired = true;
    }
  }
  if (repaired) await store.save();

  function accountMap(accounts) { return new Map(accounts.map((a) => [a.pin, a])); }

  function getFreshAccounts(timeoutMs = GATEWAY_TIMEOUT_MS) {
    return gateway.fetchAccounts({ baseUrl, fetchImpl, signal: AbortSignal.timeout(timeoutMs) });
  }

  // Only the last completed public view may be reused. Never feed an old roster
  // into account isolation, routing decisions or post-write verification.
  let stateRead, phaseRead, lastView;
  const withQuotas = createQuotaReader({ baseUrl, fetchImpl, now });
  function fallbackView(message) {
    if (!lastView || Date.now() - lastView.at > 60_000) throw new HttpError(503, message);
    return { ...lastView.snapshot, stale: true, snapshotAt: lastView.at, syncError: message };
  }

  async function readState() {
    // Keep one queued read even if clients disconnect or their deadline expires.
    // The actual observation stays ordered with management writes.
    stateRead ??= serial(async () => {
      let accounts;
      try { accounts = await getFreshAccounts(stateTimeoutMs); }
      catch (error) {
        if (lastView || ['TimeoutError', 'AbortError'].includes(error.name)) {
          return fallbackView('Magpie 账号清单暂时不可用');
        }
        throw error;
      }
      await syncObserved(accounts);
      const snapshot = publicState(accounts);
      lastView = { snapshot, at: Date.now() };
      return snapshot;
    }).finally(() => { stateRead = null; });
    phaseRead ??= waitingPhases().finally(() => { phaseRead = null; });
    let timer;
    try {
      const [snapshot, waits] = await Promise.all([Promise.race([
        stateRead,
        new Promise(resolve => { timer = setTimeout(resolve, lastView ? 500 : stateTimeoutMs); }),
      ]), phaseRead]);
      if (!snapshot) return fallbackView('正在等待账号同步');
      if (snapshot.stale || !waits?.size) return snapshot;
      const runs = snapshot.runs.map(run => run.progress && waits.has(run.id)
        ? { ...run, progress: { ...run.progress, waitPhase: waits.get(run.id) } } : run);
      return { ...snapshot, runs };
    } finally { clearTimeout(timer); }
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
    if (rec.rateLimitAt && !rateLimitActive(rec, now())) changed = true;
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
      modelId: schedule.modelId, effort: schedule.effort, count: schedule.count, promptId: schedule.promptId,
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

  // One optional, read-only snapshot for all pre-token tests on a page poll.
  // Match only plugin sessions. No gateway session identifiers reach the page.
  async function waitingPhases() {
    if (!liveRuns.size) return null;
    const sessions = new Map();
    for (const run of state.runs) {
      const progress = liveRuns.get(run.id);
      if (run.status !== 'running' || !progress?.dispatchedAt || progress.contentChars || progress.reasoningChars) continue;
      const session = probeSession(progress) ?? (run.promptId === prompt.PROMPT_ID ? run.sessionId : null);
      if (session) sessions.set(session, run.id);
    }
    if (!sessions.size) return null;
    const snapshot = await readConcurrency(baseUrl, fetchImpl);
    if (!Array.isArray(snapshot?.active)) return null;
    const phases = new Map();
    for (const item of snapshot.active) {
      const id = sessions.get(item?.session);
      if (!id || (item.phase !== 'slot' && item.phase !== 'rpm')) continue;
      const progress = liveRuns.get(id);
      // A slow gateway snapshot can arrive after a replacement request starts.
      if (progress?.sample && probeSession(progress) !== item.session) continue;
      phases.set(id, item.phase);
    }
    return phases;
  }

  function publicState(accounts) {
    const runs = [...state.runs].reverse().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return {
      ok: true,
      ...state.settings, paused: state.paused, queueReason,
      dubiasPreset: prompt.DUBIAS, executionConcurrency: executionConcurrency(),
      batchId: state.runs.findLast(r => r.source === 'manual' || r.source === 'schedule')?.batchId ?? state.runs.at(-1)?.batchId ?? null,
      schedule: publicSchedule(),
      recovery: publicRecovery(),
      testPrompts: prompt.TEST_PROMPTS.map(({ id, label, rule }) => ({ id, label, rule })),
      adminConfigured: Boolean(adminKey()),
      adminSource: adminSource(),
      accounts: accounts.map((a) => decoratedAccount(a, state.accounts[a.pin])),
      runs: runs.map((run) => publicRun(run, liveRuns.get(run.id) || null)),
      limits: { maxRunCount: MAX_RUN_COUNT, maxConcurrency: MAX_CONCURRENCY, timeoutMs: runTimeoutMs },
    };
  }

  function labelOf(account) { return account.label || account.user || account.id || account.pin; }

  function modelFor(account, modelId) { return account.models.find((m) => m.id === modelId) || null; }

  function markRateLimited(rec, error, at, currentRun = null) {
    if (!rec.rateLimitAt) rec.recoveryAttempts = 0;
    const retry = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : null;
    const reset = Number.isFinite(error?.resetAt) && error.resetAt > at ? Math.round(error.resetAt) : null;
    rec.limitEvidence = error.evidence;
    rec.limitTiming = reset !== null ? 'reset' : retry !== null ? 'retry' : 'fallback';
    rec.rateLimitAt = at;
    rec.rateLimitPromptId = prompt.testPromptId(currentRun?.promptId);
    rec.rateLimitModel = currentRun?.model ?? null;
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

  // A quota error during a manual follow-up must not switch its model.
  function recoveryPlan(account, pin) {
    const rec = state.accounts[pin];
    if (rec?.rateLimitPromptId === prompt.FINGERPRINT_ID) {
      const prior = state.runs.findLast(r => r.accountPin === pin && r.failureKind === 'rate_limit' && r.status === 'failed');
      const model = modelFor(account, rec.rateLimitModel || prior?.model);
      return model ? { modelId: model.id, modelName: model.name || model.id, effort: prompt.DUBIAS.effort }
        : { error: labelOf(account) + ' 的原指纹模型已不可用' };
    }
    const context = rec?.scoreContext;
    const followUp = rec?.manualRetests != null && context?.promptId === rec.rateLimitPromptId && context.model === rec.rateLimitModel;
    const settings = followUp ? { modelId: context.model, effort: context.effort } : state.recovery;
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

  let queueReason = null;
  let pumpPending = false;
  const pending = r => r.status === 'queued' || r.status === 'running';

  const isDubias = run => run?.promptId === prompt.FINGERPRINT_ID;

  // Null uses the ordinary periodic streak. Zero is the initial manual failure.
  function manualRetestIndex(rec, run) {
    if (run.source === 'schedule') return null;
    const previous = rec?.scoreContext;
    if (rec?.manualRetests != null && previous?.promptId === run.promptId && previous.model === run.model) {
      return rec.suspendedUntil ? rec.manualRetests : rec.manualRetests + 1;
    }
    if (isDubias(run) && run.fingerprint?.status !== 'suspected') return null;
    return run.source === 'manual' ? 0 : null;
  }

  function executionConcurrency() {
    const active = state.runs.filter(r => activeRuns.has(r.id));
    const selected = active.length ? active.some(isDubias) : isDubias(state.runs.find(pending) ?? state.settings);
    return selected ? prompt.DUBIAS.concurrency : state.settings.concurrency;
  }

  // Select and reserve seats under the same lock as scoring and config.
  // Network tests themselves run outside this lock.
  function kickWorkers() {
    if (closing || pumpPending) return;
    pumpPending = true;
    void serial(async () => {
      pumpPending = false;
      queueReason = null;
      if (closing || state.paused) return;
      const { concurrency, rolling, idleFirst, capacityProtection, reservePercent } = state.settings;
      const boosting = rolling && state.settings.boostConcurrency && Boolean(adminKey());
      const queued = state.runs.filter(r => r.status === 'queued');
      if (!queued.length || activeRuns.size >= Math.max(concurrency, prompt.DUBIAS.concurrency)) return;
      const accounts = rolling ? await getFreshAccounts() : [];
      const map = accountMap(accounts);
      const lanes = rolling && (idleFirst || boosting) ? await accountLanes(baseUrl, fetchImpl, accounts) : new Map();
      const active = state.runs.filter(r => activeRuns.has(r.id));
      const occupied = new Set(active.map(r => r.accountPin));
      const sampling = new Set(active.filter(isDubias).map(r => r.accountPin));
      const deferred = new Set();
      if (rolling) {
        const rank = r => r.source === 'recovery' ? 0 : r.source === 'cooldown' ? 1 :
          state.accounts[r.accountPin]?.state === 'degraded' ? 2 : state.accounts[r.accountPin]?.scoredAt ? 4 : 3;
        const last = r => Date.parse(state.accounts[r.accountPin]?.scoredAt) || 0;
        // Prefer an idle account, then unused capacity, and only then raise a full limit.
        const load = r => {
          const lane = lanes.get(r.accountPin);
          if (!boosting || !lane) return 0;
          return lane.limit > 0 && lane.busy >= lane.limit ? 2 : 1;
        };
        queued.sort((a, b) => load(a) - load(b) || rank(a) - rank(b) || last(a) - last(b));
      }
      for (const run of queued) {
        if (closing || activeRuns.size >= Math.max(concurrency, prompt.DUBIAS.concurrency)) break;
        const fingerprint = isDubias(run);
        // Respect both limits in mixed workloads. A fingerprint uses one slot
        // for all three samples and never overlaps another run on the same pin.
        const limit = fingerprint ? prompt.DUBIAS.concurrency : sampling.size ? Math.min(concurrency, prompt.DUBIAS.concurrency) : concurrency;
        if (activeRuns.size >= limit) continue;
        const pin = run.accountPin;
        if (sampling.has(pin) || (fingerprint && occupied.has(pin))) continue;
        const rec = state.accounts[pin];
        const account = map.get(pin);
        const auto = run.source === 'cooldown';
        if (deferred.has(pin) || ((rolling || rec?.testingOff || rec?.boost) && occupied.has(pin))) continue;
        if (rec?.boost) { queueReason = '等待恢复原并发上限'; continue; }
        if (rec?.testingOff) { queueReason = '等待恢复上次临时停调的账号'; continue; }
        let skip = '';
        if (rec?.suspendedUntil && (!auto || rec.suspendedUntil > now())) skip = '连续降智停调，等待到期复测';
        else if (auto && (!rec?.retestAt || rec.retestAt > now())) skip = '冷却复测已取消或重新排期';
        else if (run.source === 'schedule' && rec?.retestAt && !rec.rateLimitAt) skip = '账号正在等待降智复测';
        else if (rolling && !account) skip = '账号已不在清单中';
        else if (rolling && run.source === 'schedule' && !account.on && !rec?.gate.ownedOff) skip = '账号已由用户关闭';
        if (skip) {
          Object.assign(run, { status: 'cancelled', error: skip, finishedAt: now() });
          if (run.source === 'recovery' && rec?.recoveryInFlightRunId === run.id) rec.recoveryInFlightRunId = null;
          if (auto && !account && rolling && rec) deferProbe(rec, skip);
          await store.save();
          continue;
        }
        const staleProbe = run.source === 'recovery' && (!rec?.rateLimitAt || rec.recoveryInFlightRunId !== run.id);
        const skipLimit = run.source === 'schedule' && rateLimitActive(rec, now());
        if (rolling && !staleProbe && !skipLimit) {
          const lane = lanes.get(pin);
          if (lane && (!boosting || lane.waiting > 0)) {
            queueReason = lane.waiting > 0 ? '账号有请求排队，等待原队列处理' : '账号仍在处理请求，等待空闲';
            continue;
          }
          const initiallyOn = account.on;
          if (account.on && adminKey()) {
            if (capacityProtection && capacityBlocked(accounts, state.accounts, account, run.model, reservePercent)) {
              queueReason = '已达模型调度保留量。可等待账号恢复，或在设置中调低保留比例或关闭容量保护。';
              continue;
            }
            try { await isolateAccount(account); }
            catch (error) {
              run.status = 'failed'; run.finishedAt = now();
              run.error = '无法暂停普通调度，未开始测试：' + String(error.message).slice(0, 250);
              if (auto) deferProbe(rec, run.error);
              if (run.source === 'recovery' && rec) { rec.recoveryInFlightRunId = null; rec.recoveryLastError = run.error; }
              await store.save();
              continue;
            }
          }
          if (rec?.boostError) rec.boostError = null;
          if (boosting && lane?.limit > 0 && lane.busy >= lane.limit) {
            const record = getOrCreateRecord(account);
            if (!await boost.raise(record, account)) {
              deferred.add(pin);
              queueReason = record.boostError || '等待账号并发空闲';
              if (!record.boost) {
                await undoIsolation(pin);
                if (!record.testingOff) account.on = initiallyOn;
              }
              continue;
            }
            run.boostLimit = record.boost?.limit ?? null;
          }
        }
        if (closing) {
          if (await boost.restore(state.accounts[pin])) await undoIsolation(pin);
          break;
        }
        occupied.add(pin);
        if (fingerprint) sampling.add(pin);
        activeRuns.add(run.id);
        const task = runWorker(run).catch(error => log('[pelican-eval] worker error:', error?.message || error)).finally(() => {
          activeRuns.delete(run.id);
          activeWorkers.delete(run.id);
          kickWorkers();
        });
        activeWorkers.set(run.id, task);
      }
    }).catch(error => { queueReason = '轮测暂缓，等待下次检查：' + String(error.message).slice(0, 220); });
  }

  async function isolateAccount(account) {
    const rec = getOrCreateRecord(account);
    syncObservedRecord(rec, account);
    rec.testingOff = true;
    await store.save(); // restart repair must know which accounts we took out
    try {
      await setAccountOnOff({ baseUrl, adminKey: adminKey(), account, on: false, fetchImpl });
      const current = (await getFreshAccounts()).find(a => a.pin === account.pin);
      if (!current || current.on) throw new Error('无法确认账号已暂停');
      account.on = false;
    } catch (error) {
      await undoIsolation(account.pin);
      throw error;
    }
  }

  async function undoIsolation(pin) {
    const rec = state.accounts[pin];
    if (!rec?.testingOff) return;
    try {
      const current = (await getFreshAccounts()).find(a => a.pin === pin);
      if (!current) throw new Error('未找到原账号');
      if (!current.on) {
        if (!adminKey()) throw new Error('未配置管理密钥');
        await setAccountOnOff({ baseUrl, adminKey: adminKey(), account: current, on: true, fetchImpl });
        if (!(await getFreshAccounts()).some(a => a.pin === pin && a.on)) throw new Error('无法确认已恢复');
      }
      rec.testingOff = false;
      rec.gate.applyError = null;
    } catch (error) {
      rec.gate.applyError = '恢复临时停调失败：' + String(error.message).slice(0, 220);
    }
    await store.save();
  }

  function deferProbe(rec, reason) {
    rec.retestAt = now() + DEFAULT_RECOVERY_PROBE_MS;
    rec.retestError = String(reason).slice(0, 240);
  }

  async function runCooldownCycle() {
    const at = now();
    const due = Object.values(state.accounts).filter(rec => rec.retestAt && rec.retestAt <= at
      && (!rec.suspendedUntil || rec.suspendedUntil <= at) && (!rec.rateLimitAt || rec.suspendedUntil)
      && !state.runs.some(r => r.accountPin === rec.pin && pending(r)));
    if (!due.length || closing) return 0;
    const map = accountMap(await getFreshAccounts());
    let created = 0;
    for (const rec of due) {
      const account = map.get(rec.pin);
      if (!account) { deferProbe(rec, '账号暂不在清单中'); continue; }
      const context = rec.scoreContext;
      if (prompt.retiredPrompt(context?.promptId)) {
        rec.retestAt = rec.suspendedUntil = null;
        rec.retestError = '原测评方式已停用，请选择新方式手动复测';
        continue;
      }
      const model = context && modelFor(account, context.model);
      if (!model || (prompt.testPromptId(context.promptId) !== prompt.FINGERPRINT_ID && context.effort && !model.reasoningLevels.includes(context.effort))) {
        deferProbe(rec, '原测试模型或思考等级暂不可用'); continue;
      }
      appendRuns({ pins: [rec.pin], count: 1, modelId: model.id, modelName: model.name, effort: context.effort, map, promptId: context.promptId, source: 'cooldown' });
      rec.retestError = null;
      created++;
    }
    await store.save();
    return created;
  }

  async function runWorker(run) {
    // A queued periodic run can wait behind other work. Check the account
    // marker again immediately before it would call the gateway.
    if (run.source === 'schedule' && rateLimitActive(state.accounts[run.accountPin], now())) {
      run.status = 'cancelled';
      run.failureKind = 'rate_limit';
      run.limitEvidence = state.accounts[run.accountPin].limitEvidence;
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
    const watching = { active: false };
    let timedOut = false;
    let timer;
    try {
      await store.save();
      // Do not record the prompt, response or credentials in container logs.
      log('[pelican-eval]', 'run started', run.id, run.provider, run.model, run.effort || 'default');
      if (!isDubias(run)) timer = setTimeout(() => { timedOut = true; controller.abort(); }, runTimeoutMs);
      const test = prompt.findTestPrompt(run.promptId ?? prompt.PROMPT_ID);
      if (!test) throw new Error('测评方式已停用，请重新选择');
      let verdict;
      if (test.id !== prompt.PROMPT_ID) {
        verdict = await runJoint({ baseUrl, run, progress, now, fetchImpl, signal: controller.signal });
        run.finishReason = 'stop';
      } else {
        watching.active = true;
        void watchLiveRoute(run, progress, () => watching.active);
        const response = await gateway.requestPelican({
          baseUrl, pin: run.accountPin, modelId: run.model, effort: run.effort,
          prompt: test.text, fetchImpl, signal: controller.signal,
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
        const content = response.content || '';
        const clipped = prompt.clipContent(content);
        run.content = clipped.text;
        run.contentTruncated = clipped.truncated;
        run.finishReason = response.finishReason || null;
        run.usage = response.usage || null;
        run.reasoningChars = response.reasoningChars || 0;
        run.responseProvider = response.provider || null;
        run.responseModel = response.model || null;
      }
      run.error = null;
      run.failureKind = null;
      clearTimeout(timer);
      watching.active = false;
      run.finishedAt = now();
      run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
      if (test.id === prompt.PROMPT_ID) {
        run.queueMs = await readQueueMs({ baseUrl, sessionId: run.sessionId, durationMs: run.durationMs, fetchImpl });
        run.scoreDurationMs = run.durationMs - (run.queueMs ?? 0);
      }
      if (controller.signal.aborted) throw new Error('测试已取消');
      // Serialize the verdict with cancellation, review and routing changes.
      await serial(() => {
        if (controller.signal.aborted) throw new Error('测试已取消');
        const accountRecord = state.accounts[run.accountPin];
        if (accountRecord?.rateLimitAt || accountRecord?.recoveryPending || accountRecord?.recoveryInFlightRunId || accountRecord?.recoveryLastError) {
          clearRateLimitMarker(accountRecord);
        }
        const retests = manualRetestIndex(accountRecord, run);
        if (isDubias(run) && retests === null) {
          // Unrelated matches and periodic observations remain informational.
          run.reviewReason = verdict.note;
          if (run.source === 'cooldown' && accountRecord?.retestAt && accountRecord.retestAt <= now()) {
            accountRecord.retestAt = null;
            accountRecord.suspendedUntil = null;
            accountRecord.retestError = '指纹复测已完成，请人工确认调度状态';
          }
          run.status = 'done';
          return;
        }
        return applyAutomaticScore(run, verdict, retests);
      });
    } catch (error) {
      run.finishedAt ??= now();
      run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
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
        const refusal = error instanceof gateway.GatewayError ? error : null;
        run.failureKind = refusal?.kind ?? null;
        run.failureStatus = refusal?.status || null;
        run.limitEvidence = refusal?.evidence ?? null;
        run.error = String(error?.message || error).slice(0, 500);
        if (run.failureKind === 'rate_limit') {
          const rec = getOrCreateRecord({ pin: run.accountPin });
          markRateLimited(rec, error, now(), run);
        } else if (run.source === 'recovery') {
          const rec = state.accounts[run.accountPin];
          if (rec?.recoveryInFlightRunId === run.id) {
            // The previous probe deadline passed. An unrelated failure does
            // not renew the quota marker or block all future scheduled runs.
            if (!rec.rateLimitResetAt || rec.rateLimitResetAt <= now()) clearRateLimitMarker(rec);
            else rec.recoveryInFlightRunId = null;
            rec.recoveryLastError = '自动复测未完成：' + run.error.slice(0, 220);
          }
        }
      }
    } finally {
      clearTimeout(timer);
      watching.active = false;
      try {
        await serial(async () => {
          const rec = state.accounts[run.accountPin];
          // A scored run already attempted recovery before its routing decision.
          if (rec?.boost && !run.reviewSource) await boost.restore(rec);
          if (rec?.testingOff && !rec.boost) await undoIsolation(rec.pin);
          if (run.source === 'cooldown' && rec?.retestAt && run.status !== 'done') {
            if (run.failureKind === 'rate_limit') {
              rec.retestAt = Math.max(now() + 60_000, rec.rateLimitResetAt ?? now() + DEFAULT_RECOVERY_PROBE_MS);
              rec.retestError = '已限额，等待恢复再测';
            } else if (closing) rec.retestAt = now();
            else deferProbe(rec, run.error || '未完成复测');
          }
        });
      } finally {
        controllers.delete(run.id);
        liveRuns.delete(run.id);
      }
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
    const due = Object.entries(state.accounts).filter(([, rec]) => !rec.suspendedUntil && rec.rateLimitAt && rec.recoveryPending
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
      const [runId] = appendRuns({ pins: [pin], count: 1, modelId: plan.modelId, modelName: plan.modelName, effort: plan.effort, map, promptId: rec.rateLimitPromptId, source: 'recovery' });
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
        const rec = state.accounts[pin];
        if (rec?.suspendedUntil || rec?.retestAt) { skipped.push(labelOf(account) + ' 等待降智复测'); continue; }
        if (state.settings.rolling && !account.on && !rec?.gate.ownedOff) { skipped.push(labelOf(account) + ' 已关闭'); continue; }
        const model = modelFor(account, schedule.modelId);
        if (!model) { skipped.push(labelOf(account) + ' 不支持模型 ' + schedule.modelId); continue; }
        if (!isDubias(schedule) && schedule.effort && !model.reasoningLevels.includes(schedule.effort)) { skipped.push(labelOf(account) + ' 不支持思考等级 ' + schedule.effort); continue; }
        pins.push(pin);
        if (!modelName) modelName = model.name;
      }
      if (!pins.length) throw new Error(skipped.join('；') || '周期测试没有可执行的账号');
      const cycleId = schedule.lastCycleId + 1;
      const created = appendRuns({ pins, count: schedule.count, modelId: schedule.modelId, modelName, effort: schedule.effort, map, promptId: schedule.promptId, source: 'schedule', cycleId });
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
      for (const rec of Object.values(state.accounts)) {
        if (!rec.boost && !rec.testingOff) continue;
        if (state.runs.some(r => r.accountPin === rec.pin && r.status === 'running' && activeRuns.has(r.id))) continue;
        if (rec.boost && !await boost.restore(rec)) continue;
        if (rec.testingOff) await undoIsolation(rec.pin);
      }
      const cooldown = await runCooldownCycle();
      const recovery = await runRecoveryCycle();
      const schedule = await runScheduleCycle();
      kickWorkers();
      return { ...schedule, recovery, cooldown };
    });
  }

  function checkPromptId(id) {
    if (!prompt.findTestPrompt(id)) throw new HttpError(400, '请选择有效的测评方式');
    return id;
  }

  function checkSchedule(body, accounts) {
    const enabled = body.enabled;
    if (!enabled && Object.keys(body).length === 1) return { enabled };
    body = prompt.withPreset({ ...state.schedule, ...body });
    const intervalMinutes = body.intervalMinutes;
    const targets = Array.isArray(body.targets) ? [...new Set(body.targets.filter((pin) => typeof pin === 'string' && pin))] : [];
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    const count = body.count;
    const promptId = checkPromptId(body.promptId);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_SCHEDULE_INTERVAL_MINUTES || intervalMinutes > MAX_SCHEDULE_INTERVAL_MINUTES) {
      throw new HttpError(400, '测试周期必须是 ' + MIN_SCHEDULE_INTERVAL_MINUTES + '–' + MAX_SCHEDULE_INTERVAL_MINUTES + ' 分钟的整数');
    }
    if (enabled && !targets.length) throw new HttpError(400, '请先在下方勾选参与周期测试的账号');
    if (enabled && !modelId) throw new HttpError(400, '请先选择模型');
    if (!Number.isInteger(count) || count < 1 || count > MAX_RUN_COUNT) throw new HttpError(400, '次数必须是 1–' + MAX_RUN_COUNT + ' 的整数');
    if (enabled) {
      const map = accountMap(accounts);
      for (const pin of targets) {
        const account = map.get(pin);
        if (!account) throw new HttpError(400, '账号不在当前 ChatGPT 账号清单中：' + pin);
        const model = modelFor(account, modelId);
        if (!model) throw new HttpError(400, labelOf(account) + ' 不支持模型 ' + modelId);
        if (!isDubias(body) && effort && !model.reasoningLevels.includes(effort)) throw new HttpError(400, labelOf(account) + ' 不支持思考等级 ' + effort);
      }
    }
    return { enabled, intervalMinutes, targets, modelId, effort, count, promptId };
  }

  function commitSchedule(next) {
    const schedule = state.schedule;
    const restart = !schedule.enabled || next.intervalMinutes !== schedule.intervalMinutes || !Number.isFinite(schedule.nextRunAt);
    Object.assign(schedule, next, { lastError: null });
    if (!schedule.enabled) {
      schedule.nextRunAt = null;
      let cancelled = 0;
      for (const run of state.runs) {
        if (run.source !== 'schedule') continue;
        if (run.status === 'queued') { run.status = 'cancelled'; run.error = '周期测试已停止'; run.finishedAt = now(); cancelled++; }
        else if (run.status === 'running' && controllers.get(run.id)) { controllers.get(run.id).abort(); cancelled++; }
      }
      return cancelled;
    }
    if (restart) schedule.nextRunAt = now() + schedule.intervalMinutes * 60_000;
    return 0;
  }

  function checkRecovery(body, accounts) {
    const enabled = body.enabled === true;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    let effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    if (modelId.length > 256 || (effort && effort.length > 128)) throw new HttpError(400, '恢复复测配置过长');
    if (modelId && enabled) {
      const candidates = accounts.filter((account) => modelFor(account, modelId));
      if (!candidates.length) throw new HttpError(400, '当前账号不支持所选恢复复测模型');
      if (effort && !candidates.some((account) => modelFor(account, modelId).reasoningLevels.includes(effort))) {
        throw new HttpError(400, '所选恢复复测模型不支持思考等级 ' + effort);
      }
    } else if (!modelId) effort = null;
    return { enabled, modelId, effort };
  }

  function commitRecovery({ enabled, modelId, effort }) {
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
    return changed;
  }

  // --- request action helpers --------------------------------------------

  function appendRuns({ pins, count, modelId, modelName, effort, map, promptId, source = 'manual', cycleId = null }) {
    const created = [];
    const batchId = randomUUID();
    const stamp = now();
    const test = prompt.findTestPrompt(prompt.testPromptId(promptId));
    if (test.id === prompt.FINGERPRINT_ID) { count = 1; effort = prompt.DUBIAS.effort; }
    for (const pin of pins) {
      const account = map.get(pin);
      for (let i = 0; i < count; i++) {
        const run = {
          id: 'run_' + randomUUID().replaceAll('-', '').slice(0, 20),
          accountPin: pin, accountLabel: labelOf(account), provider: account.provider,
          model: modelId, modelName: modelName || modelId, effort, source,
          batchId, batchSize: pins.length * count, scheduleCycleId: cycleId,
          promptId: test.id, promptSha: test.sha,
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
    const promptId = checkPromptId(body.promptId === undefined ? state.settings.promptId : body.promptId);
    body = prompt.withPreset({ ...body, promptId });
    const count = body.count === undefined ? 1 : body.count;
    const modelId = typeof body.modelId === 'string' ? body.modelId : '';
    const effort = body.effort === null || body.effort === undefined || body.effort === '' ? null : String(body.effort);
    if (!pins.length) throw new HttpError(400, '请至少选择一个账号');
    if (!Number.isInteger(count) || count < 1 || count > MAX_RUN_COUNT) throw new HttpError(400, '次数必须是 1–' + MAX_RUN_COUNT + ' 的整数');
    if (!modelId) throw new HttpError(400, '请选择模型');
    const accounts = await getFreshAccounts();
    const map = accountMap(accounts);
    let modelName = null;
    for (const pin of pins) {
      const account = map.get(pin);
      if (!account) throw new HttpError(400, '账号不在当前 ChatGPT 账号清单中：' + pin);
      if (state.accounts[pin]?.suspendedUntil) throw new HttpError(409, labelOf(account) + ' 已停调，等待到期自动复测');
      const model = modelFor(account, modelId);
      if (!model) throw new HttpError(400, labelOf(account) + ' 不支持模型 ' + modelId);
      if (!isDubias(body) && effort && !model.reasoningLevels.includes(effort)) throw new HttpError(400, labelOf(account) + ' 的模型不支持思考等级 ' + effort);
      if (!modelName) modelName = model.name;
    }
    const ids = appendRuns({ pins, count, modelId, modelName, effort, map, promptId });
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
      if (run.source === 'cooldown') deferProbe(state.accounts[run.accountPin], '复测已取消，稍后再测');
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

  async function applyAutomaticScore(run, verdict, manualRetests = null) {
    if (run.status !== 'running' || run.durationMs === null || run.durationMs === undefined || run.reviewSource) return null;
    const rating = verdict ?? scoreFromDuration(run.scoreDurationMs ?? run.durationMs, state.settings);
    const rec = getOrCreateRecord({ pin: run.accountPin });
    rec.score = rating.score;
    rec.state = rating.passed && (verdict || rating.score >= state.settings.threshold) ? 'schedulable' : 'degraded';
    rec.stateReason = verdict ? 'joint' : rating.passed ? 'score' : 'timing';
    const source = verdict ? 'joint' : 'timing';
    rec.scoredAt = nowIso(now);
    rec.note = rating.note;
    rec.scoreContext = {
      runId: run.id, model: run.model, modelName: run.modelName, effort: run.effort,
      promptId: run.promptId, promptSha: run.promptSha, source,
    };
    run.reviewedAt = rec.scoredAt;
    run.reviewScore = rating.score;
    run.reviewState = rec.state;
    run.reviewOverride = null;
    run.reviewSource = source;
    recordVerdict(rec, run, state.settings, now(), manualRetests);
    if (rec.testingOff) {
      rec.testingOff = false;
      rec.gate.ownedOff = true;
      rec.gate.lastAction = 'off';
      rec.gate.lastAppliedAt = run.startedAt;
    }
    run.reviewReason = rating.note;
    await store.save();
    // Restore the concurrency limit before re-enabling ordinary routing.
    if (rec.boost && !await boost.restore(rec)) {
      if (rec.gate.ownedOff && rec.state === 'schedulable') {
        rec.testingOff = true;
        rec.gate.ownedOff = false;
      }
      run.status = 'done';
      await store.save();
      return { score: rating.score, state: rec.state, apply: { action: 'failed', reason: rec.boostError } };
    }
    let account = null;
    try {
      const accounts = await getFreshAccounts();
      account = accounts.find((a) => a.pin === run.accountPin) || null;
    } catch (error) {
      rec.gate.applyError = '已自动判分，但无法读取账号状态：' + String(error?.message || error).slice(0, 260);
      run.status = 'done';
      await store.save();
      log('[pelican-eval]', 'automatic score saved; account lookup failed', run.id);
      return { score: rating.score, state: rec.state, apply: { action: 'failed', reason: rec.gate.applyError } };
    }
    if (!account) {
      rec.gate.applyError = '已自动判分，但账号已不在当前账号清单中';
      run.status = 'done';
      await store.save();
      log('[pelican-eval]', 'automatic score saved; account missing', run.id);
      return { score: rating.score, state: rec.state, apply: { action: 'failed', reason: rec.gate.applyError } };
    }
    syncObservedRecord(rec, account);
    const result = await applyForAccount(rec, account, { forceReopened: !rating.passed });
    run.status = 'done';
    run.error = null;
    run.failureKind = null;
    await store.save();
    log('[pelican-eval]', source + (rating.passed ? ' pass' : ' fail'), run.id, 'score=' + rating.score, 'state=' + rec.state, 'apply=' + result.action);
    return { score: rating.score, state: rec.state, apply: result };
  }

  async function scoreRun(body) {
    const runId = typeof body.runId === 'string' ? body.runId : '';
    const run = state.runs.find((r) => r.id === runId);
    if (!run) throw new HttpError(404, '测试不存在');
    if (run.status !== 'done') throw new HttpError(409, '只有已完成的检测可以评分');
    if (state.runs.some(r => r.accountPin === run.accountPin && r.source === 'cooldown' && r.status === 'running')) {
      throw new HttpError(409, '请等待到期复测完成后再复评');
    }
    const score = body.score;
    if (!Number.isInteger(score) || score < 0 || score > 100) throw new HttpError(400, '评分必须是 0–100 的整数');
    const override = body.state === undefined || body.state === null || body.state === '' ? null : body.state;
    if (override !== null && !['schedulable', 'degraded'].includes(override)) throw new HttpError(400, 'state 只能是 schedulable 或 degraded');
    const note = typeof body.note === 'string' ? body.note.slice(0, 1000) : '';
    const accounts = await getFreshAccounts();
    const account = accounts.find((a) => a.pin === run.accountPin);
    if (!account) throw new HttpError(409, '该账号已经不在受支持的 ChatGPT 账号清单中');
    const rec = getOrCreateRecord(account);
    if (rec.testingOff || rec.boost) throw new HttpError(409, '请等待当前测试完成后再复评');
    syncObservedRecord(rec, account);
    const manualRetests = manualRetestIndex(rec, run);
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
    recordVerdict(rec, run, state.settings, now(), manualRetests);
    await store.save();
    const result = await applyForAccount(rec, account);
    pruneRuns(state);
    await store.save();
    return { ok: true, apply: result };
  }


  async function reapplyAccount(body) {
    const pin = typeof body.accountPin === 'string' ? body.accountPin : '';
    const rec = state.accounts[pin];
    if (!rec) throw new HttpError(404, '该账号没有保存的状态');
    if (rec.testingOff || rec.boost) throw new HttpError(409, '账号正在测试中');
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
      if (!g.ownedOff || rec.testingOff || rec.boost) continue;
      if (state.runs.some(r => r.accountPin === rec.pin && r.status === 'running')) { failed++; continue; }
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
      clearCooldown(rec);
      restored++;
    }
    pruneRuns(state);
    await store.save();
    return { ok: true, restored, failed };
  }

  async function updateConfig(body) {
    const known = [...Object.keys(state.settings), 'adminKey', 'clearAdminKey', 'schedule', 'recovery'];
    if (!known.some(k => Object.hasOwn(body, k))) throw new HttpError(400, '没有可保存的设置');
    const { threshold, concurrency, minSeconds, maxSeconds } = { ...state.settings, ...body };
    const promptId = checkPromptId(body.promptId === undefined ? state.settings.promptId : body.promptId);
    if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) throw new HttpError(400, '阈值必须是 0–100 的整数');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) throw new HttpError(400, '并发数必须是 1–' + MAX_CONCURRENCY + ' 的整数');
    if (!Number.isInteger(minSeconds) || minSeconds < 0 || minSeconds > MAX_TIMING_SECONDS) throw new HttpError(400, '最短合格耗时必须是 0–' + MAX_TIMING_SECONDS + ' 秒的整数');
    if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > MAX_TIMING_SECONDS) throw new HttpError(400, '最长合格耗时必须是 1–' + MAX_TIMING_SECONDS + ' 秒的整数');
    if (minSeconds > maxSeconds) throw new HttpError(400, '最长合格耗时不能小于最短合格耗时');
    const rotation = rotationSettings(prompt.withPreset({ ...state.settings, ...body, promptId }), (key, rule) => {
      throw new HttpError(400, key + ' 必须是' + rule);
    });
    for (const key of ['recovery', 'schedule']) {
      if (body[key] !== undefined && typeof body[key]?.enabled !== 'boolean') throw new HttpError(400, '请选择是否启用该项测试');
    }
    const thresholdChanged = threshold !== state.settings.threshold;
    const checkModel = body.modelId !== undefined || body.effort !== undefined;
    const accounts = thresholdChanged || body.schedule?.enabled || body.recovery?.enabled || checkModel ? await getFreshAccounts() : [];
    if (checkModel && rotation.modelId && !accounts.some(a => {
      const m = modelFor(a, rotation.modelId);
      return m && (promptId === prompt.FINGERPRINT_ID || !rotation.effort || m.reasoningLevels.includes(rotation.effort));
    })) throw new HttpError(400, '没有账号支持所选模型和思考等级');
    const schedule = body.schedule && checkSchedule(body.schedule, accounts);
    const recovery = body.recovery && checkRecovery(body.recovery, accounts);
    const secretChanged = body.adminKey !== undefined || body.clearAdminKey === true;
    if (secretChanged) {
      if (body.clearAdminKey && Object.values(state.accounts).some(rec => rec.boost)) {
        throw new HttpError(409, '请先恢复账号临时并发上限，再清除管理密钥');
      }
      if (state.runs.some(r => activeRuns.has(r.id) && (state.accounts[r.accountPin]?.testingOff || state.accounts[r.accountPin]?.boost))) {
        throw new HttpError(409, '请等待临时停调的账号完成测试后再更改管理密钥');
      }
      const key = body.clearAdminKey === true ? '' : String(body.adminKey ?? '').trim();
      if (!key && !body.clearAdminKey) throw new HttpError(400, '管理 gateway key 不能为空');
      if (key.length > 4096 || /[\r\n]/.test(key)) throw new HttpError(400, '管理 gateway key 格式不正确');
      await writeAdminSecret(dataDir, key);
      adminKeyFile = key;
    }
    const previous = state.settings;
    state.settings = prompt.withPreset({ threshold, concurrency, minSeconds, maxSeconds, promptId, ...rotation });
    const cancelled = schedule ? commitSchedule(schedule) : 0;
    const recoveryChanges = recovery ? commitRecovery(recovery) : 0;
    const changed = [];
    const map = accountMap(accounts);
    for (const rec of Object.values(state.accounts)) {
      // Active long suspensions keep their deadline until a new verdict.
      if (rec.suspendedUntil) continue;
      if (rec.degradedStreak && previous.cooldownEnabled !== rotation.cooldownEnabled) {
        rec.retestAt = rotation.cooldownEnabled ? now() + retryMinutes(rec, rotation) * 60_000 : null;
      }
      if (!thresholdChanged || rec.stateReason !== 'score' || rec.score === null) continue;
      const next = rec.score >= threshold ? 'schedulable' : 'degraded';
      if (next === rec.state) continue;
      rec.state = next;
      if (next === 'schedulable') clearCooldown(rec);
      changed.push(rec.pin);
    }
    await store.save();
    for (const pin of changed) {
      const rec = state.accounts[pin];
      const account = map.get(pin);
      if (account && !rec.testingOff && !rec.boost) { syncObservedRecord(rec, account); await applyForAccount(rec, account); }
    }
    if (changed.length) await store.save();
    kickWorkers();
    return { ok: true, threshold, concurrency, minSeconds, maxSeconds, changed: thresholdChanged ? changed.length : recoveryChanges, cancelled,
      adminConfigured: Boolean(adminKey()), adminSource: adminSource(), schedule: publicSchedule(), recovery: publicRecovery() };
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/api/state') {
      const snapshot = await readState();
      return sendJson(req, res, 200, await withQuotas(snapshot, url.searchParams.get('quotas') === 'refresh'));
    }
    if (req.method === 'POST' && pathname === '/api/queue') {
      const { paused } = await readJsonBody(req);
      if (typeof paused !== 'boolean') throw new HttpError(400, '请提供暂停状态');
      await serial(async () => { state.paused = paused; await store.save(); kickWorkers(); });
      return sendJson(req, res, 200, { ok: true, paused });
    }
    if (req.method === 'POST' && ['/api/config', '/api/settings', '/api/recovery', '/api/schedule', '/api/admin-key'].includes(pathname)) {
      const body = await readJsonBody(req);
      const patch = pathname === '/api/schedule' ? { schedule: body }
        : pathname === '/api/recovery' ? { recovery: body }
        : pathname === '/api/admin-key' ? (body.clear ? { clearAdminKey: true } : { adminKey: body.key ?? '' }) : body;
      return sendJson(req, res, 200, await serial(() => updateConfig(patch)));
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
        const previewHtml = run.content && (run.promptId ?? prompt.PROMPT_ID) === prompt.PROMPT_ID ? prompt.extractHtml(run.content) : null;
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
          return sendJson(req, res, 403, { code: 'PAGE_EXPIRED', error: '插件页面凭证已失效，请重新打开「账号降级检测」页面。' });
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
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { try { res.end(); } catch {} return; }
      const status = error instanceof HttpError ? error.status : (error?.name === 'GatewayError' ? 502 : 500);
      if (status >= 500) log('[pelican-eval]', error?.message || error);
      sendJson(req, res, status, { error: error?.message || String(error) });
    }
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    void handleRequest(req, res).catch((error) => log('[pelican-eval]', 'HTTP handler error:', error?.message || error));
  });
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
      // Repair interrupted temporary holds before picking new work.
      const sweep = async () => {
        if (sweeping || closing) return;
        sweeping = true;
        try { await tickSchedule(); }
        catch (error) { log('[pelican-eval]', 'schedule sweep error:', error?.message || error); }
        finally { sweeping = false; }
      };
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
