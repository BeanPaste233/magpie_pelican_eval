import { mkdir, readFile, writeFile, rename, chmod, rm } from 'node:fs/promises';
import path from 'node:path';
import { rotationDefaults, rotationSettings } from './rotation.mjs';
import { validBoost } from './boost.mjs';
import { randomBytes } from 'node:crypto';
import { PROMPT_ID, testPromptId, retiredPrompt, LEGACY_DUAL_ID, DUBIAS, FINGERPRINT_ID, withPreset } from './prompt.mjs';

export const DEFAULT_THRESHOLD = 60;
export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 10;
export const DEFAULT_MIN_SECONDS = 60;
export const DEFAULT_MAX_SECONDS = 120;
export const MAX_TIMING_SECONDS = 86400;
export const DEFAULT_KEEP_RUNS = 8;
export const DEFAULT_SCHEDULE_INTERVAL_MINUTES = 12 * 60;
export const MIN_SCHEDULE_INTERVAL_MINUTES = 1;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 365 * 24 * 60;

export function defaultAccountRecord(account) {
  return {
    pin: account.pin,
    score: null,
    state: 'schedulable',
    stateReason: null,
    note: '',
    scoredAt: null,
    scoreContext: null,
    degradedStreak: 0, manualRetests: null, suspendedUntil: null, retestAt: null, retestError: null, testingOff: false,
    boost: null, boostError: null,
    limitEvidence: null, limitTiming: null,
    rateLimitAt: null,
    rateLimitPromptId: null,
    rateLimitModel: null,
    rateLimitResetAt: null,
    recoveryPending: false,
    recoveryDueAt: null,
    recoveryAttempts: 0,
    recoveryLastAttemptAt: null,
    recoveryInFlightRunId: null,
    recoveryLastError: null,
    gate: { ownedOff: false, reopened: false, applyError: null, lastAppliedAt: null, lastAction: null },
  };
}

export function defaultSchedule() {
  return {
    enabled: false, intervalMinutes: DEFAULT_SCHEDULE_INTERVAL_MINUTES, targets: [], modelId: '', effort: null, count: 1, promptId: PROMPT_ID,
    nextRunAt: null, lastRunAt: null, lastError: null, lastCycleId: 0,
  };
}

export function defaultRecovery() {
  return { enabled: true, modelId: '', effort: null, lastRunAt: null, lastError: null };
}

export function defaultState() {
  return { version: 1, paused: false, settings: { ...rotationDefaults, promptId: PROMPT_ID, threshold: DEFAULT_THRESHOLD, concurrency: DEFAULT_CONCURRENCY, minSeconds: DEFAULT_MIN_SECONDS, maxSeconds: DEFAULT_MAX_SECONDS }, schedule: defaultSchedule(), recovery: defaultRecovery(), accounts: {}, runs: [] };
}

