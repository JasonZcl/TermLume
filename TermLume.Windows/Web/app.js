'use strict';

const $ = selector => document.querySelector(selector);
// 用户提供的名称、路径和备注插入 HTML 前必须转义，不能作为可信界面模板处理。
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const bridge = window.termlume || window.chrome?.webview;
const pending = new Map();
const sessions = new Map();
let workspace = { groups: [], hosts: [], snippets: [], knownHosts: {}, preferences: { fontSize: 14, terminalTheme: 'midnight' } };
let currentView = 'hosts';
let currentGroup = null;
let activeSession = null;
let query = '';
let listView = false;
let toastTimer;
let currentToast = null;
let editorSubmit = null;
let editorGeneration = 0;
let editorWorkspaceRevision = 0;
let editorWorkspaceId = null;
let ready = false;
let selectedHostId = null;
let sortRecent = false;
let windowMaximized = false;

function updateWindowState(maximized) {
  windowMaximized = maximized;
  const button = $('#maximize-window');
  button.innerHTML = icon(maximized ? 'restore' : 'maximize');
  button.title = maximized ? t('向下还原') : t('最大化');
  button.setAttribute('aria-label', button.title);
  document.body.classList.toggle('window-maximized', maximized);
}

document.addEventListener('click', async event => {
  const navigation = event.target.closest('[data-view]');
  if (navigation && ready) return showView(navigation.dataset.view);
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const { action, id } = button.dataset;
  if (['minimize', 'maximize', 'closeWindow'].includes(action)) {
    try {
      const result = await request('window', { action: action === 'closeWindow' ? 'close' : action });
      updateWindowState(result.maximized);
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (!ready) return;
  const host = workspace.hosts.find(item => item.id === id);
  const snippet = workspace.snippets.find(item => item.id === id);
  try {
    switch (action) {
      case 'toggleSidebar': {
        const collapsed = document.body.classList.toggle('sidebar-collapsed');
        $('.sidebar-toggle').setAttribute('aria-expanded', String(!collapsed));
        await updatePreferences({ sidebarCollapsed: collapsed });
        break;
      }
      case 'settingsSection': settingsSection = id; renderSettings(); $('#page-scroll').scrollTop = 0; break;
      case 'setPreference': await updatePreferences({ [button.dataset.key]: button.dataset.value }); break;
      case 'editShortcut': openShortcutEditor(id); break;
      case 'clearShortcut': shortcutRecording.value = ''; shortcutRecording.error = ''; renderShortcutCapture(); break;
      case 'resetShortcut': {
        const binding = validateShortcut(id, defaultShortcuts[id]);
        await updatePreferences({ shortcuts: { ...preferenceValues().shortcuts, [id]: binding } });
        toast('已恢复默认快捷键'); break;
      }
      case 'resetAllShortcuts':
        if (await confirmAction(t('恢复默认快捷键？'), t('所有自定义快捷键都将恢复为 Windows 默认方案。其他设置不受影响。'))) {
          await updatePreferences({ shortcuts: { ...defaultShortcuts } }); toast('所有快捷键已恢复默认');
        }
        break;
      case 'knownHosts': showView('knownHosts'); break;
      case 'refreshKnownHosts': await loadKnownHosts(); break;
      case 'refreshLogs': await loadActivityLogs(); break;
      case 'copyFingerprint': {
        const entry = knownHostRecords.find(item => item.endpoint === button.dataset.endpoint);
        if (entry) { await request('copy', { text: entry.fingerprint }); toast('指纹已复制，请通过可信渠道核验'); }
        break;
      }
      case 'logDetails': openLogDetails(id); break;
      case 'copyLog': {
        const entry = logSnapshot.entries.find(item => item.id === id);
        if (entry) { await request('copy', { text: JSON.stringify(entry, null, 2) }); toast('日志详情已复制'); }
        break;
      }
      case 'logPrevious': logPage = Math.max(1, logPage - 1); renderLogResults(); break;
      case 'logNext': logPage++; renderLogResults(); break;
      case 'exportLogs': {
        button.disabled = true;
        try { if (await request('exportLogs', { ids: filteredLogs().map(entry => entry.id) })) toast('日志已导出，分享前请检查主机地址等信息'); }
        finally { button.disabled = false; }
        break;
      }
      case 'clearLogs':
        if (await confirmAction(t('清空全部日志？'), t('将永久删除本机的全部连接与安全事件日志，而不仅是当前筛选结果。不会删除主机配置和信任记录。'))) {
          logSnapshot = await request('clearLogs'); logPage = 1; renderPage(); toast('日志已清空');
        }
        break;
      case 'sort': sortRecent = !sortRecent; renderPage(); break;
      case 'selectHost':
        selectedHostId = id;
        document.querySelectorAll('.host-card').forEach(card => card.classList.toggle('selected', card.dataset.id === id));
        break;
      case 'openTerminal': {
        if (selectedHostId && workspace.hosts.some(item => item.id === selectedHostId)) await connectHost(selectedHostId);
        else {
          const latest = [...sessions.entries()].reverse().find(([, session]) => session.status === 'connected');
          if (latest) showSession(latest[0]);
          else { showView('hosts'); toast('选择一台主机后打开终端，也可以双击主机直接连接'); }
        }
        break;
      }
      case 'home': showView(currentView, currentGroup); break;
      case 'group': showView('hosts', button.dataset.group); break;
      case 'newGroup': openGroupEditor(); break;
      case 'newHost': openHostEditor(); break;
      case 'editHost': if (host) openHostEditor(host); break;
      case 'route': if (host) openRouteEditor(host); break;
      case 'deleteHost':
        if (host && await confirmAction(t('删除主机？'), msg`将从工作区移除「${host.name}」。同步后可在主机回收站恢复，保留 30 天。已打开的会话不会断开。`)) { refreshWorkspace(await request('deleteHost', { id })); toast('主机已删除'); }
        break;
      case 'favorite': refreshWorkspace(await request('favorite', { id })); break;
      case 'grid': case 'list': listView = action === 'list'; renderPage(); break;
      case 'closeEditor': $('#editor-dialog').close(); break;
      case 'pickKey': { const path = await request('pickKey'); if (path) $('#host-key').value = path; break; }
      case 'connect': await connectHost(id); break;
      case 'openSftp': if (host) await openSftp(id); break;
      case 'session': showSession(id); break;
      case 'closeSession': await closeSession(id); break;
      case 'tabOptions': openTabMenu(sessions.get(id), button); break;
      case 'palette': openCommandPalette(); break;
      case 'terminalSearch': openTerminalSearch(); break;
      case 'broadcast': openBroadcast(); break;
      case 'monitor': openServerMonitor(); break;
      case 'splitColumns': openSplit('columns'); break;
      case 'splitRows': openSplit('rows'); break;
      case 'unsplit': separateSplit(); break;
      case 'clearTerminal': closeTerminalSearch(); sessions.get(activeSession)?.terminal.clear(); break;
      case 'disconnect': case 'cancelReconnect': await disconnectSession(activeSession); break;
      case 'reconnect': await reconnectSession(activeSession); break;
      case 'newSnippet': openSnippetEditor(); break;
      case 'toggleSnippets': toggleSnippets(); break;
      case 'closeSnippets': toggleSnippets(false); break;
      case 'useSnippet': if (snippet) openSnippetLauncher(snippet, button.dataset.mode || 'insert'); break;
      case 'editSnippet': if (snippet) openSnippetEditor(snippet); break;
      case 'deleteSnippet':
        if (snippet && await confirmAction(t('删除命令片段？'), msg`将永久删除「${snippet.name}」。`)) refreshWorkspace(await request('deleteSnippet', { id }));
        break;
      case 'copySnippet': if (snippet) { await request('copy', { text: snippet.command }); toast('命令已复制'); } break;
      case 'insertSnippet': {
        if (snippet) openSnippetLauncher(snippet);
        break;
      }
      case 'forgetKey':
        if (await confirmAction(t('移除服务器信任？'), msg`目标：${button.dataset.endpoint}\n\n下次连接将重新请求确认指纹。请务必先通过可信渠道核验新指纹；移除记录不会断开现有会话。`)) {
          refreshWorkspace(await request('forgetKey', { endpoint: button.dataset.endpoint }));
          await loadKnownHosts(); toast('已移除信任，下次连接请重新核验指纹');
        }
        break;
    }
  } catch (error) { toast(error.message, true); }
});

$('#editor-form').addEventListener('invalid', event => {
  event.preventDefault();
  const field = event.target;
  if (field !== event.currentTarget.querySelector(':invalid')) return;
  field.setAttribute('aria-invalid', 'true');
  $('#form-error').textContent = validationHint(field);
  field.focus();
}, true);
$('#editor-form').addEventListener('input', event => {
  if (!event.target.hasAttribute('aria-invalid')) return;
  event.target.removeAttribute('aria-invalid');
  $('#form-error').textContent = '';
});

$('#editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('#editor-form [type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  const generation = editorGeneration;
  $('#form-error').textContent = '';
  try {
    if (editorWorkspaceId !== (workspaceSyncState.context?.id || null) || workspaceSyncState.revision !== editorWorkspaceRevision) throw new Error('工作区已更新，请先复制草稿内容，再关闭编辑窗口并重新打开。');
    await editorSubmit(event.target); if (generation === editorGeneration) $('#editor-dialog').close(); }
  catch (error) { if (generation === editorGeneration) $('#form-error').textContent = t(error.message); else toast(error.message, true); }
  finally { button.disabled = false; }
});

document.addEventListener('keydown', event => {
  if (event.target.closest('.tab') && (event.key === 'Enter' || event.key === ' ') && event.target.matches('[role="tab"]')) { event.preventDefault(); event.target.click(); return; }
  if ($('#editor-dialog').open || $('#confirm-dialog').open || !ready) return;
  if (event.target.matches('.host-card') && ['Enter', ' '].includes(event.key)) {
    event.preventDefault();
    if (event.key === 'Enter') connectHost(event.target.dataset.id).catch(error => toast(error.message, true));
    else event.target.click();
  }
});

document.addEventListener('dblclick', event => {
  const card = event.target.closest('.host-card');
  if (card && !event.target.closest('button') && ready) connectHost(card.dataset.id).catch(error => toast(error.message, true));
});

// 用请求 ID 关联异步回复；附加文件对象走原生桥接，不把真实文件路径交给页面声明。
function request(op, payload = {}, additionalObjects = null) {
  if (!bridge) return Promise.reject(new Error('请从 TermLume 桌面应用打开此工作空间。'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    // 超时只结束页面等待，不代表原生连接或传输已取消；取消须发送相应操作。
    const longRunning = ['connect', 'diagnostics', 'updates', 'exportLogs', 'exportWorkspace', 'importWorkspace', 'adoptTrustReference', 'authLogin'].includes(op) || op.startsWith('sftp');
    // SFTP 连接还包含首次列目录。为三次手动认证和目录读取的最长超时留出余量。
    const timeoutMs = op === 'sftpConnect' ? 900000 : longRunning ? 600000 : op === 'authStatus' ? 90000 : 30000;
    const timeout = setTimeout(() => {
      pending.delete(id);
      if (op === 'connect' && sessions.has(payload.sessionId))
        request('disconnect', { sessionId: payload.sessionId }).catch(() => {});
      reject(new Error('操作等待超时，请检查连接状态。'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timeout, generation: authenticationGeneration, op,
      accountDeletion: op === 'workspaceAdmin' && payload?.action === 'account.delete' });
    try {
      if (additionalObjects) {
        if (!bridge.postMessageWithAdditionalObjects) throw new Error('当前 WebView2 版本不支持外部拖入，请更新 WebView2 或在左侧选择文件上传。');
        bridge.postMessageWithAdditionalObjects({ id, op, payload }, additionalObjects);
      } else bridge.postMessage({ id, op, payload });
    } catch (error) {
      clearTimeout(timeout);
      pending.delete(id);
      const known = Object.hasOwn(englishMessages, error?.message);
      reject(new Error(known ? error.message : '无法与桌面服务通信，请重新打开 TermLume。'));
    }
  });
}

bridge?.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'authenticationChanged') {
    receiveAuthentication(message.authentication);
  } else if (message.type === 'workspaceAccessLost') {
    lockWorkspace(); resetCollaboration();
    const generation = authenticationGeneration;
    unlockWorkspace().then(() => {
      if (generation === authenticationGeneration && ready && !workspaceSyncState.personalWorkspaceChanged)
        toast('你已失去原工作区权限，已返回个人工作区。', true);
    }).catch(error => {
      if (generation !== authenticationGeneration) return;
      authenticationError = error.message; renderAuthentication();
    });
  } else if (message.type === 'workspaceChanged') {
    if (ready) refreshWorkspace(message.workspace);
  } else if (message.type === 'workspaceSyncChanged') {
    if (ready) {
      workspaceSyncState = message.state;
      updateSynchronizationNotice();
      if (!activeSession && currentView === 'settings' && settingsSection === 'account') renderSettings();
    }
  } else if (message.type === 'sftpEnded') {
    onSftpEnded(message);
  } else if (message.type === 'updateProgress') {
    if (ready) showUpdateProgress(message);
  } else if (message.type === 'sftpProgress') {
    onSftpProgress(message.job);
  } else if (message.type === 'activityChanged') {
    scheduleLogRefresh();
  } else if (message.type === 'forwardingError') {
    forwardError(message);
  } else if (message.type === 'credentialWarning') {
    toast(message.error, true);
  } else if (message.type === 'knownHostsChanged') {
    knownHostRecords = message.records; knownHostsLoaded = true;
    if (!activeSession && currentView === 'knownHosts') keepActivityFocus(renderPage);
  } else if (message.type === 'windowState') {
    updateWindowState(message.maximized);
  } else if (message.type === 'reply') {
    const callback = pending.get(message.id);
    if (!callback) return;
    clearTimeout(callback.timeout);
    pending.delete(message.id);
    // 注销会先退出登录，再异步清理本机数据。只接受紧随这次退出返回的清理结果。
    const deletionReceipt = callback.accountDeletion && message.ok && message.result?.deleted === true &&
      !authenticationState.isAuthenticated && !authenticationState.isLoggingIn && callback.generation + 1 === authenticationGeneration;
    if (callback.generation !== authenticationGeneration && !deletionReceipt &&
        !['authStatus', 'authLogin', 'authCancel', 'authLogout', 'status', 'window', 'shutdown'].includes(callback.op)) {
      callback.reject(new Error('工作区已切换，请重试。')); return;
    }
    if (message.ok) callback.resolve(message.result);
    else {
      if (message.errorCode === 'authentication_required' && callback.generation === authenticationGeneration) {
        receiveAuthentication({ ...authenticationState, isAuthenticated: false, user: null, expiresAt: null });
      }
      callback.reject(Object.assign(new Error(message.error || '操作失败，请稍后重试。'), {
        retryable: message.retryable === true, language: message.language
      }));
    }
  } else if (message.type === 'output') {
    // 在 xterm.js 完成写入后确认，配合原生读取线程形成输出背压。
    const session = sessions.get(message.sessionId);
    if (session?.status === 'connected') session.terminal.write(message.data, () => {
      if (sessions.get(message.sessionId) === session && session.status === 'connected')
        request('ack', { sessionId: message.sessionId }).catch(() => {});
    });
  } else if (message.type === 'connected') {
    const session = sessions.get(message.sessionId);
    if (session?.status === 'connecting' && !session.stopping) {
      session.status = 'connected';
      session.connectedAt = performance.now();
      syncPtySize(session);
      renderTabs(); updateTerminalToolbar(); updateFooter();
    }
  } else if (message.type === 'ended') {
    const session = sessions.get(message.sessionId);
    if (!session || session.status === 'closed') return;
    session.status = 'closed';
    if (session.connectedAt != null && performance.now() - session.connectedAt >= 30000) session.attempt = 0;
    resetTerminalModes(session);
    session.terminal.write(msg`\r\n\x1b[90m[连接已关闭${message.error ? ': ' + t(message.error) : ''}]\x1b[0m\r\n`);
    if (message.retryable === true) scheduleReconnect(session);
    updateConnectionUi();
  }
});

