import { CHATGPT_PROVIDERS } from './gateway.mjs';

// Magpie QuotaSpan values are percentages, independent of routing and test scores.
const labels = new Map([
  ['5h', '5 小时'], ['5hours', '5 小时'], ['5小时', '5 小时'],
  ['week', '周额度'], ['weekly', '周额度'], ['7days', '周额度'], ['7d', '周额度'], ['1week', '周额度'],
  ['168hours', '周额度'], ['168h', '周额度'], ['7天', '周额度'], ['周额度', '周额度'],
  ['day', '日额度'], ['daily', '日额度'], ['1days', '日额度'], ['1day', '日额度'], ['24hours', '日额度'],
  ['monthly', '月额度'], ['month', '月额度'], ['spendinglimit', '支出上限'], ['allowance', '套餐额度'],
]);

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function windowInfo(w) {
  // An image allowance, a credit wallet or a text-only field isn't a chat window.
  if (!w || w.lane || w.aside || w.text || w.group || w.balance != null || typeof w.name !== 'string') return null;
  const name = w.name.toLowerCase().replace(/\s+/g, '');
  const span = /^(\d{1,3})(hours?|days?|h|d)$/.exec(name);
  const label = labels.get(name) || (span && `${span[1]} ${span[2][0] === 'h' ? '小时' : '天'}`);
  if (!label) return null;
  const resetsAt = timestamp(w.resetsAt);
  // After a reset Magpie may expose a synthetic 100 until the next reading.
  if (w.notReadSince) return { label, pending: true };
  if (w.unlimited === true) return { label, unlimited: true };
  const remaining = w.remaining ?? (Number.isFinite(w.used) ? 100 - w.used : null);
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null;
  return { label, remaining, resetsAt, credits: w.credits === true };
}

function unique(index, key, value) {
  if (key) index.set(key, index.has(key) ? null : value);
}

function login(account) {
  const user = typeof account.user === 'string' && account.user.trim().toLowerCase();
  return user ? `${account.provider}/${user}` : '';
}

// Prefer an exact pin. Legacy reports only identify accounts by provider and login.
export function quotaIndex(data, accounts) {
  const byPin = new Map(accounts.map(a => [a.pin, a]));
  const byLogin = new Map();
  for (const a of accounts) unique(byLogin, login(a), a);
  const matched = new Map();
  for (const card of data) {
    if (card?.kind !== 'subscription' || card.from || !CHATGPT_PROVIDERS.has(card.provider)) continue;
    const account = card.pin ? byPin.get(card.pin) : byLogin.get(login(card));
    if (!account || account.provider !== card.provider) continue;
    const windows = Array.isArray(card.windows) ? card.windows.map(windowInfo).filter(Boolean) : [];
    const readAt = timestamp(card.asOf) ?? timestamp(card.readAt);
    const failed = Boolean(card.error || card.readError);
    const status = windows.length ? (failed ? 'stale' : 'ok') : (failed ? 'unavailable' : 'missing');
    unique(matched, account.pin, { status, readAt, windows });
  }
  return matched;
}

export function createQuotaReader({ baseUrl, fetchImpl, now }) {
  let cache, pending;
  async function read(accounts, key) {
    try {
      // Kept only: no vendor request. holds=0 also avoids scanning the usage ledger.
      const response = await fetchImpl(baseUrl + '/v1/magpie/quotas?kept=1&holds=0', {
        method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(2500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const status = [401, 403].includes(response.status) ? 'denied' : 'unavailable';
        return { key, status, until: now() + 15000 };
      }
      const { data } = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid quota report');
      return { key, index: quotaIndex(data, accounts), status: 'missing', until: now() + 30000 };
    } catch {
      return { key, status: 'unavailable', until: now() + 15000 };
    }
  }

  return async (snapshot, refresh = false) => {
    const { accounts } = snapshot;
    if (!accounts.length) return snapshot;
    const key = JSON.stringify(accounts.map(a => [a.pin, a.user]));
    if (!snapshot.stale && (refresh || cache?.key !== key || now() >= cache.until)) {
      pending ??= read(accounts, key).then(result => { cache = result; }).finally(() => { pending = null; });
      // A slow quota read must not stall the queue, scoring or status polling.
      let timer;
      try { await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 150); })]); }
      finally { clearTimeout(timer); }
    }
    const current = cache?.key === key ? cache : null;
    const at = now();
    return { ...snapshot, accounts: accounts.map(a => {
      const q = current?.index?.get(a.pin);
      if (!q) return { ...a, quota: { status: current?.status || 'loading', windows: [] } };
      const windows = q.windows.map(w => w.resetsAt && w.resetsAt <= at ? { label: w.label, pending: true } : w);
      return { ...a, quota: { ...q, windows } };
    }) };
  };
}