export function normaliseState(raw) {
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  state.version = 1;
  state.paused = state.paused === true;
  state.settings = state.settings && typeof state.settings === 'object' ? state.settings : {};
  const n = Number(state.settings.threshold);
  state.settings.threshold = Number.isInteger(n) && n >= 0 && n <= 100 ? n : DEFAULT_THRESHOLD;
  const integerInRange = (value, min, max, fallback) => Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  state.settings.concurrency = integerInRange(state.settings.concurrency, 1, MAX_CONCURRENCY, DEFAULT_CONCURRENCY);
  // v0.4.1 stored a ± tolerance around an expected duration. Both boundaries
  // become explicit inclusive limits; legacy values already in seconds.
  const legacyExpected = integerInRange(state.settings.expectedSeconds, 1, 3600, 90);
  const legacyTolerance = integerInRange(state.settings.toleranceSeconds, 0, 3600, 30);
  let minSeconds = integerInRange(state.settings.minSeconds, 0, MAX_TIMING_SECONDS, Math.max(0, legacyExpected - legacyTolerance));
  let maxSeconds = integerInRange(state.settings.maxSeconds, 1, MAX_TIMING_SECONDS, Math.min(MAX_TIMING_SECONDS, legacyExpected + legacyTolerance));
  if (minSeconds > maxSeconds) { minSeconds = DEFAULT_MIN_SECONDS; maxSeconds = DEFAULT_MAX_SECONDS; }
  state.settings = { threshold: state.settings.threshold, concurrency: state.settings.concurrency, minSeconds, maxSeconds,
    promptId: testPromptId(state.settings.promptId), ...rotationSettings(state.settings) };
  state.settings = withPreset(state.settings);
  const savedSchedule = state.schedule && typeof state.schedule === 'object' && !Array.isArray(state.schedule) ? state.schedule : {};
  const targets = Array.isArray(savedSchedule.targets)
    ? [...new Set(savedSchedule.targets.filter(pin => typeof pin === 'string' && pin.length > 0 && pin.length <= 512))]
    : [];
  const modelId = typeof savedSchedule.modelId === 'string' ? savedSchedule.modelId.slice(0, 256) : '';
  const timestamp = (value) => Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
  state.schedule = {
    enabled: savedSchedule.enabled === true && targets.length > 0 && modelId.length > 0,
    // v0.4.0 stored integer hours. Preserve those saved schedules in minutes.
    intervalMinutes: Number.isInteger(savedSchedule.intervalMinutes)
      ? integerInRange(savedSchedule.intervalMinutes, MIN_SCHEDULE_INTERVAL_MINUTES, MAX_SCHEDULE_INTERVAL_MINUTES, DEFAULT_SCHEDULE_INTERVAL_MINUTES)
      : Number.isInteger(savedSchedule.intervalHours) && savedSchedule.intervalHours >= 1 && savedSchedule.intervalHours <= 8760
        ? savedSchedule.intervalHours * 60 : DEFAULT_SCHEDULE_INTERVAL_MINUTES,
    targets, modelId,
    promptId: testPromptId(savedSchedule.promptId),
    effort: typeof savedSchedule.effort === 'string' && savedSchedule.effort ? savedSchedule.effort.slice(0, 128) : null,
    count: integerInRange(savedSchedule.count, 1, 10, 1),
    nextRunAt: timestamp(savedSchedule.nextRunAt),
    lastRunAt: timestamp(savedSchedule.lastRunAt),
    lastError: typeof savedSchedule.lastError === 'string' && savedSchedule.lastError ? savedSchedule.lastError.slice(0, 500) : null,
    lastCycleId: Number.isInteger(savedSchedule.lastCycleId) && savedSchedule.lastCycleId >= 0 ? savedSchedule.lastCycleId : 0,
  };
  state.schedule = withPreset(state.schedule);
  if (retiredPrompt(savedSchedule.promptId)) {
    state.schedule.enabled = false;
    state.schedule.nextRunAt = null;
    state.schedule.lastError = '原测评方式已停用，请重新选择周期测评方式后启用';
  }
  const savedRecovery = state.recovery && typeof state.recovery === 'object' && !Array.isArray(state.recovery) ? state.recovery : {};
  state.recovery = {
    enabled: savedRecovery.enabled !== false,
    modelId: typeof savedRecovery.modelId === 'string' ? savedRecovery.modelId.slice(0, 256) : '',
    effort: typeof savedRecovery.effort === 'string' && savedRecovery.effort ? savedRecovery.effort.slice(0, 128) : null,
    lastRunAt: timestamp(savedRecovery.lastRunAt),
    lastError: typeof savedRecovery.lastError === 'string' && savedRecovery.lastError ? savedRecovery.lastError.slice(0, 500) : null,
  };
  // An empty model is the "auto" choice: inherit the account's latest test.
  if (!state.recovery.modelId) state.recovery.effort = null;

  state.accounts = state.accounts && typeof state.accounts === 'object' && !Array.isArray(state.accounts) ? state.accounts : {};
  state.runs = Array.isArray(state.runs) ? state.runs : [];
  for (const [pin, rec] of Object.entries(state.accounts)) {
    if (!rec || typeof rec !== 'object') { delete state.accounts[pin]; continue; }
    if (typeof rec.pin !== 'string') rec.pin = pin;
    if (!['schedulable', 'degraded'].includes(rec.state)) rec.state = 'schedulable';
    if (!(typeof rec.score === 'number' && Number.isFinite(rec.score))) rec.score = null;
    if (rec.score !== null && (rec.score < 0 || rec.score > 100 || !Number.isInteger(rec.score))) rec.score = null;
    if (typeof rec.note !== 'string') rec.note = '';
    rec.degradedStreak = integerInRange(rec.degradedStreak, 0, Number.MAX_SAFE_INTEGER, 0);
    rec.manualRetests = rec.state === 'degraded' && rec.scoreContext?.model && rec.degradedStreak > 0
      ? integerInRange(rec.manualRetests, 0, Number.MAX_SAFE_INTEGER, null) : null;
    rec.suspendedUntil = rec.state === 'degraded' ? timestamp(rec.suspendedUntil) : null;
    rec.retestAt = timestamp(rec.retestAt) ?? rec.suspendedUntil;
    rec.retestError = typeof rec.retestError === 'string' ? rec.retestError.slice(0, 280) : null;
    rec.testingOff = rec.testingOff === true;
    rec.boost = validBoost(rec.boost) ? rec.boost : null;
    rec.boostError = typeof rec.boostError === 'string' ? rec.boostError.slice(0, 280) : null;
    // Before 0.9.3 the original error was discarded and every 429 counted as
    // quota. Retain history, but do not keep skipping or probing on that basis.
    if (!rec.limitEvidence && rec.rateLimitAt) {
      rec.rateLimitAt = rec.rateLimitResetAt = rec.recoveryLastError = null;
    }
    if (retiredPrompt(rec.rateLimitPromptId)) {
      rec.rateLimitAt = rec.rateLimitResetAt = rec.recoveryInFlightRunId = null;
      rec.limitEvidence = rec.limitTiming = null;
      rec.recoveryLastError = '原测评方式已停用，已取消限额复测';
    }
    rec.rateLimitAt = Number.isFinite(rec.rateLimitAt) && rec.rateLimitAt > 0 ? Math.floor(rec.rateLimitAt) : null;
    rec.rateLimitPromptId = rec.rateLimitAt ? testPromptId(rec.rateLimitPromptId) : null;
    if (!rec.rateLimitAt || typeof rec.rateLimitModel !== 'string') rec.rateLimitModel = null;
    rec.rateLimitResetAt = Number.isFinite(rec.rateLimitResetAt) && rec.rateLimitResetAt > 0 ? Math.floor(rec.rateLimitResetAt) : null;
    rec.recoveryPending = Boolean(rec.rateLimitAt && rec.recoveryPending && state.recovery.enabled);
    rec.recoveryDueAt = rec.recoveryPending ? timestamp(rec.recoveryDueAt) ?? rec.rateLimitResetAt ?? rec.rateLimitAt : null;
    rec.recoveryAttempts = Number.isInteger(rec.recoveryAttempts) && rec.recoveryAttempts >= 0 ? rec.recoveryAttempts : 0;
    rec.recoveryLastAttemptAt = Number.isFinite(rec.recoveryLastAttemptAt) && rec.recoveryLastAttemptAt > 0 ? Math.floor(rec.recoveryLastAttemptAt) : null;
    rec.recoveryInFlightRunId = rec.rateLimitAt && typeof rec.recoveryInFlightRunId === 'string' && rec.recoveryInFlightRunId ? rec.recoveryInFlightRunId.slice(0, 80) : null;
    rec.recoveryLastError = typeof rec.recoveryLastError === 'string' && rec.recoveryLastError ? rec.recoveryLastError.slice(0, 500) : null;
    rec.gate = rec.gate && typeof rec.gate === 'object' ? rec.gate : {};
    rec.gate.ownedOff = Boolean(rec.gate.ownedOff);
    rec.gate.reopened = Boolean(rec.gate.reopened);
    rec.gate.applyError = typeof rec.gate.applyError === 'string' ? rec.gate.applyError : null;
    rec.gate.lastAppliedAt = Number.isFinite(rec.gate.lastAppliedAt) ? rec.gate.lastAppliedAt : null;
    rec.gate.lastAction = rec.gate.lastAction === 'off' || rec.gate.lastAction === 'on' ? rec.gate.lastAction : null;
  }
  // Preserve historical verdicts. Pre-preset batches could repeat the same pin.
  const started = new Set();
  const batchKey = r => JSON.stringify([r.batchId, r.accountPin]);
  for (const r of state.runs) {
    if (r?.batchId && (r.startedAt || ['running', 'done', 'failed'].includes(r.status)) &&
        testPromptId(r.promptId) === FINGERPRINT_ID) started.add(batchKey(r));
  }
  for (const run of state.runs) {
    if (!run || typeof run !== 'object' || typeof run.id !== 'string') continue;
    if (!['queued', 'running', 'done', 'failed', 'cancelled'].includes(run.status)) run.status = 'failed';
    // Migrate pending work only. Finished reports retain the original two checks.
    if (run.status === 'queued' && run.promptId === LEGACY_DUAL_ID) run.promptId = testPromptId(run.promptId);
    if (run.status === 'queued' && run.promptId === FINGERPRINT_ID) {
      run.effort = DUBIAS.effort;
      if (run.batchId && started.has(batchKey(run))) {
        run.status = 'cancelled';
        run.error = 'Dubias 每轮每账号仅检测一次，已取消旧批次的重复任务';
      } else if (run.batchId) started.add(batchKey(run));
    }
    if (run.status === 'queued' && retiredPrompt(run.promptId)) {
      run.status = 'cancelled';
      run.error = '原测评方式已停用，未发送请求';
    }
    if (typeof run.content !== 'string') run.content = null;
    if (typeof run.error !== 'string') run.error = null;
    if (run.failureKind === 'rate_limit' && !run.limitEvidence) {
      run.failureKind = 'unverified';
      run.error = run.status === 'cancelled' ? '旧版根据当时的限额标记跳过测试' : '旧版标记，未保留原始原因，无法确认是否达到用量上限';
    }
    if (!['rate_limit', 'unverified', 'busy', 'throttled'].includes(run.failureKind)) run.failureKind = null;
    if (run.source === 'recovery' && run.status === 'queued' && !state.accounts[run.accountPin]?.rateLimitAt) {
      run.status = 'cancelled';
      run.error = '当前没有已确认的限额标记，取消自动复测';
    }
    if (!['timing', 'keyword', 'manual', 'joint'].includes(run.reviewSource)) run.reviewSource = null;
  }
  return state;
}