function refreshToast() {
  if (currentToast) $('#toast').textContent = t(currentToast.message, ...currentToast.values);
}

function toast(message, error = false, ...values) {
  currentToast = { message, values };
  clearTimeout(toastTimer);
  const element = $('#toast');
  refreshToast();
  element.className = error ? 'visible error' : 'visible';
  toastTimer = setTimeout(() => { currentToast = null; element.className = ''; }, error ? 6500 : 3500);
}

function viewLabel() {
  return groupLabel(currentGroup) || ({ hosts: t('所有主机'), favorites: t('收藏夹'), recent: t('最近连接'), snippets: t('命令片段'), settings: t('设置'), knownHosts: t('已知主机'), logs: t('日志'), collaboration: t('工作区'), sftp: t('SFTP 文件传输') })[currentView];
}

function refreshWorkspace(value) {
  workspace = value;
  for (const session of sessions.values()) {
    if (session.retry && !sameConnectionTarget(session.host, workspace.hosts.find(item => item.id === session.host.id)))
      cancelReconnect(session);
  }
  applyPreferences();
  renderSidebar();
  renderSnippetPanel();
  updateSynchronizationNotice();
  if (!activeSession) renderPage();
}

function workspaceGroups() {
  return [...new Set([...(workspace.groups || []), ...workspace.hosts.map(host => host.group)])].sort((first, second) => first.localeCompare(second, uiLocale()));
}

