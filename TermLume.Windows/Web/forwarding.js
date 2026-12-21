'use strict';

let forwardingPanel = null;
const forwardingLimit = 8;

function forwardingSession() {
  const session = sessions.get(activeSession);
  return ready && authenticationState.isAuthenticated && !authenticationState.validationPending &&
    session?.generation === authenticationGeneration && session.status === 'connected' && !session.stopping ? session : null;
}

// 终端重连会复用标签对象，但更换 sessionId。旧面板及其回包都不能操作新连接。
function currentForwarding(panel) {
  return panel === forwardingPanel && panel.dialog.open && panel.sessionId === activeSession &&
    forwardingSession() === panel.session;
}

function refreshForwarding() {
  $('#forwarding-button').disabled = !forwardingSession();
  if (forwardingPanel && !currentForwarding(forwardingPanel)) {
    forwardingPanel.dialog.close();
    forwardingPanel = null;
  }
}

function forwardError(message) {
  if (message.sessionId !== activeSession || !forwardingSession()) return;
  const text = t('本地端口 {0} · {1}', message.localPort, t(message.error));
  if (forwardingPanel && currentForwarding(forwardingPanel)) forwardingPanel.error.textContent = text;
  else toast(text, true);
}

function forwardingAddress(host, port) {
  const address = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return escapeHtml(`${address}:${port}`);
}

function renderForwards(panel) {
  panel.count.textContent = panel.forwards ? `${panel.forwards.length} / ${forwardingLimit}` : '';
  if (!panel.forwards?.length) {
    panel.list.innerHTML = ui`<li class="forward-empty">${escapeHtml(t(panel.forwards ?
      '当前会话还没有开启转发。' : '无法读取转发列表，请刷新重试。'))}</li>`;
    return;
  }
  panel.list.innerHTML = panel.forwards.map(({ localPort, remoteHost, remotePort }) => ui`
    <li class="forward-row">
      <code><span class="status-dot"></span>${forwardingAddress('127.0.0.1', localPort)}</code>
      ${icon('arrow')}<code dir="ltr">${forwardingAddress(remoteHost, remotePort)}</code>
      ${panel.presets ? ui`<button type="button" class="subtle-button" data-copy-port="${escapeHtml(localPort)}">存为模板</button>` : ''}
      <button type="button" class="danger-button" data-stop-port="${escapeHtml(localPort)}"
        aria-label="${escapeHtml(t('停止本地端口 {0} 的转发', localPort))}">停止</button>
    </li>`).join('');
}

function setForwardingBusy(panel, action) {
  panel.busy = !!action;
  panel.refresh.disabled = panel.busy;
  panel.start.disabled = panel.busy || !panel.forwards || panel.forwards.length >= forwardingLimit;
  for (const button of panel.list.querySelectorAll('button')) button.disabled = panel.busy;
  // 写操作完成前防止误关后重复提交；SSH 断开或锁屏始终可以直接关闭面板。
  panel.close.disabled = action === 'start' || action === 'stop';
  if (panel.presets) updateTemplateControls(panel);
  for (const input of panel.form.querySelectorAll('input')) input.readOnly = action === 'start';
  panel.dialog.setAttribute('aria-busy', String(panel.busy));
}

async function sendForwarding(panel, action, fields = {}) {
  if (!currentForwarding(panel) || panel.busy) return;
  setForwardingBusy(panel, action);
  panel.error.textContent = '';
  try {
    const response = await request('forwarding', { sessionId: panel.sessionId, action, ...fields });
    if (!currentForwarding(panel)) return;
    panel.forwards = response.forwards;
    renderForwards(panel);
    if (action === 'start') {
      panel.form.elements.localPort.value = '';
      if (panel.presets?.select.value) {
        panel.presets.select.value = '';
        panel.presets.message.textContent = '';
      }
    }
  } catch (error) {
    if (!currentForwarding(panel)) return;
    panel.error.textContent = t(error.message);
    if (action === 'list') {
      panel.forwards = null;
      renderForwards(panel);
    }
  } finally {
    if (currentForwarding(panel)) setForwardingBusy(panel, null);
  }
}

