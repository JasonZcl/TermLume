'use strict';

// Each tab retains its own xterm, SSH session and input queue. A split only controls visibility and geometry.
let terminalLayout = null;
let tabMenu = null;
let draggedTab = null;
let layoutWrites = Promise.resolve();

function isProductionHost(host) {
  return !!host && !!terminalLayout?.productionHosts.includes(host.id);
}

function productionBadge(host) {
  return isProductionHost(host) ? ui`<span class="production-badge">生产</span>` : '';
}

function tabLabel(session) {
  return session.tabName || session.host.name;
}

function layoutSnapshot() {
  const hosts = new Set(workspace.hosts.map(h => h.id));
  const tabs = terminalLayout?.restore ? [...sessions.values()].filter(s => hosts.has(s.host.id)) : [];
  return tabs.map(session => {
    const tab = { hostId:session.host.id, name:session.tabName || '', pinned:!!session.pinned };
    const pair = session.split;
    if (pair && pair.first === session && tabs.includes(pair.second)) {
      Object.assign(tab, {peer:tabs.indexOf(pair.second), direction:pair.direction, ratio:pair.ratio});
    }
    return tab;
  });
}

function writeLayout(data) {
  const generation = authenticationGeneration;
  const workspaceId = workspaceSyncState.context?.id || null;
  const isCurrent = () => ready && generation === authenticationGeneration && workspaceId === (workspaceSyncState.context?.id || null);
  const write = layoutWrites.then(async () => {
    if (!isCurrent()) return;
    const result = await request('terminalLayout', {workspaceId, ...data});
    if (isCurrent()) return result;
  });
  layoutWrites = write.catch(() => {});
  return write;
}

function saveTerminalLayout() {
  if (!terminalLayout?.restore || !ready) return;
  const generation = authenticationGeneration;
  writeLayout({action:'save', restore:true, tabs:layoutSnapshot()}).catch(error => {
    if (generation === authenticationGeneration) toast(error.message, true);
  });
}

async function setHostProduction(host, enabled) {
  if (isProductionHost(host) === enabled) return;
  if (!terminalLayout) throw new Error(t('终端布局无效，请在连接设置中重置本机布局。'));
  const result = await writeLayout({action:'production', hostId:host.id, expectedTarget:host, enabled});
  if (!result || !terminalLayout) return;
  terminalLayout.productionHosts = result.productionHosts;
  renderTabs();
  updateTerminalToolbar();
  if (!activeSession && ['hosts','recent','favorites'].includes(currentView)) renderHosts();
}

function restoreTerminalLayout(state) {
  terminalLayout = state;
  if (!state?.restore || sessions.size) return;
  const restored = state.tabs.map(tab => {
    const host = workspace.hosts.find(h => h.id === tab.hostId);
    if (!host) return null;
    const session = createTerminalTab(host, true);
    session.tabName = tab.name;
    session.pinned = tab.pinned;
    return session;
  });
  for (const [index, tab] of state.tabs.entries()) {
    if (restored[index] && tab.peer != null && restored[tab.peer])
      pairTabs(restored[index], restored[tab.peer], tab.direction, tab.ratio);
  }
}

function resetTerminalTools() {
  closeTabMenu();
  closeTerminalSearch();
  closeServerMonitor();
}

function clearTerminalLayout() {
  resetTerminalTools();
  closeTerminalActions();
  terminalLayout = draggedTab = null;
  layoutWrites = Promise.resolve();
  $('#terminal-endpoint').textContent = '';
  $('#terminal-endpoint').title = '';
}

function terminalLayoutSettings() {
  if (!terminalLayout) return ui`<section class="preference-card">
    ${settingRow(t('终端布局'), t('无法读取本机布局。重置会清除已保存的标签和生产标记。'),
      ui`<button class="secondary-button" id="reset-layout" type="button">重置布局</button>`)}
  </section>`;
  return ui`<section class="preference-card">
    <div class="preference-card-heading"><h3>终端布局</h3><p>按账号和工作区保存在本机，不保存终端内容或命令。</p></div>
    ${settingRow(t('重新打开时恢复标签和分屏'), t('只恢复布局，需手动连接。关闭后清除已保存的布局。'),
      ui`<label class="preference-toggle"><input id="restore-layout" type="checkbox" role="switch" ${terminalLayout.restore ? 'checked' : ''}><span></span></label>`, 'restore-layout')}
  </section>`;
}