function renderSidebar() {
  $('#host-count').textContent = workspace.hosts.length;
  document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === currentView && !currentGroup));
  const groups = workspaceGroups();
  $('#groups').innerHTML = groups.length ? groups.map(group => `<button class="group-button ${currentGroup === group ? 'active' : ''}" data-action="group" data-group="${escapeHtml(group)}">${icon('folder')}<span>${escapeHtml(groupLabel(group))}</span><small>${workspace.hosts.filter(host => host.group === group).length}</small></button>`).join('') : uiHtml('<div class="group-empty">为主机设置分组，<br>让每个环境井井有条。</div>');
  $('#breadcrumb-label').textContent = activeSession ? t('终端会话') : viewLabel();
  refreshShortcutHints();
  updateFooter();
}

function renderTabs() {
  const bar = $('#tabbar');
  const focused = sessions.get(activeSession);
  const offset = bar.scrollLeft;
  bar.innerHTML = ui`<button class="tab workspace-tab ${activeSession ? '' : 'active'}" role="tab" aria-selected="${!activeSession}" data-action="home"><img src="favicon.svg" alt="" class="workspace-tab-icon"><span class="tab-name">工作空间</span>${icon('chevron')}</button>` +
    [...sessions.entries()].map(([id, session]) => {
      const label = escapeHtml(tabLabel(session));
      const paired = !!focused?.split && focused.split === session.split;
      return ui`<div class="tab ${activeSession === id ? 'active' : ''} ${paired ? 'paired' : ''} ${session.pinned ? 'pinned' : ''}" role="tab" tabindex="0" draggable="true" aria-selected="${activeSession === id}" data-action="session" data-id="${id}" title="${escapeHtml(tabLabel(session) + ' · ' + routeEndpoint(session.host))}" data-status="${session.retry ? 'retrying' : session.status}">
        <span class="status-dot"></span>${session.pinned ? icon('pin') : ''}${productionBadge(session.host)}<span class="tab-name">${label}</span>
        <button class="icon-button tab-options" data-action="tabOptions" data-id="${id}" title="标签选项" aria-label="标签选项">${icon('more')}</button>
        <button class="icon-button" data-action="closeSession" data-id="${id}" title="关闭会话" aria-label="关闭 ${label}">${icon('close')}</button></div>`;
    }).join('');
  bar.scrollLeft = offset;
}

function updateFooter() {
  const count = [...sessions.values()].filter(session => session.status === 'connected').length;
  $('#footer-status').textContent = [count ? msg`${count} 个活跃 SSH 连接` : '', sftpState.sessionId ? t('SFTP 已连接') : ''].filter(Boolean).join(' · ') || t('工作空间就绪');
  if (!activeSession) $('#footer-right').textContent = currentView === 'sftp' ? t('SFTP · SSH 加密文件传输') : t('SSH · 端到端加密连接');
}