function forwardingFields(panel, starting) {
  const inputs = panel.form.elements;
  function invalid(input, message) {
    panel.error.textContent = t(message);
    input.focus();
  }
  const localPort = Number(inputs.localPort.value);
  const remoteHost = inputs.remoteHost.value.trim();
  const remotePort = Number(inputs.remotePort.value);
  if (!/^\d{1,5}$/.test(inputs.localPort.value) || localPort < 1024 || localPort > 65535)
    return invalid(inputs.localPort, '本地端口应为 1024 至 65535 的整数。');
  if (starting && panel.forwards.some(item => item.localPort === localPort))
    return invalid(inputs.localPort, '当前会话已使用此本地端口，请换一个端口。');
  // 这里只拦截明显的格式错误。域名、IDN 与 IP 的规范化和最终校验由原生端完成。
  if (!remoteHost || remoteHost.length > 253 || /[\s\\/?#%@]|^[^:]*:[^:]*$/.test(remoteHost))
    return invalid(inputs.remoteHost, '请输入有效的目标主机名或 IP 地址，不要包含端口或协议。');
  if (!/^\d{1,5}$/.test(inputs.remotePort.value) || remotePort < 1 || remotePort > 65535)
    return invalid(inputs.remotePort, '目标端口应为 1 至 65535 的整数。');
  return { localPort, remoteHost, remotePort };
}

function startForwarding(panel) {
  if (!currentForwarding(panel) || panel.start.disabled) return;
  const fields = forwardingFields(panel, true);
  if (fields) return sendForwarding(panel, 'start', fields);
}

function updateTemplateControls(panel) {
  const presets = panel.presets;
  const waiting = panel.busy || !!presets.pending;
  presets.select.disabled = waiting || !presets.templates?.length;
  presets.save.disabled = waiting || !presets.templates;
  for (const button of panel.list.querySelectorAll('[data-copy-port]')) button.disabled = presets.save.disabled;
  presets.name.disabled = waiting;
  presets.remove.disabled = waiting || !presets.select.value;
  if (presets.pending && presets.pending !== 'list') {
    panel.close.disabled = panel.refresh.disabled = panel.start.disabled = true;
    for (const button of panel.list.querySelectorAll('button')) button.disabled = true;
  }
}

// 读取和填入模板不会启动监听。运行中的转发也可以复制到表单再保存，不受端口占用检查影响。
function fillForwardingForm(panel, item, copy) {
  const presets = panel.presets;
  if (!item || !currentForwarding(panel) || panel.busy || presets.pending) return;
  panel.error.textContent = '';
  for (const key of ['localPort', 'remoteHost', 'remotePort']) panel.form.elements[key].value = String(item[key]);
  presets.name.value = '';
  if (copy) {
    presets.select.value = '';
    presets.message.textContent = t('已复制当前转发，请输入模板名称后保存。');
    presets.name.focus();
  } else {
    presets.message.textContent = t('已填入模板，请核对后手动开启转发。');
    panel.form.elements.localPort.focus();
  }
  updateTemplateControls(panel);
}

async function sendForwardTemplate(panel, action, fields = {}) {
  const presets = panel.presets;
  if (!currentForwarding(panel) || !presets || presets.pending || (action !== 'list' && panel.busy)) return;
  presets.pending = action;
  presets.message.textContent = '';
  updateTemplateControls(panel);
  try {
    const { templates } = await request('forwardTemplates', {
      workspaceId: presets.workspaceId, hostId: panel.session.host.id, sessionId: panel.sessionId, action, ...fields
    });
    if (!currentForwarding(panel)) return;
    presets.templates = templates;
    presets.select.innerHTML = ui`<option value="">${escapeHtml(t(templates.length ? '选择模板填入' : '暂无转发模板'))}</option>` +
      templates.map(item => ui`<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} · ${escapeHtml(item.localPort)} → ${forwardingAddress(item.remoteHost, item.remotePort)}</option>`).join('');
    if (action === 'save') {
      presets.name.value = '';
      presets.message.textContent = t('已在本机保存转发模板。');
    }
    if (action === 'delete') presets.message.textContent = t('已从本机删除转发模板。');
  } catch (error) {
    if (currentForwarding(panel)) {
      if (action === 'list') {
        presets.templates = null;
        presets.select.innerHTML = '';
      }
      presets.message.textContent = t(error.message);
    }
  } finally {
    presets.pending = null;
    if (currentForwarding(panel)) {
      if (action === 'list') updateTemplateControls(panel);
      else setForwardingBusy(panel, null);
    }
  }
}

function setupForwardTemplates(panel) {
  const find = selector => panel.dialog.querySelector(selector);
  const presets = panel.presets = {
    workspaceId: workspaceSyncState.context?.id ?? null,
    select: find('.forward-template-select'), remove: find('.forward-template-remove'),
    name: find('.forward-template-name'), save: find('.forward-template-save'),
    message: find('.forward-template-message')
  };
  presets.select.addEventListener('change', () => {
    const item = presets.templates.find(entry => entry.id === presets.select.value);
    if (item) fillForwardingForm(panel, item, false);
    else updateTemplateControls(panel);
  });
  presets.save.addEventListener('click', () => {
    if (presets.save.disabled || !currentForwarding(panel)) return;
    const name = presets.name.value.trim();
    if (!name) {
      presets.message.textContent = t('请输入模板名称。');
      return presets.name.focus();
    }
    panel.error.textContent = '';
    const fields = forwardingFields(panel, false);
    if (fields) sendForwardTemplate(panel, 'save', { name, ...fields });
  });
  presets.remove.addEventListener('click', async () => {
    if (presets.remove.disabled || !currentForwarding(panel)) return;
    const item = presets.templates.find(entry => entry.id === presets.select.value);
    if (item && await confirmAction(t('删除转发模板'), t('从本机删除模板“{0}”？已开启的转发不受影响。', item.name)))
      sendForwardTemplate(panel, 'delete', { id: item.id });
  });
}

function openForwarding() {
  const session = forwardingSession();
  if (!session || forwardingPanel?.dialog.open) return;
  const { username, address, port } = session.host;
  const dialog = document.createElement('dialog');
  dialog.id = 'forwarding-dialog';
  dialog.setAttribute('aria-labelledby', 'forward-title');
  dialog.innerHTML = ui`
    <div class="dialog-heading">
      <div><h2 id="forward-title">本地端口转发</h2>
        <p class="forward-server">${icon('server')}<bdi>${escapeHtml(username)}@${forwardingAddress(address, port)}</bdi></p>
      </div>
      <button type="button" class="icon-button" aria-label="关闭">${icon('close')}</button>
    </div>
    <p class="forward-hint">仅监听本机 127.0.0.1。目标主机由 SSH 服务器访问，填写 127.0.0.1 表示服务器本身。</p>
    ${session.host.id ? ui`<div class="field forward-templates">
      <select class="forward-template-select" aria-label="本机转发模板"></select>
      <button type="button" class="danger-button forward-template-remove">删除模板</button>
      <input class="forward-template-name" autocomplete="off" maxlength="64" aria-label="模板名称" placeholder="模板名称">
      <button type="button" class="secondary-button forward-template-save">保存当前配置</button>
    </div>
    <p class="forward-hint forward-template-message" role="status"></p>` : ''}
    <form autocomplete="off" novalidate>
      <label class="field">本地端口<input name="localPort" inputmode="numeric" placeholder="15432" required autofocus></label>
      ${icon('arrow')}
      <label class="field">目标主机<input name="remoteHost" value="127.0.0.1" spellcheck="false" required></label>
      <label class="field">目标端口<input name="remotePort" inputmode="numeric" placeholder="5432" required></label>
      <button type="submit" class="primary-button">${icon('plus')}开启转发</button>
    </form>
    <div class="form-error" role="alert"></div>
    <div class="forward-heading">
      <h3>当前转发 <span></span></h3>
      <button type="button" class="subtle-button">${icon('refresh')}刷新</button>
    </div>
    <ul aria-live="polite"><li class="forward-empty">正在读取转发列表…</li></ul>
    <p class="forward-hint">关闭此窗口不会停止转发。SSH 断开后所有转发自动停止，重连后需重新开启。</p>`;

  const panel = forwardingPanel = {
    session, sessionId: activeSession, dialog, forwards: null,
    form: dialog.querySelector('form'), start: dialog.querySelector('.primary-button'),
    close: dialog.querySelector('.icon-button'), refresh: dialog.querySelector('.subtle-button'),
    count: dialog.querySelector('h3 span'), error: dialog.querySelector('.form-error'), list: dialog.querySelector('ul')
  };
  if (session.host.id) setupForwardTemplates(panel);
  panel.form.addEventListener('submit', event => { event.preventDefault(); startForwarding(panel); });
  panel.list.addEventListener('click', event => {
    if (panel.presets) {
      const copy = event.target.closest('[data-copy-port]');
      if (copy && !copy.disabled)
        return fillForwardingForm(panel, panel.forwards?.find(item => item.localPort === Number(copy.dataset.copyPort)), true);
    }
    const stop = event.target.closest('[data-stop-port]');
    if (!stop || stop.disabled) return;
    const localPort = Number(stop.dataset.stopPort);
    if (panel.forwards?.some(item => item.localPort === localPort)) sendForwarding(panel, 'stop', { localPort });
  });
  panel.refresh.addEventListener('click', () => {
    sendForwarding(panel, 'list');
    if (panel.presets) sendForwardTemplate(panel, 'list');
  });
  panel.close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (panel.close.disabled) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (forwardingPanel === panel) forwardingPanel = null;
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  sendForwarding(panel, 'list');
  if (panel.presets) sendForwardTemplate(panel, 'list');
}

document.getElementById('forwarding-button').addEventListener('click', openForwarding);
