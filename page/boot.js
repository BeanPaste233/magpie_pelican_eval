// The native Magpie page has connect-src 'none'. Do not probe with fetch:
// navigating to the declared page service is the supported transport.
(async () => {
  const message = document.getElementById('boot-message');
  const detail = document.getElementById('boot-detail');
  const retry = document.getElementById('boot-retry');
  retry.addEventListener('click', () => location.reload());
  function failure(text, extra = '') {
    message.textContent = text;
    detail.textContent = extra;
    retry.hidden = false;
  }
  let theme = '';
  let service = '';
  let port = 3491;
  try {
    const ready = await window.magpie?.ready;
    if (typeof ready?.dark === 'boolean') theme = ready.dark ? 'dark' : 'light';
  } catch {}
  try {
    const value = window.magpie?.service;
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) service = value;
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const candidate = Number(options?.port);
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) port = candidate;
  } catch {}
  let target;
  if (service) {
    target = new URL(service);
    if (!target.pathname.endsWith('/')) target.pathname += '/';
  } else {
    const host = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const local = host === '' || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
    if (!local) {
      failure('当前远程 Magpie 没有提供插件服务转发，无法打开此页面。', '请使用支持 page.service 的最新 Magpie 版本或本机桌面版。');
      return;
    }
    target = new URL('http://127.0.0.1:' + port + '/');
  }
  if (theme) target.searchParams.set('theme', theme);
  const timer = setTimeout(() => failure('插件服务未能打开，请确认插件宿主正在运行。', '可以重新打开页面；本操作不会自动调用模型。'), 6000);
  window.addEventListener('pagehide', () => clearTimeout(timer), { once: true });
  location.replace(target.href);
})().catch(() => {
  document.getElementById('boot-message').textContent = '无法读取 Magpie 插件环境，请重新打开页面。';
  document.getElementById('boot-retry').hidden = false;
});