function showView(view, group = null) {
  if (!ready) return;
  currentView = view;
  currentGroup = group;
  resetTerminalTools();
  activeSession = null;
  if (typeof refreshForwarding === 'function') refreshForwarding();
  query = '';
  $('#page-scroll').classList.remove('hidden');
  $('#terminal-workspace').classList.add('hidden');
  renderSidebar(); renderTabs(); renderPage();
}

function heading(eyebrow, title, subtitle, action = '') {
  return `<div class="page-heading"><div><div class="eyebrow">${eyebrow}</div><h1>${escapeHtml(title)}</h1><p>${subtitle}</p></div>${action}</div>`;
}

function renderPage() {
  $('#breadcrumb-label').textContent = viewLabel();
  $('#page').classList.toggle('settings-page', currentView === 'settings');
  $('#page').classList.toggle('sftp-page', currentView === 'sftp');
  $('#page').classList.toggle('host-page', !['snippets', 'settings', 'knownHosts', 'logs', 'sftp', 'collaboration'].includes(currentView));
  if (currentView === 'collaboration') return renderCollaboration();
  if (currentView === 'sftp') return renderSftp();
  if (currentView === 'knownHosts') return renderKnownHosts();
  if (currentView === 'logs') return renderActivityLogs();
  if (currentView === 'snippets') return renderSnippets();
  if (currentView === 'settings') return renderSettings();
  $('#page').innerHTML = ui`
    <form class="quick-connect" id="quick-connect-form">
      ${icon('search')}
      <input id="quick-address" aria-label="快速连接地址" placeholder="查找主机，或输入 ssh user@hostname…" value="${escapeHtml(query)}" autocomplete="off" spellcheck="false">
      <span class="keyboard">Enter ↵</span><button type="submit" class="quick-connect-button">快速连接</button>
    </form>
    <div class="library-toolbar">
      <button class="secondary-button new-host-button" data-action="newHost">${icon('plus')}新建主机</button>
      <button class="toolbar-button" data-action="openTerminal">${icon('terminal')}终端</button>
      <button class="toolbar-button" data-action="newGroup">${icon('folder')}新建分组</button>
      <div class="toolbar-spacer"></div>
      <div class="view-switch"><button class="${listView ? '' : 'active'}" data-action="grid" title="卡片视图" aria-label="卡片视图">${icon('grid')}</button><button class="${listView ? 'active' : ''}" data-action="list" title="列表视图" aria-label="列表视图">${icon('list')}</button></div>
      <button class="icon-button" data-view="favorites" title="查看收藏夹" aria-label="查看收藏夹">${icon('star')}</button>
      <button class="icon-button ${sortRecent ? 'sort-active' : ''}" data-action="sort" title="${sortRecent ? t('当前按最近连接排序，点击按名称排序') : t('当前按名称排序，点击按最近连接排序')}" aria-label="切换主机排序">${icon('sort')}</button>
    </div>
    <div class="library-content"><div class="library-heading"><h1>${escapeHtml(viewLabel())}</h1><span class="count-badge" id="filtered-count">0</span><span class="library-summary">${workspace.hosts.length} 台主机<span>·</span>${workspaceGroups().length} 个分组</span></div><div id="host-results"></div></div>`;
  $('#quick-address').addEventListener('input', event => { query = event.target.value; renderHosts(); });
  $('#quick-connect-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const address = $('#quick-address').value.trim();
      const saved = workspace.hosts.find(host => host.name === address || host.address === address);
      if (saved) await connectHost(saved.id);
      else openHostEditor(parseQuickAddress(address));
    } catch (error) { toast(error.message, true); }
  });
  renderHosts();
  refreshShortcutHints();
}

function visibleHosts() {
  let hosts = workspace.hosts.filter(host => (!currentGroup || host.group === currentGroup) && (currentView !== 'favorites' || host.favorite) && (currentView !== 'recent' || host.lastConnectedAt));
  const normalized = query.trim().toLocaleLowerCase();
  if (normalized) hosts = hosts.filter(host => [host.name, host.address, host.username, host.group, groupLabel(host.group), host.note].some(value => value.toLocaleLowerCase().includes(normalized)));
  return [...hosts].sort((first, second) => currentView === 'recent' || sortRecent ? new Date(second.lastConnectedAt || 0) - new Date(first.lastConnectedAt || 0) || first.name.localeCompare(second.name, uiLocale()) : first.name.localeCompare(second.name, uiLocale()));
}

function renderHosts() {
  const hosts = visibleHosts();
  $('#filtered-count').textContent = hosts.length;
  const target = $('#host-results');
  if (!hosts.length) {
    const firstHost = !workspace.hosts.length && !query && currentView === 'hosts' && !currentGroup;
    const emptyGroup = currentGroup && !query;
    const message = query ? t('没有找到匹配的主机，试试其他关键词，或按 Enter 创建连接。') : emptyGroup ? t('分组已准备好，添加主机时会自动归入此分组。') : currentView === 'favorites' ? t('还没有收藏，点击主机上的星标即可添加。') : currentView === 'recent' ? t('连接过的主机会出现在这里。') : t('添加第一台主机，开始你的终端工作空间。');
    target.innerHTML = `<div class="library-empty"><div class="empty-terminal-mark">${icon(emptyGroup ? 'folder' : firstHost ? 'terminal' : 'search')}</div><h2>${emptyGroup ? t('分组中还没有主机') : firstHost ? t('连接，从这里开始') : t('这里还没有主机')}</h2><p>${message}</p>${firstHost || emptyGroup ? ui`<button class="secondary-button" data-action="newHost">${icon('plus')}${emptyGroup ? t('添加主机到此分组') : t('添加第一台主机')}</button><span class="empty-shortcut">或使用 Ctrl + N 快速创建</span>` : ''}</div>`;
    updateWorkspaceEditControls('hosts');
    refreshShortcutHints();
    return;
  }
  target.innerHTML = `<div class="host-grid ${listView ? 'list' : ''}">${hosts.map(host => {
    const online = [...sessions.values()].some(session => session.host.id === host.id && session.status === 'connected');
    const route = workspaceSyncState.routes?.[host.id];
    const details = `${host.username}@${host.address}:${host.port}\n${groupLabel(host.group)} · ${host.authType === 'key' ? t('私钥认证') : t('密码认证')}${host.note ? '\n' + host.note : ''}`;
    return ui`<article class="host-card ${selectedHostId === host.id ? 'selected' : ''}" data-action="selectHost" data-id="${escapeHtml(host.id)}" tabindex="0" aria-label="选择主机 ${escapeHtml(host.name)}" title="${escapeHtml(details)}">
      <div class="host-avatar ${['blue', 'purple', 'amber'].includes(host.color) ? host.color : 'mint'}">${icon('terminal')}${online ? '<span class="host-online-dot"></span>' : ''}</div>
      <div class="host-identity"><div class="host-name">${productionBadge(host)}${escapeHtml(host.name)}</div><div class="host-subtitle"><span>ssh, ${escapeHtml(host.username)}</span><span class="host-address">${escapeHtml(host.address)}${host.port === 22 ? '' : ':' + host.port}</span></div></div>
      <span class="host-group-label">${escapeHtml(groupLabel(host.group))}</span>
      <div class="host-card-actions"><button class="icon-button host-favorite ${host.favorite ? 'favorite-on' : ''}" data-action="favorite" data-id="${escapeHtml(host.id)}" title="${host.favorite ? t('取消收藏') : t('收藏主机')}" aria-label="${host.favorite ? t('取消收藏') : t('收藏主机')}">${icon('star')}</button><button class="icon-button" data-action="editHost" data-id="${escapeHtml(host.id)}" title="编辑主机" aria-label="编辑主机">${icon('edit')}</button><button class="icon-button host-delete" data-action="deleteHost" data-id="${escapeHtml(host.id)}" title="删除主机" aria-label="删除主机">${icon('trash')}</button><button class="icon-button host-route ${route ? 'has-route' : ''}" data-action="route" data-id="${escapeHtml(host.id)}" title="${escapeHtml(t('连接方式') + ' · ' + routeName(route))}" aria-label="连接方式">${icon('link')}</button><button class="icon-button" data-action="openSftp" data-id="${escapeHtml(host.id)}" title="SFTP 文件传输" aria-label="打开 SFTP">${icon('folder')}</button><button class="connect-button" data-action="connect" data-id="${escapeHtml(host.id)}" title="连接到 ${escapeHtml(host.name)}">${icon('arrow')}<span>连接</span></button></div>
    </article>`;
  }).join('')}</div>`;
  updateWorkspaceEditControls('hosts');
}

