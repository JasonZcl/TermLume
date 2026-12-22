'use strict';

// 筛选仅在当前页面生效。标签按账号、工作区存放在本机，不作为主机字段同步。
let hostFilters = {};
let hostFilterExpanded = false;
let releaseHostWindow = null;

function disposeHostResults() {
  releaseHostWindow?.();
  releaseHostWindow = null;
}

function resetHostFilters() {
  disposeHostResults();
  hostFilters = {};
  hostFilterExpanded = false;
}

function parseHostTags(value) {
  const tags = new Map();
  for (const text of value.split(/[,，]/)) {
    const tag = text.trim();
    if (tag.length > 24 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) throw new Error('每个标签最多 24 个字符，不能包含控制字符。');
    if (!tag) continue;
    if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  if (tags.size > 12) throw new Error('每台主机最多可设置 12 个标签。');
  return [...tags.values()];
}

function hostTagField(tags) {
  // 不使用 name，避免 FormData 将该字段带入 saveHost 请求。
  return ui`<div class="field full"><label for="host-tags">主机标签<span>仅本机</span></label>
    <input id="host-tags" value="${escapeHtml(tags.join(', '))}" placeholder="例如：数据库，华南，测试" maxlength="360" aria-describedby="host-tags-help" autocomplete="off">
    <span class="field-hint" id="host-tags-help">用逗号分隔，最多 12 个标签，每个不超过 24 个字符。</span></div>`;
}

function editLocalTags(host) {
  openEditor(editorHeader(t('编辑主机标签'), escapeHtml(host.name), 'HOST TAGS') +
    hostTagField(hostTagsFor(host.id)) + editorFooter(t('保存标签')), async form => {
    await saveHostTags(host.id, parseHostTags(form.querySelector('#host-tags').value));
    if (!activeSession && $('#host-results')) renderHostPage();
    toast('标签已保存在本机');
  });
  $('#host-tags').focus();
}

function identifyNewHost(existing, hosts, draft) {
  const added = hosts.filter(item => !existing.has(item.id) && item.name === draft.name.trim() &&
    item.address === draft.address.trim().replace(/^\[|\]$/g, '') &&
    item.username === draft.username.trim() && item.port === draft.port);
  return added.length === 1 ? added[0].id : null;
}

async function saveHostEditor(form, host) {
  const tags = parseHostTags(form.querySelector('#host-tags').value);
  const values = Object.fromEntries(new FormData(form));
  const draft = { ...host, ...values, port: Number(values.port) };
  const existing = host.id ? null : new Set(workspace.hosts.map(item => item.id));
  const changed = host.id ? JSON.stringify(tags) !== JSON.stringify(hostTagsFor(host.id)) : tags.length > 0;
  const updated = await request('saveHost', draft);
  refreshWorkspace(updated);
  if (changed) {
    // 主机已保存时，单独的本地标签写入失败不应诱导用户重建主机。
    const id = host.id || identifyNewHost(existing, updated.hosts, draft);
    try {
      if (!id) throw new Error();
      await saveHostTags(id, tags);
      if (!activeSession && $('#host-results')) renderHostPage();
    } catch {
      toast('主机已保存，但本机标签保存失败。请打开该主机的标签编辑器重试。', true);
      return;
    }
  }
  toast(host.id ? '主机配置已更新' : '主机已添加，点击「连接」开始工作');
}

function onlineHostIds() {
  return new Set([...sessions.values()].filter(s => s.status === 'connected').map(s => s.host.id));
}

function hostAuthMode(host, route) {
  return route?.authentication && route.authentication !== 'default' ? route.authentication : host.authType;
}

function hostAuthLabel(mode) {
  return mode === 'key' ? t('私钥认证') : mode === 'password' ? t('密码认证') : authenticationName(mode);
}

function visibleHosts(online = onlineHostIds()) {
  const f = hostFilters;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hosts = workspace.hosts.filter(host => {
    if (currentGroup && host.group !== currentGroup || f.group && host.group !== f.group) return false;
    if ((currentView === 'favorites' || f.favorite) && !host.favorite || currentView === 'recent' && !host.lastConnectedAt) return false;
    if (f.production && !isProductionHost(host) || f.status && (f.status === 'online') !== online.has(host.id)) return false;
    const route = workspaceSyncState.routes?.[host.id];
    if (f.route && (route?.type || 'direct') !== f.route || f.auth && hostAuthMode(host, route) !== f.auth) return false;
    if (!f.tag && !terms.length) return true;
    const tags = hostTagsFor(host.id);
    if (f.tag && !tags.some(tag => tag.toLowerCase() === f.tag)) return false;
    if (!terms.length) return true;
    const haystack = [host.name, routeEndpoint(host), host.group, groupLabel(host.group), host.note, ...tags].join('\n').toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
  const collator = new Intl.Collator(uiLocale(), { numeric: true, sensitivity: 'base' });
  const recent = currentView === 'recent' || sortRecent;
  return hosts.sort((a, b) => (recent ? Date.parse(b.lastConnectedAt || '1970-01-01') - Date.parse(a.lastConnectedAt || '1970-01-01') : 0) ||
    collator.compare(a.name, b.name));
}

function hostFilterFields() {
  const tags = new Map();
  for (const host of workspace.hosts) {
    for (const tag of hostTagsFor(host.id)) {
      if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    }
  }
  const collator = new Intl.Collator(uiLocale(), { numeric: true });
  function select(key, title, options) {
    if (!options.some(([id]) => id === hostFilters[key])) delete hostFilters[key];
    if (!options.length) return '';
    const selected = hostFilters[key];
    const items = options.map(([id, label]) => `<option value="${escapeHtml(id)}" ${selected === id ? 'selected' : ''}>${escapeHtml(label)}</option>`);
    return `<select data-host-filter="${key}" aria-label="${escapeHtml(t(title))}"><option value="">${escapeHtml(t(title))}</option>${items.join('')}</select>`;
  }
  function check(key, title) {
    return `<label><input type="checkbox" data-host-filter="${key}" ${hostFilters[key] ? 'checked' : ''}>${escapeHtml(t(title))}</label>`;
  }
  return (currentGroup ? '' : select('group', '全部分组', workspaceGroups().map(group => [group, groupLabel(group)]))) +
    select('tag', '全部标签', [...tags].sort((a, b) => collator.compare(a[1], b[1]))) +
    select('status', '连接状态', [['online', t('已连接')], ['offline', t('未连接')]]) +
    select('auth', '全部认证方式', ['password', 'key', 'agent', 'interactive', 'keyInteractive', 'agentInteractive'].map(mode => [mode, hostAuthLabel(mode)])) +
    select('route', '全部连接方式', ['direct', 'jump', 'socks5', 'http'].map(type => [type, routeTypeName({ type })])) +
    (currentView !== 'favorites' ? check('favorite', '仅收藏') : '') + check('production', '仅生产环境') +
    ui`<button type="button" class="subtle-button" data-host-clear>清除筛选</button>`;
}

function renderHostPage() {
  const previousTop = $('#host-results') ? $('#page-scroll').scrollTop : 0;
  $('#page').innerHTML = ui`<div class="library-content">
    <div class="library-heading">
      <h1 title="${escapeHtml(viewLabel())}">${escapeHtml(viewLabel())}</h1>
      <span class="count-badge" id="filtered-count" aria-live="polite"></span>
      <div class="toolbar-spacer"></div>
      <button class="toolbar-button" data-action="openTerminal" aria-label="终端">${icon('terminal')}<span>终端</span></button>
      <button class="toolbar-button" data-action="newGroup" aria-label="新建分组">${icon('folder')}<span>新建分组</span></button>
      <button class="primary-button" data-action="newHost">${icon('plus')}新建主机</button>
    </div>
    <div class="library-toolbar">
      <form class="quick-connect" id="quick-connect-form">
        ${icon('search')}
        <input id="quick-address" aria-label="快速连接地址" placeholder="搜索主机、标签或输入 ssh user@hostname…" value="${escapeHtml(query)}" autocomplete="off" spellcheck="false">
        <button type="button" class="icon-button" id="clear-host-query" aria-label="清除搜索" ${query ? '' : 'hidden'}>${icon('close')}</button>
        <button type="submit" class="quick-connect-button" title="快速连接" aria-label="快速连接"><span>快速连接</span>${icon('arrow')}</button>
      </form>
      <button class="toolbar-button" id="host-filter-toggle" title="筛选主机" aria-label="筛选主机" aria-expanded="${hostFilterExpanded}" aria-controls="host-filters">
        <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M3 7h4m4 0h10M3 17h10m4 0h4"/><circle cx="9" cy="7" r="2.5"/><circle cx="15" cy="17" r="2.5"/></svg>
        <span>筛选</span><b id="host-filter-count"></b>
      </button>
      ${currentView === 'recent' ? '' : ui`<button class="icon-button ${sortRecent ? 'sort-active' : ''}" data-action="sort" title="${sortRecent ? t('当前按最近连接排序，点击按名称排序') : t('当前按名称排序，点击按最近连接排序')}" aria-label="切换主机排序" aria-pressed="${sortRecent}">${icon('sort')}</button>`}
      <div class="view-switch"><button class="${listView ? '' : 'active'}" data-action="grid" title="卡片视图" aria-label="卡片视图" aria-pressed="${!listView}">${icon('grid')}</button><button class="${listView ? 'active' : ''}" data-action="list" title="列表视图" aria-label="列表视图" aria-pressed="${listView}">${icon('list')}</button></div>
    </div>
    <div id="host-filters" ${hostFilterExpanded ? '' : 'hidden'}>${hostFilterExpanded || Object.keys(hostFilters).length ? hostFilterFields() : ''}</div>
    <div id="host-results"></div></div>`;
  const input = $('#quick-address');
  input.addEventListener('input', () => {
    query = input.value;
    $('#clear-host-query').hidden = !query;
    renderHosts();
  });
  $('#clear-host-query').onclick = () => {
    query = input.value = '';
    $('#clear-host-query').hidden = true;
    renderHosts();
    input.focus();
  };
  $('#quick-connect-form').addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const address = input.value.trim();
      const exact = host => host.name === address || host.address === address || routeEndpoint(host) === address;
      const matches = visibleHosts().filter(exact);
      if (matches.length === 1) await connectHost(matches[0].id);
      else if (matches.length || workspace.hosts.some(exact)) toast('请在筛选结果中选择要连接的主机。');
      else openHostEditor(parseQuickAddress(address));
    } catch (error) { toast(error.message, true); }
  });
  $('#host-filter-toggle').onclick = event => {
    hostFilterExpanded = !hostFilterExpanded;
    event.currentTarget.setAttribute('aria-expanded', String(hostFilterExpanded));
    const filters = $('#host-filters');
    if (hostFilterExpanded && !filters.children.length) filters.innerHTML = hostFilterFields();
    filters.hidden = !hostFilterExpanded;
    renderHosts();
  };
  $('#host-filters').onchange = event => {
    const field = event.target;
    const value = field.type === 'checkbox' ? field.checked : field.value;
    if (value) hostFilters[field.dataset.hostFilter] = value;
    else delete hostFilters[field.dataset.hostFilter];
    renderHosts();
  };
  $('.library-content').onclick = event => {
    const clear = event.target.closest('[data-host-clear]');
    const tag = event.target.closest('[data-tag-filter]');
    const edit = event.target.closest('[data-edit-tags]');
    if (edit) {
      const host = workspace.hosts.find(item => item.id === edit.dataset.editTags);
      if (host) editLocalTags(host);
    } else if (tag) {
      hostFilters.tag = tag.dataset.tagFilter;
      hostFilterExpanded = true;
      $('#page-scroll').scrollTop = 0;
      renderHostPage();
      $('#host-filters [data-host-filter="tag"]')?.focus();
    } else if (clear) {
      hostFilters = {};
      if (clear.closest('#host-results')) query = '';
      renderHostPage();
      $('#quick-address').focus();
    }
  };
  renderHostResults(previousTop);
  refreshShortcutHints();
}

