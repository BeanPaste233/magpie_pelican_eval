import test from 'node:test';
import assert from 'node:assert/strict';
import { waitFor } from './helpers/harness.mjs';
import { withTestPort } from './helpers/ports.mjs';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { startFakeGateway, sampleAccounts } from './helpers/fake-gateway.mjs';

test('packaged server hook uses MAGPIE_ADDR and applies scores at the threshold boundary', async (t) => {
  const fake = await startFakeGateway({ accounts: sampleAccounts(), adminKey: 'entry-admin' });
  await mkdir(path.join(process.cwd(), '.test-tmp'), { recursive: true });
  const dir = await mkdtemp(path.join(process.cwd(), '.test-tmp', 'entry-'));
  const saved = { addr: process.env.MAGPIE_ADDR, conf: process.env.MAGPIE_CONFIG_DIR, xdg: process.env.XDG_CONFIG_HOME, key: process.env.MAGPIE_PELICAN_ADMIN_KEY };
  process.env.MAGPIE_ADDR = '0.0.0.0:' + new URL(fake.url).port; // as in the official Docker compose example
  delete process.env.MAGPIE_CONFIG_DIR;
  process.env.XDG_CONFIG_HOME = dir; // Dockerfile: XDG_CONFIG_HOME=/config
  delete process.env.MAGPIE_PELICAN_ADMIN_KEY;
  const oldError = console.error;
  console.error = () => {};
  t.after(async () => {
    console.error = oldError;
    if (saved.addr === undefined) delete process.env.MAGPIE_ADDR; else process.env.MAGPIE_ADDR = saved.addr;
    if (saved.conf === undefined) delete process.env.MAGPIE_CONFIG_DIR; else process.env.MAGPIE_CONFIG_DIR = saved.conf;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.xdg;
    if (saved.key !== undefined) process.env.MAGPIE_PELICAN_ADMIN_KEY = saved.key;
    try { await globalThis[Symbol.for('magpie-pelican-eval.runtime')]?.close(); } catch {}
    delete globalThis[Symbol.for('magpie-pelican-eval.runtime')];
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { default: plugin } = await import('../index.mjs?entry=' + Date.now());
  assert.equal(typeof plugin.server, 'function');
  const port = await withTestPort((port) => Promise.all([plugin.server({}, { port }), plugin.server({}, { port })]));
  const runtime = globalThis[Symbol.for('magpie-pelican-eval.runtime')];
  assert.ok(runtime);
  assert.equal(runtime.dataDir, path.join(dir, 'magpie', 'pelican-eval'));
  assert.equal(runtime.baseUrl, fake.url); // 0.0.0.0 is normalised to the container's loopback
  assert.equal(runtime.port, port);
  const res = await fetch('http://127.0.0.1:' + port + '/api/state', { headers: { 'x-pelican-token': runtime.token } });
  assert.equal(res.status, 200);
  const state = await res.json();
  assert.deepEqual(state.accounts.map((a) => a.pin), ['codex/acct-a', 'codex/acct-b', 'chatgpt-api/acct-c']);
  assert.equal(state.adminConfigured, false);

  // Exercise the complete server hook as loaded from the release tarball,
  // with a dedicated key and account belonging only to this test gateway.
  const post = async (endpoint, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'x-pelican-token': runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(response.ok, result.error);
    return result;
  };
  await post('admin-key', { key: fake.adminKey });
  await post('settings', { minSeconds: 0, maxSeconds: 86400 });
  const created = await post('runs', { accounts: ['codex/acct-a'], modelId: 'codex/gpt-5.5', count: 1 });
  const [runId] = created.runIds;
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}`, { headers: { 'x-pelican-token': runtime.token } });
    return (await response.json()).status === 'done';
  });
  assert.equal((await post('scores', { runId, score: 59 })).apply.action, 'off');
  assert.equal(fake.account('codex/acct-a').on, false);
  assert.equal((await post('scores', { runId, score: 60 })).apply.action, 'on');
  assert.equal(fake.account('codex/acct-a').on, true);
  // One temporary hold while testing and one manual degradation.
  assert.deepEqual(fake.adminCalls.map((call) => call.action), ['off', 'on', 'off', 'on']);
  assert.equal(fake.account('codex/acct-b').on, true);
});
