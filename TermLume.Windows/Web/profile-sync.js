'use strict';

let profileSyncPanel = null;
const profileCategories = {
  connection: ['clock', '超时与保活', '只同步下列时间设置。自动重连和终端布局留在本机。'],
  routes: ['link', '连接方式', '应用时仅更新云端列出的主机。请核对代理和跳板机，SSH Agent 密钥需在本机选择。'],
  forwards: ['transfer', '转发模板', '应用会替换本机当前工作区的模板。转发始终需要手动启动。'],
  sftp: ['star', '远端收藏', '仅替换当前 SFTP 主机和账号的远端收藏。最近目录与本地路径留在本机。']
};

function closeProfileSync() {
  const panel = profileSyncPanel;
  if (!panel) return;
  profileSyncPanel = null;
  if (panel.confirming && $('#confirm-dialog').open) $('#confirm-cancel').click();
  panel.preview = null;
  panel.dialog.close();
  panel.dialog.replaceChildren();
  panel.dialog.remove();
}

function currentProfileSync(panel) {
  return profileSyncPanel === panel && panel.dialog.open && ready &&
    panel.generation === authenticationGeneration && panel.workspaceId === workspaceSyncState.context?.id;
}

function profileHost(id) {
  const host = workspace.hosts.find(h => h.id === id);
  return host ? host.name + ' · ' + routeEndpoint(host) : t('主机不存在。');
}

function profileAddress(host, port) {
  return (host.includes(':') ? '[' + host + ']' : host) + ':' + port;
}

// 逐行渲染公开字段，不显示整个配置对象。云端返回的名称及路径一律作纯文本。
function profileRows(category, settings) {
  if (!settings) return ui`<p class="sync-empty">尚未上传</p>`;
  const values = settings[category];
  const row = (title, detail) => `<li><bdi>${escapeHtml(title)}</bdi>${detail ? `<small><bdi>${escapeHtml(detail)}</bdi></small>` : ''}</li>`;
  let rows;
  if (category === 'connection') {
    rows = [['连接超时', values.connectTimeoutSeconds], ['保活间隔', values.keepAliveSeconds], ['SFTP 操作超时', values.sftpTimeoutSeconds]]
      .map(([label, duration]) => row(t(label), duration === 0 ? t('已关闭') : t('{0} 秒', duration)));
  } else if (category === 'routes') {
    rows = values.map(route => {
      const via = route.jumpHostId ? profileHost(route.jumpHostId) : route.proxyHost ? profileAddress(route.proxyHost, route.proxyPort) : '';
      return row(profileHost(route.hostId), [routeTypeName(route), via, authenticationName(route.authentication)].filter(Boolean).join(' · '));
    });
  } else if (category === 'forwards') {
    rows = values.map(item => row(item.name + ' · ' + profileHost(item.hostId),
      '127.0.0.1:' + item.localPort + ' → ' + profileAddress(item.remoteHost, item.remotePort)));
  } else {
    rows = values[0].paths.map(path => row(path));
  }
  return rows.length ? '<ul>' + rows.join('') + '</ul>' : ui`<p class="sync-empty">无记录</p>`;
}

function renderProfileSync(panel) {
  const {dialog, category, preview, busy} = panel;
  const remote = category === 'sftp';
  const disconnected = remote && !sftpState.sessionId;
  const action = (name, label, glyph, style, disabled) =>
    `<button type="button" data-sync="${name}" class="${style}-button" ${busy || disabled ? 'disabled' : ''}>${icon(glyph)}${escapeHtml(t(label))}</button>`;
  const tabs = Object.entries(profileCategories).map(([key, [glyph, name]]) =>
    `<button type="button" data-category="${key}" aria-pressed="${category === key}" ${busy ? 'disabled' : ''}>${icon(glyph)}${escapeHtml(t(name))}</button>`).join('');
  const columns = preview ? ui`<div class="sync-compare">
    <section><h3>${icon('computer')}当前设备</h3>${profileRows(category, preview.local)}</section>
    <section><h3>${icon('server')}云端<small>${escapeHtml(t('版本 {0}', preview.revision))}</small></h3>${profileRows(category, preview.cloud)}</section>
  </div>` : '';
  const stale = remote && preview && panel.sessionId !== sftpState.sessionId;
  const equal = preview && JSON.stringify(preview.local) === JSON.stringify(preview.cloud);
  const status = panel.error || (busy ? '正在处理…' : disconnected || stale ? '请先连接需要同步收藏的 SFTP 主机。' :
    equal ? '两端设置一致' : preview ? '' : '选择一个类别，对比后再决定是否同步。');
  dialog.innerHTML = ui`<div class="dialog-heading"><div><h2 id="profile-heading">个人设置同步</h2>
    <p><bdi>${escapeHtml(workspaceSyncState.context.name)}</bdi> · ${t('仅当前账号可见，不会自动同步。')}</p></div>
    <button type="button" class="icon-button" data-sync="close" aria-label="关闭" ${panel.committing ? 'disabled' : ''}>${icon('close')}</button></div>
    <div class="sync-categories">${tabs}</div>
    <p class="sync-hint">${escapeHtml(t(profileCategories[category][2]))}</p>
    ${remote && sftpState.sessionId ? `<bdi class="sync-host">${escapeHtml(profileHost(sftpState.hostId))}</bdi>` : ''}
    ${columns}
    <div role="status" class="sync-status ${panel.error ? 'failed' : ''}">${escapeHtml(t(status))}</div>
    <footer class="dialog-footer">
      ${preview?.cloud ? action('remove', '删除云端副本', 'trash', 'danger', stale) : ''}
      ${action('preview', preview ? '重新对比' : '对比设置', 'refresh', preview ? 'secondary' : 'primary', disconnected)}
      ${preview ? action('upload', '上传本机设置', 'upload', 'secondary', equal || stale) : ''}
      ${preview ? action('apply', '应用到本机', 'download', 'primary', !preview.cloud || equal || stale ||
        category === 'routes' && !preview.cloud.routes.length) : ''}
    </footer>`;
}