function renderHostCard(host, online, index, count) {
  const id = escapeHtml(host.id);
  const route = workspaceSyncState.routes?.[host.id];
  const auth = hostAuthLabel(hostAuthMode(host, route));
  const endpoint = routeEndpoint(host);
  const favorite = t(host.favorite ? '取消收藏' : '收藏主机');
  const routeLabel = t('连接方式') + ' · ' + routeName(route);
  const tags = hostTagsFor(host.id);
  const details = [host.name, endpoint, groupLabel(host.group) + ' · ' + auth, routeLabel, tags.join(' · '), host.note].filter(Boolean).join('\n');
  const tagButtons = tags.slice(0, 2).map(tag => `<button class="host-tag" data-action="filterByTag" data-tag-filter="${escapeHtml(tag.toLowerCase())}"
    title="${escapeHtml(t('筛选标签「{0}」', tag))}">${escapeHtml(tag)}</button>`).join('');
  return ui`<article role="listitem" aria-posinset="${index + 1}" aria-setsize="${count}" class="host-card ${selectedHostId === host.id ? 'selected' : ''}"
    data-action="selectHost" data-id="${id}" tabindex="0" aria-label="${escapeHtml(t('选择主机 {0}', host.name))}" title="${escapeHtml(details)}">
    <div class="host-avatar ${['blue', 'purple', 'amber'].includes(host.color) ? host.color : 'mint'}">
      ${icon('terminal')}${online ? ui`<span class="host-online-dot" title="已连接" aria-label="已连接"></span>` : ''}
    </div>
    <div class="host-identity">
      <div class="host-name">${productionBadge(host)}${escapeHtml(host.name)}</div>
      <div class="host-address">${escapeHtml(endpoint)}</div>
    </div>
    <button class="icon-button host-favorite ${host.favorite ? 'favorite-on' : ''}" data-action="favorite" data-id="${id}"
      title="${favorite}" aria-label="${favorite}" aria-pressed="${host.favorite}">${icon('star')}</button>
    <div class="host-facts">
      <span class="host-group-label" title="${escapeHtml(groupLabel(host.group))}">${icon('folder')}<span>${escapeHtml(groupLabel(host.group))}</span></span>
      ${tagButtons}${tags.length > 2 ? `<span class="more-tags" title="${escapeHtml(tags.join(', '))}">+${tags.length - 2}</span>` : ''}
      <button class="icon-button host-tags-edit" data-action="editLocalTags" data-edit-tags="${id}" title="编辑主机标签" aria-label="编辑主机标签">
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h8l10 10-8 8L3 11Z"/><circle cx="8" cy="8" r="1"/></svg>
      </button>
    </div>
    <div class="host-card-actions">
      <button class="icon-button" data-action="editHost" data-id="${id}" title="编辑主机" aria-label="编辑主机">${icon('edit')}</button>
      <button class="icon-button host-delete" data-action="deleteHost" data-id="${id}" title="删除主机" aria-label="删除主机">${icon('trash')}</button>
      <button class="icon-button host-route ${route ? 'has-route' : ''}" data-action="route" data-id="${id}" title="${escapeHtml(routeLabel)}" aria-label="${escapeHtml(routeLabel)}">${icon('link')}</button>
      <button class="icon-button" data-action="openSftp" data-id="${id}" title="SFTP 文件传输" aria-label="打开 SFTP">${icon('folder')}</button>
      <button class="connect-button" data-action="connect" data-id="${id}" title="${escapeHtml(t('连接到 {0}', host.name))}">${icon('arrow')}<span>连接</span></button>
    </div>
  </article>`;
}