function terminalTheme() {
  return workspace.preferences.terminalTheme === 'nord' ? { background: '#2e3440', foreground: '#d8dee9', cursor: '#88c0d0', selectionBackground: '#4c566a', black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0', brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4' } : { background: '#101419', foreground: '#c9d4df', cursor: '#91e1bd', selectionBackground: '#335447', black: '#202832', red: '#e58b8b', green: '#91e1bd', yellow: '#e4c48c', blue: '#8ab6e9', magenta: '#ba9de5', cyan: '#86cad2', white: '#d7dfe8', brightBlack: '#68798c', brightRed: '#f0a6a6', brightGreen: '#b4edce', brightYellow: '#f2d6a5', brightBlue: '#accbf1', brightMagenta: '#d4b9f5', brightCyan: '#a3e1e8', brightWhite: '#f2f5f8' };
}

const reconnectDelays = [3, 5, 10, 20, 30];

function sameEndpoint(previous, current) {
  return !!previous && !!current && ['id', 'address', 'port', 'username', 'authType', 'privateKeyPath']
    .every(key => previous[key] === current[key]);
}

function connectionSnapshot(host) {
  const localRoute = workspaceSyncState.routes?.[host.id] ?? null;
  const jumpLogin = localRoute?.jumpHost ? workspaceSyncState.routes?.[localRoute.jumpHost.id] ?? null : null;
  return { ...host, localRoute, jumpLogin };
}

function sameConnectionTarget(previous, current) {
  if (!sameEndpoint(previous, current)) return false;
  const route = previous.localRoute;
  const next = Object.hasOwn(current, 'localRoute') ? current.localRoute : workspaceSyncState.routes?.[current.id];
  if (JSON.stringify(route ?? null) !== JSON.stringify(next ?? null)) return false;
  if (!route) return true;
  if (!sameEndpoint(route.target, current)) return false;
  if (route.type !== 'jump') return true;
  const jumpLogin = Object.hasOwn(current, 'jumpLogin') ? current.jumpLogin : workspaceSyncState.routes?.[route.jumpHost?.id];
  return JSON.stringify(previous.jumpLogin ?? null) === JSON.stringify(jumpLogin ?? null) &&
    sameEndpoint(route.jumpHost, workspace.hosts.find(h => h.id === route.jumpHost?.id));
}

// 凭据由原生窗口逐次询问。多台主机掉线时串行重试，避免叠加登录窗口。
function reconnectBusy() {
  return !ready || !authenticationState.isAuthenticated || authenticationState.validationPending ||
    sftpState.connecting || !!document.querySelector('dialog[open]') ||
    [...sessions.values()].some(session => session.status === 'connecting') ||
    [...pending.values()].some(call => ['connect', 'sftpConnect', 'authLogout', 'selectWorkspace'].includes(call.op));
}

function updateConnectionUi() {
  renderTabs(); updateTerminalToolbar(); updateFooter();
  if (!activeSession && ['hosts', 'favorites', 'recent'].includes(currentView)) renderHosts();
}

function cancelReconnect(session) {
  if (!session?.retry) return;
  clearTimeout(session.retry.timer);
  session.retry = null;
  renderTabs();
  if (session.id === activeSession) updateTerminalToolbar();
}

function cancelAllReconnects() {
  for (const session of sessions.values()) cancelReconnect(session);
}

function scheduleReconnect(session) {
  if (!connectionSettings.autoReconnect || session.stopping || session.retry || session.attempt >= reconnectDelays.length ||
      !sameConnectionTarget(session.host, workspace.hosts.find(item => item.id === session.host.id))) return;
  const retry = session.retry = { seconds: reconnectDelays[session.attempt] };
  const tick = () => {
    if (session.retry !== retry) return;
    if (!ready || session.generation !== authenticationGeneration || sessions.get(session.id) !== session ||
        session.status !== 'closed' || !connectionSettings.autoReconnect ||
        !sameConnectionTarget(session.host, workspace.hosts.find(item => item.id === session.host.id))) {
      cancelReconnect(session);
      return;
    }
    if (!reconnectBusy() && --retry.seconds === 0) {
      reconnectSession(session.id, true).catch(error => toast(error.message, true));
      return;
    }
    if (session.id === activeSession) updateConnectionState(session);
    retry.timer = setTimeout(tick, 1000);
  };
  retry.timer = setTimeout(tick, 1000);
}

function resetTerminalModes(session) {
  // 远端全屏程序可能来不及恢复终端。退出备用屏并软复位，保留普通屏的滚动历史。
  session.terminal.write('\x18\x1b[?1047l\x1b[!p\x1b[?1000;1002;1003;1004;1006;2004;2026l\x1b[?25h\x1b[0m');
}

async function connectHost(hostId) {
  requireConnectionValidation();
  const host = workspace.hosts.find(item => item.id === hostId);
  if (!host) throw new Error('该主机已被删除。');
  if (sessions.size >= 12) throw new Error('最多打开 12 个终端标签，请先关闭部分会话。');
  const session = createTerminalTab(host);
  showSession(session.id);
  fitActiveTerminal();
  saveTerminalLayout();
  await startConnection(session);
}

