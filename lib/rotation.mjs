// Settings shared by the persisted state, the API and the scheduler.
export const rotationDefaults = Object.freeze({
  modelId: '', effort: null, count: 1, rolling: true, capacityProtection: true, reservePercent: 80, idleFirst: true, boostConcurrency: false,
  cooldownEnabled: true, firstRetryMinutes: 30, secondRetryMinutes: 120, streakLimit: 3, suspensionDays: 2,
});

export function rotationSettings(values, invalid = () => {}) {
  const result = { ...rotationDefaults };
  const bounds = { count: [1, 10], reservePercent: [0, 100], firstRetryMinutes: [1, 525600],
    secondRetryMinutes: [1, 525600], streakLimit: [1, 30], suspensionDays: [1, 365] };
  for (const key of Object.keys(result)) {
    if (!Object.hasOwn(values, key)) continue;
    const value = values[key];
    if (bounds[key]) {
      const [min, max] = bounds[key];
      if (!Number.isInteger(value) || value < min || value > max) { invalid(key, min + '–' + max + ' 的整数'); continue; }
    } else if (key === 'modelId' || key === 'effort') {
      if (key === 'effort' && (value === null || value === '')) continue;
      if (typeof value !== 'string' || value.length > (key === 'modelId' ? 256 : 128)) { invalid(key, '有效字符串'); continue; }
    } else if (typeof value !== 'boolean') { invalid(key, '开关值'); continue; }
    result[key] = value;
  }
  if (!result.modelId) result.effort = null;
  return result;
}

export function clearCooldown(rec) {
  rec.degradedStreak = 0;
  rec.manualRetests = null;
  rec.suspendedUntil = null;
  rec.retestAt = null;
  rec.retestError = null;
}

export function retryMinutes(rec, settings) {
  const first = rec.manualRetests == null ? rec.degradedStreak === 1 : rec.manualRetests === 0;
  return first ? settings.firstRetryMinutes : settings.secondRetryMinutes;
}

// Only a new scored test can extend a streak. Editing a score repeatedly
// must neither increment the count nor move an existing deadline.
export function recordVerdict(rec, run, settings, at, manualRetests = null) {
  if (rec.state === 'schedulable') return clearCooldown(rec);
  if (run.reviewSource === 'manual' && run.streakCounted && rec.degradedStreak) return;
  run.streakCounted = true;
  rec.degradedStreak++;
  // Manual testing counts completed follow-ups, excluding the triggering test.
  rec.manualRetests = manualRetests;
  rec.retestError = null;
  if (rec.suspendedUntil || (manualRetests ?? rec.degradedStreak) >= settings.streakLimit) {
    rec.suspendedUntil = at + settings.suspensionDays * 86_400_000;
    rec.retestAt = rec.suspendedUntil;
  } else {
    rec.retestAt = settings.cooldownEnabled ? at + retryMinutes(rec, settings) * 60_000 : null;
  }
}

// Compare seats which can actually serve the requested model. Count our
// temporary holds in the pool size so taking a seat cannot lower the floor.
export function capacityBlocked(accounts, records, target, modelId, percent) {
  if (!target.on || !percent || records[target.pin]?.rateLimitAt) return false;
  let size = 0, available = 0;
  for (const a of accounts) {
    if (!a.models.some(m => m.id === modelId)) continue;
    const r = records[a.pin];
    if (!a.on && !r?.testingOff && !r?.gate.ownedOff) continue;
    size++;
    if (a.on && !r?.rateLimitAt && !r?.testingOff) available++;
  }
  const reserve = Math.max(1, Math.min(size - 1, Math.ceil(size * percent / 100)));
  return available - 1 < reserve;
}

// Magpie exposes aggregate per-account lanes only on supporting hosts.
// A snapshot is a hint. No user session or in-flight request is modified.
export async function readConcurrency(baseUrl, fetchImpl) {
  try {
    const response = await fetchImpl(baseUrl + '/v1/magpie/concurrency', { redirect: 'error', signal: AbortSignal.timeout(1800) });
    if (!response.ok) { await response.body?.cancel(); return null; }
    return await response.json();
  } catch { return null; } // Not all Magpie versions expose this endpoint.
}

export function accountLane(data, account) {
  return data?.[account.provider + '@' + account.user.toLowerCase()] ?? data?.[account.pin];
}

export async function accountLanes(baseUrl, fetchImpl, accounts) {
  const lanes = new Map();
  const data = (await readConcurrency(baseUrl, fetchImpl))?.data;
  if (!data || typeof data !== 'object') return lanes;
  for (const a of accounts) {
    const lane = accountLane(data, a);
    if (lane && (lane.busy > 0 || lane.waiting > 0)) lanes.set(a.pin, lane);
  }
  return lanes;
}
