import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { withTestPort } from './ports.mjs';
import { startFakeGateway, sampleAccounts } from './fake-gateway.mjs';
import { createEvalService } from '../../lib/service.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(fn, { timeout = 5000, interval = 20 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; last = value; }
    catch (error) { last = error; }
    await delay(interval);
  }
  throw new Error('waitFor timed out; last=' + (last && last.message ? last.message : JSON.stringify(last)));
}

export async function makeHarness(t, { adminKey = 'test-admin-key', accounts, runTimeoutMs = 5000, now, scheduleSweepMs, stateTimeoutMs, fetchImpl } = {}) {
  const fake = await startFakeGateway({ accounts: accounts ?? sampleAccounts(), adminKey: 'test-admin-key' });
  // Some Bun builds could not mkdtemp under the OS temp directory; a
  // workspace-local scratch directory works under both Node and Bun.
  const root = path.join(process.cwd(), '.test-tmp');
  await mkdir(root, { recursive: true });
  const dataDir = await mkdtemp(path.join(root, 'pelican-eval-test-'));
  const env = adminKey ? { MAGPIE_PELICAN_ADMIN_KEY: adminKey } : {};
  const logs = [];
  const svc = await createEvalService({ dataDir, port: 0, gatewayBase: fake.url, env, runTimeoutMs, now, scheduleSweepMs, stateTimeoutMs, fetchImpl, log: (...a) => logs.push(a.join(' ')) });
  await withTestPort((port) => svc.listen(port));
  const base = 'http://127.0.0.1:' + svc.port;
  const token = svc.token;

  async function request(pathname, body, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.token !== false) headers['x-pelican-token'] = token;
    const init = { method: body === undefined ? 'GET' : 'POST', headers };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + pathname, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json, text, headers: res.headers };
  }

  async function call(pathname, body, options) {
    const result = await request(pathname, body, options);
    if (result.status >= 400) throw new Error('HTTP ' + result.status + ': ' + (result.body?.error || result.text));
    return result.body;
  }

  async function getState() { return call('/api/state'); }

  async function waitRun(id) {
    return waitFor(async () => {
      const state = await getState();
      const run = state.runs.find((r) => r.id === id);
      return run && ['done', 'failed', 'cancelled'].includes(run.status) ? run : null;
    }, { timeout: 6000 });
  }

  t.after(async () => {
    try { await svc.close(); } catch {}
    try { await fake.close(); } catch {}
    await rm(dataDir, { recursive: true, force: true });
  });

  return { fake, svc, base, token, dataDir, logs, request, call, getState, waitRun };
}

export async function startRunAndWait(h, { accounts, modelId, effort, count }) {
  const created = await h.call('/api/runs', { accounts, modelId, effort: effort ?? null, count: count ?? 1 });
  const runs = [];
  for (const id of created.runIds) runs.push(await h.waitRun(id));
  return { created, runs };
}
