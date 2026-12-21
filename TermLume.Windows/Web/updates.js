'use strict';

// 更新偏好和查询结果只属于当前设备。网络、版本筛选和打开浏览器都由原生端负责。
let updateState = null;
let updateBusy = false;
let updateTimer;
let updateGeneration = 0;

function desktopUpdateSettings() {
  const latest = updateState?.available;
  const skipped = latest && updateState.skippedVersion === latest.version;
  const disabled = updateBusy ? 'disabled' : '';
  const statuses = {
    failed: '检查更新失败，请稍后重试。',
    current: '当前已是最新版本。',
    missing: '暂未找到适用于此设备的正式安装包。',
    idle: '仅检查正式版本，下载和安装由你决定。'
  };
  const status = updateBusy ? t('正在处理…') : latest
    ? t(skipped ? '已跳过 TermLume {0}' : 'TermLume {0} 可供下载', latest.version)
    : t(statuses[updateState?.status] || statuses.idle);
  return ui`<section id="desktop-updates" class="preference-card">
    <div class="update-header">
      <div><h3>软件更新</h3><span role="status">${escapeHtml(status)}</span></div>
      <button class="secondary-button" data-update="check" ${disabled}>检查更新</button>
    </div>
    ${latest ? ui`<div class="update-release">
      <strong>${escapeHtml(latest.asset)}</strong>
      ${latest.notes ? `<p dir="auto">${escapeHtml(latest.notes)}</p>` : ''}
      <div class="update-actions">
        <button class="primary-button" data-update="open" ${disabled}>在 GitHub 下载</button>
        ${skipped ? '' : ui`<button class="subtle-button" data-update="skip" ${disabled}>跳过此版本</button>`}
      </div>
    </div>` : ''}
    <div class="preference-row">
      <label class="preference-label" for="automatic-updates">自动检查更新<small>在此设备上每天向 GitHub 查询一次，不会自动下载或安装。</small></label>
      <div class="preference-control"><label class="preference-toggle"><input type="checkbox" role="switch" id="automatic-updates"
        ${updateState?.automatic ? 'checked' : ''} ${!updateState || updateBusy ? 'disabled' : ''}><span></span></label></div>
    </div>
  </section>`;
}

function refreshUpdateCard() {
  const card = $('#desktop-updates');
  if (card) card.outerHTML = desktopUpdateSettings();
}

function showUpdateNotice(version) {
  $('#desktop-update-notice')?.remove();
  if ($('#desktop-updates') && !activeSession) return;
  const notice = document.createElement('aside');
  notice.id = 'desktop-update-notice';
  notice.setAttribute('role', 'status');
  notice.innerHTML = ui`<strong>${escapeHtml(t('TermLume {0} 可供下载', version))}</strong>
    <div class="update-actions">
      <button class="secondary-button" data-update="details">查看更新</button>
      <button class="subtle-button" data-update="later">稍后提醒</button>
      <button class="subtle-button" data-update="skip">跳过此版本</button>
    </div>`;
  document.body.append(notice);
}

async function runUpdateAction(action, options = {}) {
  if (!ready || updateBusy) return;
  const generation = updateGeneration;
  updateBusy = true;
  clearTimeout(updateTimer);
  refreshUpdateCard();
  try {
    const result = await request('updates', { action, ...options });
    if (generation !== updateGeneration || !ready) return;
    updateState = result;
    const latest = result.available;
    if (action === 'automatic' && result.checked && result.automatic && latest && latest.version !== result.skippedVersion)
      showUpdateNotice(latest.version);
    else if (action !== 'automatic' || !latest) $('#desktop-update-notice')?.remove();
  } catch {
    if (generation !== updateGeneration || !ready || action === 'automatic') return;
    toast(t(action === 'open' ? '无法打开发布页面。' : action === 'check' ? '检查更新失败，请稍后重试。' : '无法保存更新设置。'), true);
  } finally {
    if (generation === updateGeneration && ready) {
      updateBusy = false;
      refreshUpdateCard();
      // 后端记录尝试时间，即使应用重启或切换账号也按本机 24 小时节流。
      if (updateState?.automatic !== false) {
        const seconds = updateState?.retryAfterSeconds || (action === 'configure' ? 1 : 86400);
        updateTimer = setTimeout(() => runUpdateAction('automatic'), seconds * 1000);
      }
    }
  }
}

function resetUpdates() {
  updateGeneration++;
  clearTimeout(updateTimer);
  updateBusy = false;
  updateState = null;
  $('#desktop-update-notice')?.remove();
}

function initializeUpdates() {
  resetUpdates();
  // 在首屏打开后异步查询，检查失败不会影响启动或当前连接。
  updateTimer = setTimeout(() => runUpdateAction('automatic'), 0);
}

document.addEventListener('change', event => {
  if (event.target.id === 'automatic-updates') runUpdateAction('configure', { enabled: event.target.checked });
});

document.addEventListener('click', event => {
  const button = event.target.closest('[data-update]');
  if (!ready || !button || button.disabled) return;
  const action = button.dataset.update;
  if (action === 'details' || action === 'later') {
    $('#desktop-update-notice')?.remove();
    if (action === 'details') {
      settingsSection = 'about';
      showView('settings');
      $('#desktop-updates')?.scrollIntoView({ block: 'nearest' });
    }
  } else if (action === 'check') runUpdateAction(action);
  else if (action === 'skip' || action === 'open') runUpdateAction(action, { version: updateState?.available?.version });
});