export function pruneRuns(state, keep = DEFAULT_KEEP_RUNS) {
  const grouped = new Map();
  for (const run of state.runs) {
    if (!grouped.has(run.accountPin)) grouped.set(run.accountPin, []);
    grouped.get(run.accountPin).push(run);
  }
  const kept = new Set();
  for (const runs of grouped.values()) {
    const finished = runs.filter(r => r.status !== 'running' && r.status !== 'queued');
    finished.reverse().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    finished.slice(0, keep).forEach(r => kept.add(r.id));
    const referenced = state.accounts[runs[0].accountPin]?.scoreContext?.runId;
    if (referenced) kept.add(referenced);
  }
  // Never prune a run that is currently queued/running.
  for (const run of state.runs) if (run.status === 'queued' || run.status === 'running') kept.add(run.id);
  if (state.runs.length > kept.size) state.runs = state.runs.filter((run) => kept.has(run.id));
  return state;
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, 'state.json');
    this.state = null;
    this.writeChain = Promise.resolve();
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    let raw = null;
    try { raw = await readFile(this.stateFile, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    this.state = raw === null ? defaultState() : normaliseState(JSON.parse(raw));
    return this.state;
  }

  save() {
    const next = this.writeChain.then(async () => {
      const json = JSON.stringify(this.state, null, 2);
      const tmp = this.stateFile + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
      await writeFile(tmp, json, { encoding: 'utf8', mode: 0o600 });
      try { await chmod(tmp, 0o600); } catch {}
      try { await rename(tmp, this.stateFile); }
      catch (error) {
        if (error.code === 'EEXIST' || error.code === 'EPERM') {
          await rm(this.stateFile, { force: true });
          await rename(tmp, this.stateFile);
        } else { try { await rm(tmp, { force: true }); } catch {} throw error; }
      }
      try { await chmod(this.stateFile, 0o600); } catch {}
    });
    this.writeChain = next.catch(() => {});
    return next;
  }
}

export function adminSecretPath(dataDir) { return path.join(dataDir, 'secrets.json'); }

export async function readAdminSecret(dataDir) {
  try {
    const raw = JSON.parse(await readFile(adminSecretPath(dataDir), 'utf8'));
    return typeof raw.adminKey === 'string' && raw.adminKey ? raw.adminKey : '';
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export async function writeAdminSecret(dataDir, adminKey) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = adminSecretPath(dataDir);
  if (!adminKey) { await rm(file, { force: true }); return; }
  const tmp = file + '.' + process.pid + '.tmp';
  await writeFile(tmp, JSON.stringify({ adminKey }) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { await chmod(tmp, 0o600); } catch {}
  try { await rename(tmp, file); }
  catch (error) {
    if (error.code === 'EEXIST' || error.code === 'EPERM') { await rm(file, { force: true }); await rename(tmp, file); }
    else throw error;
  }
  try { await chmod(file, 0o600); } catch {}
}
