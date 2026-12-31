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
  savingScore: false,
  expandedAccounts: new Set(),
  codes: new Map(),
  rows: [],
  filter: 'all',
  refreshing: null,
  connectionFailures: 0,
  blind: false,
  creating: false,
  dirty: false,
  baseline: null,
  configSig: null,
  scheduleUnit: 'hours',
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
function scoreDuration(run) {
  return run.scoreDurationMs ?? run.durationMs;
}
function resultDuration(run) {
  if (!isPelicanRun(run)) return run.durationMs == null ? '' : '总耗时 ' + formatDuration(run.durationMs);
  const ms = scoreDuration(run);
  if (ms == null) return '';
  return (run.queueMs > 0 && run.scoreDurationMs != null ? '净耗时 ' : '') + formatDuration(ms);
}
function usageText(usage) {
  if (!usage) return '—';
  const parts = [];
  if (usage.input !== null && usage.input !== undefined) parts.push('入 ' + usage.input);
  if (usage.output !== null && usage.output !== undefined) parts.push('出 ' + usage.output);
  if (usage.total !== null && usage.total !== undefined) parts.push('总 ' + usage.total);
  return parts.length ? parts.join(' · ') : '—';
}
function statusName(run) {
  if (run.failureKind === 'rate_limit') return run.status === 'cancelled' ? '因限额跳过' : '用量受限';
  if (run.failureKind === 'throttled') return '请求限流';
  if (run.failureKind === 'busy') return '并发或容量受限';
  if (run.failureKind === 'unverified') return '旧版标记待核实';
  if (run.status === 'queued') return '排队中';
  if (run.status === 'running') return isJointRun(run) ? '检测中' : '生成中';
  if (run.status === 'done') return scored(run) ? ('已评分 · ' + run.reviewScore + ' 分') : '待评分';
  if (run.status === 'failed') return isJointRun(run) ? '未判定' : '失败';
  if (run.status === 'cancelled') return '已取消';
  return run.status;
}
function statusTone(run) {
  if (['rate_limit', 'throttled', 'busy', 'unverified'].includes(run.failureKind)) return 'warn';
  if (run.status === 'failed') return isJointRun(run) ? 'warn' : 'bad';
  if (run.status === 'cancelled') return 'neutral';
  if (run.status === 'done') return scored(run) ? 'neutral' : 'warn';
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

function serviceRoot() {
  const root = new URL('./', location.href);
  root.search = location.search;
  return root;
}

function connectionStatus(message, expired = false) {
  $('#connection').hidden = !message;
  $('#connection-text').textContent = message || '';
  $('#reopen').hidden = !expired;
}

let pendingWrites = 0;
async function api(path, body) {
  const write = body !== undefined;
  const init = { method: write ? 'POST' : 'GET', headers: { 'x-pelican-token': TOKEN }, redirect: 'error' };
  if (write) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
    pendingWrites++;
  } else init.signal = AbortSignal.timeout(path === '/api/state' ? 8000 : 20000);
  try {
    // Keep Magpie Web's proxy prefix. Bound both headers and body reads.
    const res = await fetch('.' + path, init);
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const error = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
      error.status = res.status;
      error.expired = res.status === 403 && data?.code === 'PAGE_EXPIRED';
      error.unreachable = !data && [502, 503, 504].includes(res.status);
      throw error;
    }
    if (!data || typeof data !== 'object') throw new Error('插件服务返回的数据格式不正确');
    return data;
  } catch (error) {
    if (error.status && !(write && error.unreachable)) throw error;
    if (write) throw new Error('未收到操作确认，请先刷新核对结果，避免重复提交。');
    if (init.signal.aborted) throw new Error('插件服务响应超时');
    if (!(error instanceof TypeError)) throw error;
    throw Object.assign(new Error('插件服务连接中断'), { unreachable: true });
  } finally { if (write) pendingWrites--; }
}