function bindLayoutSettings() {
  const generation = authenticationGeneration;
  $('#reset-layout')?.addEventListener('click', async () => {
    if (!await confirmAction(t('重置布局？'), t('无法读取本机布局。重置会清除已保存的标签和生产标记。')) || generation !== authenticationGeneration) return;
    try {
      const result = await writeLayout({action:'reset'});
      if (result && generation === authenticationGeneration) { terminalLayout = result; renderSettings(); }
    } catch (error) { if (generation === authenticationGeneration) toast(error.message, true); }
  });
  $('#restore-layout')?.addEventListener('change', async event => {
    const box = event.target;
    const previous = terminalLayout.restore;
    terminalLayout.restore = box.checked;
    box.disabled = true;
    try {
      await writeLayout({action:'save', restore:box.checked, tabs:layoutSnapshot()});
    } catch (error) {
      if (terminalLayout && generation === authenticationGeneration) {
        terminalLayout.restore = box.checked = previous;
        toast(error.message, true);
      }
    } finally { box.disabled = false; }
  });
}

function pairTabs(first, second, direction, ratio = 50) {
  const split = { first, second, direction, ratio };
  first.split = second.split = split;
}

function unpair(session) {
  const pair = session?.split;
  if (!pair) return null;
  pair.first.split = pair.second.split = null;
  return pair.first === session ? pair.second : pair.first;
}

function separateSplit() {
  if (!unpair(sessions.get(activeSession))) return;
  showSession(activeSession);
  saveTerminalLayout();
}

function openSplit(direction) {
  const first = sessions.get(activeSession);
  if (!first) return;
  if (first.split) {
    first.split.direction = direction;
    showSession(first.id);
    saveTerminalLayout();
    return;
  }
  const available = [...sessions.values()].filter(s => s !== first && !s.split);
  const hosts = workspace.hosts.slice().sort((a, b) => Number(b.id === first.host.id) - Number(a.id === first.host.id));
  if (!available.length && (sessions.size >= 12 || !hosts.length)) {
    toast(t('没有可用的标签或主机。请先取消其他分屏或关闭部分标签。'), true);
    return;
  }
  const option = (value, name, host) => `<option value="${escapeHtml(value)}">${escapeHtml([isProductionHost(host) ? t('生产') : '', name, routeEndpoint(host)].filter(Boolean).join(' · '))}</option>`;
  const title = t(direction === 'columns' ? '左右分屏' : '上下分屏');
  openEditor(editorHeader(title, escapeHtml(tabLabel(first)), 'SPLIT VIEW') + ui`<div class="field">
    <label for="split-target">选择另一个终端</label>
    <select id="split-target" required autofocus>
      ${available.length ? ui`<optgroup label="已打开的标签">${available.map(s => option('tab:' + s.id, tabLabel(s), s.host)).join('')}</optgroup>` : ''}
      ${sessions.size < 12 ? ui`<optgroup label="新建连接">${hosts.map(h => option('host:' + h.id, h.name, h)).join('')}</optgroup>` : ''}
    </select>
    <p class="route-explanation">两个窗格独立输入。拖动分隔线调整大小，取消分屏后保留两个标签。</p>
    </div>${editorFooter(t('开始分屏'))}`, async () => {
      const target = $('#split-target').value;
      const second = target.startsWith('tab:') ? sessions.get(target.slice(4)) : null;
      const host = target.startsWith('host:') ? workspace.hosts.find(h => h.id === target.slice(5)) : null;
      if (first.split || sessions.get(first.id) !== first || (second && (second.split || second === first)) || (!second && !host))
        throw new Error(t('标签或主机已变化，请重新选择。'));
      if (host) {
        requireConnectionValidation();
        if (sessions.size >= 12) throw new Error('最多打开 12 个终端标签，请先关闭部分会话。');
      }
      const other = second || createTerminalTab(host);
      pairTabs(first, other, direction);
      showSession(other.id);
      saveTerminalLayout();
      if (!second) {
        fitActiveTerminal();
        void startConnection(other).catch(error => toast(error.message, true));
      }
    });
}