function createTerminalTab(host, restored = false) {
  const id = crypto.randomUUID();
  const terminal = new Terminal({ ...terminalOptions(), allowProposedApi: false, rightClickSelectsWord: true });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  pane.id = 'terminal-' + id;
  $('#terminals').append(pane);
  const session = { id, host: connectionSnapshot(host), terminal, fit, pane, status: restored ? 'closed' : 'connecting',
    attempt: 0, generation: authenticationGeneration, split:null, tabName:'', pinned:false, restored };
  sessions.set(id, session);
  pane.classList.add('hidden');
  terminal.open(pane);
  attachPane(session);
  if (restored) terminal.writeln(t('布局已恢复。点击“重新连接”建立新的 SSH 会话。'));
  terminal.onData(data => {
    const sessionId = session.id;
    if (session.status === 'connected' && !session.stopping && sessions.get(sessionId) === session)
      request('input', { sessionId, data }).catch(error => { if (sessions.get(sessionId) === session) toast(error.message, true); });
  });
  terminal.onResize(() => syncPtySize(session));
  return session;
}

// 登录和主机确认期间窗口可能已经改变。连接就绪时补发最新尺寸，避免事件和回复重复发送。
function syncPtySize(session) {
  if (session.status !== 'connected' || session.stopping || sessions.get(session.id) !== session) return;
  const { cols, rows } = session.terminal;
  if (session.ptySize?.columns === cols && session.ptySize.rows === rows) return;
  session.ptySize = { columns: cols, rows };
  request('resize', { sessionId: session.id, ...session.ptySize }).catch(() => {});
}

async function reconnectSession(previousId, automatic = false) {
  const session = sessions.get(previousId);
  if (!session || session.stopping || session.status === 'connecting' || !ready) return;
  requireConnectionValidation();
  if (automatic && !session.retry) return;
  if (reconnectBusy()) throw new Error('正在建立其他连接，请稍后再试。');
  cancelReconnect(session);
  const host = workspace.hosts.find(item => item.id === session.host.id);
  if (!host) throw new Error('该主机已被删除。');
  if (automatic && !sameConnectionTarget(session.host, host)) return;
  if (session.status === 'connected' && !await disconnectSession(previousId, true)) return;
  if (!ready || sessions.get(previousId) !== session || session.generation !== authenticationGeneration) return;
  requireConnectionValidation();
  // 标签位置和 xterm 对象保持不变。旧连接的消息、异步回调和片段选择仍绑定旧 ID。
  const id = crypto.randomUUID();
  const tabs = [...sessions];
  sessions.clear();
  for (const [key, tab] of tabs) sessions.set(key === previousId ? id : key, tab);
  if (activeSession === previousId) { resetTerminalTools(); activeSession = id; }
  if (lastSnippetSession === previousId) lastSnippetSession = id;
  session.id = id;
  session.pane.id = 'terminal-' + id;
  session.host = connectionSnapshot(host);
  session.restored = false;
  session.status = 'connecting';
  session.attempt = automatic ? session.attempt + 1 : 0;
  session.connectedAt = null;
  updateConnectionUi();
  await startConnection(session);
}

async function startConnection(session) {
  const { id, terminal, host } = session;
  terminal.writeln(t('\x1b[90m正在准备 SSH 连接，请在系统对话框中输入凭据…\x1b[0m'));
  let result;
  try {
    session.ptySize = { columns: terminal.cols, rows: terminal.rows };
    result = await request('connect', { hostId: host.id, expectedTarget: host, route: host.localRoute, sessionId: id, ...session.ptySize });
  } catch (error) {
    if (sessions.get(id) !== session || session.stopping || session.status === 'closed') return;
    session.status = 'closed';
    terminal.writeln(msg`\r\n\x1b[31m连接未建立：${t(error.message)}\x1b[0m`);
    if (error.retryable === true) scheduleReconnect(session);
    if (!session.retry) toast(error.message, true);
    updateConnectionUi();
    return;
  }
  if (sessions.get(id) !== session || session.stopping || session.status === 'closed') return;
  session.status = 'connected';
  session.connectedAt ??= performance.now();
  syncPtySize(session);
  refreshWorkspace(result.workspace);
  renderTabs(); updateTerminalToolbar(); updateFooter();
  if (activeSession === id) { fitActiveTerminal(); if (!document.querySelector('dialog[open], #terminal-search')) terminal.focus(); }
}

function showSession(id) {
  if (!sessions.has(id)) return;
  if (id !== activeSession) resetTerminalTools();
  activeSession = id;
  lastSnippetSession = id;
  $('#page-scroll').classList.add('hidden');
  $('#terminal-workspace').classList.remove('hidden');
  $('#breadcrumb-label').textContent = t('终端会话');
  renderTabs(); updateTerminalToolbar();
  requestAnimationFrame(() => {
    if (activeSession !== id) return;
    fitActiveTerminal();
    $('#tabbar .tab.active')?.scrollIntoView({block:'nearest',inline:'nearest'});
    if (!document.querySelector('dialog[open], #terminal-search') && !tabMenu) sessions.get(id)?.terminal.focus();
  });
}

function updateTerminalToolbar() {
  if (typeof refreshForwarding === 'function') refreshForwarding();
  const session = sessions.get(activeSession);
  if (!session) return;
  displayPanes();
  if (session.status !== 'connected' || session.stopping) closeServerMonitor();
  $('#monitor-button').disabled = session.status !== 'connected' || session.stopping || !!authenticationState.validationPending;
  $('#unsplit-button').classList.toggle('hidden', !session.split);
  $('#terminal-production').classList.toggle('hidden', !isProductionHost(session.host));
  const endpoint = $('#terminal-endpoint');
  const via = session.host.localRoute ? ' · ' + routeName(session.host.localRoute) : '';
  endpoint.textContent = `${session.host.username}@${session.host.address}:${session.host.port}${via}`;
  endpoint.title = endpoint.textContent;
  updateConnectionState(session);
  $('#reconnect-button').classList.toggle('hidden', session.status !== 'closed');
  $('#cancel-reconnect-button').classList.toggle('hidden', !session.retry && !(session.status === 'connecting' && session.attempt > 0));
  $('[data-action="disconnect"]').classList.toggle('hidden', session.status !== 'connected');
  renderSnippetPanel();
}

function updateConnectionState(session) {
  const state = $('#terminal-state');
  state.classList.toggle('retrying', !!session.retry);
  state.textContent = session.retry ?
    (reconnectBusy() ? t('等待重连…') : t('{0} 秒后重连 · {1}/{2}', session.retry.seconds, session.attempt + 1, reconnectDelays.length)) :
    ({ connecting: t('正在连接…'), connected: t('● 已连接'), closed: t('连接已关闭') })[session.status];
}

function fitActiveTerminal() {
  const session = sessions.get(activeSession);
  if (!session || !session.terminal.element) return;
  if (session.split) {
    session.split.first.fit.fit();
    session.split.second.fit.fit();
  } else session.fit.fit();
  $('#footer-right').textContent = `UTF-8  ·  xterm-256color  ·  ${session.terminal.cols} × ${session.terminal.rows}`;
}

