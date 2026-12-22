'use strict';

// 面板只保留在当前工作区内。切换账号时同步清掉搜索结果、输入草稿和待确认的命令。
let terminalActionPanel = null;

function currentTerminalActions(panel) {
  return terminalActionPanel === panel && panel.dialog.open && ready && authenticationState.isAuthenticated &&
    panel.generation === authenticationGeneration && panel.workspaceId === workspaceSyncState.context?.id;
}

function closeTerminalActions() {
  const panel = terminalActionPanel;
  if (!panel) return;
  terminalActionPanel = null;
  panel.dialog.close();
  panel.dialog.replaceChildren();
  panel.dialog.remove();
}

function terminalActionsDialog(id, label) {
  if (!ready || !authenticationState.isAuthenticated || document.querySelector('dialog[open]')) return null;
  const dialog = document.createElement('dialog');
  dialog.id = id;
  dialog.className = 'terminal-actions';
  dialog.setAttribute('aria-label', t(label));
  const panel = {dialog, generation: authenticationGeneration, workspaceId: workspaceSyncState.context?.id};
  terminalActionPanel = panel;
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (panel === terminalActionPanel) closeTerminalActions();
  });
  dialog.addEventListener('close', () => { if (panel === terminalActionPanel) closeTerminalActions(); });
  dialog.addEventListener('click', event => {
    if (panel === terminalActionPanel && event.target.closest('[data-dismiss-actions]')) closeTerminalActions();
  });
  document.body.append(dialog);
  return panel;
}

