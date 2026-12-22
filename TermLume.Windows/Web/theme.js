'use strict';

// 只保存设备界面选项，不扩展服务端偏好，也不改变 xterm 已选配色和终端内容。
const interfaceTheme = (() => {
  const storageKey = 'termlume.interfaceTheme';
  const labels = { dark: '深色', light: '浅色', system: '跟随系统' };
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  let mode = 'dark';
  let temporary = false;
  let nativeReady = false;
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (Object.hasOwn(labels, saved)) mode = saved;
  } catch { /* 禁用站点存储时沿用深色，仍可以临时切换。 */ }

  function apply() {
    document.documentElement.dataset.theme = mode === 'system'
      ? (system.matches ? 'dark' : 'light') : mode;
    if (nativeReady) syncNativeTheme();
  }
  apply();
  system.addEventListener('change', () => { if (mode === 'system') apply(); });

  // Electron 的凭据与退出确认页仅读取主题，不监听表单也不写入本地存储。
  if (document.currentScript?.hasAttribute('data-theme-readonly')) return;

  // 只在 Windows WebView2 传递最终明暗值。锁定时原生端拒绝窗口操作，解锁后重新同步。
  function syncNativeTheme() {
    request('window', { action: 'theme', light: document.documentElement.dataset.theme === 'light' }).catch(() => {});
  }
  if (window.chrome?.webview && !window.termlume) document.addEventListener('DOMContentLoaded', () => {
    nativeReady = true;
    syncNativeTheme();
    window.chrome.webview.addEventListener('message', ({ data }) => {
      if (data?.type === 'windowLockChanged') syncNativeTheme();
    });
  });

  document.addEventListener('change', event => {
    const input = event.target;
    if (input.name !== 'interface-theme' || !input.checked || !Object.hasOwn(labels, input.value)) return;
    mode = input.value;
    apply();
    try {
      window.localStorage.setItem(storageKey, mode);
      temporary = false;
    } catch {
      temporary = true;
    }
    const warning = document.getElementById('theme-save-warning');
    if (warning) warning.hidden = !temporary;
  });

  function settings() {
    return ui`<section class="preference-card interface-theme">
      <div class="preference-card-heading"><h3 id="interface-theme-title">界面主题</h3>
        <p id="interface-theme-help">仅保存在这台设备上，终端配色单独设置。</p>
      </div>
      <div class="interface-theme-options" role="radiogroup" aria-labelledby="interface-theme-title" aria-describedby="interface-theme-help">
        ${Object.entries(labels).map(([key, label]) => `<label class="interface-theme-option">
          <span class="interface-sample ${key}" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="interface-theme-label"><input type="radio" name="interface-theme" id="interface-theme-${key}"
            value="${key}" ${key === mode ? 'checked' : ''}>${escapeHtml(t(label))}</span>
        </label>`).join('')}
      </div>
      <p id="theme-save-warning" role="alert" ${temporary ? '' : 'hidden'}>无法保存主题，本次选择仅在关闭应用前有效。</p>
    </section>`;
  }
  return { settings };
})();
