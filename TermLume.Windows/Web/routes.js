'use strict';

// 路径单独保存，避免把本机代理写入共享的主机配置。确认弹窗只提交打开时见到的目标和跳板信息。
function routeName(route) {
  if (route?.type === 'jump') return t('SSH 跳板机');
  if (route?.type === 'socks5') return 'SOCKS5';
  if (route?.type === 'http') return 'HTTP CONNECT';
  return t('直接连接');
}

function routeEndpoint(host) {
  const address = host.address.includes(':') ? '[' + host.address + ']' : host.address;
  return host.username + '@' + address + ':' + host.port;
}

function openRouteEditor(host) {
  const selected = workspaceSyncState.routes?.[host.id];
  const target = { ...host };
  const candidates = workspace.hosts.filter(item => item.id !== host.id && !workspaceSyncState.routes?.[item.id] &&
    !(item.address.toLowerCase() === host.address.toLowerCase() && item.port === host.port)).map(item => ({ ...item }));
  const current = candidates.find(item => item.id === selected?.jumpHost?.id);
  const changed = selected && (!sameEndpoint(selected.target, host) ||
    (selected.type === 'jump' && !sameEndpoint(selected.jumpHost, current)));
  const names = ['direct', 'jump', 'socks5', 'http'];
  const title = escapeHtml(host.name + ' · ' + routeEndpoint(host));
  openEditor(editorHeader(t('连接方式'), title, 'SSH / SFTP') + ui`<div class="form-grid route-grid">
    ${changed ? ui`<div class="field full route-warning">主机或跳板机已变化，请核对地址后重新保存。</div>` : ''}
    <div class="field full"><label for="route-type">连接方式<span>仅此设备</span></label>
      <select id="route-type">${names.map(type => `<option value="${type}" ${selected?.type === type ? 'selected' : ''}>${routeName({type})}</option>`).join('')}</select>
    </div>
    <div id="route-jump-field" class="field full">
      <label for="route-jump">跳板机</label>
      <select id="route-jump" required>
        <option value="">${t(candidates.length ? '选择一台已保存的直连主机' : '请先添加一台可直连的主机')}</option>
        ${candidates.map(h => `<option value="${escapeHtml(h.id)}" ${current?.id === h.id && !changed ? 'selected' : ''}>${escapeHtml(h.name + ' · ' + routeEndpoint(h))}</option>`).join('')}
      </select>
    </div>
    <div class="field" id="route-host-field"><label for="route-host">代理地址</label>
      <input id="route-host" required spellcheck="false" maxlength="253" autocomplete="off" placeholder="127.0.0.1" value="${escapeHtml(selected?.proxyHost || '')}"></div>
    <div class="field" id="route-port-field"><label for="route-port">代理端口</label>
      <input id="route-port" required type="number" min="1" max="65535" value="${selected?.proxyPort || ''}"></div>
    <div class="field full"><p class="route-explanation" id="route-help"></p></div>
  </div><div class="form-security">${icon('shield')}设置仅保存在本机当前工作区，对下次 SSH 和 SFTP 连接生效。</div>` + editorFooter(t('保存连接方式')), async () => {
    const type = $('#route-type').value;
    const route = { type };
    if (type === 'jump') {
      route.jumpHost = candidates.find(item => item.id === $('#route-jump').value);
      if (!route.jumpHost) throw new Error('选择一台已保存的直连主机');
    } else if (type !== 'direct') {
      route.proxyHost = $('#route-host').value.trim();
      route.proxyPort = $('#route-port').valueAsNumber;
    }
    const generation = authenticationGeneration;
    const result = await request('connectionRoute', {hostId: target.id, expectedTarget: target, route});
    if (!ready || generation !== authenticationGeneration) return;
    workspaceSyncState.routes = result.routes;
    for (const session of sessions.values()) {
      if (session.host.id === target.id && session.retry) cancelReconnect(session);
    }
    if (sftpState.hostId === target.id && sftpState.retry) cancelSftpReconnect();
    if (!activeSession) renderPage();
    toast('连接方式已保存');
  });
  const toggle = () => {
    const mode = $('#route-type').value;
    const proxy = mode === 'socks5' || mode === 'http';
    for (const [field, visible] of [['jump', mode === 'jump'], ['host', proxy], ['port', proxy]]) {
      $('#route-' + field + '-field').classList.toggle('hidden', !visible);
      $('#route-' + field).disabled = !visible;
    }
    $('#route-help').textContent = t(mode === 'jump'
      ? '先连接跳板机，再通过它连接目标。两台服务器会分别验证指纹和凭据。'
      : proxy ? '使用无需认证的代理。请只填写主机名或 IP 地址，不要填写协议、用户名或密码。'
        : '从这台电脑直接连接目标主机，不经过代理或跳板机。');
  };
  $('#route-type').addEventListener('change', toggle);
  toggle();
}