function terminalActionLabel(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

function terminalActionName(session) {
  return terminalActionLabel(session.tabName || session.host.name);
}

function terminalActionEndpoint(session) {
  return terminalActionLabel(routeEndpoint(session.host)) + ' · ' + session.id.slice(0, 8);
}

function paletteEntries() {
  const entries = [];
  function add(kind, glyph, name, detail, invoke, keywords = '', production = false) {
    entries.push({kind, glyph, name, detail, invoke, production,
      search: [name, detail, keywords].join(' ').toLocaleLowerCase()});
  }
  for (const [id, session] of sessions) {
    add('sessions', 'terminal', terminalActionName(session), terminalActionEndpoint(session), () => {
      if (sessions.get(id) !== session || session.id !== id) throw new Error('会话已变化，请重新选择。');
      showSession(id);
    }, session.host.name, isProductionHost(session.host));
  }
  const active = sessions.get(activeSession);
  function action(glyph, label, invoke, keywords) {
    add('actions', glyph, t(label), '', invoke, keywords);
  }
  if (active) {
    action('search', '搜索终端内容', openTerminalSearch, 'find search');
    action('edit', '重命名标签', () => renameTab(active), 'rename');
    action('grid', '左右分屏', () => openSplit('columns'), 'split');
    action('grid', '上下分屏', () => openSplit('rows'), 'split');
    if (active.split) action('grid', '取消分屏', () => separateSplit(), 'unsplit');
    if (active.status === 'connected') {
      action('bolt', '服务器监控', openServerMonitor, 'monitor cpu');
      action('link', '端口转发', openForwarding, 'forward');
    }
  }
  action('terminal', '批量发送命令', openBroadcast, 'broadcast');
  action('plus', '新建主机', () => openHostEditor(), 'add new host');
  action('server', '所有主机', () => showView('hosts'), 'hosts');
  action('transfer', 'SFTP 文件传输', () => showView('sftp'), 'sftp');
  action('code', '命令片段', () => showView('snippets'), 'snippets');
  action('shield', '已知主机', () => showView('knownHosts'), 'known hosts');
  action('clock', '日志', () => showView('logs'), 'logs');
  action('settings', '设置', () => showView('settings'), 'settings');

  for (const host of workspace.hosts) {
    const target = connectionSnapshot(host);
    const production = isProductionHost(host);
    add('hosts', 'server', terminalActionLabel(host.name), terminalActionLabel(routeEndpoint(host)), () => {
      const current = workspace.hosts.find(item => item.id === target.id);
      if (!sameConnectionTarget(target, current) || isProductionHost(current) !== production)
        throw new Error('主机连接配置已更改，请核对后重新连接。');
      return connectHost(target.id);
    }, ['ssh', host.group, ...(typeof hostTagsFor === 'function' ? hostTagsFor(host.id) : [])].join(' '), production);
  }
  for (const snippet of workspace.snippets) {
    const snapshot = {...snippet};
    add('snippets', 'code', terminalActionLabel([snapshot.group, snapshot.name].filter(Boolean).join(' · ')), terminalActionLabel(snapshot.command.slice(0, 150)), () => {
      const current = workspace.snippets.find(item => item.id === snapshot.id);
      if (!current || current.command !== snapshot.command) throw new Error('片段已变化，请重新选择。');
      openSnippetLauncher(snapshot);
    }, snapshot.command);
  }
  return entries;
}

function filterPalette(entries, category, query) {
  const words = query.trim().toLocaleLowerCase().split(/\s+/);
  return entries.filter(item => (category === 'all' || category === item.kind) &&
    words.every(word => item.search.includes(word)));
}

function openCommandPalette() {
  const panel = terminalActionsDialog('command-palette', '命令面板');
  if (!panel) return;
  const {dialog} = panel;
  const kinds = { all: t('全部'), sessions: t('会话'), actions: t('操作'), hosts: t('主机'), snippets: t('片段') };
  const entries = paletteEntries();
  let category = 'all', index = 0, results = [];
  dialog.innerHTML = ui`<div class="palette-search">${icon('search')}
    <input id="palette-query" type="text" role="combobox" aria-label="命令面板" aria-controls="palette-results"
      aria-expanded="true" aria-autocomplete="list" maxlength="180" autocomplete="off" spellcheck="false"
      placeholder="搜索会话、操作、主机或命令片段" autofocus>
    <button class="icon-button" data-dismiss-actions aria-label="关闭">${icon('close')}</button></div>
    <div class="palette-filters">${Object.entries(kinds).map(([key, name]) =>
      `<button data-category="${key}" aria-pressed="${category === key}">${escapeHtml(name)}</button>`).join('')}</div>
    <div id="palette-results" role="listbox" aria-label="搜索结果"></div>
    <div class="palette-help"><span id="palette-count"></span><kbd>↑</kbd><kbd>↓</kbd>选择<kbd>Enter</kbd>打开<kbd>Esc</kbd>关闭</div>`;
  const input = dialog.querySelector('#palette-query');
  const list = dialog.querySelector('#palette-results');
  function highlight(next) {
    if (!results.length) return;
    list.children[index]?.setAttribute('aria-selected', 'false');
    index = (next + results.length) % results.length;
    const item = list.children[index];
    item.setAttribute('aria-selected', 'true');
    item.scrollIntoView({block:'nearest'});
    input.setAttribute('aria-activedescendant', item.id);
  }
  function render() {
    results = filterPalette(entries, category, input.value);
    index = 0;
    input.removeAttribute('aria-activedescendant');
    list.innerHTML = results.map((item, n) => `<div class="palette-result" role="option" aria-selected="false" id="palette-item-${n}" data-option="${n}">
      ${icon(item.glyph)}<div><strong>${escapeHtml(item.name)}</strong>${item.detail ? `<small>${escapeHtml(item.detail)}</small>` : ''}</div>
      ${item.production ? `<span class="palette-production">${t('生产环境')}</span>` : ''}
      <span>${escapeHtml(kinds[item.kind])}</span></div>`).join('') || ui`<p class="palette-empty">没有匹配的结果</p>`;
    dialog.querySelector('#palette-count').textContent = t('共 {0} 项', results.length);
    highlight(0);
  }
  async function open(item) {
    if (!item || !currentTerminalActions(panel)) return;
    closeTerminalActions();
    try { await item.invoke(); }
    catch (error) { if (ready && panel.generation === authenticationGeneration) toast(error.message, true); }
  }
  dialog.querySelector('.palette-filters').addEventListener('click', event => {
    const button = event.target.closest('[data-category]');
    if (!button) return;
    category = button.dataset.category;
    for (const node of dialog.querySelectorAll('[data-category]')) node.setAttribute('aria-pressed', String(node === button));
    render();
    input.focus();
  });
  input.addEventListener('input', render);
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(index + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) void open(results[index]);
    }
  });
  list.addEventListener('click', event => {
    const node = event.target.closest('[data-option]');
    if (node) void open(results[Number(node.dataset.option)]);
  });
  dialog.showModal();
  render();
}