function resizeSplit(split, ratio) {
  split.ratio = Math.max(25, Math.min(75, Math.round(ratio)));
  const line = $('#split-handle');
  if (!line || sessions.get(activeSession)?.split !== split) return;
  $('#terminals').style.setProperty('--split-ratio', split.ratio + '%');
  line.setAttribute('aria-valuenow', String(split.ratio));
  fitActiveTerminal();
}

function splitHandle() {
  const existing = $('#split-handle');
  if (existing) return existing;
  const line = document.createElement('div');
  line.id = 'split-handle';
  line.setAttribute('role', 'separator');
  line.setAttribute('aria-valuemin', '25');
  line.setAttribute('aria-valuemax', '75');
  line.tabIndex = 0;
  $('#terminals').append(line);
  let resizing;
  line.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    resizing = sessions.get(activeSession)?.split;
    line.setPointerCapture(event.pointerId);
    line.classList.add('resizing');
    event.preventDefault();
  });
  line.addEventListener('pointermove', event => {
    if (!resizing || resizing !== sessions.get(activeSession)?.split) return;
    const rect = $('#terminals').getBoundingClientRect();
    const fraction = resizing.direction === 'columns' ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
    if (Number.isFinite(fraction)) resizeSplit(resizing, fraction * 100);
  });
  line.addEventListener('lostpointercapture', () => {
    line.classList.remove('resizing');
    if (resizing) saveTerminalLayout();
    resizing = null;
  });
  line.addEventListener('keydown', event => {
    const pair = sessions.get(activeSession)?.split;
    if (!pair || !['ArrowUp','ArrowLeft','ArrowDown','ArrowRight','Home'].includes(event.key)) return;
    event.preventDefault();
    resizeSplit(pair, event.key === 'Home' ? 50 : pair.ratio + (['ArrowUp','ArrowLeft'].includes(event.key) ? -5 : 5));
    saveTerminalLayout();
  });
  return line;
}

function displayPanes() {
  const current = sessions.get(activeSession);
  const split = current?.split;
  const container = $('#terminals');
  container.dataset.split = split?.direction || '';
  const line = splitHandle();
  line.classList.toggle('hidden', !split);
  if (split) {
    line.setAttribute('aria-orientation', split.direction === 'columns' ? 'vertical' : 'horizontal');
    line.setAttribute('aria-label', t('调整分屏大小'));
    container.style.setProperty('--split-ratio', split.ratio + '%');
    line.setAttribute('aria-valuenow', String(split.ratio));
  }
  for (const session of sessions.values()) {
    const pane = session.pane;
    const paired = !!split && session.split === split;
    pane.classList.toggle('hidden', !paired && session !== current);
    if ((paired || session === current) && !session.terminal) mountTerminal(session);
    pane.classList.toggle('focused-pane', session === current);
    pane.dataset.side = paired ? (session === split.first ? 'first' : 'second') : '';
    if (paired) {
      const heading = pane.querySelector('.pane-heading');
      heading.title = routeEndpoint(session.host);
      heading.innerHTML = `<span class="status-dot"></span>${productionBadge(session.host)}<strong>${escapeHtml(tabLabel(session))}</strong><span>${escapeHtml(heading.title)}</span>`;
      heading.dataset.status = session.status;
    }
  }
}

function attachPane(session) {
  const heading = document.createElement('div');
  heading.className = 'pane-heading';
  session.pane.append(heading);
  const focus = () => {
    if (session.id !== activeSession && session.split && sessions.get(activeSession)?.split === session.split)
      showSession(session.id);
  };
  session.pane.addEventListener('pointerdown', focus, true);
  session.pane.addEventListener('focusin', focus);
  heading.addEventListener('click', () => { focus(); session.terminal.focus(); });
}

