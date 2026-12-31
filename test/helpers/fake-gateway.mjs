import http from 'node:http';
import { listenHTTP } from './ports.mjs';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(null);
      try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

export async function startFakeGateway({ accounts, adminKey = 'test-admin-key' } = {}) {
  const state = {
    accounts: structuredClone(accounts || []),
    providers: [{ id: 'codex', maxConcurrency: 3, pluginConcurrency: 0, accountConcurrency: { 'a@example.com': 2 } }],
    concurrencyCalls: [],
    quotaCalls: [], quotas: [],
    chatCalls: [],
    probeCalls: [],
    adminCalls: [],
    adminAttempts: [],
    routeCalls: [],
  };
  let chatHandler = null;
  let probeHandler = null;
  let routeHandler = null;
  let concurrencyHandler = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if ((req.method === 'GET' && url.pathname === '/v1/magpie/admin/providers') ||
          (req.method === 'POST' && url.pathname === '/v1/magpie/admin/provider/accountconcurrency')) {
        const body = req.method === 'POST' ? await readBody(req) : null;
        const call = { method: req.method, body, authorization: req.headers.authorization || '' };
        state.concurrencyCalls.push(call);
        res.setHeader('content-type', 'application/json');
        if (call.authorization !== 'Bearer ' + adminKey) {
          res.writeHead(401).end(JSON.stringify({ error: 'bad admin key' }));
          return;
        }
        if (concurrencyHandler) {
          await concurrencyHandler(call, res);
          if (res.headersSent || res.destroyed) return;
        }
        if (req.method === 'GET') {
          res.end(JSON.stringify({ providers: state.providers }));
          return;
        }
        const { id, account, limit } = body || {};
        const provider = state.providers.find(p => p.id === id);
        if (!provider || !state.accounts.some(a => a.provider === id && a.user === account)) {
          res.writeHead(404).end(JSON.stringify({ error: 'no such account' }));
          return;
        }
        if (limit !== null && (!Number.isInteger(limit) || limit < 0)) {
          res.writeHead(400).end(JSON.stringify({ error: 'invalid limit' }));
          return;
        }
        provider.accountConcurrency ??= {};
        if (limit === null) delete provider.accountConcurrency[account];
        else provider.accountConcurrency[account] = limit;
        const lane = state.lanes?.[id + '@' + account.toLowerCase()];
        if (lane) lane.limit = limit ?? provider.maxConcurrency;
        res.end('{}');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/magpie/concurrency' && (state.lanes || state.active)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'concurrency', data: state.lanes || {}, active: state.active || [] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const data = state.accounts.flatMap(a => a.models.map(m => ({ id: m.id, modalities: { input: state.inputs || ['text', 'audio'] } })));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/magpie/quotas') {
        state.quotaCalls.push({ url: req.url, authorization: req.headers.authorization });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: state.quotas }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/responses') {
        const call = { headers: req.headers, body: await readBody(req) };
        state.probeCalls.push(call);
        if (probeHandler) await probeHandler(call, res);
        else res.writeHead(503).end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/magpie/accounts') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: state.accounts }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/magpie/usage/requests' && state.usage) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ rows: state.usage(url.searchParams) }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/magpie/route') {
        state.routeCalls.push({ session: url.searchParams.get('session') || '', at: Date.now() });
        if (routeHandler) { await routeHandler(req, res, url); return; }
        res.writeHead(404, {'content-type': 'application/json'});
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = await readBody(req);
        const call = { headers: req.headers, body };
        state.chatCalls.push(call);
        if (chatHandler) { await chatHandler(call, res); return; }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'x-magpie-provider': 'codex',
          'x-magpie-model': body.model,
        });
        const n = state.chatCalls.length;
        const html = '<!doctype html><html><body><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="orange"/></svg><p>fake pelican ' + n + '</p></body></html>';
        const fence = String.fromCharCode(96).repeat(3);
        const answer = 'Here is the pelican.\n\n' + fence + 'html\n' + html + '\n' + fence + '\n';
        const cut = Math.floor(answer.length / 2);
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: answer.slice(0, cut) } }] }) + '\n\n');
        await new Promise((resolve) => setTimeout(resolve, 5));
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: answer.slice(cut), reasoning_content: 'hidden reasoning' }, finish_reason: 'stop' }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 22, total_tokens: 33 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const admin = /^\/v1\/magpie\/admin\/login\/(on|off)$/.exec(url.pathname);
      if (req.method === 'POST' && admin) {
        const action = admin[1];
        const body = await readBody(req);
        const auth = req.headers.authorization || '';
        state.adminAttempts.push({ action, body, authorization: auth });
        if (auth !== 'Bearer ' + adminKey) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad admin key' }));
          return;
        }
        if (action === 'off' && body.hours !== 0) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'expected hours:0' }));
          return;
        }
        const account = state.accounts.find((a) => a.provider === body.agent && a.user === body.user);
        if (!account) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'no such account' }));
          return;
        }
        account.on = action === 'on';
        state.adminCalls.push({ action, body, authorization: auth });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error?.stack || error) }));
      } else {
        try { res.end(); } catch {}
      }
    }
  });
  const port = await listenHTTP(server);
  return {
    url: 'http://127.0.0.1:' + port,
    state,
    adminKey,
    get chatCalls() { return state.chatCalls; },
    get concurrencyCalls() { return state.concurrencyCalls; },
    get adminCalls() { return state.adminCalls; },
    get adminAttempts() { return state.adminAttempts; },
    get accounts() { return state.accounts; },
    account(pin) { return state.accounts.find((a) => (a.pin || (a.provider + '/' + a.id)) === pin); },
    setOn(pin, on) {
      const account = state.accounts.find((a) => (a.pin || (a.provider + '/' + a.id)) === pin);
      if (!account) throw new Error('no account ' + pin);
      account.on = Boolean(on);
    },
    setChatHandler(fn) { chatHandler = fn; },
    setProbeHandler(fn) { probeHandler = fn; },
    setRouteHandler(fn) { routeHandler = fn; },
    setConcurrencyHandler(fn) { concurrencyHandler = fn; },
    get routeCalls() { return state.routeCalls; },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function sampleAccounts() {
  const m = (id, name, levels) => ({ id, display_name: name, reasoning_levels: levels });
  return [
    {
      provider: 'codex', providerName: 'Codex', id: 'acct-a', pin: 'codex/acct-a', kind: 'account',
      label: 'Codex A', user: 'a@example.com', plan: 'plus', on: true,
      models: [m('codex/gpt-5.5', 'GPT-5.5', ['low', 'medium', 'high']), m('codex/gpt-6.1-sol', 'GPT-6.1 Sol', ['high', 'xhigh'])],
    },
    {
      provider: 'codex', providerName: 'Codex', id: 'acct-b', pin: 'codex/acct-b', kind: 'account',
      label: 'Codex B', user: 'b@example.com', plan: 'pro', on: true,
      models: [m('codex/gpt-5.5', 'GPT-5.5', ['low', 'high', 'xhigh'])],
    },
    {
      provider: 'chatgpt-api', providerName: 'ChatGPT API', id: 'acct-c', pin: 'chatgpt-api/acct-c', kind: 'account',
      label: 'ChatGPT API C', user: 'c@example.com', plan: 'plus', on: true,
      models: [m('chatgpt-api/gpt-5.5', 'GPT-5.5', ['low', 'medium', 'high'])],
    },
    {
      provider: 'claude', providerName: 'Claude', id: 'acct-x', pin: 'claude/acct-x', kind: 'account',
      label: 'Claude X', user: 'x@example.com', plan: 'max', on: true,
      models: [m('claude/opus-5', 'Opus 5', ['high'])],
    },
    {
      provider: 'openai', providerName: 'OpenAI', id: 'key-1', pin: 'openai/key-1', kind: 'key',
      label: 'OpenAI key', on: true, models: [m('openai/gpt-5.5', 'GPT-5.5', ['high'])],
    },
  ];
}
