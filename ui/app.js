'use strict';
const TOKEN = window.__pelican_eval_token;
const $ = (sel) => document.querySelector(sel);

function syncTheme() {
  const root = document.documentElement;
  const initial = new URLSearchParams(location.search).get('theme');
  const system = matchMedia('(prefers-color-scheme: dark)');
  const followSystem = () => { root.dataset.theme = system.matches ? 'dark' : 'light'; };
  if (initial === 'dark' || initial === 'light') root.dataset.theme = initial;
  else {
    followSystem();
    system.addEventListener('change', followSystem);
  }
  if (window.parent === window) return;

  // Navigating from the launcher to this service replaces the Magpie bridge,
  // but the same iframe still receives pluginpages.js messages from its host.
  const colors = ['bg', 'card', 'pane', 'fg', 'fg-2', 'muted', 'line', 'accent', 'accent-soft', 'accent-fg', 'green', 'red', 'amber'];
  let sequence = 0;
  let pending;
  function requestTheme() {
    pending = `pelican-theme-${++sequence}`;
    window.parent.postMessage({ magpie: 1, method: 'theme', id: pending }, '*');
  }
  window.addEventListener('message', ({ source, data: msg }) => {
    if (source !== window.parent || msg?.magpie !== 1) return;
    if (msg.event === 'visibility' && msg.data?.visible) { requestTheme(); return; }
    const isReply = pending && msg.id === pending;
    if (msg.event !== 'theme' && !isReply) return;
    const theme = isReply ? msg.result : msg.data;
    if (typeof theme?.dark !== 'boolean') return;
    pending = null; // A newer push supersedes an outstanding query.
    system.removeEventListener('change', followSystem);
    root.dataset.theme = theme.dark ? 'dark' : 'light';
    root.toggleAttribute('data-magpie-wall', theme.wall === true);
    for (const key of colors) {
      const value = theme.tokens?.[key];
      if (typeof value === 'string' && CSS.supports('color', value)) root.style.setProperty('--' + key, value);
      else root.style.removeProperty('--' + key);
    }
  });
  requestTheme();
}

syncTheme();

const view = {
  data: null,
  selectedPins: new Set(),
  selectedRunId: null,
  selectedRun: null,
  accountsSig: '',
  expandedAccounts: new Set(),
  adminSource: undefined,
  runsSig: '',
  thresholdShown: null,
  refreshing: false,
  blind: false,
  creating: false,
  scheduleDirty: false,
  scheduleUnit: 'hours',
  recoveryDirty: false,
  recoverySig: '',
};

function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}
function setText(target, text, cls) {
  target.textContent = text || '';
  target.className = cls || '';
}

function formatTime(ms) {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  catch { return new Date(ms).toISOString(); }
}
function formatDuration(ms) {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return ms + ' ms';
  return (ms / 1000).toFixed(1) + ' s';
}
function usageText(usage) {
  if (!usage) return '—';
  const parts = [];
  if (usage.input !== null && usage.input !== undefined) parts.push('入 ' + usage.input);
  if (usage.output !== null && usage.output !== undefined) parts.push('出 ' + usage.output);
  if (usage.total !== null && usage.total !== undefined) parts.push('总 ' + usage.total);
  return parts.length ? parts.join(' · ') : '—';
}
function stateName(value) { return value === 'degraded' ? '降智' : '可调度'; }
function statusName(run) {
  if (run.failureKind === 'rate_limit') return '限额';
  if (run.status === 'queued') return '排队中';
  if (run.status === 'running') return '生成中';
  if (run.status === 'done') return run.reviewedAt ? ('已评分 · ' + run.reviewScore + ' 分') : '待评分';
  if (run.status === 'failed') return '失败';
  if (run.status === 'cancelled') return '已取消';
  return run.status;
}
function statusTone(run) {
  if (run.failureKind === 'rate_limit') return 'warn';
  if (run.status === 'failed') return 'bad';
  if (run.status === 'cancelled') return 'neutral';
  if (run.status === 'done') return run.reviewedAt ? 'neutral' : 'warn';
  return 'active';
}

let noticeTimer;
function showNotice(text, kind) {
  clearTimeout(noticeTimer);
  if (kind === 'info') noticeTimer = setTimeout(() => showNotice(''), 4500);
  const box = $('#notice');
  box.hidden = !text;
  box.className = 'notice' + (kind === 'info' ? ' info' : '');
  box.textContent = text || '';
}
function setInline(target, text, kind) {
  target.textContent = text || '';
  target.className = 'inline-status' + (kind ? ' ' + kind : '');
}

