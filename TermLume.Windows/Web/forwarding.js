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
    if (action === 'start') panel.form.elements.localPort.value = '';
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

function startForwarding(panel) {
  if (!currentForwarding(panel) || panel.start.disabled) return;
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
  if (panel.forwards.some(item => item.localPort === localPort))
    return invalid(inputs.localPort, '当前会话已使用此本地端口，请换一个端口。');
  // 这里只拦截明显的格式错误。域名、IDN 与 IP 的规范化和最终校验由原生端完成。
  if (!remoteHost || remoteHost.length > 253 || /[\s\\/?#%@]|^[^:]*:[^:]*$/.test(remoteHost))
    return invalid(inputs.remoteHost, '请输入有效的目标主机名或 IP 地址，不要包含端口或协议。');
  if (!/^\d{1,5}$/.test(inputs.remotePort.value) || remotePort < 1 || remotePort > 65535)
    return invalid(inputs.remotePort, '目标端口应为 1 至 65535 的整数。');
  return sendForwarding(panel, 'start', { localPort, remoteHost, remotePort });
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
  panel.form.addEventListener('submit', event => { event.preventDefault(); startForwarding(panel); });
  panel.list.addEventListener('click', event => {
    const stop = event.target.closest('[data-stop-port]');
    if (!stop || stop.disabled) return;
    const localPort = Number(stop.dataset.stopPort);
    if (panel.forwards?.some(item => item.localPort === localPort)) sendForwarding(panel, 'stop', { localPort });
  });
  panel.refresh.addEventListener('click', () => sendForwarding(panel, 'list'));
  panel.close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (panel.close.disabled) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (forwardingPanel === panel) forwardingPanel = null;
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.showModal();
  sendForwarding(panel, 'list');
}

document.getElementById('forwarding-button').addEventListener('click', openForwarding);
