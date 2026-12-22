'use strict';

function localSecurityPanel() {
  return ui`<section class="preference-card">
    <div class="preference-card-heading"><h3>本机数据保护</h3><p>仅影响当前设备的这个工作区。</p></div>
    <div id="local-security" aria-live="polite"></div>
  </section>`;
}

function bindLocalSecurity() {
  const area = $('#local-security');
  const generation = authenticationGeneration;
  const workspaceId = workspaceSyncState.context?.id;
  const current = () => ready && area.isConnected && generation === authenticationGeneration &&
    workspaceSyncState.context?.id === workspaceId;

  const prompts = {
    enable: ['加密本机数据？', '密钥保存在系统凭据库。重装系统或丢失密钥会导致本地数据和未同步的修改无法恢复。请先同步，并避免降级使用。'],
    rotate: ['更换加密密钥？', '将用新密钥重新加密当前工作区的本机数据。完成后旧密钥将被删除，旧的加密文件副本将无法使用。'],
    disable: ['关闭本机加密？', '此工作区的本机数据将恢复为明文。关闭后旧密钥将被删除，旧的加密文件副本将无法使用。']
  };
  function draw(state) {
    const placeholder = state.seconds == null ? ui`<option value="" disabled selected>未设置</option>` : '';
    const options = placeholder + [0, 15, 30, 60, 120].map(n => `<option value="${n}" ${state.seconds === n ? 'selected' : ''}>${n ? t('{0} 秒', n) : t('关闭')}</option>`).join('');
    const buttons = state.encrypted
      ? ui`<button type="button" class="secondary-button" data-encrypt="rotate">更换密钥</button>
        <button type="button" class="subtle-button" data-encrypt="disable">关闭加密</button>`
      : ui`<button type="button" class="secondary-button" data-encrypt="enable">开启加密</button>`;
    area.innerHTML = settingRow(t(state.encrypted ? '本机配置已加密' : '本机配置未加密'),
      t('保护工作区缓存、待同步修改、连接配置、布局、凭据索引和本机日志。云端数据与导出文件不受此设置影响。'),
      state.supported ? buttons : t('系统凭据库不可用')) +
      settingRow(t('自动清除剪贴板'), t('适用于终端复制和应用内复制按钮。仅尝试清除仍匹配的文本，无法清理其他应用保存的历史。'),
        `<select id="clear-clipboard-after">${options}</select>`, 'clear-clipboard-after');
    if (state.seconds == null) toast('剪贴板设置无效，请重新设置。', true);
    area.querySelector('select').addEventListener('change', event =>
      update({ action: 'clipboard', seconds: Number(event.target.value) }));
    for (const button of area.querySelectorAll('[data-encrypt]')) {
      button.addEventListener('click', async () => {
        const action = button.dataset.encrypt;
        const [title, body] = prompts[action];
        if (await confirmAction(t(title), t(body)) && current()) await update({ action, confirmed: true });
      });
    }
  }

  async function update(payload) {
    if (!current()) return;
    for (const input of area.querySelectorAll('button,select')) input.disabled = true;
    try {
      const state = await request('localSecurity', payload);
      if (current()) {
        draw(state);
        if (payload.action === 'rotate') toast('本机加密密钥已更换。');
      }
    } catch (error) {
      if (!current()) return;
      if (payload.action === 'status') area.textContent = error.message;
      else {
        // Some files may already have changed before a failed conversion. Never claim the old state.
        toast(error.message, true);
        await update({ action: 'status' });
      }
    }
  }
  void update({ action: 'status' });
}