// 仅将同一条已预览的单行输入加入选中 SSH 会话。禁止终端控制序列和可能改变预览顺序的不可见字符。
function broadcastCommand(value) {
  if (!value.trim() || value.length > 20000) throw new Error('请输入 1 至 20000 个字符的命令。');
  if (/[\r\n\u2028\u2029]/u.test(value)) throw new Error('批量发送仅支持单行命令，请先移除换行。');
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) throw new Error('命令包含控制字符或不可见字符，请检查后重试。');
  return value;
}

function broadcastTargets() {
  return [...sessions.values()].filter(session => session.status === 'connected' && !session.stopping &&
    session.generation === authenticationGeneration).map(session => ({
      id:session.id, session, host:session.host, production:isProductionHost(session.host),
      name:terminalActionName(session), endpoint:terminalActionEndpoint(session)
    }));
}

function currentBroadcastTarget(target) {
  const session = sessions.get(target.id);
  return session === target.session && session.id === target.id && session.status === 'connected' &&
    !session.stopping && session.generation === authenticationGeneration && session.host === target.host &&
    terminalActionEndpoint(session) === target.endpoint && isProductionHost(session.host) === target.production;
}

function broadcastRow(target, i, selectable) {
  const tag = selectable ? 'label' : 'div';
  return `<${tag} class="broadcast-target">
    ${selectable ? `<input type="checkbox" data-target="${i}">` : icon('terminal')}
    <div><strong>${escapeHtml(target.name)}</strong><small>${escapeHtml(target.endpoint)}</small></div>
    ${target.production ? `<span class="palette-production">${t('生产环境')}</span>` : ''}
    ${selectable ? '' : `<span data-delivery="${i}"></span>`}</${tag}>`;
}

async function deliverBroadcast(panel, selected, command, update) {
  const line = broadcastCommand(command) + '\r';
  for (const [i, target] of selected.entries()) {
    if (!currentTerminalActions(panel)) return;
    if (authenticationState.validationPending || !currentBroadcastTarget(target)) {
      update(i, 'skipped');
      continue;
    }
    try {
      // 与普通终端输入一样，后端只确认是否入队。超时无法确定交付状态，绝不自动重放。
      const queued = await request('input', { sessionId: target.id, data: line });
      if (!currentTerminalActions(panel)) return;
      update(i, queued === true ? 'queued' : 'unknown');
    } catch {
      if (!currentTerminalActions(panel)) return;
      update(i, 'unknown');
    }
  }
}