let nextWake = 0;
async function readPageState() {
  for (let attempt = 0; ; attempt++) {
    try { return await api('/api/state'); }
    catch (error) {
      if (!error.unreachable || attempt >= 2) throw error;
      if (attempt === 1 && Date.now() >= nextWake) {
        // Only the root wakes a stopped Magpie Web plugin host. The sandbox
        // cannot read this HTML. Keep the current page until the API replies.
        nextWake = Date.now() + 15000;
        try {
          await fetch(serviceRoot(), { mode: 'no-cors', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(5000) });
        } catch {}
      }
      await new Promise(resolve => setTimeout(resolve, attempt ? 900 : 350));
    }
  }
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

const pelicanPrompt = {
  id: 'pelican-original-v1', label: '鹈鹕耗时',
  rule: '耗时在合格范围内（含边界）自动评 60 分，按评分阈值判定调度。超出范围评 0 分并标记降智。',
};
const dubiasId = 'dubias-v1';
const oldDualId = 'dual-fingerprint-v1';
const jointPromptIds = new Set(['audio-quiz-v1', dubiasId]);
const legacyPromptIds = new Set(['dingdong-v1', 'ciallo-v1']);
const retiredPrompt = {
  label: '已停用的历史短句', rule: '保留当时的评分和原始回答。',
};

function testPrompts() {
  const available = view.data?.testPrompts?.filter(({ id }) => id === pelicanPrompt.id || jointPromptIds.has(id));
  return available?.length ? available : [pelicanPrompt];
}

function testPrompt(id) {
  if (!id) id = pelicanPrompt.id;
  if (legacyPromptIds.has(id)) return retiredPrompt;
  if (id === oldDualId) return { label: '旧版双指纹', rule: '保留升级前的两项指纹结论和当时的判定。' };
  return testPrompts().find((prompt) => prompt.id === id)
    || (id === pelicanPrompt.id ? pelicanPrompt : { label: '未知检测方式' });
}

function isJointRun(run) {
  return run.reviewSource === 'joint' || run.promptId === oldDualId || jointPromptIds.has(run.promptId);
}

function promptRule(prompt) {
  return prompt.rule || (prompt.id === pelicanPrompt.id ? pelicanPrompt.rule : '');
}

function runPrompt(run) {
  return run.reviewSource === 'keyword' ? retiredPrompt : testPrompt(run.promptId);
}

function isPelicanRun(run) {
  return (!run.promptId || run.promptId === pelicanPrompt.id) && !usesFixedScore(run);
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

function modelLabel(id, models) {
  const m = models.get(id);
  if (!m) return id;
  return m.name && m.name !== id ? m.name + ' · ' + id : (m.name || id);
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
    parts.push('模型：' + modelLabel(recovery.modelId, models));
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

function syncScheduleControls(schedule) {
  $('#schedule-enabled').checked = schedule.enabled;
  const minutes = schedule.intervalMinutes;
  if (minutes >= 1440 && minutes % 1440 === 0) { view.scheduleUnit = 'days'; $('#schedule-interval').value = String(minutes / 1440); }
  else if (minutes >= 60 && minutes % 60 === 0) { view.scheduleUnit = 'hours'; $('#schedule-interval').value = String(minutes / 60); }
  else { view.scheduleUnit = 'minutes'; $('#schedule-interval').value = String(minutes); }
  $('#schedule-unit').value = view.scheduleUnit;
  updateScheduleBounds();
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
    summary.textContent = schedule.enabled ? '当前没有可用周期目标。可在设置中选择账号。'
      : '尚未保存周期配置。选择周期目标，启用后按保存的测试方式、模型和次数运行。';
  } else {
    const targets = new Set(schedule.targets);
    const names = view.data.accounts.filter(a => targets.has(a.pin)).map(a => a.label || a.pin);
    let modelName = schedule.modelId;
    for (const account of view.data.accounts) {
      const found = account.models.find((m) => m.id === schedule.modelId);
      if (found?.name) { modelName = found.name; break; }
    }
    summary.textContent = `已保存配置：每 ${formatInterval(schedule.intervalMinutes)} · ${names.length} 个账号（${names.join('、')}） · ${testPrompt(schedule.promptId).label} · ${modelName} / ${schedule.effort || '默认'} · 每账号 ${schedule.count} 次`;
  }
  const notes = [];
  if (schedule.lastRunAt) notes.push(`上次触发 ${formatTime(schedule.lastRunAt)}`);
  if (!schedule.enabled && !schedule.lastRunAt && !schedule.lastError) notes.push('周期测试默认关闭，不会自行消耗账号额度。');
  if (!schedule.enabled && schedule.lastRunAt) notes.push('已停止，不再创建新周期任务');
  if (schedule.lastError) notes.push(`最近提示：${schedule.lastError}`);
  $('#schedule-last').textContent = notes.join(' · ');
  $('#schedule-last').className = 'help' + (schedule.lastError ? ' error-text' : '');
}

const numberFields = {
  count: '#run-count', concurrency: '#concurrency-input', threshold: '#threshold-input',
  minSeconds: '#min-seconds', maxSeconds: '#max-seconds', reservePercent: '#reserve-percent',
  firstRetryMinutes: '#first-retry', secondRetryMinutes: '#second-retry',
  streakLimit: '#streak-limit', suspensionDays: '#suspension-days',
};
const switches = {
  rolling: '#rolling', idleFirst: '#idle-first', capacityProtection: '#capacity-protection',
  boostConcurrency: '#boost-concurrency', cooldownEnabled: '#cooldown-enabled',
};
const unitFactors = { minutes: 1, hours: 60, days: 1440 };

function manualSettings() {
  const { modelId, effort, count, promptId } = view.data;
  return { modelId: modelId || collectModels().keys().next().value || '', effort, count, promptId: promptId || pelicanPrompt.id };
}

function mismatch(account, settings) {
  const model = account.models.find((m) => m.id === settings.modelId);
  if (!model) return account.models.length ? '不支持当前模型' : '暂无可用模型';
  return settings.effort && !model.reasoningLevels.includes(settings.effort) ? '不支持当前思考等级' : '';
}

const pickers = [
  ['#model-select', '#effort-select'],
  ['#schedule-model', '#schedule-effort'],
  ['#recovery-model', '#recovery-effort'],
];

const promptPickers = [
  ['#prompt-select', '#prompt-rule'],
  ['#schedule-prompt', '#schedule-prompt-rule'],
];

function renderPromptRule([select, help]) {
  const prompt = testPrompt($(select).value);
  $(help).textContent = promptRule(prompt);
}

function fillEffort([model, effort], selected) {
  const id = $(model).value;
  const levels = [...(collectModels().get(id)?.levels || [])];
  const items = [{ value: '', label: !id && model === '#recovery-model' ? '同上次测试' : '默认' }];
  for (const level of levels) items.push({ value: level, label: level });
  if (selected && !levels.includes(selected)) items.push({ value: selected, label: selected + '（当前不可用）' });
  buildSelect($(effort), items, selected, items.length === 1);
}

function selectedModel([model, effort]) {
  return { modelId: $(model).value, effort: $(effort).value || null };
}

function targetPins() {
  return [...document.querySelectorAll('#schedule-targets input:checked')].map((input) => input.value);
}

function updateTargetCount() {
  const all = [...document.querySelectorAll('#schedule-targets input:enabled')];
  $('#targets-count').textContent = `周期目标 · 已选 ${targetPins().length}`;
  $('#targets-all').textContent = all.length && all.every((el) => el.checked) ? '取消全选' : '全选匹配目标';
  $('#targets-all').disabled = !all.length;
}

function renderTargets(pins) {
  const selected = new Set(pins);
  const list = $('#schedule-targets');
  const settings = selectedModel(pickers[1]);
  list.replaceChildren();
  for (const account of view.data.accounts) {
    const { pin } = account;
    const label = node('label', 'check-line');
    const cb = node('input');
    cb.type = 'checkbox';
    cb.value = pin;
    cb.checked = selected.has(pin);
    const reason = mismatch(account, settings);
    cb.disabled = Boolean(reason) && !cb.checked;
    label.append(cb, node('span', '', (account?.label || pin) + (reason ? `（${reason}）` : '')));
    list.append(label);
  }
  if (!view.data.accounts.length) list.append(node('span', 'help', '暂无可用账号'));
  updateTargetCount();
}

function syncCapacityControls() {
  const enabled = $('#capacity-protection').checked;
  const percent = $('#reserve-percent');
  percent.disabled = !enabled;
  $('#capacity-help').textContent = enabled && percent.valueAsNumber !== 0
    ? '保留数向上取整，至少保留 1 个账号。多账号池至少留 1 个测试位。'
    : '不预留调度账号。排队任务可继续补位，测试期间可能暂时没有账号接单。';
}

function readConfig() {
  const config = selectedModel(pickers[0]);
  config.promptId = $('#prompt-select').value;
  for (const [key, id] of Object.entries(numberFields)) config[key] = $(id).valueAsNumber;
  for (const [key, id] of Object.entries(switches)) config[key] = $(id).checked;
  if (!config.capacityProtection) config.reservePercent = view.data.reservePercent;
  config.recovery = { enabled: $('#recovery-enabled').checked, ...selectedModel(pickers[2]) };
  config.schedule = {
    enabled: $('#schedule-enabled').checked, ...selectedModel(pickers[1]), count: $('#schedule-count').valueAsNumber,
    promptId: $('#schedule-prompt').value,
    intervalMinutes: $('#schedule-interval').valueAsNumber * unitFactors[$('#schedule-unit').value], targets: targetPins(),
  };
  return config;
}

// Diff against the values the user saw, so a poll or a manual checkbox cannot
// silently replace saved cycle targets or restart an unchanged periodic timer.
function configChanges() {
  const patch = {};
  for (const [key, value] of Object.entries(readConfig())) {
    if (JSON.stringify(value) !== JSON.stringify(view.baseline[key])) patch[key] = value;
  }
  // The default model is implicit until an effort is chosen. Pin that model
  // with its effort so a provider change cannot detach the two settings.
  if (patch.effort && !view.data.modelId && !patch.modelId) patch.modelId = view.baseline.modelId;
  const adminKey = $('#admin-key').value.trim();
  if ($('#admin-clear').checked) patch.clearAdminKey = true;
  else if (adminKey) patch.adminKey = adminKey;
  return patch;
}

function setDirty(dirty) {
  view.dirty = dirty;
  $('#draft').hidden = !dirty;
  resetArmed($('#config-save'));
  setInline($('#config-feedback'), '');
}

function syncConfig(force = false) {
  if (view.dirty && !force) {
    // Reconcile removals even while editing, without resetting other fields
    // or turning roster changes into a schedule edit on the next save.
    const pins = new Set(view.data.accounts.map(a => a.pin));
    const inputs = [...document.querySelectorAll('#schedule-targets input')];
    if (inputs.some(input => !pins.has(input.value))) {
      view.baseline.schedule.targets = view.baseline.schedule.targets.filter(pin => pins.has(pin));
      renderTargets(targetPins());
    }
    return;
  }
  const data = view.data;
  const { schedule, recovery } = data;
  const models = collectModels();
  const settings = [manualSettings(), schedule, recovery];
  const sig = JSON.stringify([settings.map((s) => [s.modelId, s.effort, s.count, s.enabled, s.promptId]), testPrompts(),
    schedule.targets, schedule.intervalMinutes, data.adminSource, data.adminConfigured,
    ...Object.keys({ ...numberFields, ...switches }).map((key) => data[key]),
    data.accounts.map((a) => [a.pin, a.label, a.models])]);
  if (!force && sig === view.configSig) return;
  view.configSig = sig;
  setDirty(false);
  $('#admin-key').value = '';
  $('#admin-key').disabled = $('#admin-clear').checked = false;
  $('#admin-clear').disabled = !data.adminConfigured;
  for (const [key, id] of Object.entries(numberFields)) $(id).value = data[key];
  for (const [key, id] of Object.entries(switches)) $(id).checked = data[key];
  syncCapacityControls();
  $('#threshold-range').value = data.threshold;
  $('#recovery-enabled').checked = recovery.enabled;
  $('#schedule-count').value = schedule.count || 1;
  syncScheduleControls(schedule);
  const prompts = testPrompts().map(({ id, label }) => ({ value: id, label }));
  promptPickers.forEach((picker, i) => {
    buildSelect($(picker[0]), prompts, settings[i].promptId || pelicanPrompt.id);
    renderPromptRule(picker);
  });
  pickers.forEach((picker, i) => {
    const { modelId, effort } = settings[i];
    const items = [...models.keys()].map((id) => ({ value: id, label: modelLabel(id, models) }));
    if (i === 2) items.unshift({ value: '', label: '自动 · 沿用上次测试' });
    if (modelId && !models.has(modelId)) items.push({ value: modelId, label: modelId + '（当前不可用）' });
    if (!items.length) items.push({ value: '', label: '暂无可用模型' });
    buildSelect($(picker[0]), items, modelId, !models.size && i !== 2);
    fillEffort(picker, effort);
  });
  renderTargets(schedule.targets);
  view.baseline = readConfig();
}

function renderConfig() {
  const d = view.data;
  const m = manualSettings();
  $('#config-toggle').disabled = false;
  setText($('#admin-badge'), d.adminConfigured ? '管理密钥已配置' : '未配置密钥', 'pill ' + (d.adminConfigured ? 'ok' : 'warn'));
  setInline($('#admin-status'), !d.adminConfigured ? '仅评分，不联动账号开关' : d.adminSource === 'env' ? '来自环境变量' : '保存在本机');
  const parts = [
    `${testPrompt(m.promptId).label} · ${m.modelId || '暂无模型'} · ${m.effort || '默认'} × ${m.count}`, `并发 ${d.concurrency}`,
    `评分阈值 ${d.threshold} 分 · 鹈鹕耗时 ${d.minSeconds}–${d.maxSeconds} 秒`,
    !d.rolling ? '滚动已关' : d.capacityProtection ? `滚动 · 保留 ${d.reservePercent}%` : '滚动 · 容量保护已关',
    !d.boostConcurrency ? '临时加额已关' : !d.rolling ? '临时加额待启用滚动轮测'
      : !d.adminConfigured ? '临时加额待配置管理密钥' : '满载时临时并发 +1',
    d.cooldownEnabled ? `冷却 ${formatInterval(d.firstRetryMinutes)} / ${formatInterval(d.secondRetryMinutes)}` : '短冷却已关',
    `连续 ${d.streakLimit} 次停调 ${d.suspensionDays} 天`,
    d.recovery.enabled ? '限额恢复复测' : '限额复测已关',
    d.schedule.enabled ? `周期 ${testPrompt(d.schedule.promptId).label} · ${formatInterval(d.schedule.intervalMinutes)} · ${d.schedule.targets.length} 个账号`
      : d.schedule.lastError?.includes('停用') ? '旧周期题目已停用，请重新选择测试方式' : '周期未启用',
  ];
  $('#config-summary').replaceChildren(...parts.map((part) => node('span', '', part)));
  renderSchedule();
  renderRecoveryInfo();
  syncConfig();
}

function toggleConfig(open) {
  $('#config-fields').hidden = !open;
  $('#config-toggle').setAttribute('aria-expanded', String(open));
  resetArmed($('#config-save'));
}

async function saveConfig() {
  const button = $('#config-save');
  const feedback = $('#config-feedback');
  function invalid(message, input) {
    setInline(feedback, message, 'error');
    input?.focus();
  }
  for (const input of document.querySelectorAll('#config-fields input[type=number]')) {
    if (input.disabled || input.validity.valid) continue;
    const label = input.labels[0]?.textContent.trim() || '数值';
    return invalid(`${label}须为 ${input.min}–${input.max} 的整数。`, input);
  }
  if ($('#min-seconds').valueAsNumber > $('#max-seconds').valueAsNumber) {
    return invalid('最长合格时间不能小于最短合格时间。', $('#max-seconds'));
  }
  const patch = configChanges();
  if (!Object.keys(patch).length) {
    syncConfig(true);
    setInline(feedback, '设置没有变化。');
    return;
  }
  if (patch.schedule?.enabled) {
    if (!patch.schedule.targets.length) return invalid('请先勾选周期目标。', $('#targets-all'));
    if (!patch.schedule.modelId) return invalid('请选择周期模型。', $('#schedule-model'));
    const targets = new Set(patch.schedule.targets);
    const unsupported = view.data.accounts.find((a) => targets.has(a.pin) && mismatch(a, patch.schedule));
    if (unsupported) return invalid(`${unsupported.label || unsupported.pin} 不匹配周期模型或思考等级。`, $('#schedule-model'));
  }
  if (patch.threshold !== undefined && patch.threshold !== view.data.threshold && button.dataset.armed !== '1') {
    arm(button, '确认应用');
    setInline(feedback, '将按新阈值重新判定鹈鹕耗时评分和人工评分的调度状态。请在 5 秒内确认。');
    return;
  }
  resetArmed(button);
  $('#config-fields').inert = true;
  setInline(feedback, '正在保存…');
  try {
    const result = await api('/api/config', patch);
    $('#admin-key').value = '';
    setDirty(false);
    view.configSig = null;
    view.signature = null;
    if (!await refreshState(true)) {
      setInline(feedback, '设置已保存，正在等待最新状态。');
      return;
    }
    const note = patch.threshold === undefined ? '' : ` 影响 ${result.changed} 个账号。`;
    showNotice('设置已保存。' + note, 'info');
    toggleConfig(false);
    $('#config-toggle').focus();
  } catch (error) { setInline(feedback, error.message, 'error'); }
  finally { $('#config-fields').inert = false; }
}

function bindConfig() {
  $('#config-toggle').addEventListener('click', () => toggleConfig($('#config-fields').hidden));
  $('#config-save').addEventListener('click', saveConfig);
  $('#config-reset').addEventListener('click', () => syncConfig(true));
  $('#config-fields').addEventListener('input', () => setDirty(true));
  $('#capacity-protection').addEventListener('change', syncCapacityControls);
  $('#reserve-percent').addEventListener('input', syncCapacityControls);
  $('#admin-clear').addEventListener('change', (event) => {
    $('#admin-key').disabled = event.target.checked;
    $('#admin-key').value = '';
  });
  $('#threshold-range').addEventListener('input', () => { $('#threshold-input').value = $('#threshold-range').value; });
  $('#threshold-input').addEventListener('input', (event) => {
    if (event.target.validity.valid) $('#threshold-range').value = event.target.value;
  });
  for (const picker of pickers) {
    $(picker[0]).addEventListener('change', () => fillEffort(picker));
  }
  for (const picker of promptPickers) $(picker[0]).addEventListener('change', () => renderPromptRule(picker));
  $('#schedule-unit').addEventListener('change', (event) => {
    const input = $('#schedule-interval');
    const minutes = input.valueAsNumber * unitFactors[view.scheduleUnit];
    view.scheduleUnit = event.target.value;
    updateScheduleBounds();
    if (minutes > 0) input.value = Math.min(+input.max, Math.max(1, Math.round(minutes / unitFactors[view.scheduleUnit])));
  });
  for (const selector of pickers[1]) $(selector).addEventListener('change', () => renderTargets(targetPins()));
  $('#schedule-targets').addEventListener('change', (event) => {
    if (!event.target.checked) {
      const account = view.data.accounts.find((a) => a.pin === event.target.value);
      event.target.disabled = !account || Boolean(mismatch(account, selectedModel(pickers[1])));
    }
    updateTargetCount();
  });
  $('#targets-import').addEventListener('click', () => {
    renderTargets([...view.selectedPins]);
    setDirty(true);
  });
  $('#targets-all').addEventListener('click', () => {
    const all = [...document.querySelectorAll('#schedule-targets input:enabled')];
    const checked = !all.every((cb) => cb.checked);
    renderTargets(checked ? view.data.accounts.filter((a) => !mismatch(a, selectedModel(pickers[1]))).map((a) => a.pin) : []);
    setDirty(true);
  });
}

const states = {
  all: ['全部', 'neutral'], running: ['测试中', 'active'], pending: ['待测', 'neutral'],
  passed: ['已通过', 'ok'], degraded: ['降智', 'bad'], suspended: ['长期停调', 'bad'],
  limited: ['限额', 'warn'], restoring: ['等待恢复', 'warn'], off: ['已关闭', 'neutral'],
};
const busy = (r) => r.status === 'queued' || r.status === 'running';
const gateHeld = (a) => a.testingOff || a.boostLimit != null;
const restorable = (a) => a.gate?.ownedOff && !gateHeld(a);
const scored = (r) => r.status === 'done' && Number.isFinite(r.reviewScore);
const usesFixedScore = (r) => r.reviewSource === 'joint' || r.reviewSource === 'keyword';
const passed = (r) => scored(r) && (r.reviewState ? r.reviewState === 'schedulable'
  : usesFixedScore(r) ? r.reviewScore === 60 : r.reviewScore >= view.data.threshold);
const sourceLabel = (r) => ({ schedule: '周期', recovery: '限额自动复测', cooldown: '降智复测' }[r.source] || '手动');

function makeButton(text, cls, click) {
  const button = node('button', cls, text);
  button.type = 'button';
  button.addEventListener('click', () => click(button));
  return button;
}

function rowState(a, running, queued, records) {
  if (!running && a.testingOff && a.boostLimit != null && a.boostError) return 'restoring';
  if (running || a.testingOff) return 'running';
  if (a.suspendedUntil) return 'suspended';
  if (a.rateLimited) return 'limited';
  if (a.state === 'degraded') return 'degraded';
  if (!a.on) return 'off';
  const batch = view.data.batchId;
  const latest = records.find(r => !busy(r));
  const last = latest && (!batch || latest.batchId === batch || latest.source === 'cooldown' || latest.source === 'recovery') ? latest : null;
  return !queued && last && passed(last) ? 'passed' : 'pending';
}

function groupAccounts() {
  const { accounts, runs } = view.data;
  const groups = new Map(accounts.map((account) => [account.pin, { account, records: [] }]));
  for (const run of runs) groups.get(run.accountPin)?.records.push(run);
  const settings = manualSettings();
  const rows = [];
  for (const { account, records } of groups.values()) {
    const { pin } = account;
    if (!view.codes.has(pin)) view.codes.set(pin, 'A' + String(view.codes.size + 1).padStart(2, '0'));
    const running = records.find((r) => r.status === 'running');
    const queued = records.filter((r) => r.status === 'queued');
    const state = rowState(account, running, queued.length, records);
    const reason = account.suspendedUntil ? '长期停调，等待到期复测通过' : mismatch(account, settings);
    rows.push({ account, pin, records, running, queued, state, reason, code: view.codes.get(pin) });
  }
  const allowed = new Set(rows.filter((row) => !row.reason).map((row) => row.pin));
  for (const pin of view.selectedPins) if (!allowed.has(pin)) view.selectedPins.delete(pin);
  return rows;
}

function setFilter(key) {
  $('#account-search').value = '';
  view.filter = key;
  filterCards();
}

function jumpTo(row) {
  setFilter('all');
  const target = document.getElementById(`account-${row.code}`);
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'center' });
}

