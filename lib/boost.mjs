import { accountLane, readConcurrency } from './rotation.mjs';

// A temporary account limit is a persistent Magpie setting. The caller
// serializes all changes, including recovery, with account isolation.
const validLimit = n => Number.isInteger(n) && n >= 0 && n <= 1000;

export function validBoost(b) {
  return b && typeof b.provider === 'string' && typeof b.user === 'string' && b.user &&
    typeof b.baseUrl === 'string' && (b.original === null || validLimit(b.original)) &&
    validLimit(b.limit) && b.limit > 1 && (b.original === null || b.original + 1 === b.limit);
}

export function createBoostManager({ baseUrl, adminKey, fetchImpl, getFreshAccounts, save }) {
  async function admin(action, body) {
    if (!adminKey()) throw new Error('未配置管理密钥');
    let response;
    try {
      response = await fetchImpl(baseUrl + '/v1/magpie/admin/' + action, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + adminKey(), accept: 'application/json', 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.ok && !body) return await response.json();
      await response.body?.cancel();
    } catch { throw new Error('无法确认管理接口响应'); }
    // Do not include provider configuration or credentials in status/logs.
    if (!response.ok) throw new Error('管理接口返回 HTTP ' + response.status);
  }

  async function read(account) {
    const doc = await admin('providers');
    const provider = Array.isArray(doc?.providers) && doc.providers.find(p => p.id === account.provider);
    if (!provider || !account.user) throw new Error('找不到对应供应商或账号');
    const limits = provider.accountConcurrency ?? {};
    if (typeof limits !== 'object' || Array.isArray(limits)) throw new Error('并发配置格式无效');
    const key = account.user.toLowerCase();
    const original = Object.hasOwn(limits, key) ? limits[key] : null;
    const effective = original ?? provider.maxConcurrency ?? provider.pluginConcurrency ?? 0;
    if (!validLimit(effective)) throw new Error('无法读取有效并发上限');
    return { original, effective };
  }

  const write = (account, limit) => admin('provider/accountconcurrency', {
    id: account.provider, account: account.user, limit,
  });

  async function restore(rec) {
    const b = rec?.boost;
    if (!b) return true;
    try {
      if (b.baseUrl !== baseUrl) throw new Error('网关地址已改变');
      const account = (await getFreshAccounts()).find(a => a.pin === rec.pin);
      if (!account || account.provider !== b.provider || account.user !== b.user) throw new Error('原账号不可用');
      const { original: current } = await read(account);
      if (current === b.limit) {
        await write(account, b.original); // null restores inheritance, not a frozen copy
        if ((await read(account)).original !== b.original) throw new Error('上限还原未确认');
      } else if (current !== b.original) {
        // No compare-and-swap API. Do not overwrite a newer user change.
        rec.boostError = '并发设置已由其他操作修改，保留新设置';
      }
      rec.boost = null;
      if (current === b.limit || current === b.original) rec.boostError = null;
    } catch (error) {
      rec.boostError = '临时并发未恢复，等待重试：' + error.message;
    }
    await save();
    return !rec.boost;
  }

  async function raise(rec, account) {
    if (rec.boost) return false;
    try {
      const { original, effective } = await read(account);
      if (!effective) return true;
      // A request can finish or enter the queue while a login is isolated.
      const snapshot = await readConcurrency(baseUrl, fetchImpl);
      if (!snapshot?.data || Array.isArray(snapshot.data)) throw new Error('无法核实并发用量');
      const lane = accountLane(snapshot.data, account);
      if (lane?.waiting > 0) throw new Error('账号已有请求排队');
      if (!lane || lane.busy < effective) return true;
      if (effective >= 1000 || lane.busy !== effective || lane.limit !== effective) {
        throw new Error('并发上限有变化或已达最大值');
      }
      const limit = effective + 1;
      rec.boost = { provider: account.provider, user: account.user, baseUrl, original, limit };
      rec.boostError = null;
      // Persist the undo record before sending the write, including the case
      // where Magpie applies it but our connection closes before the reply.
      await save();
      await write(account, limit);
      if ((await read(account)).original !== limit) throw new Error('未确认新的并发上限');
      return true;
    } catch (error) {
      if (rec.boost && !await restore(rec)) return false;
      rec.boostError = '临时并发未生效，等待空闲：' + error.message;
      await save();
      return false;
    }
  }

  return { raise, restore };
}
