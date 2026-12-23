import os from 'node:os';
import path from 'node:path';

import { createEvalService } from './lib/service.mjs';
import { gatewayBaseFromEnv } from './lib/gateway.mjs';

const RUNTIME = Symbol.for('magpie-pelican-eval.runtime');

function configDir(env = process.env) {
  if (env.MAGPIE_CONFIG_DIR) return env.MAGPIE_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'magpie');
  return path.join(os.homedir(), '.config', 'magpie');
}

const STARTING = Symbol.for('magpie-pelican-eval.starting');

async function startService(requestedPort) {
  const dataDir = path.join(configDir(process.env), 'pelican-eval');
  const service = await createEvalService({
    dataDir,
    port: requestedPort,
    gatewayBase: gatewayBaseFromEnv(process.env),
    env: process.env,
  });
  try {
    await service.listen(requestedPort);
  } catch (error) {
    try { await service.close(); } catch {}
    console.error('[pelican-eval] 无法监听 127.0.0.1:' + requestedPort + '：' + (error?.message || error));
    throw error;
  }
  globalThis[RUNTIME] = service;
  console.error('[pelican-eval] 页面服务已监听 http://127.0.0.1:' + service.port + '/');
}

// Magpie loads this OpenCode-v1 provider-style plugin in its Bun plugin host.
// It exposes no model provider; the server hook starts the loopback page
// service and its worker. Every exported function is treated as a plugin, so
// helpers stay unexported.
export default {
  id: 'magpie-pelican-eval',
  server: async (_input, options = {}) => {
    const requestedPort = Number.isInteger(Number(options.port)) && Number(options.port) > 0
      ? Number(options.port) : 3491;
    // Multiple page opens can reach the server hook before listen completes.
    if (!globalThis[RUNTIME]?.server.listening) {
      globalThis[STARTING] ??= startService(requestedPort).finally(() => { delete globalThis[STARTING]; });
      await globalThis[STARTING];
    }
    if (globalThis[RUNTIME].port !== requestedPort) throw new Error('页面服务端口已变更，请重启插件宿主');
    return {};
  },
};