// 只创建视口附近的行。已挂载的行保持原 DOM 节点，滚动不会中断键盘焦点或双击。
function hostWindowRange(count, columns, stride, offset, height) {
  const rows = Math.ceil(count / columns);
  const first = Math.max(0, Math.min(rows - 1, Math.floor(offset / stride)) - 2);
  const last = Math.min(rows, Math.max(first, Math.ceil((offset + height) / stride) + 2));
  return { rows, first, last };
}

function mountHostGrid(target, hosts, online, previousTop) {
  target.innerHTML = `<div class="host-grid ${listView ? 'list' : ''}" role="list" aria-label="${escapeHtml(viewLabel())}"></div>`;
  const grid = target.firstElementChild;
  const scroll = $('#page-scroll');
  let columns = 0;
  let stride = 0;
  let frame = null;
  const mounted = new Map();
  function paint() {
    frame = null;
    if (!grid.isConnected || !grid.clientWidth) return;
    const bounds = grid.getBoundingClientRect();
    const style = getComputedStyle(grid);
    const gap = parseFloat(style.rowGap);
    const width = parseFloat(style.getPropertyValue('--host-min'));
    const step = parseFloat(style.getPropertyValue('--host-size')) + gap;
    const next = listView ? 1 : Math.max(1, Math.floor((bounds.width + gap) / (width + gap)));
    const focused = grid.contains(document.activeElement) ? document.activeElement.closest('.host-card') : null;
    if (next !== columns) {
      grid.replaceChildren();
      mounted.clear();
      columns = next;
      grid.style.setProperty('--host-cols', columns);
    }
    if (step !== stride) {
      stride = step;
      for (const [i, row] of mounted) row.style.top = (i * stride) + 'px';
    }
    grid.style.height = (Math.ceil(hosts.length / columns) * step - gap) + 'px';
    if (previousTop != null) {
      scroll.scrollTop = previousTop;
      previousTop = null;
    }
    const offset = scroll.getBoundingClientRect().top - grid.getBoundingClientRect().top;
    const { first, last } = hostWindowRange(hosts.length, columns, step, offset, scroll.clientHeight);
    for (const [i, row] of mounted) {
      if (i >= first && i < last || row.contains(document.activeElement)) continue;
      row.remove();
      mounted.delete(i);
    }
    let changed = false;
    for (let i = first; i < last; i++) {
      if (mounted.has(i)) continue;
      const row = document.createElement('div');
      row.className = 'host-row';
      row.setAttribute('role', 'presentation');
      row.style.top = (i * step) + 'px';
      const start = i * columns;
      row.innerHTML = hosts.slice(start, start + columns)
        .map((host, j) => renderHostCard(host, online.has(host.id), start + j, hosts.length)).join('');
      const following = [...mounted.keys()].filter(key => key > i);
      grid.insertBefore(row, following.length ? mounted.get(Math.min(...following)) : null);
      mounted.set(i, row);
      changed = true;
    }
    if (changed) updateWorkspaceEditControls('hosts');
    if (focused && !focused.isConnected)
      grid.querySelector(`[aria-posinset="${focused.getAttribute('aria-posinset')}"]`)?.focus({preventScroll:true});
  }
  function schedule() {
    if (frame === null) frame = requestAnimationFrame(paint);
  }
  const observer = new ResizeObserver(schedule);
  observer.observe(scroll);
  observer.observe(target);
  scroll.addEventListener('scroll', schedule, { passive:true });
  grid.onkeydown = event => {
    if (!event.target.matches('.host-card') || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const index = Number(event.target.getAttribute('aria-posinset')) - 1;
    const next = { ArrowLeft:index - 1, ArrowRight:index + 1, ArrowUp:index - columns, ArrowDown:index + columns, Home:0, End:hosts.length - 1 }[event.key];
    if (next == null) return;
    event.preventDefault();
    if (next < 0 || next >= hosts.length) return;
    const select = () => grid.querySelector(`[aria-posinset="${next + 1}"]`);
    if (!select()) {
      const bounds = grid.getBoundingClientRect();
      scroll.scrollTop += bounds.top - scroll.getBoundingClientRect().top + stride * Math.floor(next / columns);
      if (frame !== null) cancelAnimationFrame(frame);
      paint();
    }
    select()?.focus();
  };
  releaseHostWindow = () => {
    observer.disconnect();
    scroll.removeEventListener('scroll', schedule);
    if (frame !== null) cancelAnimationFrame(frame);
  };
  paint();
}

function renderHostResults(previousTop) {
  disposeHostResults();
  const target = $('#host-results');
  if (!target) return;
  const online = onlineHostIds();
  const hosts = visibleHosts(online);
  const filters = Object.keys(hostFilters).length;
  if (selectedHostId && !hosts.some(host => host.id === selectedHostId)) selectedHostId = null;
  $('#filtered-count').textContent = hosts.length;
  $('#host-filter-count').textContent = filters || '';
  if (hosts.length) {
    mountHostGrid(target, hosts, online, previousTop ?? $('#page-scroll').scrollTop);
  } else {
    const searching = query.trim() || filters;
    const firstHost = !workspace.hosts.length && !searching && currentView === 'hosts' && !currentGroup;
    const emptyGroup = currentGroup && !searching;
    const context = workspaceSyncState.context;
    const readOnlyEmpty = (firstHost || emptyGroup) && (context?.canEditHosts ?? context?.canWrite) === false;
    const message = searching ? t('请调整搜索条件或清除筛选。') :
      readOnlyEmpty ? t('你可以切换到个人工作区，或联系有编辑权限的成员添加主机。') :
      emptyGroup ? t('分组已准备好，添加主机时会自动归入此分组。') :
      currentView === 'favorites' ? t('还没有收藏，点击主机上的星标即可添加。') :
      currentView === 'recent' ? t('连接过的主机会出现在这里。') : t('添加第一台主机，开始你的终端工作空间。');
    const heading = searching ? t('没有匹配的主机') : emptyGroup ? t('分组中还没有主机') : firstHost ? t('连接，从这里开始') : t('这里还没有主机');
    const start = firstHost && firstRunHosts();
    target.innerHTML = start || `<div class="library-empty"><div class="empty-terminal-mark">${icon(emptyGroup ? 'folder' : firstHost ? 'terminal' : 'search')}</div><h2>${heading}</h2><p>${message}</p>
      ${searching ? ui`<button class="secondary-button" data-host-clear>清除搜索和筛选</button>` :
        readOnlyEmpty ? ui`<button class="secondary-button" data-view="collaboration">切换工作区</button>` : firstHost || emptyGroup ?
        ui`<button class="secondary-button" data-action="newHost">${icon('plus')}${emptyGroup ? t('添加主机到此分组') : t('添加第一台主机')}</button><span class="empty-shortcut"></span>` : ''}</div>`;
    refreshShortcutHints();
  }
  updateWorkspaceEditControls('hosts');
}
