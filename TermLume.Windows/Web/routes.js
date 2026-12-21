'use strict';

// 路径单独保存，避免把本机代理写入共享的主机配置。确认弹窗只提交打开时见到的目标和跳板信息。
function routeName(route) {
  const label = routeTypeName(route);
  if (!route?.authentication || route.authentication === 'default') return label;
  return label + ' · ' + authenticationName(route.authentication);
}

function authenticationName(mode) {
  switch (mode) {
    case 'agent': return 'SSH Agent';
    case 'interactive': return t('键盘交互');
    case 'keyInteractive': return t('私钥 + 键盘交互');
    case 'agentInteractive': return t('SSH Agent + 键盘交互');
    default: return t('跟随主机设置');
  }
}

function routeTypeName(route) {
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
  const candidates = workspace.hosts.filter(item => item.id !== host.id && (workspaceSyncState.routes?.[item.id]?.type ?? 'direct') === 'direct' &&
    !(item.address.toLowerCase() === host.address.toLowerCase() && item.port === host.port)).map(item => ({ ...item }));
  const current = candidates.find(item => item.id === selected?.jumpHost?.id);
  const changed = selected && (!sameEndpoint(selected.target, host) ||
    (selected.type === 'jump' && !sameEndpoint(selected.jumpHost, current)));
  const names = ['direct', 'jump', 'socks5', 'http'];
  const modes = ['default', 'agent', 'interactive', 'agentInteractive'];
  if (target.authType === 'key') modes.push('keyInteractive');
  const title = escapeHtml(host.name + ' · ' + routeEndpoint(host));
  openEditor(editorHeader(t('连接方式'), title, 'SSH / SFTP') + ui`<div class="form-grid route-grid">
    ${changed ? ui`<div class="field full route-warning">主机或跳板机已变化，请核对地址后重新保存。</div>` : ''}
    <div class="field full"><label for="route-type">连接方式<span>默认仅此设备</span></label>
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
    <label class="field full production-toggle"><input type="checkbox" id="route-production" ${isProductionHost(host) ? 'checked' : ''}>标记为生产环境<span>仅此工作区和设备</span></label>
    <div class="field full"><label for="route-auth">SSH 认证<span>默认仅此设备</span></label>
      <select id="route-auth">${modes.map(mode => `<option value="${mode}" ${selected?.authentication === mode ? 'selected' : ''}>${authenticationName(mode)}${mode === 'default' ? ' · ' + t(host.authType === 'key' ? '私钥' : '密码') : ''}</option>`).join('')}</select>
      <p class="route-explanation" id="auth-help"></p>
    </div>
    <div class="field full hidden" id="route-key-field"><label for="route-key">SSH Agent 密钥</label>
      <div class="key-picker"><select id="route-key" required disabled></select>
        <button type="button" class="secondary-button" id="route-refresh">刷新密钥</button></div>
      <code id="route-fingerprint"></code>
      <p class="route-explanation" role="status" id="route-key-status"></p>
    </div>
  </div><div class="form-security">${icon('shield')}设置对下次 SSH 和 SFTP 连接生效。可手动同步连接方式和认证偏好，密钥始终留在本机。</div>` + editorFooter(t('保存连接方式')), async () => {
    const type = $('#route-type').value;
    const authentication = $('#route-auth').value;
    const route = { type, authentication };
    if (authentication === 'agent' || authentication === 'agentInteractive') {
      route.agentFingerprint = $('#route-key').value;
      if (!route.agentFingerprint) throw new Error(t('请选择 SSH Agent 密钥。'));
    }
    if (type === 'jump') {
      route.jumpHost = candidates.find(item => item.id === $('#route-jump').value);
      if (!route.jumpHost) throw new Error('选择一台已保存的直连主机');
    } else if (type !== 'direct') {
      route.proxyHost = $('#route-host').value.trim();
      route.proxyPort = $('#route-port').valueAsNumber;
    }
    const generation = authenticationGeneration;
    const production = $('#route-production').checked;
    const result = await request('connectionRoute', {hostId: target.id, expectedTarget: target, route});
    if (!ready || generation !== authenticationGeneration) return;
    workspaceSyncState.routes = result.routes;
    await setHostProduction(target, production);
    if (!ready || generation !== authenticationGeneration) return;
    for (const session of sessions.values()) {
      if (session.host.id === target.id && session.retry) cancelReconnect(session);
    }
    if (sftpState.hostId === target.id && sftpState.retry) cancelSftpReconnect();
    if (!activeSession) renderPage();
    toast('连接方式已保存');
  });
  const auth = $('#route-auth');
  const keys = $('#route-key');
  const refresh = $('#route-refresh');
  const status = $('#route-key-status');
  const generation = authenticationGeneration;
  const fingerprintLabel = $('#route-fingerprint');
  const showFingerprint = () => {
    keys.title = keys.value;
    fingerprintLabel.textContent = keys.value;
  };
  const keyOptions = (entries, fingerprint) => {
    keys.replaceChildren(new Option(t('选择 SSH Agent 密钥'), ''));
    for (const {algorithm, fingerprint: value} of entries) {
      const kind = algorithm === 'ssh-rsa' ? 'RSA SHA-2' : algorithm;
      const shortId = value.slice(0, 17) + '…' + value.slice(-10);
      keys.add(new Option([kind, shortId].filter(Boolean).join(' · '), value));
    }
    keys.value = entries.some(entry => entry.fingerprint === fingerprint) ? fingerprint : '';
    showFingerprint();
  };
  const pinned = selected?.agentFingerprint;
  keyOptions(pinned ? [{fingerprint: pinned}] : [], pinned);
  keys.addEventListener('change', showFingerprint);
  const loadKeys = async () => {
    if (refresh.disabled) return;
    refresh.disabled = true;
    status.textContent = t('正在读取本机密钥…');
    try {
      const entries = await request('agentKeys');
      if (!keys.isConnected || generation !== authenticationGeneration) return;
      keyOptions(entries, keys.value);
      status.textContent = t('请核对指纹。只使用选中的密钥，不转发 Agent。');
    } catch (error) {
      if (keys.isConnected && generation === authenticationGeneration) status.textContent = t(error.message);
    } finally { refresh.disabled = false; }
  };
  refresh.addEventListener('click', loadKeys);
  const toggleAuth = () => {
    const agent = ['agent', 'agentInteractive'].includes(auth.value);
    $('#route-key-field').classList.toggle('hidden', !agent);
    keys.disabled = !agent;
    $('#auth-help').textContent = t(['agentInteractive', 'keyInteractive', 'interactive'].includes(auth.value)
      ? '按服务器提示逐项验证。验证码和交互回答不会保存。'
      : agent ? '请先在系统 OpenSSH Agent 中添加密钥。' : '连接时可选择将密码或私钥口令保存在系统凭据库。');
    if (agent && keys.options.length === 1) void loadKeys();
  };
  auth.addEventListener('change', toggleAuth);
  toggleAuth();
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