function profileConfirmation(category, action) {
  const name = t(profileCategories[category][1]);
  if (action === 'remove') return [t('删除云端副本？'), t('删除当前范围的“{0}”云端副本。本机设置不受影响。', name)];
  if (action === 'upload') return [t('上传本机设置？'), category === 'sftp' ?
    t('仅上传当前 SFTP 主机和账号的远端收藏，替换此连接的云端副本。') :
    t('将本机的“{0}”上传至当前工作区，替换这个类别的云端数据。', name)];
  return [t('应用到本机？'), t(profileCategories[category][2]) + ' ' + t('不会自动连接，也不会改变当前会话。')];
}

async function runProfileSync(panel, action) {
  if (!currentProfileSync(panel) || panel.busy || panel.confirming) return;
  const {category, workspaceId, preview} = panel;
  const sessionId = category === 'sftp' ? sftpState.sessionId : undefined;
  const payload = {action, category, workspaceId, sessionId};
  if (action !== 'preview') {
    if (!preview) return;
    if (sessionId !== panel.sessionId) {
      panel.preview = null;
      panel.error = 'SFTP 会话已断开，请重新连接。';
      renderProfileSync(panel);
      return;
    }
    panel.confirming = true;
    const confirmed = await confirmAction(...profileConfirmation(category, action));
    panel.confirming = false;
    if (!confirmed || !currentProfileSync(panel) || category !== panel.category || preview !== panel.preview) return;
    if (category === 'sftp' && sessionId !== sftpState.sessionId) {
      panel.preview = null;
      panel.error = 'SFTP 会话已断开，请重新连接。';
      renderProfileSync(panel);
      return;
    }
    payload.ticket = preview.ticket;
    payload.confirmed = true;
    panel.committing = true;
  }
  panel.sessionId = sessionId;
  panel.busy = true;
  panel.error = '';
  panel.preview = null;
  renderProfileSync(panel);
  try {
    const result = await request('profileSync', payload);
    if (!currentProfileSync(panel)) return;
    if (action === 'preview') {
      panel.preview = result;
      return;
    }
    if (action === 'apply') {
      if (category === 'sftp') resetSftpPlaces('remote');
      if (category === 'connection' || category === 'routes') {
        cancelAllReconnects();
        cancelSftpReconnect();
        const state = await request('workspaceSync');
        if (!currentProfileSync(panel) || state.context?.id !== workspaceId) return;
        workspaceSyncState = state;
        connectionSettings = state.connectionSettings;
      }
    }
    closeProfileSync();
    if (currentView === 'settings' && settingsSection === 'connections') renderSettingsPreservingFocus();
    toast(t(action === 'apply' ? '设置已应用到本机。' : action === 'remove' ? '已删除云端副本。' : '已上传本机设置。'));
  } catch (error) {
    panel.error = error.message;
  } finally {
    panel.busy = false;
    panel.committing = false;
    if (currentProfileSync(panel)) {
      renderProfileSync(panel);
      panel.dialog.querySelector('[data-sync="preview"]').focus();
    } else if (profileSyncPanel === panel) closeProfileSync();
  }
}

function openProfileSync() {
  if (!ready || savingConnectionSettings || profileSyncPanel) return;
  const workspaceId = workspaceSyncState.context?.id;
  if (!workspaceId) return toast(t('当前工作区服务不支持个人设置同步，请先升级服务。'), true);
  const dialog = document.createElement('dialog');
  dialog.id = 'profile-sync';
  dialog.setAttribute('aria-labelledby', 'profile-heading');
  const panel = profileSyncPanel = {dialog, workspaceId, category: 'connection', generation: authenticationGeneration};
  dialog.addEventListener('cancel', event => { event.preventDefault(); if (!panel.committing) closeProfileSync(); });
  dialog.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || !currentProfileSync(panel)) return;
    if (button.dataset.sync === 'close') return closeProfileSync();
    if (panel.busy || panel.confirming) return;
    if (button.dataset.category) {
      panel.category = button.dataset.category;
      panel.preview = null;
      panel.error = '';
      renderProfileSync(panel);
      dialog.querySelector('[aria-pressed="true"]').focus();
    } else if (button.dataset.sync) void runProfileSync(panel, button.dataset.sync);
  });
  renderProfileSync(panel);
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector('[aria-pressed="true"]').focus();
}