async function disconnectSession(id, reconnecting = false) {
  const session = sessions.get(id);
  if (!session || session.stopping) return false;
  if (session.retry) { cancelReconnect(session); return false; }
  const cancelling = session.status === 'connecting' && session.attempt > 0;
  if (!cancelling) {
    if (session.status !== 'connected') return false;
    if (!await confirmAction(t(reconnecting ? '重新连接此终端？' : '断开 SSH 连接？'), t('终端输出将保留，远端运行的任务可能被终止。'))) return false;
    if (sessions.get(id) !== session || session.status !== 'connected') return false;
  }
  session.stopping = true;
  try { await request('disconnect', { sessionId: id }); }
  finally { session.stopping = false; }
  if (sessions.get(id) !== session) return false;
  session.status = 'closed';
  resetTerminalModes(session);
  session.terminal.writeln(cancelling ? t('已取消连接。') : t('\r\n\x1b[90m[已手动断开连接]\x1b[0m'));
  updateConnectionUi();
  return true;
}

async function closeSession(id, ask = true) {
  const session = sessions.get(id);
  if (!session || session.stopping) return;
  if (ask && session.status !== 'closed' && !await confirmAction(t('关闭终端会话？'), msg`将断开 ${session.host.name} 的 SSH 连接。远端运行的任务可能被终止。`)) return;
  if (sessions.get(id) !== session) return;
  cancelReconnect(session);
  session.stopping = true;
  try { if (session.status !== 'closed') await request('disconnect', { sessionId: id }); }
  finally { session.stopping = false; }
  if (sessions.get(id) !== session) return;
  const partner = unpair(session);
  if (activeSession === id) resetTerminalTools();
  sessions.delete(id);
  session.terminal.dispose();
  session.pane.remove();
  if (activeSession === id) {
    const next = partner?.id || [...sessions.keys()].at(-1);
    if (next) showSession(next);
    else showView(currentView, currentGroup);
  } else if (partner?.id === activeSession) showSession(activeSession);
  saveTerminalLayout();
  renderTabs(); updateFooter();
}

function confirmAction(title, description) {
  const dialog = $('#confirm-dialog');
  if (dialog.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-description').textContent = description;
  return new Promise(resolve => {
    let settled = false;
    const finish = accepted => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('cancel', cancel);
      $('#confirm-accept').onclick = null;
      $('#confirm-cancel').onclick = null;
      dialog.close();
      $('#confirm-title').textContent = $('#confirm-description').textContent = '';
      resolve(accepted);
    };
    const cancel = event => { event.preventDefault(); finish(false); };
    $('#confirm-accept').onclick = () => finish(true);
    $('#confirm-cancel').onclick = () => finish(false);
    dialog.addEventListener('cancel', cancel);
    dialog.showModal();
    $('#confirm-cancel').focus();
  });
}

function parseQuickAddress(value) {
  const match = value.trim().replace(/^ssh\s+/i, '').match(/^(?:([^@\s]+)@)?(\[[a-fA-F0-9:.%]+\]|[^:\s/@]+)(?::(\d+))?$/);
  if (!match) throw new Error('请输入 user@hostname:port，IPv6 请使用 [::1]:22 格式。');
  const port = Number(match[3] || 22);
  if (port < 1 || port > 65535) throw new Error('端口必须在 1–65535 之间。');
  const address = match[2].replace(/^\[|\]$/g, '');
  return { name: address, address, username: match[1] || 'root', port };
}

function openEditor(html, submit) {
  editorGeneration++;
  editorWorkspaceRevision = workspaceSyncState.revision;
  editorWorkspaceId = workspaceSyncState.context?.id || null;
  $('#editor-form').innerHTML = html;
  editorSubmit = submit;
  $('#editor-dialog').showModal();
}

function editorHeader(title, description, eyebrow = 'HOST CONFIGURATION') {
  return ui`<div class="dialog-heading"><div><div class="eyebrow">${eyebrow}</div><h2>${title}</h2><p>${description}</p></div><button type="button" class="icon-button" data-action="closeEditor" aria-label="关闭">${icon('close')}</button></div>`;
}

function editorFooter(label) {
  return ui`<div id="form-error" class="form-error" role="alert"></div><div class="dialog-footer"><button class="secondary-button" type="button" data-action="closeEditor">取消</button><button class="primary-button" type="submit">${label}${icon('check')}</button></div>`;
}

function openGroupEditor() {
  if (!canOpenEditor('canEditHosts')) return;
  openEditor(editorHeader(t('新建分组'), t('先创建分组，再按环境或用途添加主机。'), 'HOST GROUP') + ui`<div class="form-grid">
    <div class="field full"><label for="group-name">分组名称</label><input id="group-name" name="name" placeholder="例如：生产环境、开发环境" maxlength="80" required autofocus><span class="field-hint">支持空分组，不需要填写服务器地址或登录信息。</span></div>
    </div>${editorFooter(t('创建分组'))}`, async form => {
    const name = String(new FormData(form).get('name') || '').trim();
    if (!name) throw new Error('请填写分组名称。');
    if (workspaceGroups().includes(name)) throw new Error('该分组已存在，请使用其他名称。');
    refreshWorkspace(await request('saveGroup', { name }));
    showView('hosts', name);
    toast('分组已创建，可以稍后添加主机');
  });
}

