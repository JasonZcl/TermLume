'use strict';

// 更新偏好和查询结果只属于当前设备。网络、版本筛选和打开浏览器都由原生端负责。
let updateState = null;
let updateBusy = false;
let updateTimer;
let updateGeneration = 0;
let updateProgress = null;

function progressText() {
  return updateProgress?.percent === 100 ? t('正在校验安装包和发布者签名…')
    : t('正在下载 {0}%', updateProgress?.percent || 0);
}

function showUpdateProgress(message) {
  if (!updateProgress || updateProgress.version !== message.version || !(message.total > 0)) return;
  updateProgress.percent = Math.min(100, Math.floor(message.received * 100 / message.total));
  const bar = $('#desktop-update-bar');
  if (bar) bar.value = updateProgress.percent;
  const text = $('#desktop-update-percent');
  if (text) text.textContent = progressText();
}

function updateDeliveryControls(latest) {
  if (updateProgress) return ui`<div class="update-progress">
    <label id="desktop-update-percent" for="desktop-update-bar">${escapeHtml(progressText())}</label>
    <progress id="desktop-update-bar" max="100" value="${updateProgress.percent}"></progress>
    <button class="secondary-button" data-update="cancel">取消下载</button>
  </div>`;
  const delivery = updateState.delivery;
  const reasons = {
    unsigned: '当前客户端未配置发布者证书，请通过 GitHub 手动安装。',
    checksum: '此版本没有可用的校验文件或安装包过大，请查看发布页。',
    invalid: '安装包或签名校验失败，已阻止安装。请重试或联系发布者。',
    failed: '下载失败，请检查网络和磁盘空间后重试。',
    cancelled: '已取消下载。',
    ready: '已验证 SHA256 和发布者签名。安装前请先保存工作。'
  };
  const disabled = updateBusy ? 'disabled' : '';
  const canDownload = ['download', 'failed', 'invalid', 'cancelled'].includes(delivery);
  const retry = delivery === 'failed' || delivery === 'invalid';
  return ui`${reasons[delivery] ? `<p role="status" class="update-hint">${escapeHtml(t(reasons[delivery]))}</p>` : ''}
    <div class="update-actions">
      ${canDownload ? ui`<button class="primary-button" data-update="download" ${disabled}>${escapeHtml(t(retry ? '重试下载' : '下载更新'))}</button>` : ''}
      ${delivery === 'ready' ? ui`<button class="primary-button" data-update="install" ${disabled}>安装更新</button>` : ''}
      <button class="${canDownload || delivery === 'ready' ? 'secondary-button' : 'primary-button'}" data-update="open" ${disabled}>在 GitHub 下载</button>
      ${updateState.skippedVersion === latest.version || delivery === 'ready' ? '' : ui`<button class="subtle-button" data-update="skip" ${disabled}>跳过此版本</button>`}
    </div>`;
}

function desktopUpdateSettings() {
  const latest = updateState?.available;
  const unavailable = updateState?.unavailableVersion;
  const skipped = latest && updateState.skippedVersion === latest.version;
  const disabled = updateBusy ? 'disabled' : '';
  const statuses = {
    failed: '检查更新失败，请稍后重试。',
    current: '当前已是最新版本。',
    missing: '暂未找到适用于此设备的安装包。',
    idle: '下载和安装前会征求你的确认。'
  };
  const status = updateProgress ? t('正在下载更新…') : updateBusy ? t('正在处理…') : latest
    ? t(skipped ? '已跳过 TermLume {0}' : 'TermLume {0} 可供下载', latest.version)
    : unavailable ? t('TermLume {0} 已发布，暂未提供适用于此设备的安装包。', unavailable)
    : t(statuses[updateState?.status] || statuses.idle);
  return ui`<section id="desktop-updates" class="preference-card">
    <div class="update-header">
      <div><h3>软件更新</h3><span role="status">${escapeHtml(status)}</span></div>
      <button class="secondary-button" data-update="check" ${disabled}>检查更新</button>
    </div>
    ${latest ? ui`<div class="update-release">
      <strong>${escapeHtml(latest.asset)}</strong>
      ${latest.notes ? `<p dir="auto">${escapeHtml(latest.notes)}</p>` : ''}
      ${updateDeliveryControls(latest)}
    </div>` : ''}
    <div class="preference-row">
      <label class="preference-label" for="update-channel">更新渠道<small>测试版包含 Beta 和 RC 版本，可能不稳定。切换后会检查一次更新。</small></label>
      <div class="preference-control"><select id="update-channel" ${!updateState || updateBusy ? 'disabled' : ''}>
        <option value="stable" ${updateState?.channel !== 'preview' ? 'selected' : ''}>稳定版</option>
        <option value="preview" ${updateState?.channel === 'preview' ? 'selected' : ''}>测试版</option>
      </select></div>
    </div>
    <div class="preference-row">
      <label class="preference-label" for="automatic-updates">自动检查更新<small>在此设备上每天向 GitHub 查询一次，不会自动下载或安装。</small></label>
      <div class="preference-control"><label class="preference-toggle"><input type="checkbox" role="switch" id="automatic-updates"
        ${updateState?.automatic ? 'checked' : ''} ${!updateState || updateBusy ? 'disabled' : ''}><span></span></label></div>
    </div>
  </section>`;
}

function refreshUpdateCard() {
  if (updateState?.currentVersion) {
    document.querySelectorAll('[data-build-version]').forEach(element => element.textContent = updateState.currentVersion);
    const badge = $('.sidebar .version');
    if (badge) badge.textContent = 'v' + updateState.currentVersion;
  }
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
  if (action === 'download') updateProgress = { version: options.version, percent: 0 };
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
  } catch (error) {
    if (generation !== updateGeneration || !ready || action === 'automatic') return;
    if (action === 'install' || action === 'download') return toast(error.message, true);
    toast(action === 'open' ? '无法打开发布页面。' : action === 'check' ? '检查更新失败，请稍后重试。' : '无法保存更新设置。', true);
  } finally {
    if (generation === updateGeneration && ready) {
      updateBusy = false;
      updateProgress = null;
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
  updateProgress = null;
  updateState = null;
  $('#desktop-update-notice')?.remove();
}

function initializeUpdates() {
  resetUpdates();
  // 在首屏打开后异步查询，检查失败不会影响启动或当前连接。
  updateTimer = setTimeout(() => runUpdateAction('automatic'), 0);
}

document.addEventListener('change', event => {
  if (event.target.id === 'update-channel') runUpdateAction('channel', { channel: event.target.value });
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
  else if (action === 'cancel' && updateProgress) request('updates', { action: 'cancel' }).catch(error => toast(error.message, true));
  else if (['skip', 'open', 'download', 'install'].includes(action)) runUpdateAction(action, { version: updateState?.available?.version });
});
