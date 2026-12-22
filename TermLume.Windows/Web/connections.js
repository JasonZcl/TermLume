'use strict';

// 连接策略与共享 preferences 隔离，按账号和工作区保存。
const defaultConnectionSettings = Object.freeze({
  connectTimeoutSeconds: 20, keepAliveSeconds: 25, sftpTimeoutSeconds: 30, autoReconnect: false
});
let connectionSettings = defaultConnectionSettings;
let savingConnectionSettings = false;
let connectionSettingsError = '';

function connectionSettingsView() {
  function duration(key, label, hint, min, max) {
    const id = 'connection-' + key;
    return settingRow(t(label), t(hint), ui`<span class="connection-duration">
      <input id="${id}" data-connection="${key}" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" required value="${connectionSettings[key]}">秒
    </span>`, id);
  }
  const toggle = ui`<label class="preference-toggle"><input type="checkbox" role="switch"
    id="auto-reconnect" data-connection="autoReconnect" ${connectionSettings.autoReconnect ? 'checked' : ''} aria-label="自动重连"><span></span></label>`;
  return ui`<section class="preference-card">
    <div class="preference-card-heading"><h3>网络中断后</h3><p>重连会建立新会话，保留终端显示，不会重新执行命令或自动重传文件。</p></div>
    ${settingRow(t('自动重连'), t('仅在网络异常后重试，依次等待 3、5、10、20、30 秒。每次仍需确认凭据，可随时取消。'), toggle, 'auto-reconnect')}
  </section>
  <section class="preference-card">
    <div class="preference-card-heading connection-settings-heading">
      <div><h3>超时与保活</h3><p>对新连接生效，可手动同步到其他设备。</p></div>
      <button type="button" class="secondary-button" id="connection-defaults">恢复默认</button>
    </div>
    ${duration('connectTimeoutSeconds', '连接超时', '建立 SSH 或 SFTP 连接的等待时间，5 至 120 秒。', 5, 120)}
    ${duration('keepAliveSeconds', '保活间隔', '定期发送保活消息，减少空闲断开。可设 5 至 300 秒，填 0 关闭。', 0, 300)}
    ${duration('sftpTimeoutSeconds', 'SFTP 操作超时', '单次文件操作的等待时间，5 至 300 秒。', 5, 300)}
  </section>
  ${workspaceSyncState.enabled ? ui`<section class="preference-card">
    ${settingRow(t('个人设置同步'), t('按需同步超时、连接方式、转发模板或远端收藏。默认关闭，仅你可见。'),
      ui`<button type="button" class="secondary-button" id="profile-sync-open">${icon('transfer')}管理同步</button>`)}
  </section>` : ''}
  ${terminalLayoutSettings()}
  <section class="preference-card">
    <div class="preference-card-heading"><h3>本机 SSH 凭据</h3><p>仅列出当前工作区已保存的密码和私钥口令。移除后，下次连接需要重新输入。</p></div>
    <div id="saved-credentials" aria-live="polite"></div>
  </section>`;
}

function bindSavedCredentials() {
  const list = $('#saved-credentials');
  const generation = authenticationGeneration;
  const active = () => ready && list.isConnected && authenticationGeneration === generation;
  async function update(action, hostId) {
    try {
      const entries = await request('sshCredentials', action === 'forgetAll' ? { action, confirmed: true } : {action, hostId});
      if (!active()) return;
      list.innerHTML = entries.map((entry, index) => settingRow(entry.name,
        t(entry.key ? '私钥口令' : '密码'), ui`<button type="button" class="secondary-button" data-forget="${index}">移除</button>`
      )).join('') || ui`<div class="preference-row"><div class="preference-label">尚未保存 SSH 凭据</div></div>`;
      if (entries.length) {
        list.insertAdjacentHTML('beforeend', ui`<div class="preference-link-row"><span>当前工作区</span><button type="button" class="danger-button" data-forget-all>清除全部 SSH 凭据</button></div>`);
        list.querySelector('[data-forget-all]').addEventListener('click', async event => {
          const button = event.currentTarget;
          if (!await confirmAction(t('清除全部 SSH 凭据？'), t('仅删除当前工作区在此设备保存的 SSH 密码和私钥口令。已建立的连接和私钥文件不受影响。')) || !active()) return;
          button.disabled = true;
          await update('forgetAll');
          button.disabled = false;
        });
      }
      list.querySelectorAll('[data-forget]').forEach(button => button.addEventListener('click', async () => {
        const entry = entries[Number(button.dataset.forget)];
        if (!await confirmAction(t('移除本机凭据？'), t('将从系统凭据库移除“{0}”的凭据。已建立的连接不受影响。', entry.name)) || !active()) return;
        button.disabled = true;
        await update('forget', entry.hostId);
        button.disabled = false;
      }));
    } catch (error) {
      if (!active()) return;
      if (action === 'list') list.textContent = t(error.message);
      else toast(error.message, true);
    }
  }
  void update('list');
}

function bindConnectionSettings() {
  bindSavedCredentials();
  bindLayoutSettings();
  const controls = [...$('#page').querySelectorAll('[data-connection]')];
  const reset = $('#connection-defaults');
  const sync = $('#profile-sync-open');
  sync?.addEventListener('click', openProfileSync);
  const setBusy = busy => { for (const element of [...controls, reset, sync]) if (element) element.disabled = busy; };
  setBusy(savingConnectionSettings);
  async function save(next) {
    if (!ready || savingConnectionSettings) return;
    const generation = authenticationGeneration;
    savingConnectionSettings = true;
    connectionSettingsError = '';
    setBusy(true);
    const status = $('#preferences-status');
    status.textContent = t('正在保存更改…');
    try {
      const saved = await request('connectionSettings', { settings: next });
      if (generation !== authenticationGeneration) return;
      connectionSettings = saved;
      if (!saved.autoReconnect) {
        cancelAllReconnects();
        cancelSftpReconnect();
      }
    } catch (error) {
      if (generation === authenticationGeneration) {
        connectionSettingsError = error.message;
        toast(error.message, true);
      }
    } finally {
      savingConnectionSettings = false;
      if (ready && currentView === 'settings' && settingsSection === 'connections') renderSettingsPreservingFocus();
    }
  }
  for (const element of controls) {
    element.addEventListener('change', () => {
      const key = element.dataset.connection;
      const value = element.type === 'checkbox' ? element.checked : element.valueAsNumber;
      if (!element.checkValidity() || (key === 'keepAliveSeconds' && value !== 0 && value < 5)) {
        element.value = connectionSettings[key];
        toast('请输入允许范围内的整数秒数。', true);
        return;
      }
      if (value !== connectionSettings[key]) save({ ...connectionSettings, [key]: value });
    });
    element.addEventListener('keydown', event => { if (event.key === 'Enter') element.blur(); });
  }
  reset.addEventListener('click', () => save({ ...defaultConnectionSettings, autoReconnect: connectionSettings.autoReconnect }));
}