function openHostEditor(initial = {}, group = currentGroup) {
  if (!canOpenEditor('canEditHosts')) return;
  const host = { name: '', address: '', port: 22, username: 'root', group: group || '未分组', authType: 'password', privateKeyPath: '', note: '', color: 'mint', favorite: false, ...initial };
  openEditor(editorHeader(host.id ? t('编辑主机') : t('新建主机'), t('保存连接信息，登录凭据将在连接时单独询问。')) + ui`<div class="form-grid">
    <div class="field full"><label for="host-name">名称</label><input id="host-name" name="name" placeholder="例如：Production · Singapore" maxlength="100" value="${escapeHtml(host.name)}" required autofocus></div>
    <div class="field"><label for="host-address">主机地址</label><input id="host-address" name="address" placeholder="192.168.1.10 / example.com" maxlength="255" value="${escapeHtml(host.address)}" required spellcheck="false"></div>
    <div class="field"><label for="host-port">端口</label><input id="host-port" name="port" type="number" min="1" max="65535" value="${host.port}" required></div>
    <div class="field"><label for="host-username">用户名</label><input id="host-username" name="username" value="${escapeHtml(host.username)}" maxlength="100" required autocomplete="off" spellcheck="false"></div>
    <div class="field"><label for="host-group">分组<span>可输入新分组</span></label><input id="host-group" name="group" list="group-options" value="${escapeHtml(host.group === '未分组' && uiLanguage === 'en' ? '' : host.group)}" placeholder="${escapeHtml(t('未分组'))}" maxlength="80"><datalist id="group-options">${workspaceGroups().map(item => `<option value="${escapeHtml(item)}">`).join('')}</datalist></div>
    <div class="field full"><label for="host-auth">认证方式</label><select id="host-auth" name="authType"><option value="password" ${host.authType === 'password' ? 'selected' : ''}>密码认证 · Password</option><option value="key" ${host.authType === 'key' ? 'selected' : ''}>私钥认证 · SSH Key</option></select></div>
    <div class="field full ${host.authType === 'key' ? '' : 'hidden'}" id="key-field"><label for="host-key">本地私钥路径</label><div class="key-picker"><input id="host-key" name="privateKeyPath" value="${escapeHtml(host.privateKeyPath)}" placeholder="选择 id_ed25519 或 id_rsa" readonly><button type="button" class="secondary-button" data-action="pickKey">${icon('folder')}选择</button></div><span class="field-hint">只保存文件路径，不复制私钥。连接时可输入私钥口令。</span></div>
    <div class="field full"><span class="field-hint">使用 SSH Agent 或键盘交互？保存主机后，在“连接方式”中设置。</span></div>
    <div class="field full"><label for="host-note">备注<span>可选</span></label><textarea id="host-note" name="note" maxlength="2000" placeholder="关于这台主机的备注…">${escapeHtml(host.note)}</textarea></div>
    <div class="field full"><label>标识颜色</label><div class="color-picker">${['mint', 'blue', 'purple', 'amber'].map(color => `<label class="${color}" aria-label="${color}"><input type="radio" name="color" value="${color}" ${host.color === color ? 'checked' : ''}></label>`).join('')}</div></div>
    </div><div class="form-security">${icon('shield')}主机配置和备注会同步到工作区。请勿在备注中填写密码。</div>${editorFooter(t('保存主机'))}`, async form => {
    const values = Object.fromEntries(new FormData(form));
    refreshWorkspace(await request('saveHost', { ...host, ...values, port: Number(values.port) }));
    toast(host.id ? '主机配置已更新' : '主机已添加，点击「连接」开始工作');
  });
  $('#host-auth').addEventListener('change', event => $('#key-field').classList.toggle('hidden', event.target.value !== 'key'));
}

function renderSnippets() {
  const groups = snippetGroups();
  if (!groups.includes(snippetGroup)) snippetGroup = null;
  const options = groups.map((name, index) => `<option value="${index}" ${name === snippetGroup ? 'selected' : ''}>${escapeHtml(name || t('未分组'))}</option>`).join('');
  const filter = groups.length > 1 ? ui`<select id="snippet-filter" aria-label="片段分组"><option value="-1">全部分组</option>${options}</select>` : '';
  const snippets = workspace.snippets.filter(item => snippetGroup === null || (item.group || '') === snippetGroup);
  $('#page').innerHTML = heading('LESS TYPING, MORE DOING', t('命令片段'), t('在终端侧栏快速查找片段，选择目标会话后填入或确认执行。'), ui`<button class="primary-button" data-action="newSnippet">${icon('plus')}新建片段</button>`) + (workspace.snippets.length ? `${filter}<div class="snippet-grid">${snippets.map(snippet => ui`<article class="snippet-card"><div class="snippet-heading">${icon('code')}<span>${escapeHtml(snippet.name)}${snippetBadge(snippet)}</span><div class="host-actions"><button class="icon-button" data-action="editSnippet" data-id="${escapeHtml(snippet.id)}" title="编辑片段" aria-label="编辑片段">${icon('edit')}</button><button class="icon-button" data-action="deleteSnippet" data-id="${escapeHtml(snippet.id)}" title="删除片段" aria-label="删除片段">${icon('trash')}</button></div></div><pre>${escapeHtml(snippet.command)}</pre><div class="snippet-footer"><button class="subtle-button" data-action="copySnippet" data-id="${escapeHtml(snippet.id)}">${icon('copy')}复制</button><button class="connect-button" data-action="useSnippet" data-id="${escapeHtml(snippet.id)}">使用片段${icon('arrow')}</button></div></article>`).join('')}</div>` : ui`<div class="no-results">${icon('code')}<br>把重复的敲击，变成一个片段。<br><button class="subtle-button" data-action="newSnippet">创建你的第一个命令片段 ${icon('plus')}</button></div>`) + uiHtml('<p class="settings-note">片段会同步到工作区，并以明文缓存在本机。请勿保存密码、令牌或私钥。</p>');
  updateWorkspaceEditControls('snippets');
  $('#snippet-filter')?.addEventListener('change', event => {
    snippetGroup = groups[Number(event.target.value)] ?? null;
    renderSnippets();
    $('#snippet-filter')?.focus();
  });
}

function openSnippetEditor(snippet = {}) {
  if (!canOpenEditor('canEditSnippets')) return;
  openEditor(editorHeader(snippet.id ? t('编辑片段') : t('新建命令片段'), t('保存后，工作区成员可查看片段。请勿写入密码、令牌或私钥。'), 'COMMAND SNIPPET') + ui`<div class="form-grid"><div class="field full"><label for="snippet-name">名称</label><input id="snippet-name" name="name" required maxlength="100" value="${escapeHtml(snippet.name)}" placeholder="例如：查看磁盘空间" autofocus></div><div class="field full"><label for="snippet-group">片段分组</label><input id="snippet-group" name="group" maxlength="80" list="snippet-groups" value="${escapeHtml(snippet.group ?? snippetGroup ?? '')}" placeholder="选择或输入分组，可留空"><datalist id="snippet-groups">${snippetGroups().filter(Boolean).map(name => `<option value="${escapeHtml(name)}"></option>`).join('')}</datalist></div><div class="field full"><label for="snippet-command">命令</label><textarea class="command-textarea" id="snippet-command" name="command" required maxlength="20000" spellcheck="false" placeholder="df -h">${escapeHtml(snippet.command)}</textarea><small>用 {{var:path}} 插入变量，使用片段时再填写。最多 12 个不同变量。</small></div></div>${editorFooter(t('保存片段'))}`, async form => {
    const draft = { ...snippet, ...Object.fromEntries(new FormData(form)) };
    snippetVariables(draft.command);
    draft.group = draft.group.trim();
    if (!draft.group && !snippet.group) delete draft.group;
    const updated = await request('saveSnippet', draft);
    if (snippetGroup !== null) snippetGroup = draft.group || '';
    refreshWorkspace(updated);
    toast('命令片段已保存');
  });
}


new ResizeObserver(() => fitActiveTerminal()).observe($('#terminals'));
bindTerminalTools();
renderTabs();
renderSidebar();
new MutationObserver(updateSynchronizationNotice).observe($('#page'), { childList: true, subtree: true });
initializeAuthentication();
request('window', { action: 'state' }).then(result => updateWindowState(result.maximized)).catch(() => {});
document.querySelectorAll('.nav-item').forEach(button => {
  button.title = button.querySelector('span')?.textContent || '';
  button.setAttribute('aria-label', button.title);
});
