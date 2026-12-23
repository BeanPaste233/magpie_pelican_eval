import { GatewayError } from './gateway.mjs';

const clean = (value, secret) => {
  let s = String(value ?? '');
  if (secret) s = s.replaceAll(secret, '[redacted]');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > 500 ? s.slice(0, 500) + '…' : s;
};

const ADMIN_TIMEOUT_MS = 8_000;

// First release: only ChatGPT subscription accounts (kind=account).
// The official management action is POST /v1/magpie/admin/login/{off,on}.
// off with hours:0 means 'until turned on again'; no timer can silently undo
// a degraded verdict. This function never throws the admin key in its error.
export async function setAccountOnOff({
  baseUrl, adminKey, account, on, fetchImpl = globalThis.fetch, signal,
}) {
  if (!adminKey) throw new GatewayError('未配置本机管理 gateway key', { status: 401 });
  if (!account || account.kind !== 'account' || !account.provider || !account.user) {
    throw new GatewayError('该账号不能使用 login/off|on（需要订阅账号、provider 和 user）', { status: 400 });
  }
  const url = baseUrl + '/v1/magpie/admin/login/' + (on ? 'on' : 'off');
  const body = on
    ? { agent: account.provider, user: account.user }
    : { agent: account.provider, user: account.user, hours: 0 };
  let res;
  const requestSignal = signal || AbortSignal.timeout(ADMIN_TIMEOUT_MS);
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + adminKey,
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: requestSignal,
    });
  } catch (error) {
    throw new GatewayError('无法调用 Magpie 管理 API：' + clean(error?.message || error, adminKey), { status: 0 });
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch {}
    const suffix = text ? '：' + clean(text, adminKey) : '';
    throw new GatewayError('Magpie 管理 API 返回 HTTP ' + res.status + suffix, { status: res.status });
  }
  try { await res.body?.cancel?.(); } catch {}
  return { ok: true, status: res.status };
}