function locateButton(row, label, cls, detail = '') {
  const btn = makeButton(label, cls, () => jumpTo(row));
  btn.title = [`定位 ${row.code}`, row.account.label || row.pin, detail].filter(Boolean).join(' · ');
  btn.setAttribute('aria-label', btn.title);
  return btn;
}

function renderBoard() {
  const { runs, batchId, concurrency, paused, queueReason, rolling, adminConfigured, capacityProtection, reservePercent } = view.data;
  const batch = batchId ? runs.filter((r) => r.batchId === batchId) : [];
  const total = view.data.batchSize;
  const complete = total - batch.filter(busy).length;
  const percent = total ? Math.round(100 * complete / total) : 0;
  $('#batch-label').textContent = total ? `本轮已结束 ${complete} / ${total}` : '本轮尚未开始';
  $('#batch-progress').max = total || 1;
  $('#batch-progress').value = complete;
  $('#batch-percent').textContent = `${percent}%`;
  $('#queue-toggle').disabled = false;
  $('#queue-toggle').textContent = paused ? '继续补位' : '暂停补位';
  $('#queue-toggle').setAttribute('aria-pressed', String(paused));
  $('#queue-reason').textContent = queueReason || (paused ? '已暂停补位，正在执行的测试可继续完成。'
    : !adminConfigured ? '仅评分，测试时不切换账号开关。'
    : !rolling ? '滚动轮测已关闭，测试时不临时停调。'
    : capacityProtection && reservePercent ? '优先保证正常调度容量，测试结束后按结果补位。'
    : '不预留调度容量，按并发上限补位。测试中的账号仍会临时停调。');
  const active = $('#running-list');
  const normal = $('#normal-list');
  active.replaceChildren();
  normal.replaceChildren();
  const counts = { all: view.rows.length };
  for (const row of view.rows) {
    const { account, running, queued, state, code } = row;
    counts[state] = (counts[state] || 0) + 1;
    if (state === 'running') {
      const line = node('div', 'running-row');
      const boost = account.boostLimit != null && !account.boostError ? '并发 +1' : '';
      const locate = locateButton(row, code, 'running-account', boost);
      locate.append(node('span', '', [boost, account.label || row.pin].filter(Boolean).join(' · ')));
      line.append(locate);
      if (running) {
        const stage = node('span', 'run-stage');
        stage.dataset.runId = running.id;
        line.append(stage, actionButton(running));
      } else line.append(node('span', 'run-stage', '正在同步账号开关'));
      active.append(line);
    } else if (state === 'passed' || state === 'pending') {
      const label = (state === 'passed' ? '✓ ' : '• ') + code;
      const btn = locateButton(row, label, `dispatch ${state}${queued.length ? ' queued' : ''}`);
      btn.title += ` · ${queued.length ? `排队 ${queued.length} 项` : states[state][0]}`;
      normal.append(btn);
    }
  }
  if (!active.childElementCount) active.append(node('p', 'lane-empty', paused ? '已暂停补位' : '暂无正在执行的测试'));
  if (!normal.childElementCount) normal.append(node('p', 'lane-empty', '暂无正常调度账号'));
  $('#running-count').textContent = `${runs.filter((r) => r.status === 'running').length} / ${concurrency}`;
  $('#queued-count').textContent = `排队 ${runs.filter((r) => r.status === 'queued').length} 项`;
  $('#normal-count').textContent = `${(counts.passed || 0) + (counts.pending || 0)} 个`;
  $('#normal-summary').textContent = `✓ 已通过 ${counts.passed || 0}　• 待测 ${counts.pending || 0}`;
  const exceptions = $('#exceptions');
  const filters = $('#account-filters');
  filters.replaceChildren();
  exceptions.replaceChildren();
  for (const row of view.rows) {
    if (!row.account.boostError) continue;
    exceptions.append(locateButton(row, `${row.code} 并发异常`, 'pill bad', row.account.boostError));
  }
  for (const [key, [label, tone]] of Object.entries(states)) {
    const exceptional = !['all', 'running', 'passed', 'pending'].includes(key);
    if (exceptional && !counts[key] && view.filter !== key) continue;
    const text = `${label} ${counts[key] || 0}`;
    const filter = makeButton(text, 'filter', () => { view.filter = key; filterCards(); });
    filter.dataset.filter = key;
    filters.append(filter);
    // A pending restore already has an account-specific warning above.
    if (exceptional && counts[key] && key !== 'restoring') {
      exceptions.append(makeButton(text, `pill ${tone}`, () => {
        setFilter(key);
        $('#accounts').scrollIntoView({ block: 'start' });
      }));
    }
  }
}

