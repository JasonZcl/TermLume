'use strict';

// Only the WPF host owns these operations. No password, recovery code or unlock operation crosses this bridge.
const nativeWindowLock = !!window.chrome?.webview && !window.termlume;
let windowLockState = { minutes:0, hello:false };

function windowLockPanel() {
  if (!nativeWindowLock) return '';
  return ui`<section class="preference-card" id="window-lock-panel">
    <div class="preference-card-heading"><h3>工作区锁定</h3>
    <p>仅保护此电脑上的 TermLume。锁定期间，现有 SSH 连接和文件传输继续运行。</p></div>
    ${settingRow(t('本机应用锁'), '<span id="window-lock-state"></span>',
      ui`<button class="secondary-button" type="button" id="configure-window-lock">设置应用锁</button>`)}
    ${settingRow(t('立即锁定'), t('开启后也可以点击标题栏的锁图标。'),
      ui`<button class="secondary-button" type="button" id="lock-workspace-now" disabled>锁定</button>`)}
  </section>`;
}

function bindWindowLock() {
  if (!nativeWindowLock) return;
  $('#configure-window-lock')?.addEventListener('click', () => windowLockAction('configure'));
  $('#lock-workspace-now')?.addEventListener('click', () => windowLockAction('lock'));
  showWindowLockState();
}

function showWindowLockState() {
  const { minutes, hello } = windowLockState;
  const summary = $('#window-lock-state');
  if (summary) summary.textContent = minutes
    ? t('启动时或空闲 {0} 分钟后锁定', minutes) + (hello ? ' · Windows Hello' : '')
    : t('未启用。请设置独立的应用密码并保存恢复码。');
  const lockNow = $('#lock-workspace-now');
  if (lockNow) lockNow.disabled = !minutes;
  const button = $('#window-lock-button');
  if (button) {
    button.classList.toggle('hidden', !minutes);
    button.title = t('立即锁定');
    button.setAttribute('aria-label', button.title);
  }
}

async function windowLockAction(action) {
  if (!nativeWindowLock) return;
  try {
    const status = await request('windowLock', { action });
    if (action === 'status') {
      windowLockState = status;
      showWindowLockState();
    }
  } catch (error) { toast(error.message, true); }
}

if (nativeWindowLock) document.addEventListener('DOMContentLoaded', () => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button hidden';
  button.id = 'window-lock-button';
  button.innerHTML = icon('lock');
  button.addEventListener('click', () => windowLockAction('lock'));
  $('.window-brand').before(button);
  new MutationObserver(showWindowLockState).observe(document.documentElement, {attributes:true, attributeFilter:['lang']});
  window.chrome.webview.addEventListener('message', ({ data }) => {
    if (data?.type !== 'windowLockChanged') return;
    windowLockState = data;
    showWindowLockState();
  });
  windowLockAction('status');
});