function reorderTabs(moving, destination, after) {
  const tabs = [...sessions.values()].filter(s => s !== moving);
  if (destination && destination !== moving) tabs.splice(tabs.indexOf(destination) + Number(after), 0, moving);
  else tabs.push(moving);
  tabs.sort((a,b) => Number(!!b.pinned) - Number(!!a.pinned));
  sessions.clear();
  for (const tab of tabs) sessions.set(tab.id, tab);
  renderTabs();
  saveTerminalLayout();
}

function renameTab(session) {
  openEditor(editorHeader(t('重命名标签'), escapeHtml(routeEndpoint(session.host)), 'TERMINAL') + ui`<div class="field">
    <label for="tab-name">标签名称</label>
    <input id="tab-name" type="text" maxlength="48" autofocus autocomplete="off" placeholder="${escapeHtml(session.host.name)}" value="${escapeHtml(session.tabName || '')}">
    <p class="route-explanation">留空恢复主机名称。只修改本机标签。</p>
    </div>${editorFooter(t('保存'))}`, async () => {
      if (sessions.get(session.id) !== session) return;
      const name = $('#tab-name').value.trim();
      if (/[\p{Cc}\p{Cf}]/u.test(name)) throw new Error(t('标签名称不能包含控制字符。'));
      session.tabName = name;
      renderTabs();
      if (activeSession) displayPanes();
      saveTerminalLayout();
    });
}

function closeTabMenu() {
  tabMenu?.remove();
  tabMenu = null;
}