async function api(path, body) {
  const init = { method: body === undefined ? 'GET' : 'POST', headers: { 'x-pelican-token': TOKEN } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  // Relative to the page's current directory: under magpie web the service is
  // mounted behind a path prefix, so a leading / would escape the prefix.
  const target = path.startsWith('/') ? '.' + path : path;
  let res;
  try { res = await fetch(target, init); }
  catch (error) { throw new Error('无法连接插件本地服务：' + (error && error.message ? error.message : error)); }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error((data && data.error) || ('请求失败（HTTP ' + res.status + '）'));
  return data;
}

function toggleAdmin(open) {
  $('#admin-fields').hidden = !open;
  $('#admin-toggle').setAttribute('aria-expanded', String(open));
}

function renderHeader() {
  const data = view.data;
  $('#account-count').textContent = data.accounts.length;
  const source = data.adminConfigured ? data.adminSource : null;
  if (source === view.adminSource) return;
  view.adminSource = source;
  setText($('#admin-badge'), data.adminConfigured ? '管理密钥已配置' : '未配置密钥',
    'pill ' + (data.adminConfigured ? 'ok' : 'warn'));
  setInline($('#admin-status'), !data.adminConfigured ? '可测试和评分，暂不联动账号开关'
    : source === 'env' ? '来自环境变量' : '保存在本机');
  toggleAdmin(!data.adminConfigured);
}

function buildSelect(select, items, selectedValue, disabled) {
  select.replaceChildren();
  for (const item of items) {
    const opt = document.createElement('option');
    opt.value = item.value;
    opt.textContent = item.label;
    select.append(opt);
  }
  if (selectedValue !== undefined && selectedValue !== null && items.some((i) => i.value === selectedValue)) select.value = selectedValue;
  else select.value = items.length ? items[0].value : '';
  select.disabled = Boolean(disabled);
}

// Configuration comes first. Keep provider-qualified model IDs distinct even
// when two providers use the same display name.
function collectModels() {
  const models = new Map();
  for (const account of view.data?.accounts || []) {
    for (const m of account.models) {
      if (!models.has(m.id)) models.set(m.id, { name: m.name, levels: new Set() });
      for (const level of m.reasoningLevels) models.get(m.id).levels.add(level);
    }
  }
  return models;
}

function applyPickers() {
  if (!view.data) return;
  const model = $('#model-select');
  const effort = $('#effort-select');
  const models = collectModels();
  const items = [...models].map(([id, m]) => ({
    value: id, label: m.name && m.name !== id ? m.name + ' · ' + id : id,
  }));
  if (!models.size) items.push({ value: '', label: '暂无可用模型' });
  buildSelect(model, items, model.value, !models.size);
  const levels = models.get(model.value)?.levels || new Set();
  buildSelect(effort, [{ value: '', label: '默认' },
    ...[...levels].map((level) => ({ value: level, label: level }))], effort.value, !levels.size);
  renderAccountList();
}

function mismatch(account) {
  const id = $('#model-select').value;
  const model = account.models.find((m) => m.id === id);
  if (!model) return account.models.length ? '不支持当前模型' : '暂无可用模型';
  const effort = $('#effort-select').value;
  return effort && !model.reasoningLevels.includes(effort) ? '不支持当前思考等级' : '';
}

function updateStartButton() {
  const count = $('#run-count').valueAsNumber;
  const selected = view.selectedPins.size;
  const all = $('#select-all');
  const concurrency = view.data?.concurrency ?? 1;
  const off = view.data.accounts.filter((a) => view.selectedPins.has(a.pin) && !a.on).length;
  const offHint = off ? `（含 ${off} 个已关闭账号）` : '';
  const available = document.querySelectorAll('#account-list input:enabled').length;
  all.disabled = !available;
  all.checked = available > 0 && selected === available;
  all.indeterminate = selected > 0 && selected < available;
  const valid = $('#run-count').validity.valid;
  $('#start-btn').disabled = view.creating || !selected || !valid || !view.data;
  $('#run-hint').textContent = !valid ? '每个账号的测试次数须为 1–10 的整数。'
    : selected ? `已选 ${selected} 个账号${offHint}，共 ${selected * count} 次测试，最多同时运行 ${Math.min(selected * count, concurrency)} 项，将消耗真实额度。`
    : available ? `${available} 个账号匹配当前配置。当前并发上限 ${concurrency}，测试会消耗真实额度。`
    : '没有匹配的账号，请检查模型和思考等级。';
}

function gateInfo(account) {
  const g = account.gate || {};
  if (account.state === 'degraded') {
    if (g.reopened) return { tone: 'warn', text: '已被手动重新启用，插件不会自动关闭。', action: '重新应用' };
    if (account.on) return { tone: 'bad', text: g.applyError || '关闭未生效，账号仍在调度中。', action: '重试应用' };
    return { text: g.ownedOff ? '已退出调度，由本插件关闭' : '已退出调度，账号原本就已关闭' };
  }
  if (g.ownedOff && !account.on) return { tone: 'warn', text: g.applyError || '等待恢复账号开关', action: '重试恢复' };
  return { text: account.on ? '由 Magpie 正常调度' : '账号已手动关闭，插件不会自动开启' };
}

function renderAccountList() {
  const list = $('#account-list');
  const accounts = view.data.accounts;
  list.replaceChildren();
  if (!accounts.length) {
    list.append(node('div', 'empty', '未找到 ChatGPT 订阅账号，请先在 Magpie 登录 Codex 或 ChatGPT API。'));
  }
  for (const account of accounts) {
    const reason = mismatch(account);
    if (reason) view.selectedPins.delete(account.pin);
    const wrap = node('article', 'card account-item');
    const top = node('label', 'account-check');
    const cb = node('input');
    cb.type = 'checkbox';
    cb.value = account.pin;
    cb.disabled = Boolean(reason);
    cb.checked = view.selectedPins.has(account.pin);
    cb.setAttribute('aria-label', '选择账号 ' + account.label);
    cb.addEventListener('change', () => {
      if (cb.checked) view.selectedPins.add(account.pin); else view.selectedPins.delete(account.pin);
      setInline($('#run-feedback'), '');
      updateStartButton();
    });
    const who = node('span', 'identity');
    const name = node('strong', '', account.label || account.pin);
    name.title = account.pin;
    who.append(name, node('span', 'help', account.user || account.pin));
    const badges = node('span', 'account-badges');
    badges.append(node('span', 'pill ' + (account.state === 'degraded' ? 'bad' : 'ok'), stateName(account.state)));
    if (account.rateLimited) {
      const limitBadge = node('span', 'pill warn', '限额');
      const notes = [`最近触发限额：${formatTime(account.rateLimitAt)}`];
      if (account.rateLimitResetAt) notes.push(`重置提示：${formatTime(account.rateLimitResetAt)}`);
      if (account.recoveryPending) notes.push(`等待自动复测${account.recoveryDueAt ? '（预计 ' + formatTime(account.recoveryDueAt) + '）' : ''}`);
      if (account.recoveryInFlight) notes.push('正在自动复测，成功后清除限额标记');
      if (account.recoveryAttempts) notes.push(`已自动复测 ${account.recoveryAttempts} 次`);
      if (!view.data?.recovery?.enabled) notes.push('自动恢复复测已停用，可手动复测');
      notes.push('限额不会自动关闭账号或标为降智');
      limitBadge.title = notes.join('；');
      badges.append(limitBadge);
      if (account.recoveryInFlight) {
        const activeBadge = node('span', 'pill active', '自动复测中');
        activeBadge.title = '到达恢复检查时间，正在自动复测；成功后清除限额标记。';
        badges.append(activeBadge);
      } else if (account.recoveryPending) {
        const waitBadge = node('span', 'pill active', '等待自动复测');
        waitBadge.title = account.recoveryDueAt ? `预计 ${formatTime(account.recoveryDueAt)} 自动复测一次` : '等待自动复测一次';
        badges.append(waitBadge);
      }
    }
    top.append(cb, who, badges);
    const facts = node('div', 'facts');
    facts.append(node('span', '', [account.providerName || account.provider, account.plan].filter(Boolean).join(' · ')),
      node('span', 'switch ' + (account.on ? 'on' : 'off'), account.on ? 'On' : 'Off'),
      node('strong', 'score', account.score === null ? '未评分' : account.score + ' 分'));
    wrap.append(top, facts);
    const source = { override: '手动覆盖', restore: '已恢复', score: '按评分', timing: '耗时不合格 · 自动降智' }[account.stateReason];
    const c = account.scoreContext;
    const context = [source, c && (c.modelName || c.model), c && (c.effort || '默认')].filter(Boolean);
    if (context.length) wrap.append(node('p', 'help', context.join(' · ')));
    if (account.note) wrap.append(node('p', 'help note', '备注 ' + account.note));
    if (account.rateLimited && account.recoveryLastError) wrap.append(node('p', 'help error-text', '自动复测：' + account.recoveryLastError));
    const info = gateInfo(account);
    const gate = node('div', 'card-foot ' + (info.tone || ''));
    gate.append(node('span', '', info.text));
    if (info.action) {
      const btn = node('button', 'btn small', info.action);
      btn.addEventListener('click', () => reapplyAccount(account.pin, btn));
      gate.append(btn);
    }
    if (reason) gate.append(node('span', 'mismatch', reason));
    wrap.append(gate);
    list.append(wrap);
  }
  updateStartButton();
}

async function reapplyAccount(pin, button) {
  button.disabled = true;
  try {
    const result = await api('/api/apply', { accountPin: pin });
    const action = result && result.apply && result.apply.action;
    if (action === 'off') showNotice('账号已退出调度。', 'info');
    else if (action === 'on') showNotice('账号已恢复调度。', 'info');
    else if (action === 'failed' || action === 'unknown') showNotice('重试未成功；请看账号状态里的错误信息。');
    else showNotice('没有需要变动的官方账号状态。', 'info');
    await refreshState();
  } catch (error) {
    showNotice(error.message);
  } finally { button.disabled = false; }
}

function timingAssessment(run) {
  if (!run || run.status !== 'done' || run.durationMs === null || run.durationMs === undefined) return null;
  const min = view.data?.minSeconds ?? 60;
  const max = view.data?.maxSeconds ?? 120;
  const actual = run.durationMs < 1000 ? Math.round(run.durationMs) + ' 毫秒' : (run.durationMs / 1000).toFixed(1) + ' 秒';
  const inRange = run.durationMs >= min * 1000 && run.durationMs <= max * 1000;
  if (run.reviewSource === 'timing') {
    if (run.reviewScore === 0 && !inRange) {
      return { tone: 'bad', label: '耗时超限 · 已降智', reason: run.reviewReason || `耗时 ${actual}，不在合格范围 ${min}–${max} 秒内；已自动记 0 分并停止调度，可人工重新评分。` };
    }
    const why = run.reviewReason || `耗时 ${actual}，在合格范围 ${min}–${max} 秒内；自动默认评 60 分。`;
    return { tone: 'ok', label: '耗时合格 · 默认60分', reason: why + ' 可人工重新评分。' };
  }
  if (run.reviewSource === 'manual' || (!run.reviewSource && run.reviewedAt)) {
    if (!inRange) return { tone: 'neutral', label: '已人工复评', reason: `耗时 ${actual}，不在当前合格范围 ${min}–${max} 秒内；已保留人工评分 ${run.reviewScore} 分，不自动覆盖。` };
    return { tone: 'ok', label: '耗时合格 · 已人工复评', reason: `耗时 ${actual}，在当前合格范围 ${min}–${max} 秒内；当前为人工评分 ${run.reviewScore} 分。` };
  }
  if (!inRange) return { tone: 'warn', label: '耗时超限', reason: `耗时 ${actual}，不在合格范围 ${min}–${max} 秒内；等待自动判定。` };
  return { tone: 'ok', label: '耗时合格', reason: `耗时 ${actual}，在合格范围 ${min}–${max} 秒内；默认评 60 分。` };
}

function updateTimingHelp() {
  if (!view.data) return;
  const min = view.data.minSeconds;
  const max = view.data.maxSeconds;
  $('#timing-help').textContent = `耗时须在 ${min}–${max} 秒内（含边界）。超出范围自动评 0 分、标记降智并尝试停止该账号调度；范围内默认评 60 分。仍可人工重新评分。修改后自动保存，只影响之后完成的测试。`;
}



function formatElapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

function progressText(run) {
  if (run.status === 'queued') return '等待执行';
  if (run.status !== 'running') return '';
  const p = run.progress;
  const elapsed = formatElapsed(Date.now() - (run.startedAt || run.createdAt || Date.now()));
  if (!p || !p.dispatchedAt) return `正在启动请求 · 已用时 ${elapsed}`;
  const route = p.route;
  const chars = p.contentChars || 0;
  const thinking = p.reasoningChars || 0;
  if (chars > 0 && route?.done) return `模型响应已结束，正在保存 · 输出 ${chars} 字符`;
  if (chars > 0) return `正在接收输出 · ${chars} 字符 · 已用时 ${elapsed}`;
  if (thinking > 0) return `模型思考中 · 已接收 ${thinking} 字符思考 · 已用时 ${elapsed}`;
  if (route?.done) return route.failure ? `Magpie 本次尝试失败，正在返回错误 · 已用时 ${elapsed}` : 'Magpie 本次响应已结束，等待插件接收';
  if (route?.failure) return `Magpie 本次尝试失败，正在返回错误 · 已用时 ${elapsed}`;
  if (route) return `已路由至 ${route.model || run.model}${route.effort ? ' · ' + route.effort : ''} · 等待模型首字 · 已用时 ${elapsed}`;
  if (p.headersAt) return `Magpie 已开始响应 · 等待模型输出 · 已用时 ${elapsed}`;
  if (p.events > 0) return `Magpie 已建立流式响应 · 等待模型输出 · 已用时 ${elapsed}`;
  const status = p.routeStatus === 'unsupported' ? '已发送请求，等待模型响应'
    : p.routeStatus === 'unavailable' ? '暂时未能读取 Magpie 路由状态，请求仍在等待'
    : '已发送请求，等待 Magpie 返回路由状态';
  return `${status} · 已用时 ${elapsed}`;
}

function updateRunProgress() {
  for (const el of document.querySelectorAll('.run-progress')) {
    const run = view.data?.runs.find((r) => r.id === el.dataset.runId);
    el.textContent = run ? progressText(run) : '';
    el.title = run?.progress?.route?.failure || '';
  }
}

function actionButton(run) {
  const busy = run.status === 'queued' || run.status === 'running';
  const btn = node('button', 'btn small' + (run.status === 'done' ? ' tinted' : ''),
    busy ? '取消' : run.status === 'done' ? '查看 / 评分' : '查看');
  btn.addEventListener('click', () => busy ? cancelRun(run.id, btn) : loadRun(run.id));
  return btn;
}

function timingBadge(run) {
  const timing = timingAssessment(run);
  if (!timing) return null;
  const badge = node('span', 'pill ' + timing.tone, timing.label);
  badge.title = timing.reason;
  return badge;
}

function runProgressLine(run) {
  const progress = node('p', 'run-progress' + (run.status === 'running' ? ' active' : ''));
  progress.dataset.runId = run.id;
  progress.setAttribute('role', 'status');
  return progress;
}

function buildHistoryRow(run) {
  const row = node('div', 'history-run');
  row.dataset.runId = run.id;
  const info = node('div', 'history-info');
  const head = node('div', 'history-headline');
  head.append(node('span', 'history-time', formatTime(run.createdAt)),
    node('span', 'pill ' + statusTone(run), statusName(run)));
  if (run.source === 'schedule') head.append(node('span', 'pill neutral', '周期'));
  else if (run.source === 'recovery') head.append(node('span', 'pill active', '自动复测'));
  const timing = timingBadge(run);
  if (timing) head.append(timing);
  info.append(head);
  const detail = node('div', 'history-detail');
  detail.append(node('strong', '', run.modelName || run.model), node('span', 'level', run.effort || '默认'));
  const parts = [];
  if (run.durationMs != null) parts.push(formatDuration(run.durationMs));
  if (run.usage?.total != null) parts.push(run.usage.total + ' tokens');
  if (parts.length) detail.append(node('span', 'result-meta', parts.join(' · ')));
  detail.title = run.model;
  info.append(detail);
  const busy = run.status === 'queued' || run.status === 'running';
  if (busy) info.append(runProgressLine(run));
  if (run.error && run.failureKind !== 'rate_limit') info.append(node('p', 'result-error error-text', run.error));
  row.append(info, actionButton(run));
  return row;
}

function renderRuns() {
  const list = $('#runs-list');
  const runs = view.data.runs;
  const groups = new Map();
  for (const run of runs) {
    if (!groups.has(run.accountPin)) groups.set(run.accountPin, []);
    groups.get(run.accountPin).push(run);
  }
  const accountOrder = (view.data.accounts || []).map((a) => a.pin);
  const ordered = [...new Set([...accountOrder, ...groups.keys()])]
    .map((pin) => ({ pin, account: view.data.accounts.find((a) => a.pin === pin) || null, runs: groups.get(pin) || [] }))
    .filter((group) => group.runs.length);
  const pending = runs.filter((r) => r.status === 'done' && !r.reviewedAt).length;
  const active = runs.filter((r) => r.status === 'queued' || r.status === 'running').length;
  $('#run-total').textContent = ordered.length;
  $('#run-total').title = `${ordered.length} 个账号，共 ${runs.length} 条测试记录`;
  $('#run-summary').textContent = [`${runs.length} 条记录`, active && `${active} 项进行中`, pending && `${pending} 项待评分`].filter(Boolean).join(' · ');
  const toggle = $('#toggle-runs');
  const historyGroups = ordered.filter((group) => group.runs.length > 1);
  const allExpanded = historyGroups.length > 0 && historyGroups.every((group) => view.expandedAccounts.has(group.pin));
  toggle.hidden = historyGroups.length === 0;
  toggle.textContent = allExpanded ? '收起全部历史' : '展开全部历史';
  toggle.setAttribute('aria-expanded', String(allExpanded));
  list.replaceChildren();
  if (!runs.length) {
    list.append(node('div', 'empty', '暂无测试结果。在下方选择账号并开始测试，即可按账号查看结果和评分。'));
    return;
  }
  for (const group of ordered) {
    const { pin, account, runs: accountRuns } = group;
    const run = accountRuns[0];
    const older = accountRuns.slice(1);
    const entry = node('article', 'card result-entry');
    entry.dataset.pin = pin;
    const main = node('div', 'result-main');
    const identity = node('div', 'result-account');
    const title = node('div', 'result-title');
    title.append(node('h3', '', account?.label || run.accountLabel || pin));
    if (run.source === 'schedule') title.append(node('span', 'pill neutral', '周期'));
    else if (run.source === 'recovery') title.append(node('span', 'pill active', '自动复测'));
    identity.append(title);
    const accountMeta = [account?.user, account?.providerName || run.provider, account?.plan].filter(Boolean).join(' · ');
    if (accountMeta) identity.append(node('span', 'help', accountMeta));
    const outcome = node('div', 'result-outcome');
    const headline = node('div', 'result-headline');
    headline.append(node('span', 'pill ' + statusTone(run), statusName(run)));
    const timing = timingBadge(run);
    if (timing) headline.append(timing);
    outcome.append(headline);
    const facts = node('div', 'facts');
    facts.append(node('strong', '', run.modelName || run.model), node('span', 'level', run.effort || '默认'));
    const parts = [];
    if (run.durationMs != null) parts.push(formatDuration(run.durationMs));
    if (run.usage?.total != null) parts.push(run.usage.total + ' tokens');
    parts.push(formatTime(run.createdAt));
    facts.append(node('span', 'result-meta', parts.join(' · ')));
    facts.title = run.model;
    outcome.append(facts);
    const busy = run.status === 'queued' || run.status === 'running';
    if (busy) outcome.append(runProgressLine(run));
    if (run.error && run.failureKind !== 'rate_limit') outcome.append(node('p', 'result-error error-text', run.error));
    const action = node('div', 'result-action');
    action.append(actionButton(run));
    main.append(identity, outcome, action);
    entry.append(main);
    if (older.length) {
      const expanded = view.expandedAccounts.has(pin);
      const bar = node('div', 'result-history-head');
      const historyToggle = node('button', 'history-toggle');
      historyToggle.type = 'button';
      historyToggle.dataset.historyFor = pin;
      historyToggle.setAttribute('aria-expanded', String(expanded));
      const olderActive = older.filter((r) => r.status === 'queued' || r.status === 'running').length;
      historyToggle.textContent = `历史记录 ${older.length} 条` + (olderActive ? `（${olderActive} 项进行中）` : '');
      historyToggle.addEventListener('click', () => {
        if (view.expandedAccounts.has(pin)) view.expandedAccounts.delete(pin);
        else view.expandedAccounts.add(pin);
        renderRuns();
        list.querySelector(`[data-history-for="${CSS.escape(pin)}"]`)?.focus();
      });
      bar.append(historyToggle);
      entry.append(bar);
      if (expanded) {
        const history = node('div', 'result-history');
        for (const old of older) history.append(buildHistoryRow(old));
        entry.append(history);
      }
    }
    list.append(entry);
  }
  updateRunProgress();
}



async function cancelRun(id, button) {
  if (button) button.disabled = true;
  try { await api('/api/runs/' + encodeURIComponent(id) + '/cancel', {}); await refreshState(); }
  catch (error) { showNotice(error.message); if (button) button.disabled = false; }
}

function renderReviewMetaSection() {
  const run = view.selectedRun;
  if (!run) return;
  const meta = $('#review-meta');
  meta.replaceChildren();
  const add = (key, value) => {
    const dt = document.createElement('dt'); dt.textContent = key;
    const dd = document.createElement('dd'); dd.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    meta.append(dt, dd);
  };
  add('账号', view.blind ? '匿名账号' : (run.accountLabel || run.accountPin));
  add('来源', run.source === 'schedule' ? '周期测试' : run.source === 'recovery' ? '限额恢复自动复测' : '手动测试');
  add('服务商', run.provider);
  add('模型', (run.modelName || run.model) + (run.modelName && run.modelName !== run.model ? '（' + run.model + '）' : ''));
  add('思考等级', run.effort || '默认（未传）');
  add('状态', statusName(run));
  add('耗时', formatDuration(run.durationMs));
  const timing = timingAssessment(run);
  add('耗时判定', timing ? timing.reason : '—');
  add('用量', usageText(run.usage));
  add('完成原因', run.finishReason || '—');
  add('题面', run.promptId);
  if (run.responseProvider || run.responseModel) add('实际响应', [run.responseProvider, run.responseModel].filter(Boolean).join(' / '));
  if (run.error && run.failureKind !== 'rate_limit') add('错误', run.error);
}

function renderReview() {
  const run = view.selectedRun;
  if (!run) return;
  $('#review-title').textContent = run.failureKind === 'rate_limit' ? '账号限额' : run.status === 'done' ? '鹈鹕测试结果' : (run.status === 'failed' ? '测试失败' : '测试结果');
  $('#review-sub').textContent = run.id + ' · ' + formatTime(run.createdAt);
  renderReviewMetaSection();
  const limited = run.failureKind === 'rate_limit';
  setInline($('#review-status'), limited
    ? (run.source === 'recovery'
      ? '自动恢复复测仍触发限额，没有可评分的回答；已按新的重置时间重新等待，不会连续重试。'
      : '账号触发限额，本次没有可评分的回答，已标记为限额。到期会自动复测一次，也可手动复测，成功后清除标记。')
    : run.status === 'done'
      ? (run.reviewSource === 'timing' && run.reviewScore === 0
        ? '耗时不在允许范围，已自动评 0 分、标记降智并尝试停止调度；你可以修改评分后人工重新应用。'
        : '已按耗时门限自动评分；可修改分数和备注后保存，人工重新应用。')
      : run.status === 'failed' ? '测试失败：' + (run.error || '未知错误') + '。失败不改变任何账号评分或状态。'
      : run.status === 'cancelled' ? '测试已取消，不改变任何账号评分或状态。' : '测试尚未完成。',
    run.status === 'failed' && !limited ? 'error' : '');

  const frame = $('#review-preview');
  const noPreview = $('#review-no-preview');
  if (run.previewDocument) {
    frame.hidden = false;
    frame.srcdoc = run.previewDocument;
    noPreview.hidden = true;
  } else {
    frame.hidden = true;
    frame.srcdoc = '';
    noPreview.hidden = false;
    noPreview.textContent = run.status === 'done' ? '回答中没有提取到完整的 HTML 代码块；请查看原始回答并人工评分。' : '没有可预览的 HTML。';
  }
  $('#review-raw').textContent = run.failureKind === 'rate_limit' ? '（账号触发限额，没有返回回答正文。）' : (run.content || (run.error ? ('错误：' + run.error) : '（尚无回答正文）'));

  const form = $('#score-form');
  form.hidden = run.status !== 'done';
  $('#score-feedback').textContent = '';
  if (run.status === 'done') {
    const initial = run.reviewScore !== null && run.reviewScore !== undefined ? run.reviewScore : (view.data ? view.data.threshold : 60);
    $('#score-range').value = String(initial);
    $('#score-number').value = String(initial);
    $('#state-override').value = run.reviewOverride || '';
    const account = view.data ? view.data.accounts.find((a) => a.pin === run.accountPin) : null;
    $('#score-note').value = account && account.note ? account.note : '';
  }
}

async function loadRun(id) {
  try {
    const run = await api('/api/runs/' + encodeURIComponent(id));
    view.selectedRunId = id;
    view.selectedRun = run;
    const panel = $('#review-panel');
    panel.hidden = false;
    panel.showModal();
    renderReview();
    panel.scrollTop = 0;
  } catch (error) { showNotice('无法读取测试结果：' + error.message); }
}

function clearReview() {
  $('#review-panel').hidden = true;
  // Drop the document and its scripts. Reusing a hidden iframe can leave
  // the next preview with a zero-sized layout in Chromium.
  const frame = $('#review-preview');
  const blank = frame.cloneNode(false);
  blank.removeAttribute('srcdoc');
  blank.hidden = true;
  frame.replaceWith(blank);
  $('#review-raw').textContent = '';
  $('#review-panel details').open = false;
  view.selectedRunId = null;
  view.selectedRun = null;
}

function resetArmed(button) {
  if (button.dataset.armed === '1') {
    button.dataset.armed = '';
    if (button.dataset.idleLabel) button.textContent = button.dataset.idleLabel;
  }
  clearTimeout(button._armTimer);
}

function arm(button, label) {
  if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
  button.dataset.armed = '1';
  button.textContent = label;
  clearTimeout(button._armTimer);
  button._armTimer = setTimeout(() => resetArmed(button), 5000);
}

async function saveAdminKey() {
  const input = $('#admin-key');
  const key = input.value.trim();
  if (!key) { showNotice('请先粘贴管理密钥。'); input.focus(); return; }
  const button = $('#admin-save');
  button.disabled = true;
  try {
    await api('/api/admin-key', { key });
    input.value = '';
    await refreshState();
    toggleAdmin(false);
    showNotice('管理密钥已保存在本机。', 'info');
  } catch (error) { showNotice(error.message); }
  finally { button.disabled = false; }
}

async function clearAdminKey() {
  const button = $('#admin-clear');
  button.disabled = true;
  try {
    await api('/api/admin-key', { clear: true });
    await refreshState();
    $('#admin-key').value = '';
    showNotice('已清除本地密钥，环境变量不受影响。', 'info');
  } catch (error) { showNotice(error.message); }
  finally { button.disabled = false; }
}

async function startRun() {
  const count = Number($('#run-count').value);
  const modelId = $('#model-select').value;
  const effort = $('#effort-select').value || null;
  if (!view.selectedPins.size || !modelId || !Number.isInteger(count) || count < 1 || count > 10) return;
  view.creating = true;
  const button = $('#start-btn');
  button.disabled = true;
  setInline($('#run-feedback'), '正在创建测试…', '');
  try {
    await api('/api/runs', { accounts: [...view.selectedPins], modelId, effort, count });
    setInline($('#run-feedback'), '');
    await refreshState();
    $('#results').scrollIntoView({ block: 'nearest' });
  } catch (error) {
    setInline($('#run-feedback'), error.message, 'error');
  } finally {
    view.creating = false;
    updateStartButton();
  }
}

function scoreFromInputs() {
  const raw = String($('#score-number').value).trim();
  if (raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

async function submitScore() {
  if (!view.selectedRun || view.selectedRun.status !== 'done') return;
  const score = scoreFromInputs();
  if (score === null) { setInline($('#score-feedback'), '评分必须是 0–100 的整数。', 'error'); return; }
  const body = { runId: view.selectedRun.id, score, note: $('#score-note').value || '' };
  const override = $('#state-override').value;
  if (override) body.state = override;
  const save = $('#score-save');
  save.disabled = true;
  setInline($('#score-feedback'), '正在保存并应用…', '');
  try {
    const result = await api('/api/scores', body);
    await refreshState();
    if (view.selectedRunId !== body.runId) return;
    const updated = await api('/api/runs/' + encodeURIComponent(body.runId));
    if (view.selectedRunId !== body.runId) return;
    view.selectedRun = updated;
    renderReviewMetaSection();
    let message = '评分已保存。';
    if (result.apply && result.apply.action === 'off') message += ' 官方账号已关闭，退出调度。';
    else if (result.apply && result.apply.action === 'on') message += ' 官方账号已恢复 On，可重新参与调度。';
    else if (result.apply && result.apply.action === 'skip') message += ' 账号被手动开启，未自动关闭；可点「重新应用」。';
    else if (result.apply && (result.apply.action === 'failed' || result.apply.action === 'unknown')) message += ' 调度应用未成功，请看账号状态。';
    setInline($('#score-feedback'), message, result.apply && ['failed', 'unknown'].includes(result.apply.action) ? 'error' : 'ok');
  } catch (error) {
    setInline($('#score-feedback'), error.message, 'error');
    showNotice(error.message);
  } finally { save.disabled = false; }
}

async function saveThreshold(button) {
  const n = $('#threshold-input').valueAsNumber;
  if (!Number.isInteger(n) || n < 0 || n > 100) { setInline($('#threshold-feedback'), '阈值必须是 0–100 的整数。', 'error'); return; }
  if (view.data && n === view.data.threshold) { setInline($('#threshold-feedback'), '阈值没有变化。', ''); return; }
  if (button.dataset.armed !== '1') {
    arm(button, '确认应用');
    setInline($('#threshold-feedback'), '将按新阈值重算评分并同步账号开关。请在 5 秒内确认。', '');
    return;
  }
  resetArmed(button);
  button.disabled = true;
  try {
    const result = await api('/api/settings', { threshold: n });
    setInline($('#threshold-feedback'), `阈值已保存，${result.changed} 个账号的调度状态发生变化。`, 'ok');
    await refreshState();
    $('#threshold-input').value = $('#threshold-range').value = String(n);
    view.thresholdShown = n;
  } catch (error) { setInline($('#threshold-feedback'), error.message, 'error'); }
  finally { button.disabled = false; }
}

async function saveConcurrency(input) {
  const n = input.valueAsNumber;
  if (!Number.isInteger(n) || n < 1 || n > 10) {
    setInline($('#execution-feedback'), '并发数必须是 1–10 的整数。', 'error');
    input.value = String(view.data?.concurrency ?? 1);
    return;
  }
  if (view.data && n === view.data.concurrency) { setInline($('#execution-feedback'), ''); return; }
  input.disabled = true;
  try {
    const result = await api('/api/settings', { concurrency: n });
    view.data.concurrency = result.concurrency;
    setInline($('#execution-feedback'), '并发数已保存；会立即影响后续调度和空闲槽位。', 'ok');
    updateStartButton();
    await refreshState();
  } catch (error) { setInline($('#execution-feedback'), error.message, 'error'); input.value = String(view.data?.concurrency ?? 1); }
  finally { input.disabled = false; }
}

async function saveTiming() {
  const minInput = $('#min-seconds');
  const maxInput = $('#max-seconds');
  const minSeconds = minInput.valueAsNumber;
  const maxSeconds = maxInput.valueAsNumber;
  const validMin = Number.isInteger(minSeconds) && minSeconds >= 0 && minSeconds <= 86400;
  const validMax = Number.isInteger(maxSeconds) && maxSeconds >= 1 && maxSeconds <= 86400;
  if (!validMin || !validMax || minSeconds > maxSeconds) {
    const message = !validMin || !validMax
      ? '最短合格时间须为 0–86400 秒、最长合格时间须为 1–86400 秒的整数。'
      : '最长合格时间不能小于最短合格时间。';
    setInline($('#timing-feedback'), message, 'error');
    if (view.data) {
      minInput.value = String(view.data.minSeconds);
      maxInput.value = String(view.data.maxSeconds);
    }
    return;
  }
  if (view.data && minSeconds === view.data.minSeconds && maxSeconds === view.data.maxSeconds) {
    setInline($('#timing-feedback'), '');
    return;
  }
  minInput.disabled = true;
  maxInput.disabled = true;
  try {
    const result = await api('/api/settings', { minSeconds, maxSeconds });
    Object.assign(view.data, { minSeconds: result.minSeconds, maxSeconds: result.maxSeconds });
    setInline($('#timing-feedback'), '时间门限已保存。之后完成的测试按新范围自动判分；已有成绩不变。', 'ok');
    updateTimingHelp();
    renderRuns();
    if (view.selectedRun) renderReviewMetaSection();
    await refreshState();
  } catch (error) {
    setInline($('#timing-feedback'), error.message, 'error');
    if (view.data) {
      minInput.value = String(view.data.minSeconds);
      maxInput.value = String(view.data.maxSeconds);
    }
  } finally { minInput.disabled = false; maxInput.disabled = false; }
}



function recoveryModelLabel(id, models) {
  const m = models.get(id);
  if (!m) return id;
  return m.name && m.name !== id ? m.name + ' · ' + id : (m.name || id);
}

function renderRecoveryEffortOptions(models, selected = '') {
  const modelId = $('#recovery-model').value;
  const target = $('#recovery-effort');
  if (!modelId) {
    buildSelect(target, [{ value: '', label: '同上次测试' }], '', true);
    return;
  }
  const model = models.get(modelId);
  if (!model) {
    buildSelect(target, [{ value: selected || '', label: (selected || '默认') + '（当前不可用）' }], selected || '', true);
    return;
  }
  const levels = [...model.levels];
  buildSelect(target, [{ value: '', label: '默认' }, ...levels.map((level) => ({ value: level, label: level }))], selected, levels.length === 0);
}

function renderRecoveryInfo() {
  const recovery = view.data?.recovery;
  if (!recovery) return;
  const badge = $('#recovery-status');
  badge.textContent = recovery.enabled ? '已启用' : '未启用';
  badge.className = 'pill ' + (recovery.enabled ? 'ok' : 'neutral');
  const models = collectModels();
  const parts = ['每个恢复账号自动测 1 次'];
  if (recovery.modelId) {
    parts.push('模型：' + recoveryModelLabel(recovery.modelId, models));
    parts.push('思考等级：' + (recovery.effort || '默认'));
  } else {
    parts.push('模型：自动沿用该账号最近一次测试');
    parts.push('思考等级：同上次测试');
  }
  if (recovery.pendingCount) parts.push('等待 ' + recovery.pendingCount + ' 个账号');
  if (recovery.inFlightCount) parts.push('复测中 ' + recovery.inFlightCount + ' 个');
  $('#recovery-summary').textContent = parts.join(' · ');
  const notes = [];
  if (recovery.lastRunAt) notes.push('上次自动复测 ' + formatTime(recovery.lastRunAt));
  if (recovery.lastError) notes.push('最近提示：' + recovery.lastError);
  else if (!recovery.enabled) notes.push('已停用：到期不会自动测试，仍可手动复测。');
  else notes.push('保存后重启仍保留；到期巡检会自动运行，不依赖页面保持打开。');
  $('#recovery-last').textContent = notes.join(' · ');
  $('#recovery-last').className = 'help' + (recovery.lastError ? ' error-text' : '');
}

function syncRecoveryControls() {
  const recovery = view.data?.recovery;
  if (!recovery) return;
  renderRecoveryInfo();
  if (view.recoveryDirty) return;
  const models = collectModels();
  const sig = JSON.stringify([recovery.enabled, recovery.modelId, recovery.effort, [...models].map(([id, m]) => [id, m.name, [...m.levels]])]);
  if (sig === view.recoverySig) return;
  view.recoverySig = sig;
  $('#recovery-enabled').checked = recovery.enabled;
  const items = [{ value: '', label: '自动 · 沿用该账号最近一次测试' }];
  for (const [id] of models) items.push({ value: id, label: recoveryModelLabel(id, models) });
  if (recovery.modelId && !models.has(recovery.modelId)) items.push({ value: recovery.modelId, label: recovery.modelId + '（当前不可用）' });
  buildSelect($('#recovery-model'), items, recovery.modelId, false);
  renderRecoveryEffortOptions(models, recovery.effort || '');
}

async function saveRecovery() {
  const button = $('#recovery-save');
  const enabled = $('#recovery-enabled').checked;
  const modelId = $('#recovery-model').value;
  const effort = modelId ? ($('#recovery-effort').value || null) : null;
  button.disabled = true;
  setInline($('#recovery-feedback'), '正在保存恢复复测配置…', '');
  try {
    const result = await api('/api/recovery', { enabled, modelId, effort });
    view.data.recovery = result.recovery;
    view.recoveryDirty = false;
    view.recoverySig = '';
    syncRecoveryControls();
    setInline($('#recovery-feedback'), enabled ? '恢复复测配置已保存。' : '自动恢复复测已停用。', 'ok');
    await refreshState();
  } catch (error) {
    setInline($('#recovery-feedback'), error.message, 'error');
  } finally { button.disabled = false; }
}

function formatInterval(minutes) {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

function updateScheduleBounds() {
  const unit = $('#schedule-unit').value;
  const input = $('#schedule-interval');
  const ranges = { minutes: [1, 525600], hours: [1, 8760], days: [1, 365] };
  const range = ranges[unit] || ranges.minutes;
  input.min = String(range[0]);
  input.max = String(range[1]);
}

function updateScheduleButtonLabel() {
  const checked = $('#schedule-enabled').checked;
  const saved = Boolean(view.data?.schedule?.enabled);
  $('#schedule-save').textContent = checked ? (saved ? '更新周期设置' : '保存并启用') : (saved ? '停止周期测试' : '保存周期设置');
}

function syncScheduleControls(schedule) {
  $('#schedule-enabled').checked = schedule.enabled;
  const minutes = schedule.intervalMinutes;
  if (minutes >= 1440 && minutes % 1440 === 0) { view.scheduleUnit = 'days'; $('#schedule-interval').value = String(minutes / 1440); }
  else if (minutes >= 60 && minutes % 60 === 0) { view.scheduleUnit = 'hours'; $('#schedule-interval').value = String(minutes / 60); }
  else { view.scheduleUnit = 'minutes'; $('#schedule-interval').value = String(minutes); }
  $('#schedule-unit').value = view.scheduleUnit;
  updateScheduleBounds();
  updateScheduleButtonLabel();
}

function renderSchedule() {
  const schedule = view.data?.schedule;
  if (!schedule) return;
  const badge = $('#schedule-status');
  badge.textContent = schedule.enabled ? '已启用' : '未启用';
  badge.className = 'pill ' + (schedule.enabled ? 'ok' : 'neutral');
  $('#schedule-next').textContent = schedule.enabled && schedule.nextRunAt ? `下次预计 ${formatTime(schedule.nextRunAt)}` : '';
  const summary = $('#schedule-summary');
  if (!schedule.targets.length || !schedule.modelId) {
    summary.textContent = '尚未保存周期配置。请在下方勾选账号并选择模型、思考等级和次数，然后启用周期测试。';
  } else {
    const names = schedule.targets.map((pin) => {
      const account = view.data.accounts.find((a) => a.pin === pin);
      return account ? (account.label || account.pin) : pin + '（当前不可用）';
    });
    let modelName = schedule.modelId;
    for (const account of view.data.accounts) {
      const found = account.models.find((m) => m.id === schedule.modelId);
      if (found?.name) { modelName = found.name; break; }
    }
    summary.textContent = `已保存配置：每 ${formatInterval(schedule.intervalMinutes)} · ${names.length} 个账号（${names.join('、')}） · ${modelName} / ${schedule.effort || '默认'} · 每账号 ${schedule.count} 次`;
  }
  const notes = [];
  if (schedule.lastRunAt) notes.push(`上次触发 ${formatTime(schedule.lastRunAt)}`);
  if (!schedule.enabled && !schedule.lastRunAt && !schedule.lastError) notes.push('周期测试默认关闭，不会自行消耗账号额度。');
  if (!schedule.enabled && schedule.lastRunAt) notes.push('已停止，不再创建新周期任务');
  if (schedule.lastError) notes.push(`最近提示：${schedule.lastError}`);
  $('#schedule-last').textContent = notes.join(' · ');
  $('#schedule-last').className = 'help' + (schedule.lastError ? ' error-text' : '');
  if (!view.scheduleDirty) syncScheduleControls(schedule);
  updateScheduleButtonLabel();
}

async function saveSchedule() {
  const button = $('#schedule-save');
  const enabled = $('#schedule-enabled').checked;
  const body = { enabled: false };
  if (enabled) {
    const intervalValue = $('#schedule-interval').valueAsNumber;
    const intervalUnit = $('#schedule-unit').value;
    const unitFactors = { minutes: 1, hours: 60, days: 1440 };
    const unitMaximums = { minutes: 525600, hours: 8760, days: 365 };
    const factor = unitFactors[intervalUnit] || 0;
    const validInterval = factor > 0 && Number.isInteger(intervalValue) && intervalValue >= 1 && intervalValue <= unitMaximums[intervalUnit];
    if (!validInterval) {
      setInline($('#schedule-feedback'), '测试周期须为 1 分钟至 365 天的整数，可按分钟、小时或天设置。', 'error');
      return;
    }
    const intervalMinutes = intervalValue * factor;
    const modelId = $('#model-select').value;
    const effort = $('#effort-select').value || null;
    const count = $('#run-count').valueAsNumber;
    const targets = [...view.selectedPins];
    if (!targets.length) { setInline($('#schedule-feedback'), '请先在下方「账号状态」勾选参与周期测试的账号。', 'error'); return; }
    if (!modelId) { setInline($('#schedule-feedback'), '请先选择周期测试使用的模型。', 'error'); return; }
    if (!Number.isInteger(count) || count < 1 || count > 10) { setInline($('#schedule-feedback'), '每个账号的周期测试次数须为 1–10 的整数。', 'error'); return; }
    Object.assign(body, { enabled: true, intervalMinutes, targets, modelId, effort, count });
  }
  button.disabled = true;
  setInline($('#schedule-feedback'), enabled ? '正在保存周期设置…' : '正在停止周期测试…', '');
  try {
    const result = await api('/api/schedule', body);
    view.data.schedule = result.schedule;
    view.scheduleDirty = false;
    syncScheduleControls(result.schedule);
    renderSchedule();
    const message = result.schedule.enabled
      ? '周期测试已启用。到点后会自动创建待评分任务。'
      : `周期测试已停止${result.cancelled ? `，已取消 ${result.cancelled} 个周期任务` : ''}。`;
    setInline($('#schedule-feedback'), message, 'ok');
    await refreshState();
  } catch (error) { setInline($('#schedule-feedback'), error.message, 'error'); }
  finally { button.disabled = false; }
}

function syncSettingInputs(data) {
  for (const [selector, value] of [['#concurrency-input', data.concurrency], ['#min-seconds', data.minSeconds], ['#max-seconds', data.maxSeconds]]) {
    const input = $(selector);
    if (document.activeElement !== input && input.value !== String(value)) input.value = String(value);
  }
  updateTimingHelp();
  updateStartButton();
  renderSchedule();
  syncRecoveryControls();
}

async function restoreOwned(button) {
  const owned = view.data ? view.data.accounts.filter((a) => a.gate && a.gate.ownedOff).length : 0;
  if (!owned) { setInline($('#restore-feedback'), '没有由本插件关闭的账号。', ''); return; }
  if (button.dataset.armed !== '1') {
    arm(button, '确认恢复账号');
    setInline($('#restore-feedback'), `将恢复本插件关闭的 ${owned} 个账号并设为可调度。请在 5 秒内确认。`, '');
    return;
  }
  resetArmed(button);
  button.disabled = true;
  try {
    const result = await api('/api/restore-owned', {});
    setInline($('#restore-feedback'), '已恢复 ' + result.restored + ' 个，失败 ' + result.failed + ' 个。', result.failed ? 'error' : 'ok');
    await refreshState();
    showNotice('恢复操作完成。请检查账号状态里的 On 与备注。', result.failed ? 'error' : 'info');
  } catch (error) { setInline($('#restore-feedback'), error.message, 'error'); }
  finally { button.disabled = false; updateRestoreButton(); }
}

function updateRestoreButton() {
  const owned = view.data ? view.data.accounts.filter((a) => a.gate && a.gate.ownedOff).length : 0;
  const btn = $('#restore-owned');
  btn.hidden = owned === 0;
  btn.disabled = owned === 0;
  if (!owned) resetArmed(btn);
}

async function refreshState() {
  if (view.refreshing) return;
  view.refreshing = true;
  $('#refresh').disabled = true;
  try {
    const data = await api('/api/state');
    view.data = data;
    syncSettingInputs(data);
    view.selectedPins.forEach((pin) => { if (!data.accounts.some((a) => a.pin === pin)) view.selectedPins.delete(pin); });
    if (view.selectedRunId && !data.runs.some((r) => r.id === view.selectedRunId)) {
      $('#review-panel').close();
    }
    const accountsSig = JSON.stringify(data.accounts);
    if (accountsSig !== view.accountsSig) {
      view.accountsSig = accountsSig;
      applyPickers();
    }
    // Timing evaluation and threshold-derived states also follow current settings.
    const runsSig = JSON.stringify([data.runs, data.minSeconds, data.maxSeconds]);
    if (runsSig !== view.runsSig) { view.runsSig = runsSig; renderRuns(); }
    renderHeader();
    updateRestoreButton();
    const threshold = $('#threshold-input');
    if (document.activeElement !== threshold && document.activeElement !== $('#threshold-range') && view.thresholdShown !== data.threshold) {
      resetArmed($('#threshold-save'));
      threshold.value = $('#threshold-range').value = String(data.threshold);
      view.thresholdShown = data.threshold;
    }
  } catch (error) {
    showNotice('读取状态失败：' + error.message);
  } finally { view.refreshing = false; $('#refresh').disabled = false; }
}

function bind() {
  $('#admin-save').addEventListener('click', saveAdminKey);
  $('#admin-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAdminKey(); });
  $('#admin-clear').addEventListener('click', clearAdminKey);
  $('#start-btn').addEventListener('click', startRun);
  $('#refresh').addEventListener('click', async () => {
    showNotice('');
    if ($('#threshold-save').dataset.armed !== '1') setInline($('#threshold-feedback'), '');
    if ($('#restore-owned').dataset.armed !== '1') setInline($('#restore-feedback'), '');
    setInline($('#execution-feedback'), '');
    if (!$('#min-seconds').disabled && !$('#max-seconds').disabled) setInline($('#timing-feedback'), '');
    setInline($('#recovery-feedback'), '');
    view.recoveryDirty = false;
    view.recoverySig = '';
    syncRecoveryControls();
    if (!$('#schedule-save').disabled) {
      view.scheduleDirty = false;
      if (view.data?.schedule) syncScheduleControls(view.data.schedule);
      renderSchedule();
      setInline($('#schedule-feedback'), '');
    }
    await refreshState();
  });
  $('#admin-toggle').addEventListener('click', () => toggleAdmin($('#admin-fields').hidden));
  $('#toggle-runs').addEventListener('click', () => {
    const counts = new Map();
    for (const run of view.data?.runs || []) counts.set(run.accountPin, (counts.get(run.accountPin) || 0) + 1);
    const pins = [...counts].filter(([, count]) => count > 1).map(([pin]) => pin);
    const allExpanded = pins.length > 0 && pins.every((pin) => view.expandedAccounts.has(pin));
    for (const pin of pins) {
      if (allExpanded) view.expandedAccounts.delete(pin);
      else view.expandedAccounts.add(pin);
    }
    renderRuns();
  });
  $('#select-all').addEventListener('change', (event) => {
    view.selectedPins.clear();
    for (const cb of document.querySelectorAll('#account-list input:enabled')) {
      cb.checked = event.target.checked;
      if (cb.checked) view.selectedPins.add(cb.value);
    }
    setInline($('#run-feedback'), '');
    updateStartButton();
  });
  $('#model-select').addEventListener('change', applyPickers);
  $('#effort-select').addEventListener('change', renderAccountList);
  $('#run-count').addEventListener('input', updateStartButton);
  $('#concurrency-input').addEventListener('change', (event) => saveConcurrency(event.currentTarget));
  $('#min-seconds').addEventListener('change', saveTiming);
  $('#max-seconds').addEventListener('change', saveTiming);
  const markRecoveryDirty = () => { view.recoveryDirty = true; setInline($('#recovery-feedback'), ''); renderRecoveryInfo(); };
  $('#recovery-enabled').addEventListener('change', markRecoveryDirty);
  $('#recovery-model').addEventListener('change', () => { renderRecoveryEffortOptions(collectModels(), ''); markRecoveryDirty(); });
  $('#recovery-effort').addEventListener('change', markRecoveryDirty);
  $('#recovery-save').addEventListener('click', saveRecovery);
  const markScheduleDirty = () => { view.scheduleDirty = true; setInline($('#schedule-feedback'), ''); };
  $('#schedule-enabled').addEventListener('change', () => { markScheduleDirty(); updateScheduleButtonLabel(); });
  $('#schedule-interval').addEventListener('input', markScheduleDirty);
  $('#schedule-unit').addEventListener('change', (event) => {
    const next = event.currentTarget.value;
    const factors = { minutes: 1, hours: 60, days: 1440 };
    const maximums = { minutes: 525600, hours: 8760, days: 365 };
    const raw = $('#schedule-interval').valueAsNumber;
    const previousFactor = factors[view.scheduleUnit];
    const nextFactor = factors[next];
    if (Number.isInteger(raw) && raw > 0 && previousFactor && nextFactor) {
      const minutes = raw * previousFactor;
      const converted = minutes / nextFactor;
      const rounded = Number.isInteger(converted) ? converted : Math.max(1, Math.round(converted));
      $('#schedule-interval').value = String(Math.min(maximums[next], rounded));
    }
    view.scheduleUnit = next;
    updateScheduleBounds();
    markScheduleDirty();
    updateScheduleButtonLabel();
  });
  $('#schedule-save').addEventListener('click', saveSchedule);
  const threshold = $('#threshold-input');
  const range = $('#threshold-range');
  function editThreshold(event) {
    resetArmed($('#threshold-save'));
    setInline($('#threshold-feedback'), '');
    if (event.target === range) threshold.value = range.value;
    else if (threshold.validity.valid) range.value = threshold.value;
  }
  threshold.addEventListener('input', editThreshold);
  range.addEventListener('input', editThreshold);
  $('#score-range').addEventListener('input', () => { $('#score-number').value = $('#score-range').value; });
  $('#score-number').addEventListener('input', () => {
    const n = scoreFromInputs();
    if (n !== null) $('#score-range').value = String(n);
  });
  $('#blind-toggle').addEventListener('change', () => { view.blind = $('#blind-toggle').checked; renderReviewMetaSection(); });
  $('#score-save').addEventListener('click', submitScore);
  $('#review-close').addEventListener('click', () => $('#review-panel').close());
  $('#review-panel').addEventListener('close', clearReview);
  $('#threshold-save').addEventListener('click', (event) => saveThreshold(event.currentTarget));
  $('#restore-owned').addEventListener('click', (event) => restoreOwned(event.currentTarget));
}

async function init() {
  bind();
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    showNotice('此页面只能通过 Magpie 的鹈鹕测评插件打开。');
    return;
  }
  await refreshState();
  setInterval(refreshState, 2000);
  setInterval(() => {
    if (view.data?.runs.some((r) => r.status === 'queued' || r.status === 'running')) updateRunProgress();
  }, 1000);
}

init().catch((error) => showNotice('初始化失败：' + (error && error.message ? error.message : error)));