async function toggleQueue() {
  $('#queue-toggle').disabled = true;
  try {
    await api('/api/queue', { paused: !view.data.paused });
    await refreshState(true);
  } catch (error) { showNotice(error.message); }
  finally { $('#queue-toggle').disabled = false; }
}

function updateStartButton() {
  const selected = view.selectedPins.size;
  const all = $('#select-all');
  const matched = view.rows.filter((row) => !row.reason && !row.card.hidden);
  const checked = matched.filter((row) => view.selectedPins.has(row.pin)).length;
  all.disabled = !matched.length;
  all.checked = matched.length > 0 && checked === matched.length;
  all.indeterminate = checked > 0 && checked < matched.length;
  $('#targets-import').disabled = !selected;
  $('#start-btn').disabled = view.creating || !selected;
  const off = view.rows.filter((row) => view.selectedPins.has(row.pin) && !row.account.on).length;
  const total = selected * view.data.count;
  const hint = selected ? `已选 ${selected} 个账号${off ? `（含 ${off} 个已关闭）` : ''}，共 ${total} 次测试`
    : matched.length ? `${matched.length} 个账号匹配当前配置` : '当前列表没有匹配的账号';
  $('#run-hint').textContent = `${hint}。按已保存的「${testPrompt(view.data.promptId).label}」方式执行，会消耗真实额度。`;
}

function filterCards() {
  const search = $('#account-search').value.toLowerCase().trim();
  let visible = 0;
  const histories = [];
  for (const row of view.rows) {
    const matches = [row.code, row.pin, row.account.label, row.account.user].some((x) => x?.toLowerCase().includes(search));
    row.card.hidden = !matches || (view.filter !== 'all' && view.filter !== row.state);
    if (row.card.hidden) continue;
    visible++;
    if (row.records.length) histories.push(row);
  }
  $('#account-count').textContent = visible === view.rows.length ? visible : `${visible} / ${view.rows.length}`;
  $('#account-list .empty').hidden = visible > 0;
  for (const btn of document.querySelectorAll('#account-filters button')) btn.setAttribute('aria-pressed', String(btn.dataset.filter === view.filter));
  const toggle = $('#toggle-runs');
  const open = histories.length > 0 && histories.every((row) => view.expandedAccounts.has(row.pin));
  toggle.hidden = !histories.length;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.textContent = open ? '收起全部历史' : '展开全部历史';
  updateStartButton();
}