function openTabMenu(session, anchor, point = null) {
  if (!session) return;
  closeTabMenu();
  const menu = document.createElement('div');
  tabMenu = menu;
  menu.id = 'tab-menu';
  menu.setAttribute('role','menu');
  const actions = [
    ['edit', t('重命名标签'), () => renameTab(session)],
    ['pin', t(session.pinned ? '取消固定' : '固定标签'), () => {
      session.pinned = !session.pinned;
      reorderTabs(session, null, false);
    }],
    ['copy', t('复制连接'), () => connectHost(session.host.id)],
    ['columns', t('左右分屏'), () => { showSession(session.id); openSplit('columns'); }],
    ['rows', t('上下分屏'), () => { showSession(session.id); openSplit('rows'); }],
    ...(session.split ? [['restore', t('取消分屏'), () => { showSession(session.id); separateSplit(); }]] : []),
    ['shield', t(isProductionHost(session.host) ? '取消生产标记' : '标记为生产环境'), () => setHostProduction(session.host, !isProductionHost(session.host))],
    ['close', t('关闭会话'), () => closeSession(session.id)]
  ];
  menu.innerHTML = `<strong>${escapeHtml(tabLabel(session))}</strong>` + actions.map(([glyph, label], i) =>
    `<button role="menuitem" data-menu="${i}">${icon(glyph)}${escapeHtml(label)}</button>`).join('');
  menu.addEventListener('click', event => {
    const action = event.target.closest('button');
    if (!action) return;
    closeTabMenu();
    if (ready && sessions.get(session.id) === session)
      Promise.resolve().then(actions[Number(action.dataset.menu)][2]).catch(error => toast(error.message, true));
  });
  menu.addEventListener('keydown', event => {
    if (!['ArrowDown','ArrowUp','Escape','Tab'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape' || event.key === 'Tab') { closeTabMenu(); sessions.get(activeSession)?.terminal.focus(); return; }
    const items = [...menu.querySelectorAll('button')];
    items[(items.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
  });
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.left = Math.max(6, Math.min(point?.clientX ?? rect.left, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = Math.max(6, Math.min(point?.clientY ?? rect.bottom + 5, innerHeight - menu.offsetHeight - 8)) + 'px';
  menu.querySelector('button').focus();
}

function bindTerminalTools() {
  const tabs = $('#tabbar');
  const getTab = event => event.target.closest('[data-action="session"]');
  document.addEventListener('pointerdown', event => {
    if (tabMenu && !tabMenu.contains(event.target)) closeTabMenu();
  }, true);
  window.addEventListener('blur', closeTabMenu);
  tabs.addEventListener('contextmenu', event => {
    const tab = getTab(event);
    if (tab && ready) { event.preventDefault(); openTabMenu(sessions.get(tab.dataset.id), tab, event); }
  });
  tabs.addEventListener('dragstart', event => {
    const tab = getTab(event);
    if (!tab || !ready) return;
    draggedTab = sessions.get(tab.dataset.id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-termlume-tab', 'move');
  });
  const clearDrop = () => tabs.querySelectorAll('.drop-left,.drop-right').forEach(el => el.classList.remove('drop-left','drop-right'));
  tabs.addEventListener('dragover', event => {
    const tab = getTab(event);
    clearDrop();
    if (!draggedTab || !tab || !event.dataTransfer.types.includes('application/x-termlume-tab')) return;
    const other = sessions.get(tab.dataset.id);
    if (!other || other === draggedTab || !!other.pinned !== !!draggedTab.pinned) return;
    event.preventDefault();
    const rect = tab.getBoundingClientRect();
    tab.classList.add(event.clientX < rect.left + rect.width / 2 ? 'drop-left' : 'drop-right');
  });
  tabs.addEventListener('drop', event => {
    const tab = getTab(event);
    if (!tab || !draggedTab || !event.dataTransfer.types.includes('application/x-termlume-tab')) return;
    event.preventDefault();
    const other = sessions.get(tab.dataset.id);
    if (other && other !== draggedTab && !!other.pinned === !!draggedTab.pinned && sessions.get(draggedTab.id) === draggedTab)
      reorderTabs(draggedTab, other, tab.classList.contains('drop-right'));
    draggedTab = null;
    clearDrop();
  });
  document.addEventListener('dragend', () => { draggedTab = null; clearDrop(); });
  tabs.addEventListener('wheel', event => {
    if (tabs.scrollWidth > tabs.clientWidth && !event.shiftKey && event.deltaY) {
      tabs.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }, {passive:false});
  document.addEventListener('copy', event => {
    if (!event.isTrusted || !event.target.closest('.terminal-pane')) return;
    const session = sessions.get(activeSession);
    if (!session?.pane.contains(event.target) || !session.terminal.hasSelection()) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    request('copy', { text: session.terminal.getSelection() }).catch(error => toast(error.message, true));
  }, true);
  document.addEventListener('paste', event => {
    if (!event.target.closest('.terminal-pane')) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    const session = sessions.get(activeSession);
    if (session?.pane.contains(event.target)) guardedTerminalPaste(session, event.clipboardData?.getData('text/plain') || '').catch(error => toast(error.message, true));
  }, true);
}

async function guardedTerminalPaste(session, text) {
  if (!text || !ready || session.status !== 'connected' || session.stopping) return;
  const id = session.id;
  if (text.length > 256 * 1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text))
    throw new Error(t('粘贴内容过长或含有不安全的控制字符，已取消。'));
  const production = isProductionHost(session.host);
  const mayExecute = /[\r\n\t]/.test(text);
  if (production || mayExecute) {
    const title = t(production ? '确认粘贴到生产环境？' : '粘贴可能执行命令，是否继续？');
    const description = t('目标：{0}\n共 {1} 行，包含换行或制表符时可能触发执行或补全。请先检查内容。', routeEndpoint(session.host), text.split(/\r\n?|\n/).length);
    // A single line can be a password. Do not echo it in a production confirmation.
    const preview = mayExecute ? description + '\n\n' + text : t('目标：{0}\n请核对生产主机。为保护隐私，单行粘贴内容已隐藏。', routeEndpoint(session.host));
    if (!await confirmAction(title, preview)) return;
  }
  if (ready && activeSession === id && sessions.get(id) === session && session.status === 'connected' && !session.stopping) {
    session.terminal.paste(text);
    session.terminal.focus();
  }
}
