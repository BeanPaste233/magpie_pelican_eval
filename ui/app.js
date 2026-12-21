'use strict';
const TOKEN = window.__pelican_eval_token;
const $ = (sel) => document.querySelector(sel);
const qTheme = new URLSearchParams(location.search).get('theme');
if (qTheme === 'dark' || qTheme === 'light') document.documentElement.dataset.theme = qTheme;

const view = {
  data: null,
  selectedPins: new Set(),
  selectedRunId: null,
  selectedRun: null,
  accountsSig: '',
  runsSig: '',
  thresholdShown: null,
  refreshing: false,
  blind: false,
  creating: false,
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
function fill(target, nodes) {
  target.replaceChildren(...nodes);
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
  if (run.status === 'queued') return '排队中';
  if (run.status === 'running') return '生成中';
  if (run.status === 'done') return run.reviewedAt ? ('已评分 ' + run.reviewScore) : '待评分';
  if (run.status === 'failed') return '失败';
  if (run.status === 'cancelled') return '已取消';
  return run.status;
}
function statusTone(run) {
  if (run.status === 'failed') return 'bad';
  if (run.status === 'cancelled') return 'neutral';
  if (run.status === 'done') return run.reviewedAt ? 'ok' : 'warn';
  return 'warn';
}

function showNotice(text, kind) {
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

function adminSourceText(data) {
  if (!data.adminConfigured) return '尚未配置 admin gateway key：可以测试和评分，但降智/恢复还不能应用。';
  if (data.adminSource === 'env') return '管理 key 已配置：来自环境变量 MAGPIE_PELICAN_ADMIN_KEY（优先）。';
  return '管理 key 已配置：保存在本机插件数据目录（不会回显）。';
}

function renderHeader() {
  const data = view.data;
  if (!data) return;
  const badge = $('#admin-badge');
  badge.textContent = data.adminConfigured ? '管理 key 已配置' : '未配置管理 key';
  badge.className = 'pill ' + (data.adminConfigured ? 'ok' : 'warn');
  $('#account-count').textContent = data.accounts.length + ' 个 ChatGPT 账号';
  setInline($('#admin-status'), adminSourceText(data), data.adminConfigured ? '' : 'error');
  const owned = data.accounts.reduce((n, a) => n + (a.gate && a.gate.ownedOff ? 1 : 0), 0);
  $('#restore-owned').disabled = owned === 0;
}

function renderAccountChecks() {
  const box = $('#account-checks');
  box.replaceChildren();
  const accounts = view.data ? view.data.accounts : [];
  if (!accounts.length) {
    box.append(node('div', 'empty', '没有找到 ChatGPT 系订阅账号（provider 为 codex 或 chatgpt-api，kind=account）。请确认 Magpie 已登录账号，且账号列表里有可用模型。'));
    return;
  }
  for (const account of accounts) {
    const label = node('label', 'account-check');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = view.selectedPins.has(account.pin);
    cb.setAttribute('aria-label', '选择账号 ' + account.label);
    cb.addEventListener('change', () => {
      if (cb.checked) view.selectedPins.add(account.pin); else view.selectedPins.delete(account.pin);
      applyPickers();
    });
    const text = node('span', 'account-check-text');
    const name = node('span', 'account-check-name', account.label || account.pin);
    name.title = account.pin;
    const sub = node('span', 'account-check-sub', [account.providerName || account.provider, account.user || '', account.on ? '' : '当前 Off', account.models.length ? (account.models.length + ' 个模型') : '无可用模型'].filter(Boolean).join(' · '));
    sub.title = account.user || '';
    text.append(name, sub);
    label.append(cb, text);
    box.append(label);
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

let pickersReady = false;
function applyPickers() {
  if (!view.data) return;
  const model = $('#model-select');
  const effort = $('#effort-select');
  const oldModel = pickersReady ? model.value : '';
  const oldEffort = pickersReady ? effort.value : '';
  const picked = [...view.selectedPins].map((pin) => view.data.accounts.find((a) => a.pin === pin)).filter(Boolean);
  if (!picked.length) {
    buildSelect(model, [{ value: '', label: '先勾选账号' }], '', true);
    buildSelect(effort, [{ value: '', label: '选择模型后可用' }], '', true);
    $('#run-hint').textContent = '账号清单只包含 ChatGPT 系订阅账号（codex / chatgpt-api）。一次测试的账号要共同支持所选模型。';
    pickersReady = true; updateStartButton(); return;
  }
  const maps = picked.map((a) => new Map(a.models.map((m) => [m.id, m])));
  const common = [...maps[0].keys()].filter((id) => maps.every((m) => m.has(id)));
  if (!common.length) {
    buildSelect(model, [{ value: '', label: '没有共同可用模型' }], '', true);
    buildSelect(effort, [{ value: '', label: '先选择账号组合' }], '', true);
    $('#run-hint').textContent = '所选账号没有共同可用的模型。请减少账号，换一组再试。';
    pickersReady = true; updateStartButton(); return;
  }
  const modelItems = common.map((id) => {
    let label = id;
    for (const m of maps) { const obj = m.get(id); if (obj && obj.name) { label = obj.name + ' · ' + id; break; } }
    return { value: id, label };
  });
  buildSelect(model, modelItems, oldModel, false);
  const chosen = model.value;
  let levels = [];
  const firstLevels = maps[0].get(chosen).reasoningLevels || [];
  levels = firstLevels.filter((lv) => maps.every((m) => (m.get(chosen).reasoningLevels || []).includes(lv)));
  const effortItems = [{ value: '', label: '默认（不传）' }].concat(levels.map((lv) => ({ value: lv, label: lv })));
  buildSelect(effort, effortItems, levels.includes(oldEffort) ? oldEffort : '', false);
  effort.disabled = levels.length === 0;
  const count = Number($('#run-count').value);
  const validCount = Number.isInteger(count) && count >= 1 && count <= 10;
  $('#run-hint').textContent = validCount
    ? '将向 ' + picked.length + ' 个账号各发 ' + count + ' 次请求，共 ' + (picked.length * count) + ' 次；模型 ' + chosen + '，思考等级 ' + (effort.value || '默认（不传）') + '。会消耗真实额度。'
    : '次数必须是 1–10 的整数。';
  pickersReady = true;
  updateStartButton();
}

function updateStartButton() {
  const button = $('#start-btn');
  const model = $('#model-select').value;
  const count = Number($('#run-count').value);
  const validCount = Number.isInteger(count) && count >= 1 && count <= 10;
  button.disabled = view.creating || !view.selectedPins.size || !model || !validCount;
}

function gateInfo(account) {
  const g = account.gate || {};
  if (account.state === 'degraded') {
    if (g.reopened) return { tone: 'warn', text: '降智，但账号被手动重新启用；插件不会自动再关，点「重新应用」才会按降智状态关闭。', action: '重新应用' };
    if (account.on && g.applyError) return { tone: 'bad', text: '降智，但关闭未生效：' + g.applyError, action: '重试应用' };
    if (account.on) return { tone: 'bad', text: '降智，尚未关闭官方账号；点「重试应用」或重新保存评分。', action: '重试应用' };
    if (g.ownedOff) return { tone: '', text: '已退出调度：本插件关闭了该账号的官方 On（owner=本插件）。', action: null };
    return { tone: '', text: '已退出调度：账号原本就是 Off（非本插件关闭）。', action: null };
  }
  if (g.applyError && g.ownedOff) return { tone: 'warn', text: '可调度，但恢复账号未生效：' + g.applyError, action: '重试应用' };
  if (g.ownedOff && !account.on) return { tone: 'warn', text: '可调度，等待恢复官方账号 On。', action: '重试恢复' };
  if (g.reopened) return { tone: 'warn', text: '账号当前开启；可调度状态。', action: null };
  if (!account.on) return { tone: '', text: '可调度；账号当前由你手动关闭，插件不会替你打开。', action: null };
  return { tone: '', text: '可调度；交给 Magpie 官方调度。', action: null };
}

function renderAccountList() {
  const list = $('#account-list');
  list.replaceChildren();
  const accounts = view.data ? view.data.accounts : [];
  if (!accounts.length) {
    list.append(node('div', 'empty', '没有符合条件的 ChatGPT 账号。首版只列出 codex / chatgpt-api 的订阅账号。'));
    return;
  }
  for (const account of accounts) {
    const wrap = node('div', 'account-item');
    const top = node('div', 'account-top');
    const main = node('div');
    const name = node('div', 'account-name', account.label || account.pin);
    const sub = node('div', 'account-sub', [account.providerName || account.provider, account.user || account.pin, account.plan || '', account.on ? 'On' : 'Off'].filter(Boolean).join(' · '));
    main.append(name, sub);
    const badges = node('div', 'account-badges');
    const stateBadge = node('span', 'pill ' + (account.state === 'degraded' ? 'bad' : 'ok'), stateName(account.state));
    const scoreBadge = node('span', 'pill neutral score-chip', account.score === null ? '未评分' : ('评分 ' + account.score));
    badges.append(stateBadge, scoreBadge);
    top.append(main, badges);
    wrap.append(top);

    const bottom = node('div', 'account-bottom');
    let reasonText = '';
    if (account.stateReason === 'override') reasonText = '手动覆盖状态';
    else if (account.stateReason === 'restore') reasonText = '恢复操作';
    else if (account.stateReason === 'score') reasonText = '按人工评分';
    if (account.scoreContext) {
      const c = account.scoreContext;
      reasonText += (reasonText ? ' · ' : '') + '评分依据 ' + (c.modelName || c.model || '—') + ' / ' + (c.effort || '默认') ;
    }
    if (reasonText) bottom.append(node('span', '', reasonText));
    if (account.note) { const note = node('span', '', '备注：' + account.note); note.title = account.note; bottom.append(note); }
    const info = gateInfo(account);
    const gateLine = node('div', 'gate-line' + (info.tone ? ' ' + info.tone : ''));
    gateLine.append(node('span', '', info.text));
    if (info.action) {
      const btn = node('button', 'mini-btn', info.action);
      btn.type = 'button';
      btn.addEventListener('click', () => reapplyAccount(account.pin, btn));
      gateLine.append(btn);
    }
    bottom.append(gateLine);
    wrap.append(bottom);
    list.append(wrap);
  }
}

async function reapplyAccount(pin, button) {
  if (button) button.disabled = true;
  try {
    const result = await api('/api/apply', { accountPin: pin });
    const action = result && result.apply && result.apply.action;
    if (action === 'off') showNotice('已重试并关闭该账号的官方 On。', 'info');
    else if (action === 'on') showNotice('已恢复该账号的官方 On。', 'info');
    else if (action === 'failed' || action === 'unknown') showNotice('重试未成功；请看账号状态里的错误信息。');
    else showNotice('没有需要变动的官方账号状态。', 'info');
    await refreshState();
  } catch (error) {
    showNotice(error.message);
    if (button) button.disabled = false;
  }
}

function renderRuns() {
  const list = $('#runs-list');
  list.replaceChildren();
  const runs = view.data ? view.data.runs : [];
  if (!runs.length) {
    list.append(node('div', 'empty', '还没有测试。选好账号、模型和思考等级后点「开始测试」。'));
    return;
  }
  for (const run of runs) {
    const item = node('div', 'run-item');
    const main = node('div', 'run-main');
    const titleText = (run.accountLabel || run.accountPin) + ' — ' + (run.modelName || run.model) + (run.effort ? ' · ' + run.effort : ' · 默认等级');
    main.append(node('div', 'run-title', titleText));
    const meta = node('div', 'run-meta');
    meta.append(node('span', '', formatTime(run.createdAt)));
    if (run.status === 'running') meta.append(node('span', '', '已接收 ' + run.contentChars + ' 字符'));
    if (run.durationMs !== null && run.durationMs !== undefined) meta.append(node('span', '', formatDuration(run.durationMs)));
    if (run.usage) meta.append(node('span', '', usageText(run.usage)));
    if (run.reviewedAt) meta.append(node('span', '', '评分于 ' + formatTime(Date.parse(run.reviewedAt))));
    if (run.error) meta.append(node('span', 'error-text', run.error));
    main.append(meta);
    const side = node('div', 'run-side');
    side.append(node('span', 'pill ' + statusTone(run), statusName(run)));
    const actions = node('div', 'run-actions');
    if (run.status === 'queued' || run.status === 'running') {
      const cancel = node('button', 'mini-btn', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => cancelRun(run.id, cancel));
      actions.append(cancel);
    }
    if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') {
      const open = node('button', 'mini-btn', run.status === 'done' ? '查看 / 评分' : '查看');
      open.type = 'button';
      open.addEventListener('click', () => loadRun(run.id, true));
      actions.append(open);
    }
    side.append(actions);
    item.append(main, side);
    list.append(item);
  }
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
  add('provider', run.provider);
  add('模型', (run.modelName || run.model) + (run.modelName && run.modelName !== run.model ? '（' + run.model + '）' : ''));
  add('思考等级', run.effort || '默认（未传）');
  add('状态', statusName(run));
  add('耗时', formatDuration(run.durationMs));
  add('用量', usageText(run.usage));
  add('完成原因', run.finishReason || '—');
  add('题面', run.promptId);
  if (run.responseProvider || run.responseModel) add('实际响应', [run.responseProvider, run.responseModel].filter(Boolean).join(' / '));
  if (run.error) add('错误', run.error);
}

function renderReview() {
  const run = view.selectedRun;
  if (!run) return;
  const panel = $('#review-panel');
  panel.hidden = false;
  $('#review-title').textContent = run.status === 'done' ? '鹈鹕测试结果' : (run.status === 'failed' ? '测试失败' : '测试结果');
  $('#review-sub').textContent = run.id + ' · ' + formatTime(run.createdAt);
  renderReviewMetaSection();
  setInline($('#review-status'), run.status === 'done'
    ? '先看预览与原始回答，再由你打 0–100 分。保存评分会立即换算「可调度 / 降智」，并尝试用官方账号开关应用。'
    : run.status === 'failed' ? '测试失败：' + (run.error || '未知错误') + '。失败不改变任何账号评分或状态。'
    : run.status === 'cancelled' ? '测试已取消，不改变任何账号评分或状态。' : '测试尚未完成。',
    run.status === 'failed' ? 'error' : '');

  const frame = $('#review-preview');
  const noPreview = $('#review-no-preview');
  if (run.previewDocument) {
    frame.hidden = false;
    frame.srcdoc = run.previewDocument;
    noPreview.hidden = true;
  } else {
    frame.hidden = true;
    frame.srcdoc = '';
    noPreview.hidden = run.status === 'done' ? false : true;
    noPreview.textContent = run.status === 'done' ? '回答中没有提取到完整的 HTML 代码块；请查看原始回答并人工评分。' : '没有可预览的 HTML。';
  }
  $('#review-raw').textContent = run.content || (run.error ? ('错误：' + run.error) : '（尚无回答正文）');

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

async function loadRun(id, scroll) {
  try {
    const run = await api('/api/runs/' + encodeURIComponent(id));
    view.selectedRunId = id;
    view.selectedRun = run;
    renderReview();
    if (scroll) {
      const panel = $('#review-panel');
      try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { panel.scrollIntoView(); }
    }
  } catch (error) { showNotice('无法读取测试结果：' + error.message); }
}

let thresholdTimer = null;
let restoreTimer = null;

function resetArmed(button) {
  if (button.dataset.armed === '1') {
    button.dataset.armed = '';
    if (button.dataset.idleLabel) button.textContent = button.dataset.idleLabel;
  }
  clearTimeout(button._armTimer);
}

function arm(button, label, timerKey) {
  if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
  button.dataset.armed = '1';
  button.textContent = label;
  clearTimeout(button._armTimer);
  button._armTimer = setTimeout(() => resetArmed(button), 5000);
}

async function saveAdminKey() {
  const input = $('#admin-key');
  const key = input.value.trim();
  if (!key) { setInline($('#admin-status'), '请先粘贴管理 gateway key。', 'error'); input.focus(); return; }
  const button = $('#admin-save');
  button.disabled = true;
  try {
    await api('/api/admin-key', { key });
    input.value = '';
    await refreshState();
    showNotice('管理 gateway key 已保存（不回显到页面）。', 'info');
  } catch (error) { setInline($('#admin-status'), error.message, 'error'); }
  finally { button.disabled = false; }
}

async function clearAdminKey() {
  const button = $('#admin-clear');
  button.disabled = true;
  try {
    await api('/api/admin-key', { clear: true });
    await refreshState();
    showNotice('已清除本插件本地保存的管理 key。若设置了环境变量，它仍然生效。', 'info');
  } catch (error) { setInline($('#admin-status'), error.message, 'error'); }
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
    const result = await api('/api/runs', { accounts: [...view.selectedPins], modelId, effort, count });
    setInline($('#run-feedback'), '已创建 ' + result.runIds.length + ' 个测试，等待排队 / 生成。', 'ok');
    showNotice('测试已排队。完成后请查看测试记录，手动打开并评分。', 'info');
    await refreshState();
  } catch (error) {
    setInline($('#run-feedback'), error.message, 'error');
    showNotice(error.message);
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

async function submitScore(event) {
  event.preventDefault();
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
    await loadRun(view.selectedRun.id, false);
    let message = '评分已保存。';
    if (result.apply && result.apply.action === 'off') message += ' 官方账号已关闭，退出调度。';
    else if (result.apply && result.apply.action === 'on') message += ' 官方账号已恢复 On，可重新参与调度。';
    else if (result.apply && result.apply.action === 'skip') message += ' 账号被手动开启，未自动关闭；可点「重新应用」。';
    else if (result.apply && (result.apply.action === 'failed' || result.apply.action === 'unknown')) message += ' 调度应用未成功，请看账号状态。';
    setInline($('#score-feedback'), message, result.apply && ['failed', 'unknown'].includes(result.apply.action) ? 'error' : 'ok');
    showNotice(message, result.apply && ['failed', 'unknown'].includes(result.apply.action) ? 'error' : 'info');
  } catch (error) {
    setInline($('#score-feedback'), error.message, 'error');
    showNotice(error.message);
  } finally { save.disabled = false; }
}

async function saveThreshold(button) {
  const n = Number($('#threshold-input').value);
  if (!Number.isInteger(n) || n < 0 || n > 100) { setInline($('#threshold-feedback'), '阈值必须是 0–100 的整数。', 'error'); return; }
  if (view.data && n === view.data.threshold) { setInline($('#threshold-feedback'), '阈值没有变化。', ''); return; }
  if (button.dataset.armed !== '1') {
    arm(button, '再次点击确认重算并应用', 'threshold');
    setInline($('#threshold-feedback'), '将按新阈值重算「按评分换算」的账号结果并应用官方开关；手动覆盖 / 恢复的账号不变。5 秒内再点一次确认。', '');
    return;
  }
  resetArmed(button);
  button.disabled = true;
  try {
    const result = await api('/api/settings', { threshold: n });
    setInline($('#threshold-feedback'), '阈值已保存；重算了 ' + result.changed + ' 个账号。', 'ok');
    await refreshState();
    $('#threshold-input').value = String(n);
    view.thresholdShown = n;
  } catch (error) { setInline($('#threshold-feedback'), error.message, 'error'); }
  finally { button.disabled = false; }
}

async function restoreOwned(button) {
  const owned = view.data ? view.data.accounts.filter((a) => a.gate && a.gate.ownedOff).length : 0;
  if (!owned) { setInline($('#restore-feedback'), '没有由本插件关闭的账号。', ''); return; }
  if (button.dataset.armed !== '1') {
    arm(button, '再点一次确认恢复账号', 'restore');
    setInline($('#restore-feedback'), '将只恢复本插件 ownedOff 的账号，并把它们设为可调度；你手动关掉的账号不会动。5 秒内再点一次确认。', '');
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
  btn.disabled = owned === 0;
}

async function refreshState() {
  if (view.refreshing) return;
  view.refreshing = true;
  try {
    const data = await api('/api/state');
    view.data = data;
    view.selectedPins.forEach((pin) => { if (!data.accounts.some((a) => a.pin === pin)) view.selectedPins.delete(pin); });
    if (view.selectedRunId && !data.runs.some((r) => r.id === view.selectedRunId)) {
      view.selectedRunId = null; view.selectedRun = null; $('#review-panel').hidden = true;
    }
    const accountsSig = JSON.stringify(data.accounts);
    if (accountsSig !== view.accountsSig) {
      view.accountsSig = accountsSig;
      renderAccountChecks();
      renderAccountList();
      applyPickers();
    }
    const runsSig = JSON.stringify(data.runs);
    if (runsSig !== view.runsSig) { view.runsSig = runsSig; renderRuns(); }
    renderHeader();
    updateRestoreButton();
    const threshold = $('#threshold-input');
    if (document.activeElement !== threshold && view.thresholdShown !== data.threshold) {
      threshold.value = String(data.threshold);
      view.thresholdShown = data.threshold;
    }
  } catch (error) {
    showNotice('读取状态失败：' + error.message);
  } finally { view.refreshing = false; }
}

function bind() {
  $('#admin-save').addEventListener('click', saveAdminKey);
  $('#admin-key').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAdminKey(); });
  $('#admin-clear').addEventListener('click', clearAdminKey);
  $('#start-btn').addEventListener('click', startRun);
  $('#model-select').addEventListener('change', applyPickers);
  $('#effort-select').addEventListener('change', applyPickers);
  $('#run-count').addEventListener('input', applyPickers);
  $('#score-range').addEventListener('input', () => { $('#score-number').value = $('#score-range').value; });
  $('#score-number').addEventListener('input', () => {
    const n = scoreFromInputs();
    if (n !== null) $('#score-range').value = String(n);
  });
  $('#blind-toggle').addEventListener('change', () => { view.blind = $('#blind-toggle').checked; renderReviewMetaSection(); });
  $('#score-form').addEventListener('submit', submitScore);
  $('#review-close').addEventListener('click', () => { $('#review-panel').hidden = true; view.selectedRunId = null; view.selectedRun = null; });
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
}

init().catch((error) => showNotice('初始化失败：' + (error && error.message ? error.message : error)));