function gateInfo(account) {
  if (account.testingOff && account.boostError && account.boostLimit != null) return { tone: 'warn', text: '临时停调，等待恢复并发上限' };
  if (account.testingOff) return { text: '测试期间临时停调' };
  const g = account.gate || {};
  if (!view.data.adminConfigured && !g.ownedOff) return { text: account.on ? '仅评分 · 开关已开启' : '仅评分 · 开关已关闭' };
  if (account.state === 'degraded') {
    if (g.reopened) return { tone: 'warn', text: '已被手动重新启用，插件不会自动关闭。', action: '重新应用' };
    if (account.on) return { tone: 'bad', text: g.applyError || '关闭未生效，账号仍在调度中。', action: '重试应用' };
    return { text: g.ownedOff ? '已退出调度，由本插件关闭' : '已退出调度，账号原本就已关闭' };
  }
  if (g.ownedOff && !account.on) return { tone: 'warn', text: g.applyError || '等待恢复账号开关', action: '重试恢复' };
  return { text: account.on ? '可调度' : '账号已手动关闭，插件不会自动开启' };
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
    await refreshState(true);
  } catch (error) {
    showNotice(error.message);
  } finally { button.disabled = false; }
}

function timingAssessment(run) {
  if (!run || run.status !== 'done') return null;
  const ms = scoreDuration(run);
  if (ms == null) return null;
  const min = view.data?.minSeconds ?? 60;
  const max = view.data?.maxSeconds ?? 120;
  const actual = ms < 1000 ? Math.round(ms) + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
  const inRange = ms >= min * 1000 && ms <= max * 1000;
  if (run.reviewSource === 'timing') {
    if (run.reviewScore === 0) {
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

function runAssessment(run) {
  if (isPelicanRun(run)) return timingAssessment(run);
  if (run.status !== 'done') return null;
  if (run.reviewSource === 'joint' && scored(run)) {
    const method = run.promptId === dubiasId ? 'Dubias 检测' : '联合检测';
    return passed(run)
      ? { tone: 'ok', label: method + '通过', reason: run.reviewReason }
      : { tone: 'bad', label: method + '未通过', reason: run.reviewReason };
  }
  if (run.reviewSource === 'keyword') {
    return passed(run)
      ? { tone: 'ok', label: '关键词命中 · 可调度', reason: run.reviewReason }
      : { tone: 'bad', label: '关键词未命中 · 降智', reason: run.reviewReason };
  }
  return run.reviewedAt ? { tone: 'neutral', label: '已人工复评', reason: run.reviewReason } : null;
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
  if (isJointRun(run)) return `${p?.stage || '正在启动检测'} · 已用时 ${elapsed}`;
  if (!p || !p.dispatchedAt) return `正在启动请求 · 已用时 ${elapsed}`;
  const route = p.route;
  const chars = p.contentChars || 0;
  const thinking = p.reasoningChars || 0;
  if (chars > 0 && route?.done) return `模型响应已结束，正在保存 · 输出 ${chars} 字符`;
  if (chars > 0) return `正在接收输出 · ${chars} 字符 · 已用时 ${elapsed}`;
  if (thinking > 0) return `模型思考中 · 已接收 ${thinking} 字符思考 · 已用时 ${elapsed}`;
  if (route?.done) return route.failure ? `Magpie 本次尝试失败，正在返回错误 · 已用时 ${elapsed}` : 'Magpie 本次响应已结束，等待插件接收';
  if (route?.failure) return `Magpie 本次尝试失败，正在返回错误 · 已用时 ${elapsed}`;
  if (p.waitPhase === 'slot') return `Magpie 正在等待并发名额 · 已用时 ${elapsed}`;
  if (p.waitPhase === 'rpm') return `Magpie 正在等待每分钟请求额度 · 已用时 ${elapsed}`;
  if (route) return `已路由至 ${route.model || run.model}${route.effort ? ' · ' + route.effort : ''} · 等待模型首字 · 已用时 ${elapsed}`;
  if (p.headersAt) return `Magpie 已开始响应 · 等待模型输出 · 已用时 ${elapsed}`;
  if (p.events > 0) return `Magpie 已建立流式响应 · 等待模型输出 · 已用时 ${elapsed}`;
  const status = p.routeStatus === 'unsupported' ? '已发送请求，等待模型响应'
    : p.routeStatus === 'unavailable' ? '暂时未能读取 Magpie 路由状态，请求仍在等待'
    : '已发送请求，等待 Magpie 返回路由状态';
  return `${status} · 已用时 ${elapsed}`;
}

function updateRunProgress() {
  const tasks = new Map(view.data.runs.filter(busy).map((run) => [run.id, run]));
  for (const el of document.querySelectorAll('.run-progress, .run-stage')) {
    const run = tasks.get(el.dataset.runId);
    if (!run) continue;
    if (el.classList.contains('run-stage') && !isJointRun(run)) {
      const p = run.progress;
      const phase = p?.route?.done ? '收尾中' : p?.contentChars ? '输出中' : p?.reasoningChars ? '思考中'
        : p?.waitPhase === 'slot' ? '等待并发名额' : p?.waitPhase === 'rpm' ? '等待每分钟额度' : '请求中';
      el.textContent = `${phase} · ${formatElapsed(Date.now() - (run.startedAt || run.createdAt))}`;
      el.title = progressText(run);
    } else {
      el.textContent = progressText(run);
      el.title = run.progress?.route?.failure || '';
    }
  }
}

function actionButton(run) {
  const busy = run.status === 'queued' || run.status === 'running';
  const btn = node('button', 'btn small' + (run.status === 'done' ? ' tinted' : ''),
    busy ? '取消' : run.status === 'done' && view.data.accounts.some((a) => a.pin === run.accountPin) ? '查看 / 复评' : '查看');
  btn.addEventListener('click', () => busy ? cancelRun(run.id, btn) : loadRun(run.id));
  return btn;
}

function assessmentBadge(run) {
  const assessment = runAssessment(run);
  if (!assessment) return null;
  const badge = node('span', 'pill ' + assessment.tone, assessment.label);
  if (assessment.reason) badge.title = assessment.reason;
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
  const prompt = runPrompt(run);
  const head = node('div', 'history-headline');
  const method = node('span', 'pill neutral', prompt.label);
  method.title = promptRule(prompt);
  head.append(node('span', 'history-time', formatTime(run.createdAt)),
    node('span', 'pill ' + statusTone(run), statusName(run)), node('span', 'pill neutral', sourceLabel(run)), method);
  const assessment = assessmentBadge(run);
  if (assessment) head.append(assessment);
  info.append(head);
  const detail = node('div', 'history-detail');
  detail.append(node('strong', '', run.modelName || run.model), node('span', 'level', run.effort || '默认'));
  const parts = [resultDuration(run)].filter(Boolean);
  if (run.boostLimit != null) parts.push(`临时并发上限 ${run.boostLimit}`);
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

function buildTrend(records) {
  const wrap = node('div', 'trend help');
  const recent = records.filter((r) => !busy(r)).slice(0, 8).reverse();
  const valid = recent.filter(scored);
  const passes = valid.filter(passed).length;
  const rate = valid.length ? `${Math.round(100 * passes / valid.length)}% (${passes}/${valid.length})` : '—';
  const track = node('span', 'trend-track');
  wrap.title = '最近 8 条结束记录，从左到右由旧到新。通过率只计其中已评分的测试，限额、失败和取消不计入。';
  for (let i = 0; i < 8; i++) {
    const run = recent[i];
    const tone = !run ? 'blank' : scored(run) ? passed(run) ? 'ok' : 'bad' : run.failureKind === 'rate_limit' ? 'warn' : 'skip';
    const mark = run ? makeButton({ ok: '✓', bad: '×', warn: '!', skip: '–' }[tone], tone, () => loadRun(run.id)) : node('span', tone);
    if (run) {
      mark.title = [formatTime(run.createdAt), runPrompt(run).label, statusName(run), resultDuration(run)].filter(Boolean).join(' · ');
      mark.setAttribute('aria-label', '查看记录 ' + mark.title);
    }
    track.append(mark);
  }
  wrap.append('近 8 次', track, node('span', 'pass-rate', `有效通过率 ${rate}`));
  return wrap;
}

function addRetestInfo(wrap, account) {
  if (account.degradedStreak || account.suspendedUntil || account.retestAt) {
    const kind = account.suspendedUntil ? '长期停调' : account.retestAt ? '冷却中' : '降智';
    const limit = view.data.streakLimit;
    const time = account.retestAt || account.suspendedUntil;
    const when = time ? ` · 复测 ${formatTime(time)}` : ' · 未安排短间隔复测';
    wrap.append(node('p', 'help error-text', `${kind} · 连续降智 ${account.degradedStreak || 0}/${limit} 次${when}`));
  }
  if (account.retestError) wrap.append(node('p', 'help error-text', account.retestError));
  if (!account.rateLimited) return;
  const info = node('div', 'help limit-info');
  const title = account.recoveryInFlight ? '限额 · 自动复测中' : account.recoveryPending ? '限额 · 等待自动复测' : '限额 · 可手动复测';
  const when = account.recoveryDueAt || account.rateLimitResetAt;
  info.append(node('span', 'pill warn', title));
  if (when) {
    const source = { reset: '上游重置时间', retry: '上游建议重试', fallback: '默认间隔' }[account.limitTiming];
    info.append(`${account.recoveryDueAt ? '复测' : '参考时间'} ${formatTime(when)}${source ? `（${source}）` : ''}`);
  }
  info.title = `触发于 ${formatTime(account.rateLimitAt)} · 已自动复测 ${account.recoveryAttempts || 0} 次。复测时间不代表套餐余额。`;
  wrap.append(info);
  if (account.recoveryLastError) wrap.append(node('p', 'help error-text', account.recoveryLastError));
}

function showHistory(row, expanded) {
  const { pin, records, card } = row;
  const history = card.querySelector('.result-history');
  if (!history) return;
  if (expanded) view.expandedAccounts.add(pin);
  else view.expandedAccounts.delete(pin);
  card.querySelector('.history-toggle').setAttribute('aria-expanded', String(expanded));
  history.hidden = !expanded;
  history.replaceChildren();
  if (expanded) for (const run of records) history.append(buildHistoryRow(run));
}

function buildCard(row) {
  const { account, pin, records, running, queued, state, code, reason } = row;
  const [label, tone] = states[state];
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
  wrap.id = `account-${code}`;
  wrap.dataset.pin = pin;
  wrap.tabIndex = -1;
  top.append(cb, node('span', 'code', code), who, node('span', `pill ${tone}`, label));
  wrap.append(top);
  const facts = node('div', 'facts');
  const plan = [account.providerName || account.provider, account.plan].filter(Boolean).join(' · ');
  const gate = gateInfo(account);
  facts.append(node('span', 'help', plan), node('span', gate.tone || '', gate.text));
  if (gate.action && !gateHeld(account)) {
    facts.append(makeButton(gate.action, 'btn small', (btn) => reapplyAccount(pin, btn)));
  }
  if (account.boostLimit != null) {
    facts.append(account.boostError ? node('span', 'pill warn', `临时并发上限 ${account.boostLimit}`)
      : node('span', 'pill active', `临时并发 +1 · 上限 ${account.boostLimit}`));
  }
  wrap.append(facts);
  if (account.boostError) {
    const warning = node('p', 'help error-text', account.boostError);
    warning.setAttribute('role', 'alert');
    wrap.append(warning);
  }
  const outcome = node('div', 'outcome');
  const latest = records.find((r) => !busy(r));
  const topLine = node('div', 'heading');
  const assessment = latest && runAssessment(latest);
  const title = latest ? assessment?.label || statusName(latest) : account.score != null ? '上次评分' : '暂无成绩';
  const display = latest && scored(latest) ? latest.reviewScore : account.score;
  topLine.append(node('strong', '', title));
  if (display != null) topLine.append(node('strong', 'score', `${latest && !scored(latest) ? '上次 ' : ''}${display} 分`));
  outcome.append(topLine);
  if (latest) {
    const prompt = runPrompt(latest);
    const parts = [sourceLabel(latest), prompt.label, latest.modelName || latest.model, latest.effort || '默认',
      resultDuration(latest), formatTime(latest.finishedAt || latest.createdAt)];
    const detail = node('p', 'help', parts.filter(Boolean).join(' · '));
    detail.title = [promptRule(prompt), latest.reviewSource === 'keyword' && assessment?.reason].filter(Boolean).join(' ');
    outcome.append(detail);
    if (latest.reviewSource === 'joint' && assessment?.reason) outcome.append(node('p', 'help', assessment.reason));
    if (latest.error && latest.failureKind !== 'rate_limit') outcome.append(node('p', 'help error-text', latest.error));
  }
  if (account.stateReason === 'restore' || account.stateReason === 'override') {
    outcome.append(node('p', 'help', account.stateReason === 'restore' ? '已手动恢复' : `手动覆盖 · ${account.state === 'degraded' ? '降智' : '可调度'}`));
  }
  if (latest && scored(latest) && account.scoreContext?.runId && account.scoreContext.runId !== latest.id) {
    outcome.append(node('p', 'help', `当前调度评分 ${account.score} 分 · 取自历史复评`));
  }
  if (account.note && !['timing', 'keyword', 'joint'].includes(account.scoreContext?.source)) {
    outcome.append(node('p', 'help note', '备注 ' + account.note));
  }
  wrap.append(outcome, buildTrend(records));
  addRetestInfo(wrap, account);
  if (running || queued.length) {
    const active = node('div', 'task');
    const task = running || queued[0];
    const text = `${sourceLabel(task)}${running ? '测试中' : '排队中'} · ${runPrompt(task).label}${queued.length ? ` · ${queued.length} 项待执行` : ''}`;
    active.append(node('strong', '', text), actionButton(task));
    if (running) active.append(runProgressLine(running));
    wrap.append(active);
  }
  if (reason) wrap.append(node('span', 'mismatch', reason));
  const foot = node('div', 'card-foot');
  if (records.length) {
    const toggle = makeButton(`历史记录 ${records.length} 条`, 'history-toggle', () => {
      showHistory(row, !view.expandedAccounts.has(pin));
      filterCards();
      updateRunProgress();
    });
    toggle.setAttribute('aria-controls', `history-${code}`);
    foot.append(toggle);
  }
  const actions = node('div', 'heading');
  if (latest) actions.append(actionButton(latest));
  const retest = makeButton('单账号复测', 'btn small', (btn) => startRun([pin], btn));
  retest.disabled = Boolean(reason || running || queued.length);
  retest.title = reason || '按已保存的测试方式、模型、思考等级和次数单独测试，会消耗额度';
  actions.append(retest);
  foot.append(actions);
  wrap.append(foot);
  if (records.length) {
    const history = node('div', 'result-history');
    history.id = `history-${code}`;
    wrap.append(history);
  }
  row.card = wrap;
  showHistory(row, view.expandedAccounts.has(pin));
}

function renderAccounts() {
  const list = $('#account-list');
  const previous = new Map(view.rows.map((row) => [row.pin, row]));
  view.rows = groupAccounts();
  renderBoard();
  for (const row of view.rows) {
    const cached = previous.get(row.pin);
    row.signature = JSON.stringify([row.account, row.records, row.reason, row.state, view.data.adminConfigured,
      view.data.minSeconds, view.data.maxSeconds, view.data.threshold, view.data.streakLimit, testPrompts()]);
    if (cached?.signature === row.signature) row.card = cached.card;
    else buildCard(row);
  }
  const empty = node('div', 'empty', view.rows.length ? '没有匹配的账号，请更改搜索或筛选条件。' : '未找到 ChatGPT 订阅账号，请先在 Magpie 登录 Codex 或 ChatGPT API。');
  // Keep unaffected cards mounted when a different account finishes.
  const children = [...view.rows.map((row) => row.card), empty];
  const next = new Set(children);
  for (const child of [...list.children]) if (!next.has(child)) child.remove();
  children.forEach((card, index) => {
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
  });
  filterCards();
  updateRunProgress();
}

async function cancelRun(id, button) {
  if (button) button.disabled = true;
  try { await api('/api/runs/' + encodeURIComponent(id) + '/cancel', {}); await refreshState(true); }
  catch (error) { showNotice(error.message); if (button) button.disabled = false; }
}

function renderReviewMetaSection() {
  const run = view.selectedRun;
  if (!run) return;
  const prompt = runPrompt(run);
  const meta = $('#review-meta');
  meta.replaceChildren();
  const add = (key, value) => {
    const dt = document.createElement('dt'); dt.textContent = key;
    const dd = document.createElement('dd'); dd.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    meta.append(dt, dd);
  };
  add('账号', view.blind ? '匿名账号' : (run.accountLabel || run.accountPin));
  add('来源', run.source === 'schedule' ? '周期测试' : run.source === 'recovery' ? '限额恢复自动复测' : run.source === 'cooldown' ? '降智或停调到期复测' : '手动测试');
  add('服务商', run.provider);
  add('模型', (run.modelName || run.model) + (run.modelName && run.modelName !== run.model ? '（' + run.model + '）' : ''));
  add('思考等级', run.effort || '默认（未传）');
  const promptId = run.promptId || prompt.id;
  add('题面', promptId ? `${prompt.label}（${promptId}）` : prompt.label);
  if (promptRule(prompt)) add('自动评分规则', promptRule(prompt));
  add('状态', statusName(run));
  if (run.failureStatus) add('网关响应', `HTTP ${run.failureStatus}`);
  if (run.limitEvidence && run.status === 'failed') {
    add('判定依据', run.limitEvidence === 'usage_message' ? '上游明确提示用量已达上限' : `上游用量错误码 ${run.limitEvidence}`);
  }
  if (run.boostLimit != null) add('临时并发上限', run.boostLimit);
  add('总耗时', formatDuration(run.durationMs));
  const assessment = runAssessment(run);
  if (isPelicanRun(run)) {
    add('Magpie 排队', run.queueMs == null ? '未报告' : formatDuration(run.queueMs));
    add('评分耗时', formatDuration(scoreDuration(run)) + (run.queueMs == null && run.durationMs != null ? '（按总耗时）' : ''));
    add('耗时判定', assessment?.reason);
  } else if (assessment) {
    const key = run.promptId === dubiasId && run.reviewSource === 'joint' ? '指纹判定' : run.reviewSource === 'joint' ? '联合判定' : run.reviewSource === 'keyword' ? '关键词判定' : '人工评分';
    add(key, [assessment.label, assessment.reason].filter(Boolean).join(' · '));
  }
  add('用量', usageText(run.usage));
  add('完成原因', run.finishReason || '—');
  if (run.responseProvider || run.responseModel) add('实际响应', [run.responseProvider, run.responseModel].filter(Boolean).join(' / '));
  if (run.error && run.failureKind !== 'rate_limit' && !isJointRun(run)) add('错误', run.error);
}

function updateReviewAccess() {
  if (view.selectedRun?.status !== 'done') return;
  const account = view.data.accounts.find((a) => a.pin === view.selectedRun.accountPin);
  const held = account && gateHeld(account);
  $('#score-save').disabled = view.savingScore || held;
  setInline($('#review-hold'), !held ? '' : account.boostError && account.boostLimit != null
    ? '临时并发上限尚未恢复，恢复后可保存评分。' : '该账号正在测试，结束后可保存评分。');
}

function renderReviewStatus(run) {
  const limited = run.failureKind === 'rate_limit';
  let message;
  if (limited) {
    message = run.status === 'cancelled' ? '因已有用量限制标记跳过，未发出请求。'
      : '上游提示达到用量上限，本次没有可评分的回答。仅凭该响应无法确定是模型限制、5 小时额度还是周额度。';
  } else if (run.status === 'done') {
    if (run.reviewSource === 'manual') {
      message = '已人工复评。可修改分数和备注后再次保存。';
    } else if (isPelicanRun(run)) {
      message = run.reviewSource === 'timing' && run.reviewScore === 0
        ? '耗时不在允许范围，已自动评 0 分、标记降智并尝试停止调度；你可以修改评分后人工重新应用。'
        : '已按耗时门限自动评分；可修改分数和备注后保存，人工重新应用。';
    } else {
      message = '可修改分数和备注后保存，人工重新应用。';
    }
  } else if (run.status === 'failed') {
    message = (run.error || '测试失败') + '。本次不计分。';
  } else {
    message = run.status === 'cancelled' ? '测试已取消，不改变任何账号评分或状态。' : '测试尚未完成。';
  }
  setInline($('#review-status'), message, run.status === 'failed' && !limited ? 'error' : '');
}

function renderReviewReport(run) {
  const isJoint = isJointRun(run);
  const checks = isJoint && Array.isArray(run.checks) ? run.checks : [];
  const list = $('#review-check-list');
  const states = { pass: ['ok', '通过'], fail: ['bad', '未通过'], unknown: ['warn', '未判定'] };
  list.replaceChildren(...checks.map(({ label, status, detail }) => {
    const [tone, text] = Object.hasOwn(states, status) ? states[status] : states.unknown;
    const item = node('li');
    const heading = node('div', 'heading');
    heading.append(node('strong', '', label), node('span', 'pill ' + tone, text));
    item.append(heading);
    if (detail) item.append(node('p', 'help', detail));
    return item;
  }));
  $('#review-checks').hidden = checks.length === 0;

  const answer = $('#review-answer');
  answer.querySelector('summary').textContent = isJoint ? '原始报告' : '原始回答';
  answer.hidden = isJoint && !run.content;
  answer.open = isJoint ? checks.length === 0 : !isPelicanRun(run);
  $('#review-raw').textContent = isJoint ? (run.content || '') : run.failureKind === 'rate_limit'
    ? '（本次没有回答正文。）' : (run.content || (run.error ? ('错误：' + run.error) : '（尚无回答正文）'));
}

function renderReview() {
  const run = view.selectedRun;
  if (!run) return;
  const pelican = isPelicanRun(run);
  const title = pelican ? '鹈鹕测试结果' : `${runPrompt(run).label} · 检测结果`;
  $('#review-title').textContent = run.failureKind || run.status === 'failed' ? statusName(run) : title;
  $('#review-sub').textContent = run.id + ' · ' + formatTime(run.createdAt);
  renderReviewMetaSection();
  renderReviewStatus(run);

  const frame = $('#review-preview');
  const noPreview = $('#review-no-preview');
  $('#review-visual').hidden = !pelican;
  const showPreview = pelican && Boolean(run.previewDocument);
  frame.hidden = !showPreview;
  if (showPreview) frame.srcdoc = run.previewDocument;
  else frame.removeAttribute('srcdoc');
  noPreview.hidden = !pelican || showPreview;
  if (!noPreview.hidden) {
    noPreview.textContent = run.status === 'done' ? '回答中没有提取到完整的 HTML 代码块；请查看原始回答并人工评分。' : '没有可预览的 HTML。';
  }
  renderReviewReport(run);

  const form = $('#score-form');
  form.hidden = run.status !== 'done';
  $('#review-hold').textContent = '';
  updateReviewAccess();
  $('#score-feedback').textContent = '';
  if (run.status === 'done') {
    const initial = run.reviewScore !== null && run.reviewScore !== undefined ? run.reviewScore : (view.data ? view.data.threshold : 60);
    $('#score-range').value = String(initial);
    $('#score-number').value = String(initial);
    $('#state-override').value = run.reviewOverride || '';
    const account = view.data ? view.data.accounts.find((a) => a.pin === run.accountPin) : null;
    $('#score-note').value = usesFixedScore(run) ? '' : (run.reviewReason ?? (account?.scoreContext?.runId === run.id ? account.note : ''));
  }
}

async function loadRun(id) {
  try {
    const run = await api('/api/runs/' + encodeURIComponent(id));
    if (!view.data.runs.some(r => r.id === id)) return;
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
  $('#review-answer').open = false;
  $('#review-check-list').replaceChildren();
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

async function startRun(accounts, button) {
  if (view.creating || !accounts.length) return;
  const settings = manualSettings();
  view.creating = true;
  button.disabled = true;
  updateStartButton();
  setInline($('#run-feedback'), '正在创建测试…');
  try {
    await api('/api/runs', { accounts, ...settings });
    setInline($('#run-feedback'), '');
    await refreshState(true);
    $('#board').scrollIntoView({ block: 'start' });
  } catch (error) {
    setInline($('#run-feedback'), error.message, 'error');
  } finally {
    view.creating = false;
    button.disabled = false;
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
  view.savingScore = true;
  updateReviewAccess();
  setInline($('#score-feedback'), '正在保存并应用…', '');
  try {
    const result = await api('/api/scores', body);
    await refreshState(true);
    if (view.selectedRunId !== body.runId) return;
    let updated;
    try { updated = await api('/api/runs/' + encodeURIComponent(body.runId)); }
    catch {
      setInline($('#score-feedback'), '评分已保存，详情暂时无法刷新。');
      return;
    }
    if (view.selectedRunId !== body.runId) return;
    view.selectedRun = updated;
    renderReviewMetaSection();
    renderReviewStatus(updated);
    let message = '评分已保存。';
    if (result.apply && result.apply.action === 'off') message += ' 官方账号已关闭，退出调度。';
    else if (result.apply && result.apply.action === 'on') message += ' 官方账号已恢复 On，可重新参与调度。';
    else if (result.apply && result.apply.action === 'skip') message += ' 账号被手动开启，未自动关闭；可点「重新应用」。';
    else if (result.apply && (result.apply.action === 'failed' || result.apply.action === 'unknown')) message += ' 调度应用未成功，请看账号状态。';
    setInline($('#score-feedback'), message, result.apply && ['failed', 'unknown'].includes(result.apply.action) ? 'error' : 'ok');
  } catch (error) {
    setInline($('#score-feedback'), error.message, 'error');
    showNotice(error.message);
  } finally {
    view.savingScore = false;
    updateReviewAccess();
  }
}

async function restoreOwned(button) {
  const owned = view.data.accounts.filter(restorable).length;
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
    await refreshState(true);
    showNotice('恢复操作完成。请检查账号状态里的 On 与备注。', result.failed ? 'error' : 'info');
  } catch (error) { setInline($('#restore-feedback'), error.message, 'error'); }
  finally { button.disabled = false; updateRestoreButton(); }
}

function updateRestoreButton() {
  const owned = view.data.accounts.filter(restorable).length;
  const btn = $('#restore-owned');
  btn.hidden = owned === 0;
  btn.disabled = owned === 0;
  if (!owned) resetArmed(btn);
}

// The gateway roster is authoritative for display. History and saved targets
// stay on disk so a temporarily missing account can return with the same pin.
function currentAccountView(data) {
  const pins = new Set(data.accounts.map(a => a.pin));
  const { schedule, recovery, batchId } = data;
  const absent = new Set(schedule.targets.filter(pin => !pins.has(pin)));
  const participants = new Set();
  data.runs = data.runs.filter(run => {
    if (batchId && run.batchId === batchId) participants.add(run.accountPin);
    if (pins.has(run.accountPin)) return true;
    absent.add(run.accountPin);
    if (run.accountLabel) absent.add(run.accountLabel);
    return false;
  });
  // Each batch uses one repeat count. Keep the original total for accounts
  // with more repeats than the retained history window.
  const batch = data.runs.filter(r => batchId && r.batchId === batchId);
  const visible = new Set(batch.map(r => r.accountPin));
  const repeats = batch[0]?.batchSize / participants.size;
  data.batchSize = Number.isInteger(repeats) ? Math.max(batch.length, repeats * visible.size) : batch.length;
  if (!batch.length) data.batchId = null;
  if (!data.runs.some(r => r.status === 'queued')) data.queueReason = null;
  schedule.targets = schedule.targets.filter(pin => pins.has(pin));
  recovery.pendingCount = data.accounts.filter(a => a.recoveryPending).length;
  recovery.inFlightCount = data.accounts.filter(a => a.recoveryInFlight).length;
  // Old saved cycle diagnostics may still name a removed account.
  for (const info of [schedule, recovery]) {
    if (!info.lastError) continue;
    info.lastError = info.lastError.split('；').filter(message => ![...absent].some(name =>
      message.startsWith(name + ' ') || message.startsWith(name + '：'))).join('；');
  }
  return data;
}

let pollTimer;
let revision = 0;
let lastSuccess = 0;
function canReopen() {
  return !pendingWrites && !view.dirty && !view.creating && !view.savingScore && !$('#review-panel').open;
}

async function loadState(version) {
  try {
    const result = await readPageState();
    if (version !== revision) return false;
    if (result.ok !== true || !Array.isArray(result.accounts) || !Array.isArray(result.runs)
      || !Array.isArray(result.schedule?.targets) || !result.recovery
      || !result.accounts.every(a => a?.pin && Array.isArray(a.models)) || !result.runs.every(r => r?.id)) {
      throw new Error('插件服务返回的状态格式不正确');
    }
    if (result.stale && view.data) throw new Error(result.syncError);
    const data = currentAccountView(result);
    view.data = data;
    for (const section of document.querySelectorAll('main > section')) section.inert = false;
    if (view.selectedRunId && !data.runs.some((r) => r.id === view.selectedRunId)) $('#review-panel').close();
    // Route and token updates only change progress text. Keep focus, scroll and
    // expanded history in place while a model is producing its answer.
    const signature = JSON.stringify(data, (key, value) => key === 'progress' ? undefined : value);
    if (signature !== view.signature) {
      renderConfig();
      renderAccounts();
      view.signature = signature;
      updateRestoreButton();
      updateReviewAccess();
    } else updateRunProgress();
    lastSuccess = data.stale ? data.snapshotAt : Date.now();
    if (data.stale) throw new Error(data.syncError);
    view.connectionFailures = 0;
    nextWake = 0;
    connectionStatus('');
    return true;
  } catch (error) {
    if (version !== revision) return false;
    view.connectionFailures++;
    if (error.expired) {
      // A new host issues a new page credential. Avoid reload loops even in
      // opaque frames where sessionStorage is unavailable.
      if (canReopen() && (lastSuccess || !new URLSearchParams(location.search).has('pelican_reconnect'))) {
        const target = serviceRoot();
        target.searchParams.set('pelican_reconnect', '1');
        if (target.href === location.href) location.reload();
        else location.replace(target.href);
      }
      connectionStatus('插件服务已重启。请保留未提交的内容后重新打开页面。', true);
    } else {
      const previous = lastSuccess ? `显示 ${formatTime(lastSuccess)} 的状态。` : '尚未取得状态。';
      connectionStatus(`${error.message}。${previous}正在自动重试，也可点击刷新。`);
    }
    return false;
  }
}

function refreshState(afterWrite = false) {
  if (afterWrite) revision++;
  if (view.refreshing) return view.refreshing;
  clearTimeout(pollTimer);
  $('#refresh').disabled = true;
  view.refreshing = (async () => {
    // Merge ordinary reads. If a write completed during a poll, discard its
    // old response and obtain one new view for all waiting callers.
    for (;;) {
      const version = revision;
      const ok = await loadState(version);
      if (version === revision) return ok;
    }
  })().finally(() => {
    view.refreshing = null;
    $('#refresh').disabled = false;
    const delay = Math.min(20000, 2000 * 2 ** Math.min(4, view.connectionFailures));
    pollTimer = setTimeout(() => refreshState(), delay);
  });
  return view.refreshing;
}

function bind() {
  bindConfig();
  $('#refresh').addEventListener('click', () => refreshState());
  $('#reopen').addEventListener('click', () => location.replace(serviceRoot().href));
  window.addEventListener('online', () => refreshState());
  $('#start-btn').addEventListener('click', (event) => startRun([...view.selectedPins], event.currentTarget));
  $('#queue-toggle').addEventListener('click', toggleQueue);
  $('#account-search').addEventListener('input', filterCards);
  $('#toggle-runs').addEventListener('click', (event) => {
    const expand = event.currentTarget.getAttribute('aria-expanded') !== 'true';
    for (const row of view.rows) if (!row.card.hidden) showHistory(row, expand);
    filterCards();
    updateRunProgress();
  });
  $('#select-all').addEventListener('change', (event) => {
    for (const row of view.rows) {
      if (row.card.hidden || row.reason) continue;
      row.card.querySelector('input').checked = event.target.checked;
      if (event.target.checked) view.selectedPins.add(row.pin);
      else view.selectedPins.delete(row.pin);
    }
    setInline($('#run-feedback'), '');
    updateStartButton();
  });
  $('#score-range').addEventListener('input', () => { $('#score-number').value = $('#score-range').value; });
  $('#score-number').addEventListener('input', () => {
    const n = scoreFromInputs();
    if (n !== null) $('#score-range').value = String(n);
  });
  $('#blind-toggle').addEventListener('change', () => { view.blind = $('#blind-toggle').checked; renderReviewMetaSection(); });
  $('#score-save').addEventListener('click', submitScore);
  $('#review-close').addEventListener('click', () => $('#review-panel').close());
  $('#review-panel').addEventListener('close', clearReview);
  $('#restore-owned').addEventListener('click', (event) => restoreOwned(event.currentTarget));
}

async function init() {
  bind();
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    showNotice('此页面只能通过 Magpie 的账号降级检测插件打开。');
    return;
  }
  for (const section of document.querySelectorAll('main > section')) section.inert = true;
  await refreshState();
  setInterval(() => {
    if (!view.connectionFailures && view.data?.runs.some((r) => r.status === 'queued' || r.status === 'running')) updateRunProgress();
  }, 1000);
}

init().catch((error) => showNotice('初始化失败：' + (error && error.message ? error.message : error)));