function openBroadcast() {
  if (!ready || !authenticationState.isAuthenticated || document.querySelector('dialog[open]')) return;
  if (authenticationState.validationPending) return toast('正在重新验证登录，请稍后再试。', true);
  const targets = broadcastTargets();
  if (!targets.length) return toast('请先连接要接收命令的 SSH 终端。', true);
  const panel = terminalActionsDialog('broadcast-dialog', '批量发送命令');
  const {dialog} = panel;
  const find = selector => dialog.querySelector(selector);
  dialog.innerHTML = ui`<div class="dialog-heading"><h2 id="broadcast-title">批量发送命令</h2>
    <button class="icon-button" data-dismiss-actions aria-label="关闭">${icon('close')}</button></div>
    <section id="broadcast-draft">
      <div class="broadcast-heading"><strong>目标终端</strong><span id="broadcast-count"></span></div>
      <div class="broadcast-list">${targets.map((target, i) => broadcastRow(target, i, true)).join('')}</div>
      <div class="field"><label for="broadcast-command">单行命令</label>
        <textarea id="broadcast-command" autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off" rows="3" placeholder="输入要发送的命令"></textarea></div>
      <p class="broadcast-tip">仅发送至勾选的终端。每条命令末尾会追加回车。</p>
      <p id="broadcast-error" role="alert"></p>
      <div class="dialog-footer"><button class="secondary-button" data-dismiss-actions>取消</button>
        <button class="primary-button" id="broadcast-preview" disabled>核对命令和目标${icon('arrow')}</button></div>
    </section><section id="broadcast-review" hidden></section>`;
  const draft = find('#broadcast-draft');
  const review = find('#broadcast-review');
  const input = find('#broadcast-command');
  const error = find('#broadcast-error');
  const preview = find('#broadcast-preview');
  const selection = () => [...draft.querySelectorAll('[data-target]:checked')].map(node => targets[Number(node.dataset.target)]);
  function refresh() {
    const count = selection().length;
    find('#broadcast-count').textContent = t('已选 {0} / {1}', count, targets.length);
    let valid = false;
    try { valid = !!broadcastCommand(input.value); error.textContent = ''; }
    catch (problem) { error.textContent = input.value ? t(problem.message) : ''; }
    preview.disabled = !count || !valid;
  }
  draft.addEventListener('input', refresh);
  preview.addEventListener('click', () => {
    if (!currentTerminalActions(panel) || draft.hidden) return;
    const selected = selection();
    if (!selected.length) return;
    let command;
    try { command = broadcastCommand(input.value); }
    catch (problem) { error.textContent = t(problem.message); return; }
    if (!selected.every(currentBroadcastTarget)) {
      error.textContent = t('目标会话已变化，请关闭后重新选择。');
      return;
    }
    const production = selected.some(target => target.production);
    draft.hidden = true;
    review.hidden = false;
    find('#broadcast-title').textContent = t('确认批量发送');
    review.innerHTML = ui`<pre dir="ltr" class="broadcast-command">${escapeHtml(command)}</pre>
      <div class="broadcast-heading"><strong>${t('发送至 {0} 个终端', selected.length)}</strong></div>
      <div class="broadcast-list" id="broadcast-results">${selected.map((target,i) => broadcastRow(target, i, false)).join('')}</div>
      <p id="broadcast-note" class="broadcast-note">发送后会立即按回车。请确认每个终端都在等待 shell 命令，且没有未提交的输入。</p>
      ${production ? ui`<label class="broadcast-consent"><input id="broadcast-production-confirm" type="checkbox">我已核对生产环境的命令和目标</label>` : ''}
      <div class="dialog-footer"><button class="secondary-button" id="broadcast-back">返回修改</button>
        <button class="primary-button" id="broadcast-send" ${production ? 'disabled' : ''}>确认发送</button></div>`;
    const send = find('#broadcast-send');
    const consent = find('#broadcast-production-confirm');
    const back = find('#broadcast-back');
    back.focus();
    consent?.addEventListener('change', () => { send.disabled = !consent.checked; });
    back.addEventListener('click', () => {
      review.hidden = true;
      review.replaceChildren();
      draft.hidden = false;
      find('#broadcast-title').textContent = t('批量发送命令');
      input.focus();
    });
    send.addEventListener('click', async event => {
      // 确认按钮可能在预览按钮的原位置附近，不能让一次双击跨过预览。
      if (event.detail > 1 || !currentTerminalActions(panel) || !send.isConnected || (production && !consent.checked)) return;
      input.value = '';
      find('#broadcast-title').textContent = t('正在发送命令…');
      find('.broadcast-command').remove();
      find('.broadcast-consent')?.remove();
      review.querySelector('.dialog-footer').remove();
      const note = find('#broadcast-note');
      note.textContent = t('关闭窗口将停止后续发送。已提交的命令无法撤回。');
      const labels = { queued:t('已加入输入队列'), skipped:t('已跳过，连接状态已变化'), unknown:t('未确认，请检查终端') };
      await deliverBroadcast(panel, selected, command, (i, status) => {
        const result = find(`[data-delivery="${i}"]`);
        result.textContent = labels[status];
        result.dataset.state = status;
      });
      if (!currentTerminalActions(panel)) return;
      find('#broadcast-title').textContent = t('发送结果');
      note.textContent = t('请在各终端查看执行结果。输入队列只确认已提交的命令。');
      review.insertAdjacentHTML('beforeend', ui`<div class="dialog-footer"><button class="primary-button" data-dismiss-actions>完成</button></div>`);
      review.querySelector('[data-dismiss-actions]').focus();
    });
  });
  refresh();
  dialog.showModal();
}
