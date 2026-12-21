import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { startFakeGateway, sampleAccounts } from './helpers/fake-gateway.mjs';

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test('index.mjs server hook starts the page service through MAGPIE_ADDR', async (t) => {
  const fake = await startFakeGateway({ accounts: sampleAccounts(), adminKey: 'entry-admin' });
  await mkdir(path.join(process.cwd(), '.test-tmp'), { recursive: true });
  const dir = await mkdtemp(path.join(process.cwd(), '.test-tmp', 'entry-'));
  const port = await freePort();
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
  await plugin.server({}, { port });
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
});
