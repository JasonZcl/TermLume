'use strict';

let deviceAlertTimer;
let deviceAlertEpoch = 0;

function resetAccountSecurity() {
  deviceAlertEpoch++;
  clearTimeout(deviceAlertTimer);
  $('#account-device-alert')?.remove();
}

function openAccountDevices() {
  collaborationTab = 'devices';
  resetCollaboration();
  showView('collaboration');
}

function canReviewDevices() {
  return ready && authenticationState.isAuthenticated && !authenticationState.validationPending &&
    workspaceSyncState.connected && !document.body.classList.contains('authentication-required');
}

function renderDeviceAlert(events) {
  $('#account-device-alert')?.remove();
  if (!events.length) return;
  const { id, eventId, name, platform, loginAt, reauthorized } = events[0];
  const notice = document.createElement('div');
  notice.id = 'account-device-alert';
  notice.className = 'workspace-sync-notice sync-conflict';
  notice.setAttribute('role', 'alert');
  const description = reauthorized ? t('设备重新登录，请核对') : t('新设备登录，请核对');
  const label = String(name).slice(0, 32) + ' · ' + platform + ' · ' + new Date(loginAt).toLocaleString();
  notice.innerHTML = `<span><strong>${escapeHtml(description)} (${events.length})</strong>　${escapeHtml(label)}</span>
    <div><button class="secondary-button" data-review>${t('是我本人')}</button>
    <button class="danger-button" data-revoke>${t('撤销此设备')}</button>
    <button class="subtle-button" data-devices>${t('设备管理')}</button></div>`;
  $('#workspace-sync-notice')?.before(notice);
  notice.querySelector('[data-devices]').onclick = openAccountDevices;
  const stillActive = () => notice.isConnected && canReviewDevices();
  const decide = async revoke => {
    if (!stillActive()) return;
    notice.querySelectorAll('button').forEach(button => { button.disabled = true; });
    try {
      if (revoke && !await confirmAction(t('撤销此设备？'), t('该设备的原登录授权将无法访问工作区，在线客户端随后会退出。重新使用需要再次登录。'))) return;
      if (!stillActive()) return;
      if (revoke) await adminRequest('device.revoke', { id });
      else await adminRequest('device.review', { id, eventId });
      if (stillActive()) await watchAccountSecurity();
    } catch (error) {
      if (stillActive()) toast(error.message, true);
    } finally {
      notice.querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
  };
  notice.querySelector('[data-review]').onclick = () => decide(false);
  notice.querySelector('[data-revoke]').onclick = () => decide(true);
}

// 每分钟检查一次。切换账号时丢弃上一账号的延迟响应；网络异常时保留未处理的提醒。
async function watchAccountSecurity(manual = false) {
  const epoch = ++deviceAlertEpoch;
  clearTimeout(deviceAlertTimer);
  try {
    if (!canReviewDevices()) {
      if (manual) toast('请先连接工作区服务。', true);
      return;
    }
    const events = await adminRequest('device.alerts');
    if (epoch !== deviceAlertEpoch || !canReviewDevices() || !Array.isArray(events)) return;
    renderDeviceAlert(events);
    if (manual && !events.length) toast('没有待确认的设备登录。');
  } catch (error) {
    if (manual && epoch === deviceAlertEpoch) toast(error.message, true);
  } finally {
    if (epoch === deviceAlertEpoch) deviceAlertTimer = setTimeout(watchAccountSecurity, 60000);
  }
}

function accountSecurityPanel() {
  return `<section id="account-security" class="preference-card"><div class="preference-card-heading"><h3>${t('账号安全')}</h3>
    <p>${t('发现新设备登录或已撤销的设备重新登录时，会在本机提醒。')}</p></div>
    ${settingRow(t('设备登录提醒'), t('如有陌生登录，请撤销设备并检查 Aegis-IAM 账号安全。'),
      `<button class="secondary-button" id="check-device-alerts">${t('立即检查')}</button>
       <button class="subtle-button" id="open-account-devices">${t('设备管理')}</button>`)}
    ${settingRow(t('注销 TermLume 账号'), t('永久删除个人工作区和本机账号数据，保留 Aegis-IAM 身份。'),
      `<button class="danger-button" id="delete-account">${t('注销账号')}</button>`)}
  </section>`;
}

function bindAccountSecurity() {
  const button = $('#delete-account');
  if (!button) return;
  $('#check-device-alerts').onclick = () => watchAccountSecurity(true);
  $('#open-account-devices').onclick = openAccountDevices;
  button.onclick = async () => {
    const generation = authenticationGeneration;
    const workspaceId = workspaceSyncState.context?.id;
    button.disabled = true;
    try {
      const { code } = await adminRequest('account.prepareDelete');
      if (generation !== authenticationGeneration || workspaceSyncState.context?.id !== workspaceId || !ready) return;
      if (!/^DELETE [A-F0-9]{6}$/.test(code)) throw new Error('注销确认无效或已过期，请重新发起。');
      const user = authenticationState.user;
      const target = escapeHtml(user?.username || user?.name || '');
      openEditor(editorHeader(t('注销 TermLume 账号') + ' · ' + target,
        t('此操作无法撤销。再次授权时会创建空白个人工作区。'), 'TERMLUME') +
        `<div class="form-grid">
          <div class="field full"><span>${t('删除云端个人工作区、成员资格、设备和个人记录，清除本机该账号的缓存与已保存的 SSH 凭据。')}</span></div>
          <div class="field full"><span>${t('保留 Aegis-IAM 身份、共享工作区内容与匿名审计。其他设备缓存、备份、导出文件和私钥不会被清除。')}</span></div>
          <div class="field full"><label for="account-confirmation">${t('请在 5 分钟内输入')} <strong>${code}</strong></label>
            <input id="account-confirmation" name="confirmation" required autocomplete="off" spellcheck="false" maxlength="13" autofocus></div>
        </div><div id="form-error" class="form-error" role="alert"></div>
        <div class="dialog-footer"><button class="secondary-button" type="button" data-action="closeEditor">${t('取消')}</button>
        <button class="danger-button" type="submit">${t('注销并删除')}</button></div>`, async form => {
          const confirmation = new FormData(form).get('confirmation');
          if (confirmation !== code) throw new Error('请输入完整的注销确认码。');
          if (!ready || generation !== authenticationGeneration || workspaceSyncState.context?.id !== workspaceId) return;
          const receipt = await adminRequest('account.delete', { confirmation });
          if (!receipt?.deleted) throw new Error('未能确认注销结果，请重新登录核对。');
          if (authenticationState.isAuthenticated && generation !== authenticationGeneration) return;
          const result = [t('已注销 TermLume 账号。Aegis-IAM 账号未更改。')];
          if (!receipt.localCleared) result.push(t('本机部分数据未能清除，请检查账号缓存和系统凭据库。'));
          if (!receipt.revocationSucceeded) result.push(t('请在 Aegis-IAM 中撤销此应用的授权。'));
          if (!authenticationState.isAuthenticated) {
            authenticationError = result.length > 1 ? result.join(' ') : '';
            renderAuthentication();
            if (!authenticationError) toast('已注销 TermLume 账号。Aegis-IAM 账号未更改。');
          } else toast(result.join(' '), !receipt.localCleared || !receipt.revocationSucceeded);
        });
    } catch (error) {
      if (generation === authenticationGeneration) toast(error.message, true);
    } finally { button.disabled = false; }
  };
}
