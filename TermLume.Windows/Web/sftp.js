'use strict';

// 列表和任务状态保存在页面渲染之外，切换导航或语言时不重置连接与传输。
const sftpState = {
  sessionId: null, hostId: null, connecting: false, jobs: new Map(), refreshTimer: null, paneRatio: .5,
  target: null, resumePath: null, attempt: 0, retry: null, disconnecting: null, retryJobs: new Map(),
  checkpointLoad: null, checkpointError: '', pausing: new Set(), conflict: 'ask', conflictDialog: null,
  local: { listing: null, selected: new Set(), query: '', hidden: false, busy: false, error: '', revision: 0, initialized: false },
  remote: { listing: null, selected: new Set(), query: '', hidden: false, busy: false, error: '', revision: 0 }
};

function sftpVisible() { return !activeSession && currentView === 'sftp'; }
function sftpRenderIfVisible() { if (sftpVisible()) renderSftp(); }
function sftpSize(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return `${bytes.toFixed(unit && bytes < 10 ? 1 : 0)} ${units[unit]}`;
}
// 后端用新对象替换整个目录快照。索引随旧快照回收，不跨主机或账号保存路径。
const sftpListings = new WeakMap();
function sftpListingIndex(listing) {
  let index = sftpListings.get(listing);
  if (!index) {
    index = { byPath: new Map(listing.entries.map(entry => [entry.path, entry])) };
    sftpListings.set(listing, index);
  }
  return index;
}

function sftpSelected(side) {
  const pane = sftpState[side];
  if (!pane.listing || !pane.selected.size) return [];
  if (pane.selected.size === 1) {
    const entry = sftpListingIndex(pane.listing).byPath.get(pane.selected.values().next().value);
    return entry ? [entry] : [];
  }
  // 批量传输仍沿用目录快照顺序，不能只处理屏幕上挂载的行。
  return pane.listing.entries.filter(entry => pane.selected.has(entry.path));
}

function sftpResetPosition(pane) {
  pane.offset = 0;
  pane.cursor = null;
  pane.anchor = null;
}
function sftpInProgress(job) { return ['queued', 'running', 'verifying'].includes(job?.status); }
function sftpActiveJobs() { return [...sftpState.jobs.values()].filter(sftpInProgress); }
function sftpHasLocalDirectory() { return !!sftpState.local.listing && !sftpState.local.listing.computer; }

function cancelSftpReconnect() {
  clearTimeout(sftpState.retry?.timer);
  sftpState.retry = null;
  $('#sftp-retry')?.classList.add('hidden');
}

function resetSftpConnection() {
  clearTimeout(sftpState.rateTimer);
  sftpState.conflictDialog?.finish(null);
  sftpState.conflict = 'ask';
  sftpState.checkpointLoad = null;
  sftpState.checkpointError = '';
  sftpState.pausing.clear();
  closeSftpEditor();
  resetSftpPlaces();
  for (const side of ['local', 'remote']) {
    sftpResetPosition(sftpState[side]);
    Object.assign(sftpState[side], { failedPath:null, sort:'name', descending:false, hidden:false });
  }
  cancelSftpReconnect();
  sftpState.target = null;
  sftpState.disconnecting = null;
  sftpState.resumePath = null;
  sftpState.attempt = 0;
  sftpState.retryJobs.clear();
  sftpDrag = null;
}

function renderSftpRetry() {
  const notice = $('#sftp-retry');
  const retry = sftpState.retry;
  if (!notice || !retry) return;
  notice.classList.remove('hidden');
  notice.querySelector('span').textContent = reconnectBusy() ? t('正在等待重连…')
    : t('将在 {0} 秒后重新连接 SFTP（第 {1}/5 次）', retry.seconds, sftpState.attempt + 1);
}

function scheduleSftpReconnect() {
  if (!connectionSettings.autoReconnect || sftpState.retry || sftpState.attempt >= reconnectDelays.length) return;
  const generation = authenticationGeneration;
  const retry = sftpState.retry = { seconds: reconnectDelays[sftpState.attempt] };
  const tick = () => {
    if (sftpState.retry !== retry) return;
    const host = workspace.hosts.find(item => item.id === sftpState.hostId);
    if (generation !== authenticationGeneration || !ready || !connectionSettings.autoReconnect ||
        sftpState.sessionId || !sameConnectionTarget(sftpState.target, host)) {
      cancelSftpReconnect();
      return;
    }
    if (!reconnectBusy() && --retry.seconds === 0) {
      sftpConnect(true).catch(error => { if (!sftpState.retry && generation === authenticationGeneration) toast(error.message, true); });
      return;
    }
    renderSftpRetry();
    retry.timer = setTimeout(tick, 1000);
  };
  retry.timer = setTimeout(tick, 1000);
}

async function sftpConnect(automatic = false) {
  if (sftpState.connecting || sftpState.sessionId || !ready) return;
  requireConnectionValidation();
  const generation = authenticationGeneration;
  const host = workspace.hosts.find(item => item.id === sftpState.hostId);
  if (!host) throw new Error('该主机已被删除。');
  const sameTarget = sameConnectionTarget(sftpState.target, host);
  if (automatic && (!sameTarget || !sftpState.retry)) return;
  cancelSftpReconnect();
  if (!sameTarget) sftpState.resumePath = null;
  sftpState.target = connectionSnapshot(host);
  sftpState.attempt = automatic ? sftpState.attempt + 1 : 0;
  sftpState.connecting = true;
  sftpState.remote.error = '';
  sftpRenderIfVisible();
  try {
    const result = await request('sftpConnect', { hostId: host.id, expectedTarget: sftpState.target, route: sftpState.target.localRoute });
    if (generation !== authenticationGeneration || !ready) return;
    const pane = sftpState.remote;
    pane.revision++; pane.busy = false;
    sftpState.sessionId = result.sessionId;
    sftpState.connectedAt = performance.now();
    sftpResetPosition(pane);
    pane.listing = result.listing; pane.error = ''; pane.selected.clear();
    const resume = sftpState.resumePath;
    sftpState.resumePath = null;
    if (resume && resume !== pane.listing.path) await sftpLoad('remote', resume);
  } catch (error) {
    if (generation !== authenticationGeneration || !ready) return;
    sftpState.remote.error = error.message;
    if (error.retryable === true) scheduleSftpReconnect();
    throw error;
  } finally {
    if (generation === authenticationGeneration) {
      sftpState.connecting = false;
      updateFooter(); sftpRenderIfVisible();
    }
  }
}

function renderSftp() {
  updateFooter();
  if (!sftpState.hostId && workspace.hosts.length) sftpState.hostId = selectedHostId || workspace.hosts[0].id;
  const host = workspace.hosts.find(item => item.id === sftpState.hostId);
  const connected = !!sftpState.sessionId;
  // 连接期间始终显示建立该会话时的目标。远端改名、删除或修改地址不应替换当前目标。
  const choices = connected || sftpState.connecting ? [sftpState.target] : workspace.hosts;
  const via = item => {
    const route = Object.hasOwn(item, 'localRoute') ? item.localRoute : workspaceSyncState.routes?.[item.id];
    return route ? ' · ' + escapeHtml(routeName(route)) : '';
  };
  $('#page').innerHTML = ui`<div class="sftp-heading"><div><span class="eyebrow">FILES, SIDE BY SIDE</span><h1>SFTP 文件传输</h1><p>双击打开目录或远端文本文件。跨栏拖动可上传或下载。</p></div><span class="sftp-security">${icon('shield')}SSH 加密 · 指纹校验</span></div>
    <div class="sftp-connection"><span class="sftp-connection-icon">${icon('server')}</span><div class="sftp-host-field"><label for="sftp-host">远端主机 ${typeof productionBadge === 'function' ? productionBadge(connected ? sftpState.target : host) : ''}</label><select id="sftp-host" ${connected || sftpState.connecting ? 'disabled' : ''}><option value="">选择已保存的主机</option>${choices.map(item => `<option value="${escapeHtml(item.id)}" ${item.id === sftpState.hostId ? 'selected' : ''}>${escapeHtml(item.name)} · ${escapeHtml(item.username)}@${escapeHtml(item.address.includes(':') ? '[' + item.address + ']' : item.address)}:${item.port}${via(item)}</option>`).join('')}</select></div><span class="sftp-connection-state ${connected ? 'online' : ''}"><span class="status-dot"></span>${sftpState.connecting ? t('正在连接…') : connected ? t('SFTP 已连接') : t('尚未连接')}</span><button class="${connected ? 'secondary-button' : 'primary-button'}" data-action="sftpConnection" ${sftpState.connecting || (!connected && !host) ? 'disabled' : ''}>${icon(connected ? 'close' : 'bolt')}${connected ? t('断开连接') : t('连接主机')}</button></div>
    <div id="sftp-retry" class="hidden"><span role="status"></span><button class="subtle-button" data-action="sftpStopRetry">取消重连</button></div>
    <div class="sftp-panes" style="--sftp-left:${sftpState.paneRatio}fr;--sftp-right:${1 - sftpState.paneRatio}fr"><section class="sftp-pane" id="sftp-local" aria-label="本地文件"></section><div class="sftp-pane-divider" role="separator" aria-label="调整文件面板宽度" aria-orientation="vertical" aria-valuemin="30" aria-valuemax="70" aria-valuenow="${Math.round(sftpState.paneRatio * 100)}" tabindex="0" title="左右拖动调整宽度；双击复原">${icon('transfer')}</div><section class="sftp-pane" id="sftp-remote" aria-label="远端文件"></section></div>
    <div class="sftp-safety-note">
      <span>${icon('lock')}文件夹包含隐藏项，遇到链接会停止。外部拖入仅支持普通文件。</span>
      <label>同名时<select id="sftp-conflict-mode">
        <option value="ask">询问</option>
        <option value="skip" ${sftpState.conflict === 'skip' ? 'selected' : ''}>跳过</option>
        <option value="rename" ${sftpState.conflict === 'rename' ? 'selected' : ''}>自动重命名</option>
      </select></label>
    </div><section class="sftp-transfers" id="sftp-transfers" aria-label="传输队列"></section>`;
  renderSftpRetry();
  renderSftpPane('local'); renderSftpPane('remote'); renderSftpQueue();
  if (ready && !sftpState.local.initialized) sftpLoad('local');
  if (ready && workspaceSyncState.context?.id && !sftpState.checkpointLoad) void loadSftpCheckpoints();
}

function renderSftpPane(side) {
  const element = $(`#sftp-${side}`);
  if (!element) return;
  const pane = sftpState[side], local = side === 'local';
  const selected = sftpSelected(side), fileCount = selected.filter(sftpTransferable).length;
  const connected = !!sftpState.sessionId, busy = pane.busy || (!local && sftpState.connecting && !pane.listing);
  element.innerHTML = ui`<header class="sftp-pane-header"><div class="sftp-pane-label">${icon(local ? 'computer' : 'server')}<strong>${local ? t('本地文件') : t('远端文件')}</strong>${!local && connected && typeof productionBadge === "function" ? productionBadge(sftpState.target) : ''}<small>${local ? 'THIS DEVICE' : 'REMOTE'}</small></div><div>${local ? uiHtml('<button class="icon-button" data-action="sftpComputer" aria-label="此电脑：全部磁盘" title="此电脑：全部磁盘"><svg class="icon"><use href="#i-computer"/></svg></button><button class="subtle-button" data-action="sftpPickLocal">选择文件夹</button>') : ui`<button class="icon-button" data-action="sftpMkdir" aria-label="远端新建文件夹" title="新建文件夹" ${!connected || busy ? 'disabled' : ''}>${icon('plus')}</button>`}<button class="icon-button" data-action="sftpRefresh" data-side="${side}" aria-label="${local ? t('刷新本地文件') : t('刷新远端文件')}" ${!pane.listing || busy ? 'disabled' : ''}>${icon('refresh')}</button></div></header>
    <form class="sftp-path" data-sftp-path="${side}"><button class="icon-button" type="button" data-action="sftpUp" data-side="${side}" aria-label="${local ? t('本地上级目录') : t('远端上级目录')}" ${!pane.listing?.parent || busy ? 'disabled' : ''}>${icon('up')}</button><input aria-label="${local ? t('本地路径') : t('远端路径')}" value="${escapeHtml(pane.listing?.computer ? t('此电脑') : pane.listing?.path || '')}" placeholder="${local ? t('输入磁盘路径或选择文件夹') : connected ? t('输入远端路径，按 Enter') : t('连接后显示远端目录')}" ${!pane.listing || busy ? 'disabled' : ''}>${sftpPlacesToolbar(side)}<button class="icon-button" aria-label="${local ? t('转到本地路径') : t('转到远端路径')}" ${!pane.listing || busy ? 'disabled' : ''}>${icon('arrow')}</button></form>
    <div class="sftp-filter">${icon('search')}<input data-sftp-search="${side}" aria-label="${local ? t('筛选本地文件') : t('筛选远端文件')}" placeholder="筛选名称…" value="${escapeHtml(pane.query)}"><button class="subtle-button ${pane.hidden ? 'selected' : ''}" data-action="sftpHidden" data-side="${side}" aria-pressed="${pane.hidden}" title="显示点开头的隐藏文件">隐藏文件${pane.hidden ? ' ✓' : ''}</button></div>
    ${pane.error ? ui`<div class="sftp-error" role="alert"><span>${escapeHtml(t(pane.error))}</span>${pane.listing ? ui`<button class="subtle-button" data-action="sftpRetryPath" data-side="${side}">重试</button>` : ''}</div>` : ''}
    <div class="sftp-file-columns">${sftpColumns(side)}</div><div class="sftp-files" data-side="${side}" aria-label="${local ? t('本地文件') : t('远端文件')}" aria-busy="${busy}"></div>
    <footer class="sftp-pane-footer"><span>${busy ? t('读取中…') : msg`${pane.listing?.entries.length || 0} 项 · 已选 ${selected.length} 项`}</span><div>${!local ? ui`<button class="icon-button" data-action="sftpEditFile" title="查看或编辑文本" aria-label="查看或编辑文本" disabled>${icon('file')}</button><button class="icon-button" data-action="sftpPermissions" title="文件权限" aria-label="文件权限" disabled>${icon('lock')}</button><button class="icon-button" data-action="sftpRename" title="重命名" aria-label="远端重命名" ${selected.length !== 1 || busy ? 'disabled' : ''}>${icon('edit')}</button><button class="icon-button" data-action="sftpDelete" title="删除文件或空目录" aria-label="删除远端项目" ${selected.length !== 1 || busy ? 'disabled' : ''}>${icon('trash')}</button>` : ''}<button class="sftp-transfer-button" data-action="sftpTransfer" data-side="${side}" ${!connected || !sftpHasLocalDirectory() || !fileCount || busy ? 'disabled' : ''}>${icon(local ? 'upload' : 'download')}${local ? t('上传') : t('下载')}${fileCount ? ` (${fileCount})` : ''}</button></div></footer>`;
  renderSftpRows(side);
  if (pane.listing && !busy) updateSftpSelection(side, true);
  else updateSftpMutationControls();
}

function sftpRemoteLocked() {
  return !sftpState.sessionId || sftpState.remote.busy || sftpActiveJobs().some(job => job.sessionId === sftpState.sessionId);
}

function sftpTransferable(entry) { return !entry.link && !entry.drive; }

function sftpColumns(side) {
  const pane = sftpState[side];
  return [['name','名称'],['size','大小'],['modified','修改时间']].map(([field,label]) => {
    const current = (pane.sort || 'name') === field;
    const arrow = current ? pane.descending ? '↓' : '↑' : '';
    return `<button type="button" data-action="sftpSort" data-side="${side}" data-field="${field}" aria-pressed="${current}" ${pane.busy ? 'disabled' : ''}>${t(label)}<span aria-hidden="true">${arrow}</span></button>`;
  }).join('');
}

// 排序和本地化日期格式只在目录、排序条件或语言改变时计算。筛选和滚动复用排序结果。
function sftpView(pane) {
  const locale = uiLocale(), query = pane.query.toLocaleLowerCase();
  const cache = sftpListingIndex(pane.listing);
  if (cache.locale !== locale || cache.sort !== pane.sort || cache.descending !== pane.descending) {
    const collator = new Intl.Collator(locale, { numeric:true, sensitivity:'base' });
    const order = pane.descending ? -1 : 1;
    const ordered = pane.listing.entries.map(entry => entry.drive ? {
      ...entry, name: isMacOS ? entry.path === '/' ? t('系统磁盘 (/)') : entry.name : t('磁盘 ({0})', entry.path.replace(/[\\/]/g, ''))
    } : entry);
    const times = pane.sort === 'modified' ? new Map(ordered.map(entry => [entry, Date.parse(entry.modified)])) : null;
    ordered.sort((a,b) => {
      if (!!a.directory !== !!b.directory) return a.directory ? -1 : 1;
      const delta = pane.sort === 'size' ? (a.size || 0) - (b.size || 0) : times ? times.get(a) - times.get(b) : 0;
      return order * (delta || collator.compare(a.name, b.name));
    });
    Object.assign(cache, { locale, sort: pane.sort, descending: pane.descending, ordered, view:null,
      dates:new Intl.DateTimeFormat(locale) });
  }
  if (cache.view?.query !== query || cache.view.hidden !== pane.hidden) {
    const entries = cache.ordered.filter(entry => (pane.hidden || !entry.name.startsWith('.')) &&
      (!query || entry.name.toLocaleLowerCase().includes(query)));
    const positions = new Map();
    entries.forEach((entry, i) => positions.set(entry.path, i));
    cache.view = { query, hidden:pane.hidden, entries, positions, dates:cache.dates };
  }
  return cache.view;
}

function sftpVisibleEntries(pane) { return pane.listing ? sftpView(pane).entries : []; }

function updateSftpSelection(side, redraw = false) {
  const pane = sftpState[side], element = $(`#sftp-${side}`);
  const rows = element.querySelectorAll('[data-sftp-entry]');
  if (!redraw) rows.forEach(item => {
    const selected = pane.selected.has(item.dataset.sftpEntry);
    item.classList.toggle('selected', selected);
    item.setAttribute('aria-selected', selected);
    item.querySelector('input').checked = selected;
  });
  const footer = element.querySelector('.sftp-pane-footer');
  footer.querySelector('span').textContent = msg`${sftpVisibleEntries(pane).length} 项 · 已选 ${pane.selected.size} 项`;
  const count = sftpSelected(side).filter(sftpTransferable).length;
  const transfer = footer.querySelector('[data-action="sftpTransfer"]');
  transfer.disabled = !sftpState.sessionId || !sftpHasLocalDirectory() || !count || pane.busy;
  transfer.innerHTML = `${icon(side === 'local' ? 'upload' : 'download')}${side === 'local' ? t('上传') : t('下载')}${count ? ` (${count})` : ''}`;
  updateSftpMutationControls();
}

function sftpSelectEntry(pane, path, range, toggle) {
  pane.cursor = path;
  if (range && pane.anchor) {
    const { entries, positions } = sftpView(pane);
    const start = positions.get(pane.anchor), end = positions.get(path);
    if (start !== undefined && end !== undefined) {
      if (!toggle) pane.selected.clear();
      for (let i = Math.min(start,end); i <= Math.max(start,end); i++) pane.selected.add(entries[i].path);
      return;
    }
  }
  if (!toggle) pane.selected.clear();
  if (toggle && pane.selected.has(path)) pane.selected.delete(path);
  else pane.selected.add(path);
  pane.anchor = path;
}

function updateSftpMutationControls() {
  const pane = sftpState.remote;
  const locked = sftpRemoteLocked();
  const [entry] = pane.selected.size === 1 ? sftpSelected('remote') : [];
  const edit = $('[data-action="sftpEditFile"]');
  const permissions = $('[data-action="sftpPermissions"]');
  if (edit) edit.disabled = locked || !entry || entry.directory || entry.link;
  if (permissions) permissions.disabled = locked || !entry || entry.link;
  document.querySelectorAll('[data-action="sftpMkdir"], [data-action="sftpRename"], [data-action="sftpDelete"]').forEach(button => {
    button.disabled = locked || (button.dataset.action !== 'sftpMkdir' && !entry);
    button.title = locked ? t('连接并等待当前传输结束后可操作') : ({ sftpMkdir: t('新建文件夹'), sftpRename: t('重命名'), sftpDelete: t('删除文件或空目录') })[button.dataset.action];
  });
}

function sftpFileRow(side, view, index) {
  const entry = view.entries[index], selected = sftpState[side].selected.has(entry.path);
  const hint = entry.link ? t('（符号链接，不跟随）') : entry.directory ? t('（双击进入）') :
    side === 'remote' ? t('（双击查看或编辑文本）') : '';
  const modified = entry.drive ? NaN : Date.parse(entry.modified);
  return `<div class="sftp-file-row ${selected ? 'selected' : ''} ${entry.link ? 'link' : ''}" style="--sftp-index:${index}"
    id="sftp-${side}-row-${index}" data-sftp-entry="${escapeHtml(entry.path)}" data-index="${index}" data-side="${side}"
    role="option" aria-label="${escapeHtml(entry.name + (entry.link ? hint : entry.directory ? t(' 文件夹') : ''))}"
    aria-posinset="${index + 1}" aria-setsize="${view.entries.length}" aria-selected="${selected}"
    draggable="${sftpTransferable(entry)}" title="${escapeHtml(entry.name + hint)}">
    <span class="sftp-file-name"><input type="checkbox" tabindex="-1" aria-label="${escapeHtml(t('选择 {0}', entry.name))}" ${selected ? 'checked' : ''}>
    ${icon(entry.drive ? 'computer' : entry.link ? 'link' : entry.directory ? 'folder' : 'file')}<span dir="auto">${escapeHtml(entry.name)}</span>
    ${entry.link ? uiHtml('<small>链接</small>') : ''}</span><span class="sftp-file-size">${entry.directory || entry.link ? '—' : sftpSize(entry.size)}</span>
    <time>${Number.isFinite(modified) ? escapeHtml(view.dates.format(modified)) : '—'}</time></div>`;
}

// 窗口上下各缓冲四行。占位层保持整份列表高度，滚动条与实际目录项一一对应。
function sftpRowRange(count, top, height, rowHeight) {
  const first = Math.max(0, Math.min(count - 1, Math.floor(top / rowHeight)));
  const end = Math.min(count, Math.ceil((top + height) / rowHeight));
  return { first, end, start:Math.max(0, first - 4), stop:Math.min(count, end + 4) };
}

function sftpPaintWindow(target, restore = false) {
  const side = target.dataset.side, pane = sftpState[side], layer = target.firstElementChild;
  if (!layer?.classList.contains('sftp-row-window') || !pane.listing || !target.clientHeight) return;
  const view = sftpView(pane), entries = view.entries;
  if (restore) {
    // 以行偏移保存位置，窗口跨过紧凑模式高度或 DPI 改变后仍回到原项目。
    target.dataset.rowHeight = parseFloat(getComputedStyle(target).getPropertyValue('--sftp-row-height'));
    target.scrollTop = (pane.offset || 0) * Number(target.dataset.rowHeight);
  }
  const rowHeight = Number(target.dataset.rowHeight);
  const { first, end, start, stop } = sftpRowRange(entries.length, target.scrollTop, target.clientHeight, rowHeight);
  pane.offset = target.scrollTop / rowHeight;
  // 保留重叠区的原节点，普通滚动只增删边缘行，不打断双击或拖放。
  while (layer.firstElementChild && +layer.firstElementChild.dataset.index < start) layer.firstElementChild.remove();
  while (layer.lastElementChild && +layer.lastElementChild.dataset.index >= stop) layer.lastElementChild.remove();
  const before = layer.firstElementChild ? +layer.firstElementChild.dataset.index : stop;
  const after = layer.lastElementChild ? +layer.lastElementChild.dataset.index + 1 : stop;
  const rows = (from, to) => {
    let html = '';
    for (let i = from; i < to; i++) html += sftpFileRow(side, view, i);
    return html;
  };
  if (start < before) layer.insertAdjacentHTML('afterbegin', rows(start, before));
  if (after < stop) layer.insertAdjacentHTML('beforeend', rows(after, stop));
  let current = view.positions.get(pane.cursor);
  if (current === undefined || current < first || current >= end) {
    current = first;
    pane.cursor = entries[first].path;
  }
  const id = `sftp-${side}-row-${current}`;
  if (target.getAttribute('aria-activedescendant') !== id || !layer.querySelector('.sftp-cursor')) {
    layer.querySelector('.sftp-cursor')?.classList.remove('sftp-cursor');
    layer.children[current - start].classList.add('sftp-cursor');
    target.setAttribute('aria-activedescendant', id);
  }
}

function sftpEmptyView(side) {
  const pane = sftpState[side], local = side === 'local';
  const remoteConnecting = !local && sftpState.connecting;
  if (pane.busy || remoteConnecting) {
    const label = remoteConnecting ? t('正在连接…') : !pane.listing ? t('正在加载本地磁盘…') : t('正在读取目录…');
    return `<div class="sftp-empty sftp-loading" role="status"><div>${icon('refresh')}</div><h3>${label}</h3></div>`;
  }
  if (pane.listing) {
    const hidden = pane.listing.entries.length && !pane.hidden && pane.listing.entries.every(item => item.name.startsWith('.'));
    const action = pane.query ? ui`<button class="subtle-button" data-action="sftpClearQuery" data-side="${side}">清除筛选</button>` :
      hidden ? ui`<button class="subtle-button" data-action="sftpHidden" data-side="${side}">显示隐藏文件</button>` : '';
    return `<div class="sftp-empty" role="status"><div>${icon(pane.query ? 'search' : 'folder')}</div>
      <h3>${pane.query ? t('没有匹配的文件') : hidden ? t('仅包含隐藏项目') : t('此目录中没有可显示的项目')}</h3>${action}</div>`;
  }
  if (local) return ui`<div class="sftp-empty"><div>${icon('folder')}</div><h3>本地磁盘暂不可用</h3>
    <p>可以重新加载，或选择其他本地文件夹。</p><button class="secondary-button" data-action="sftpDefaultLocal">重新加载</button></div>`;
  const hasHost = workspace.hosts.some(host => host.id === sftpState.hostId);
  if (!workspace.hosts.length) return ui`<div class="sftp-empty"><div>${icon('server')}</div>
    <h3>还没有可连接的主机</h3><button class="secondary-button" data-action="newHost">新建主机</button></div>`;
  if (pane.error && hasHost) return ui`<div class="sftp-empty"><div>${icon('server')}</div>
    <h3>SFTP 未连接</h3><button class="secondary-button" data-action="sftpConnection">重新连接</button></div>`;
  return ui`<div class="sftp-empty"><div>${icon('server')}</div><h3>连接你的远端主机</h3>
    <p>使用已有主机和安全认证，浏览服务器文件。</p><span>凭据仅在你选择时保存在本机</span></div>`;
}

function renderSftpRows(side) {
  const pane = sftpState[side], target = $(`#sftp-${side} .sftp-files`);
  if (!target) return;
  target.onscroll = null;
  target.removeAttribute('aria-activedescendant');
  target.removeAttribute('role');
  target.removeAttribute('aria-multiselectable');
  target.removeAttribute('tabindex');
  const view = pane.listing && !pane.busy ? sftpView(pane) : null;
  if (view) {
    // 筛选后只保留可见选择。滚动移出视口的选择仍然有效。
    for (const path of pane.selected) if (!view.positions.has(path)) pane.selected.delete(path);
    if (!view.positions.has(pane.anchor)) pane.anchor = null;
  }
  if (!view?.entries.length) {
    target.innerHTML = sftpEmptyView(side);
    return;
  }
  target.setAttribute('role', 'listbox');
  target.setAttribute('aria-multiselectable', 'true');
  target.tabIndex = 0;
  target.innerHTML = `<div class="sftp-row-window" style="--sftp-count:${view.entries.length}"></div>`;
  target.onscroll = () => { if (target.isConnected) sftpPaintWindow(target); };
  sftpPaintWindow(target, true);
}

// 断点由原生端保存。只恢复队列视图，不自动重连或重发任何文件。
async function loadSftpCheckpoints() {
  const load = sftpState.checkpointLoad = { generation: authenticationGeneration, workspaceId: workspaceSyncState.context?.id };
  const current = () => ready && load === sftpState.checkpointLoad && load.generation === authenticationGeneration &&
    load.workspaceId === workspaceSyncState.context?.id;
  sftpState.checkpointError = '';
  try {
    const checkpoints = await request('sftpCheckpoints', {});
    if (!current()) return;
    for (const job of checkpoints) {
      if (!job.resumable || !job.hostId || sftpState.jobs.has(job.id)) continue;
      sftpState.jobs.set(job.id, job);
      sftpState.retryJobs.set(job.id, { restored: true, hostId: job.hostId });
    }
  } catch (error) {
    if (current()) { sftpState.checkpointError = error.message; toast(error.message, true); }
  }
  if (current() && sftpVisible()) renderSftpQueue();
}

function sftpCanClear(job) {
  return !job.resumable && !sftpInProgress(job) && !sftpState.retryJobs.get(job.id)?.pending;
}

function sftpCanPause(job) {
  return job.pausable && ['running', 'verifying'].includes(job.status) && !job.directory && job.bytes > 0;
}

async function pauseSftpFile(id) {
  const job = sftpState.jobs.get(id);
  if (!job || !sftpCanPause(job) || sftpState.pausing.has(id)) return;
  const generation = authenticationGeneration;
  sftpState.pausing.add(id);
  if (sftpVisible()) renderSftpQueue();
  try { await request('sftpPause', { id }); }
  catch (error) {
    if (!ready || generation !== authenticationGeneration) return;
    sftpState.pausing.delete(id);
    if (sftpVisible()) renderSftpQueue();
    throw error;
  }
}

function canForgetSftpCheckpoint(job) {
  // 未落盘的断点也可能因为主机被删除而无法再连接原目标。
  return job?.resumable && job.hostId && sftpState.retryJobs.has(job.id);
}

function sftpJobActions(job, running) {
  const id = escapeHtml(job.id);
  if (running) {
    const pausing = sftpState.pausing.has(job.id);
    const pause = sftpCanPause(job) ? ui`<button class="subtle-button" data-action="sftpPause" data-id="${id}" ${pausing ? 'disabled' : ''}>${t(pausing ? '正在暂停…' : '暂停')}</button>` : '';
    return ui`<div class="sftp-job-actions">${pause}<button class="icon-button" data-action="sftpCancel" data-id="${id}" aria-label="取消传输 ${escapeHtml(job.name)}" title="取消传输">${icon('close')}</button></div>`;
  }
  const spec = sftpState.retryJobs.get(job.id);
  if (spec?.pending) return '';
  const forget = canForgetSftpCheckpoint(job) ? ui`<button class="subtle-button" data-action="sftpForgetCheckpoint" data-id="${id}" title="仅移除断点记录，保留临时文件">仅移除记录</button>` : '';
  if (!canRetrySftpJob(job)) return forget;
  const retry = spec.restored ? '' : ui`<button class="subtle-button" data-action="sftpRetryJob" data-id="${id}">重新传输</button>`;
  if (!job.resumable) return retry;
  return ui`<div class="sftp-job-actions">
    <button class="subtle-button" data-action="sftpResumeJob" data-id="${id}" title="核验源文件和临时文件后，从断点继续。核验会重新读取已传部分。">${t(job.status === 'paused' ? '继续' : '续传')}</button>
    ${retry}${forget}<button class="icon-button" data-action="sftpDiscardJob" data-id="${id}" title="放弃续传" aria-label="放弃续传">${icon('trash')}</button>
  </div>`;
}

// 用上次确认的字节数作基线，续传不把断点之前的字节计入本次速率。
function trackSftpRate(previous, job, now) {
  if (job.status !== 'running') return;
  const sample = previous?.sample;
  if (!sample || job.bytes < sample.bytes || now <= sample.at) {
    job.sample = { bytes:job.bytes, at:now };
    return;
  }
  const ms = now - sample.at;
  if (ms < 300) { job.sample = sample; return; }
  const speed = (job.bytes - sample.bytes) * 1000 / ms;
  job.sample = { bytes:job.bytes, at:now, speed:sample.speed && ms < 3000 ? sample.speed * .65 + speed * .35 : speed };
}

function sftpRateLabel(job, now) {
  const sample = job.sample;
  if (!sample || job.status !== 'running' || job.bytes >= job.total) return '';
  if (now - sample.at > 8000) return t('等待数据…');
  if (!(sample.speed > 0)) return '';
  const seconds = Math.ceil((job.total - job.bytes) / sample.speed);
  const duration = seconds < 60 ? t('约 {0} 秒', seconds) : seconds < 3600
    ? t('约 {0} 分钟', Math.ceil(seconds / 60)) : t('约 {0} 小时', Math.ceil(seconds / 3600));
  return t('{0}/秒 · 剩余{1}', sftpSize(sample.speed), duration);
}

function sftpJobStatus(job) {
  const running = sftpInProgress(job);
  const percent = job.total ? Math.min(100, Math.floor(job.bytes / job.total * 100)) : job.status === 'completed' ? 100 : 0;
  const progress = `${percent}% · ${sftpSize(job.bytes)} / ${sftpSize(job.total)}`;
  const status = { queued: job.bytes ? t('正在核验断点…') : t('排队中'), running: progress, completed: t('已完成'),
    paused: t('已暂停') + ' · ' + progress, skipped: t('同名已跳过'), verifying: t('正在校验 SHA-256…'),
    cancelled: t('已取消'), failed: job.resumable ? t('已中断') + ' · ' + progress : t('失败') };
  const files = job.directory ? t('文件夹 · {0}/{1} 个文件', job.filesDone || 0, job.filesTotal || 0) : '';
  const host = job.resumable && job.hostId && workspace.hosts.find(item => item.id === job.hostId);
  const detail = [job.direction === 'upload' ? t('上传到远端') : t('下载到本地'),
    job.resumable && job.hostId ? host?.name || t('原主机已移除') : '', files, status[job.status],
    !running && job.bytes > 0 && !job.resumable ? sftpSize(job.bytes) : '', job.renamed ? t('已自动重命名') : ''].filter(Boolean).join(' · ');
  const notice = [job.error ? t(job.error) : '',
    job.resumable && job.persistent === false && !(job.status === 'paused' && job.error) ? t('断点未保存到磁盘，仅本次会话可用。') : '',
    job.directory && ['failed','cancelled'].includes(job.status) ? t('已传输的项目会保留，请检查目标目录。') : ''].filter(Boolean).join(' ');
  const verified = job.status === 'completed' && job.verified ? (job.verifiedHash
    ? ui`<details class="sftp-verified"><summary>SHA-256 校验通过</summary><code>${escapeHtml(job.verifiedHash)}</code></details>`
    : ui`<span class="sftp-verified">SHA-256 校验通过</span>`) : '';
  return `<span>${escapeHtml(detail)}</span>${verified}${running ? `<span class="sftp-rate">${escapeHtml(sftpRateLabel(job,performance.now()))}</span><progress max="100" value="${percent}"></progress>` : notice ? `<span class="sftp-job-error">${escapeHtml(notice)}</span>` : ''}`;
}

async function sftpCancelAll() {
  const pending = sftpActiveJobs();
  const generation = authenticationGeneration;
  if (!pending.length || !await confirmAction(t('取消所有传输？'), t('将取消当前排队和传输中的 {0} 个任务。已经传完的文件会保留。', pending.length))) return;
  // 确认窗口打开后新增的任务不在用户核对过的范围内。
  let failed = false;
  for (const {id} of pending) {
    if (!ready || generation !== authenticationGeneration) return;
    if (!sftpInProgress(sftpState.jobs.get(id))) continue;
    try { await request('sftpCancel', {id}); }
    catch { failed = true; }
  }
  if (failed && ready && generation === authenticationGeneration) toast('部分任务未能取消，请查看传输队列。', true);
}

function renderSftpQueue() {
  updateSftpMutationControls();
  const element = $('#sftp-transfers');
  clearTimeout(sftpState.rateTimer);
  if (!element) return;
  const scroll = element.querySelector('.sftp-job-list')?.scrollTop || 0;
  const jobs = [...sftpState.jobs.values()];
  const rank = job => sftpInProgress(job) ? (job.status === 'queued' ? 1 : 0) : job.resumable ? 2 : 3;
  const ordered = jobs.slice().reverse().sort((a,b) => rank(a) - rank(b));
  const active = sftpActiveJobs().length;
  element.innerHTML = ui`<header><div>${icon('transfer')}<h2>传输队列</h2><span class="sftp-count">${active ? msg`${active} 个进行中` : msg`${jobs.length} 个任务`}</span></div><div>
    ${active > 1 ? ui`<button class="subtle-button" data-action="sftpCancelAll">全部取消</button>` : ''}
    <button class="subtle-button" data-action="sftpClearJobs" ${jobs.some(sftpCanClear) ? '' : 'disabled'}>清除已结束</button></div></header>
    ${sftpState.checkpointError ? ui`<p class="sftp-error" role="alert">${escapeHtml(t(sftpState.checkpointError))}<button class="subtle-button" data-action="sftpReloadCheckpoints">重试</button></p>` : ''}
    ${jobs.some(job => job.resumable) ? ui`<p class="sftp-checkpoint-note">连接原主机并打开原本地目录后，可手动继续传输。重启后可恢复已保存的断点，退出账号会清除当前工作区的断点。</p>` : ''}
    <div class="sftp-job-list">${jobs.length ? ordered.map(job => {
    const running = sftpInProgress(job);
    return `<article class="sftp-job" data-job="${escapeHtml(job.id)}"><span class="sftp-job-icon ${escapeHtml(job.status)}">${icon(job.status === 'completed' ? 'check' : job.directory ? 'folder' : job.direction === 'upload' ? 'upload' : 'download')}</span><div class="sftp-job-details"><strong title="${escapeHtml(job.name)}"><bdi>${escapeHtml(job.name)}</bdi></strong><div class="sftp-job-status">${sftpJobStatus(job)}</div></div>${sftpJobActions(job, running)}</article>`;
  }).join('') : ui`<div class="sftp-queue-empty">${icon('transfer')}选择文件或文件夹，点击上传或下载。</div>`}</div>`;
  element.querySelector('.sftp-job-list').scrollTop = scroll;
  if (active) sftpState.rateTimer = setTimeout(function refreshRates() {
    if (!element.isConnected || !sftpVisible() || !sftpActiveJobs().length) return;
    for (const row of element.querySelectorAll('[data-job]')) {
      const rate = row.querySelector('.sftp-rate'), job = sftpState.jobs.get(row.dataset.job);
      if (rate && job) rate.textContent = sftpRateLabel(job, performance.now());
    }
    sftpState.rateTimer = setTimeout(refreshRates, 2000);
  }, 2000);
}

// 目录请求带版本号及会话检查，异步返回的旧结果不能覆盖用户当前浏览位置。
async function sftpLoad(side, path) {
  const pane = sftpState[side], sessionId = sftpState.sessionId;
  if (side === 'local' && path === t('此电脑')) path = 'computer:';
  if (pane.busy || (side === 'remote' && !sessionId)) return;
  if (side === 'local') pane.initialized = true;
  const revision = ++pane.revision;
  const refocus = document.activeElement?.closest?.('.sftp-files')?.dataset.side === side;
  pane.busy = true; pane.error = ''; renderSftpPane(side);
  try {
    const operation = side === 'local' ? path === undefined || path === 'computer:' ? 'sftpDefaultLocal' : 'sftpLocalList' : 'sftpList';
    const listing = await request(operation, { sessionId, path });
    if (revision !== pane.revision || (side === 'remote' && sessionId !== sftpState.sessionId)) return;
    if (pane.listing?.path !== listing.path) sftpResetPosition(pane);
    pane.listing = listing; pane.selected.clear(); pane.anchor = null; pane.failedPath = null;
  } catch (error) {
    if (revision === pane.revision) { pane.error = error.message; pane.failedPath = path; }
  }
  finally {
    if (revision === pane.revision) {
      pane.busy = false;
      if (sftpVisible()) {
        renderSftpPane(side);
        if (side === 'local' && sftpState.remote.listing) updateSftpSelection('remote', true);
        if (refocus && document.activeElement === document.body) {
          const list = $(`#sftp-${side} .sftp-files[role="listbox"]`);
          (list || $(`#sftp-${side} .sftp-path input`))?.focus({ preventScroll:true });
        }
      }
    }
  }
}

async function openSftp(hostId) {
  showView('sftp');
  if (sftpState.connecting) return;
  if (sftpState.sessionId && hostId !== sftpState.hostId) {
    requireConnectionValidation();
    if (!await confirmAction(t('切换 SFTP 主机？'), t('当前 SFTP 连接将关闭，未完成的传输会取消。SSH 终端不会受影响。'))) return;
    requireConnectionValidation();
    await sftpDisconnect();
  }
  if (hostId !== sftpState.hostId) cancelSftpReconnect();
  sftpState.hostId = hostId; sftpRenderIfVisible();
}

async function sftpDisconnect() {
  const sessionId = sftpState.sessionId;
  if (!sessionId || sftpState.disconnecting === sessionId) return;
  sftpState.disconnecting = sessionId;
  cancelSftpReconnect();
  try { await request('sftpDisconnect', { sessionId }); }
  finally { if (sftpState.disconnecting === sessionId) sftpState.disconnecting = null; }
  if (sftpState.sessionId !== sessionId) return;
  sftpState.conflictDialog?.finish(null);
  sftpState.sessionId = null;
  closeSftpEditor(); resetSftpPlaces('remote');
  sftpState.resumePath = null;
  sftpState.remote.revision++; sftpState.remote.busy = false;
  sftpResetPosition(sftpState.remote);
  sftpState.remote.listing = null; sftpState.remote.selected.clear(); sftpState.remote.error = ''; sftpState.remote.failedPath = null;
  sftpRenderIfVisible();
}

async function sftpStartTransfer(side) {
  const sessionId = sftpState.sessionId;
  const localDirectory = sftpState.local.listing?.path, remoteDirectory = sftpState.remote.listing?.path;
  if (!sessionId || !sftpHasLocalDirectory() || !localDirectory || !remoteDirectory) return;
  const entries = sftpSelected(side).filter(sftpTransferable);
  await sftpQueueEntries(side, entries, side === 'local' ? remoteDirectory : localDirectory, sessionId);
}

function sftpProductionUpload() {
  return typeof isProductionHost === 'function' && isProductionHost(sftpState.target);
}

async function confirmSftpTransfer(upload, entries, destination, sessionId) {
  if (!sessionId || sessionId !== sftpState.sessionId || !ready) return false;
  const folders = entries.filter(item => item.directory).length;
  const production = upload && sftpProductionUpload();
  if (!folders && !production) return true;
  const host = sftpState.target;
  const generation = authenticationGeneration;
  const title = production ? t('确认上传到生产环境？') : t(upload ? '上传文件夹？' : '下载文件夹？');
  const summary = [t('主机 {0}', routeEndpoint(host)), destination ? t('目标目录 {0}', destination) : '',
    t('已选 {0} 项，包含 {1} 个文件夹。', entries.length, folders),
    entries.slice(0, 5).map(item => item.name).join('\n') + (entries.length > 5 ? '\n…' : ''),
    folders ? t('将包括隐藏文件和空目录。遇到链接时停止该任务，已传完的项目会保留。文件夹任务不能续传。') : ''].filter(Boolean).join('\n\n');
  if (!await confirmAction(title, summary)) return false;
  return ready && generation === authenticationGeneration && sessionId === sftpState.sessionId && host === sftpState.target;
}

// 目录列表仅用于提示。只有本次列出并再次确认的普通文件才有覆盖权限。
function sftpConflicts(upload, entries, destination) {
  const listing = sftpState[upload ? 'remote' : 'local'].listing;
  if (!listing) return null;
  if (destination !== listing.path) return { entries, unknown:true, overwrite:false };
  const key = name => upload ? name : name.normalize('NFC').toLowerCase();
  const items = new Map(listing.entries.map(item => [key(item.name), item]));
  const collisions = entries.filter(entry => items.has(key(entry.name)));
  if (!collisions.length) return null;
  const overwrite = collisions.every(entry => {
    const existing = items.get(key(entry.name));
    return !entry.directory && !entry.link && !existing.directory && !existing.link;
  }) && new Set(collisions.map(entry => key(entry.name))).size === collisions.length;
  return { entries:collisions, unknown:false, overwrite };
}

function chooseSftpConflict(plan, destination) {
  if (sftpState.conflictDialog || document.querySelector('dialog[open]')) return Promise.resolve(null);
  const dialog = document.createElement('dialog');
  dialog.id = 'sftp-conflict';
  dialog.setAttribute('aria-labelledby', 'sftp-conflict-title');
  const label = plan.unknown ? t('如何处理同名项目？') : t('发现 {0} 个同名项目', plan.entries.length);
  const note = plan.unknown ? t('拖入的目标目录尚未打开。请选择遇到同名项目时的处理方式。') :
    plan.overwrite ? t('可以保留两个文件、跳过同名文件，或核对后覆盖目标文件。') : t('仅普通文件可覆盖。重命名会保留原项目，文件夹不会合并。');
  dialog.innerHTML = ui`<div class="dialog-heading"><div><h2 id="sftp-conflict-title">${escapeHtml(label)}</h2>
    <p>${escapeHtml(note)}</p></div><button class="icon-button" data-sftp-conflict="cancel" aria-label="关闭">${icon('close')}</button></div>
    <div class="sftp-conflict-path">${icon('folder')}<bdi>${escapeHtml(destination)}</bdi></div>
    <ul>${plan.entries.map(entry => `<li>${icon(entry.directory ? 'folder' : 'file')}<bdi>${escapeHtml(entry.name)}</bdi></li>`).join('')}</ul>
    <div class="dialog-footer">
      <button class="subtle-button" data-sftp-conflict="cancel">取消</button>
      ${plan.overwrite ? ui`<button class="danger-button" data-sftp-conflict="overwrite">覆盖…</button>` : ''}
      <button class="secondary-button" data-sftp-conflict="skip">跳过</button>
      <button class="primary-button" data-sftp-conflict="rename">自动重命名</button>
    </div>`;
  return new Promise(resolve => {
    const finish = choice => {
      if (sftpState.conflictDialog?.dialog !== dialog) return;
      sftpState.conflictDialog = null;
      dialog.close();
      dialog.remove();
      resolve(choice);
    };
    sftpState.conflictDialog = { dialog, finish };
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    dialog.addEventListener('close', () => finish(null));
    dialog.addEventListener('click', event => {
      const action = event.target.closest('[data-sftp-conflict]')?.dataset.sftpConflict;
      if (action) finish(action === 'cancel' ? null : action);
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('[data-sftp-conflict="rename"]').focus();
  });
}

function confirmSftpOverwrite(upload, names, destination) {
  const host = routeEndpoint(sftpState.target);
  // 避免换行或方向控制字符伪装成另一个目标文件。
  const literal = name => JSON.stringify(name).replace(/[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ch => '\\u' + ch.charCodeAt(0).toString(16));
  return confirmAction(t(upload ? '确认覆盖远端文件？' : '确认覆盖本地文件？'), [
    t('主机 {0}', host), destination ? t('目标目录 {0}', literal(destination)) : '',
    names.map(literal).join('\n'), t('将替换以上 {0} 个同名普通文件。原内容无法撤销，请先备份。', names.length)
  ].filter(Boolean).join('\n\n'));
}

async function sftpConflictPolicy(upload, entries, destination, sessionId) {
  const mode = sftpState.conflict;
  if (mode === 'skip' || mode === 'rename') return () => ({ conflict:mode });
  const plan = sftpConflicts(upload, entries, destination);
  if (!plan) return () => ({});
  const host = sftpState.target, generation = authenticationGeneration;
  const current = () => ready && generation === authenticationGeneration && host === sftpState.target && sessionId === sftpState.sessionId;
  const choice = await chooseSftpConflict(plan, destination);
  if (!current()) return null;
  if (choice === 'skip' || choice === 'rename') return () => ({ conflict:choice });
  if (choice !== 'overwrite' || !plan.overwrite ||
      !await confirmSftpOverwrite(upload, plan.entries.map(entry => entry.name), destination) || !current()) return null;
  const approved = new Set(plan.entries);
  return entry => approved.has(entry) ? { conflict:'overwrite', confirmOverwrite:true } : {};
}

async function sftpQueueEntries(side, entries, destination, sessionId) {
  if (!entries.length || !ready || sessionId !== sftpState.sessionId) return;
  const generation = authenticationGeneration;
  const upload = side === 'local';
  if (sftpActiveJobs().length + entries.length > 100) throw new Error('传输队列最多 100 个活动任务，请等待部分任务结束。');
  const needConfirmation = entries.some(item => item.directory) || (upload && sftpProductionUpload());
  if (needConfirmation && !await confirmSftpTransfer(upload, entries, destination, sessionId)) return;
  const policy = await sftpConflictPolicy(upload, entries, destination, sessionId);
  if (!policy) return;
  for (const entry of entries) {
    if (generation !== authenticationGeneration || sessionId !== sftpState.sessionId || !ready) throw new Error('SFTP 会话已切换，请重新拖动文件。');
    requireConnectionValidation();
    await queueSftpFile({ direction: upload ? 'upload' : 'download', path: upload ? destination : entry.path, localPath: upload ? entry.path : destination,
      ...policy(entry), ...(entry.directory ? {directory:true} : {}) });
  }
}

// 仅保留双栏中的普通文件重试信息。文件夹传输可能已经创建了部分目录，重试前应由用户核对。
async function queueSftpFile(payload, checkpointId = null, confirmOverwrite = false) {
  const target = sftpState.target, sessionId = sftpState.sessionId;
  const generation = authenticationGeneration;
  const approval = confirmOverwrite ? { confirmOverwrite:true } : {};
  const job = checkpointId ? await request('sftpResume', { id: checkpointId, sessionId, ...approval })
    : await request('sftpTransfer', { ...payload, sessionId, ...approval });
  if (generation !== authenticationGeneration || !ready) return;
  if (checkpointId && checkpointId !== job.id) sftpState.jobs.delete(checkpointId);
  if (!sftpState.jobs.has(job.id)) sftpState.jobs.set(job.id, job);
  if (!payload?.directory && !['completed','skipped'].includes(sftpState.jobs.get(job.id).status)) {
    if (!payload) sftpState.retryJobs.set(job.id, { restored:true, hostId:target.id });
    else {
      // 不能缓存或重放覆盖授权，每次重新传输或续传都需再次确认。
      const { confirmOverwrite: ignored, ...retry } = payload;
      sftpState.retryJobs.set(job.id, { target, payload:retry });
    }
  }
  if (sftpVisible()) renderSftpQueue();
}

function canRetrySftpJob(job) {
  const spec = sftpState.retryJobs.get(job.id);
  return !!spec && !spec.pending && ['failed', 'cancelled','paused'].includes(job.status) && !!sftpState.sessionId &&
    (spec.restored ? job.resumable && spec.hostId === sftpState.target?.id : sameConnectionTarget(spec.target, sftpState.target));
}

async function forgetSftpCheckpoint(id) {
  const job = sftpState.jobs.get(id), spec = sftpState.retryJobs.get(id);
  if (!canForgetSftpCheckpoint(job) || spec.pending) return;
  const generation = authenticationGeneration;
  const current = () => ready && generation === authenticationGeneration && sftpState.retryJobs.get(id) === spec;
  spec.pending = true;
  try {
    if (!await confirmAction(t('仅移除断点记录？'),
      t('移除「{0}」后无法续传，临时文件会保留。若需清理临时文件，请连接原主机后选择放弃续传。', job.name)) || !current()) return;
    await request('sftpForgetCheckpoint', { id });
    if (!current()) return;
    sftpState.jobs.delete(id);
    sftpState.retryJobs.delete(id);
  } finally {
    spec.pending = false;
    if (sftpVisible()) renderSftpQueue();
  }
}

async function retrySftpFile(id, action = 'restart') {
  const job = sftpState.jobs.get(id);
  if (!job || !canRetrySftpJob(job) || (!job.resumable && action !== 'restart')) return;
  requireConnectionValidation();
  const spec = sftpState.retryJobs.get(id);
  if (spec.restored && action === 'restart') return;
  const sessionId = sftpState.sessionId;
  const generation = authenticationGeneration;
  const current = () => ready && sftpState.sessionId === sessionId && sftpState.retryJobs.get(id) === spec &&
    generation === authenticationGeneration && (spec.restored ? spec.hostId === sftpState.target?.id : sameConnectionTarget(spec.target, sftpState.target));
  const upload = (spec.payload?.direction || job.direction) === 'upload';
  const overwrite = job.conflict === 'overwrite' || spec.payload?.conflict === 'overwrite';
  spec.pending = true;
  try {
    if (action !== 'discard' && upload && sftpProductionUpload() &&
        (!await confirmSftpTransfer(true, [job], spec.payload?.path, sessionId) || !current())) return;
    if (action !== 'discard' && overwrite &&
        (!await confirmSftpOverwrite(upload, [job.targetPath || job.name], spec.payload && (upload ? spec.payload.path : spec.payload.localPath)) || !current())) return;
    if (job.resumable && action !== 'resume') {
      if (!await confirmAction(t(action === 'discard' ? '放弃续传？' : '从头重新传输？'),
        t('将删除已核验的临时文件并移除断点。')) || !current()) return;
      requireConnectionValidation();
      const { removed } = await request('sftpDiscard', { sessionId, id });
      if (sftpState.retryJobs.get(id) !== spec) return;
      job.resumable = false;
      job.status = 'cancelled';
      job.error = '';
      if (!removed) toast('临时文件已更改，未删除该文件。', true);
      if (action === 'discard' || !current()) {
        if (spec.restored) sftpState.retryJobs.delete(id);
        return;
      }
    }
    requireConnectionValidation();
    await queueSftpFile(spec.payload, action === 'resume' ? id : null, overwrite);
    if (sftpState.retryJobs.get(id) === spec) sftpState.retryJobs.delete(id);
  } finally {
    spec.pending = false;
    if (sftpVisible()) renderSftpQueue();
  }
}

function sftpNameEditor(action) {
  const entry = sftpSelected('remote')[0], sessionId = sftpState.sessionId, directory = sftpState.remote.listing?.path;
  if (!sessionId || !directory || (action === 'rename' && !entry)) return;
  openEditor(editorHeader(action === 'mkdir' ? t('新建远端文件夹') : t('重命名远端项目'), t('不会覆盖已存在的同名项目。'), 'REMOTE FILES') + ui`<div class="field"><label for="sftp-name">名称</label><input id="sftp-name" name="name" maxlength="240" value="${escapeHtml(action === 'rename' ? entry.name : '')}" required autofocus></div>${editorFooter(action === 'mkdir' ? t('创建文件夹') : t('保存名称'))}`, async form => {
    const name = String(new FormData(form).get('name') || '');
    await request('sftpMutate', { sessionId, action, path: action === 'mkdir' ? directory : entry.path, name });
    sftpLoad('remote', directory); toast(action === 'mkdir' ? '文件夹已创建' : '已重命名');
  });
}

document.addEventListener('click', async event => {
  const row = event.target.closest('[data-sftp-entry]');
  if (row && ready) {
    const pane = sftpState[row.dataset.side];
    if (pane.busy) return;
    sftpSelectEntry(pane, row.dataset.sftpEntry, event.shiftKey, event.ctrlKey || event.metaKey || event.target.matches('input'));
    const list = row.closest('.sftp-files');
    list.focus({preventScroll:true});
    sftpPaintWindow(list);
    updateSftpSelection(row.dataset.side);
    return;
  }
  const button = event.target.closest('[data-action^="sftp"]');
  if (!button || button.disabled || !ready) return;
  const { action, side, id } = button.dataset;
  try {
    if (action === 'sftpConnection') {
      if (sftpState.sessionId) {
        if (await confirmAction(t('断开 SFTP 连接？'), t('未完成的传输会取消。SSH 终端保持连接。'))) await sftpDisconnect();
      } else {
        await sftpConnect();
      }
    } else if (action === 'sftpStopRetry') {
      cancelSftpReconnect();
    } else if (action === 'sftpRetryJob') {
      await retrySftpFile(id);
    } else if (action === 'sftpPause') {
      await pauseSftpFile(id);
    } else if (action === 'sftpReloadCheckpoints') {
      await loadSftpCheckpoints();
    } else if (action === 'sftpForgetCheckpoint') {
      await forgetSftpCheckpoint(id);
    } else if (action === 'sftpResumeJob' || action === 'sftpDiscardJob') {
      await retrySftpFile(id, action === 'sftpResumeJob' ? 'resume' : 'discard');
    } else if (action === 'sftpPickLocal') {
      const listing = await request('sftpPickLocal');
      if (listing) {
        const pane = sftpState.local;
        sftpResetPosition(pane);
        pane.initialized = true; pane.revision++; pane.busy = false; pane.listing = listing;
        pane.selected.clear(); pane.error = ''; pane.failedPath = null;
        sftpRenderIfVisible();
      }
    } else if (action === 'sftpDefaultLocal' || action === 'sftpComputer') await sftpLoad('local');
    else if (action === 'sftpRefresh') await sftpLoad(side, sftpState[side].listing.path);
    else if (action === 'sftpUp') await sftpLoad(side, sftpState[side].listing.parent);
    else if (action === 'sftpRetryPath') await sftpLoad(side, sftpState[side].failedPath);
    else if (action === 'sftpHidden') {
      const pane = sftpState[side];
      pane.hidden = !pane.hidden;
      sftpResetPosition(pane);
      renderSftpPane(side);
      $(`#sftp-${side} [data-action="sftpHidden"]`)?.focus({preventScroll:true});
    } else if (action === 'sftpClearQuery') {
      const search = $(`[data-sftp-search="${side}"]`);
      search.value = '';
      sftpFilter(side, '');
      search.focus({preventScroll:true});
    }
    else if (action === 'sftpTransfer') await sftpStartTransfer(side);
    else if (action === 'sftpCancelAll') await sftpCancelAll();
    else if (action === 'sftpEditFile' || action === 'sftpPermissions') {
      const selected = sftpSelected('remote');
      if (selected.length !== 1 || selected[0].link || sftpRemoteLocked()) return;
      if (action === 'sftpPermissions') await openSftpPermissions(selected[0]);
      else if (!selected[0].directory) await openSftpEditor(selected[0]);
    } else if (action === 'sftpSort') {
      const pane = sftpState[side], field = button.dataset.field;
      pane.descending = field === (pane.sort || 'name') ? !pane.descending : field !== 'name';
      pane.sort = field;
      sftpResetPosition(pane);
      renderSftpPane(side);
      $(`#sftp-${side} [data-field="${field}"]`)?.focus({preventScroll:true});
    }
    else if (action === 'sftpCancel') await request('sftpCancel', { id });
    else if (action === 'sftpClearJobs') {
      for (const [jobId, job] of sftpState.jobs) if (sftpCanClear(job)) {
        sftpState.jobs.delete(jobId); sftpState.retryJobs.delete(jobId);
      }
      renderSftpQueue();
    }
    else if (action === 'sftpMkdir' || action === 'sftpRename') sftpNameEditor(action === 'sftpMkdir' ? 'mkdir' : 'rename');
    else if (action === 'sftpDelete') {
      const entry = sftpSelected('remote')[0], sessionId = sftpState.sessionId, path = sftpState.remote.listing.path;
      if (entry && await confirmAction(t('删除远端项目？'), msg`将永久删除「${entry.name}」。不经过回收站；目录必须为空，不会递归删除。`)) {
        await request('sftpMutate', { sessionId, action: 'delete', path: entry.path }); await sftpLoad('remote', path); toast('远端项目已删除');
      }
    }
  } catch (error) { toast(error.message, true); }
});

function openSftpEntry(row) {
  const side = row.dataset.side;
  const pane = sftpState[side];
  const entry = pane.listing && sftpListingIndex(pane.listing).byPath.get(row.dataset.sftpEntry);
  if (!ready || !entry || entry.link || pane.busy) return;
  if (entry.directory) sftpLoad(side, entry.path);
  else if (side === 'remote' && !sftpRemoteLocked()) {
    Promise.resolve().then(() => openSftpEditor(entry)).catch(error => toast(error.message, true));
  }
}

document.addEventListener('dblclick', event => {
  const row = event.target.closest('[data-sftp-entry]');
  if (row && !event.target.matches('input')) openSftpEntry(row);
});
function sftpMoveCursor(target, event) {
  const side = target.dataset.side, pane = sftpState[side];
  const view = sftpView(pane), entries = view.entries;
  const rowHeight = Number(target.dataset.rowHeight);
  const page = Math.max(1, Math.floor(target.clientHeight / rowHeight));
  const current = view.positions.get(pane.cursor) ?? 0;
  const positions = { Home:0, End:entries.length - 1, PageDown:current + page, PageUp:current - page,
    ArrowUp:current - 1, ArrowDown:current + 1 };
  if (!Object.hasOwn(positions, event.key)) return false;
  const next = Math.max(0, Math.min(entries.length - 1, positions[event.key]));
  const toggle = event.ctrlKey || event.metaKey;
  if (event.shiftKey && !pane.anchor) pane.anchor = entries[current].path;
  if (!toggle || event.shiftKey) sftpSelectEntry(pane, entries[next].path, event.shiftKey, toggle);
  else pane.cursor = entries[next].path;
  if (next * rowHeight < target.scrollTop) target.scrollTop = next * rowHeight;
  else if ((next + 1) * rowHeight > target.scrollTop + target.clientHeight)
    target.scrollTop = (next + 1) * rowHeight - target.clientHeight;
  return true;
}

document.addEventListener('keydown', event => {
  if (!ready || event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.altKey) return;
  const target = event.target.closest?.('.sftp-files[role="listbox"]');
  if (!target) return;
  const side = target.dataset.side, pane = sftpState[side];
  if (!pane.listing || pane.busy || !pane.cursor) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    const row = target.querySelector('.sftp-cursor');
    if (row && !event.repeat) openSftpEntry(row);
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyA') {
    pane.selected = new Set(sftpView(pane).positions.keys());
  } else if (event.key === ' ') {
    if (!event.repeat) sftpSelectEntry(pane, pane.cursor, event.shiftKey, true);
  } else if (!sftpMoveCursor(target, event)) return;
  event.preventDefault();
  sftpPaintWindow(target);
  updateSftpSelection(side);
});
document.addEventListener('submit', event => {
  const form = event.target.closest('[data-sftp-path]');
  if (!form) return;
  event.preventDefault(); sftpLoad(form.dataset.sftpPath, form.querySelector('input').value);
});
function sftpFilter(side, query) {
  const pane = sftpState[side];
  pane.query = query;
  sftpResetPosition(pane);
  renderSftpRows(side);
  if (pane.listing && !pane.busy) updateSftpSelection(side, true);
}

document.addEventListener('input', event => {
  if (!event.target.matches('[data-sftp-search]')) return;
  sftpFilter(event.target.dataset.sftpSearch, event.target.value);
});
document.addEventListener('change', event => {
  if (event.target.id === 'sftp-conflict-mode') {
    sftpState.conflict = event.target.value;
    return;
  }
  if (event.target.id !== 'sftp-host' || sftpState.sessionId || sftpState.connecting) return;
  cancelSftpReconnect();
  sftpState.hostId = event.target.value;
  sftpState.remote.error = '';
  sftpRenderIfVisible();
});

function onSftpProgress(job) {
  const previous = sftpState.jobs.get(job.id);
  if (!sftpInProgress(job)) sftpState.pausing.delete(job.id);
  if (job.status === 'running') trackSftpRate(previous, job, performance.now());
  sftpState.jobs.set(job.id, job);
  // 大文件每秒会有多次进度推送。只更新当前任务，保留其他任务的位置和按钮焦点。
  if (['running','verifying'].includes(job.status) && previous?.status === job.status && sftpCanPause(previous) === sftpCanPause(job)) {
    if (sftpVisible()) {
      const row = $(`#sftp-transfers [data-job="${job.id}"] .sftp-job-status`);
      if (row) row.innerHTML = sftpJobStatus(job);
      else renderSftpQueue();
    }
    return;
  }
  if (job.status === 'completed' || job.status === 'skipped') sftpState.retryJobs.delete(job.id);
  for (const [id, existing] of sftpState.jobs) {
    if (sftpState.jobs.size <= 200) break;
    if (sftpCanClear(existing)) {
      sftpState.jobs.delete(id); sftpState.retryJobs.delete(id);
    }
  }
  if (sftpVisible()) renderSftpQueue();
  if (job.status !== 'completed' && !(job.directory && ['failed','cancelled'].includes(job.status))) return;
  clearTimeout(sftpState.refreshTimer);
  sftpState.refreshTimer = setTimeout(() => {
    if (sftpState.local.listing) sftpLoad('local', sftpState.local.listing.path);
    if (job.sessionId === sftpState.sessionId && sftpState.remote.listing) sftpLoad('remote', sftpState.remote.listing.path);
  }, 350);
}

function onSftpEnded(message) {
  if (message.sessionId !== sftpState.sessionId) return;
  sftpState.conflictDialog?.finish(null);
  sftpDrag = null; sftpClearDropTarget();
  sftpState.sessionId = null;
  closeSftpEditor(); resetSftpPlaces('remote');
  const pane = sftpState.remote;
  const intentional = message.sessionId === sftpState.disconnecting;
  sftpState.resumePath = intentional ? null : pane.listing?.path;
  if (performance.now() - sftpState.connectedAt >= 30000) sftpState.attempt = 0;
  sftpResetPosition(pane);
  pane.revision++; pane.busy = false; pane.listing = null; pane.selected.clear(); pane.failedPath = null;
  pane.error = intentional ? '' : message.error || 'SFTP 连接已断开，请重新连接。';
  if (!intentional && message.retryable === true) scheduleSftpReconnect();
  updateFooter(); sftpRenderIfVisible();
  if (!intentional) toast(pane.error, true);
}

// 应用内拖放只在当前进程内保留源项目，拖放数据仅携带一次性令牌用于核对。
let sftpDrag = null;
const sftpDragType = 'application/x-termlume-files';

function sftpClearDropTarget() {
  document.querySelectorAll('.sftp-drop-active, .sftp-drop-folder').forEach(element => {
    element.classList.remove('sftp-drop-active', 'sftp-drop-folder');
    delete element.dataset.dropLabel;
  });
}

function sftpDropTarget(event) {
  if (!ready || !sftpVisible() || !sftpState.sessionId || !event.dataTransfer) return null;
  const files = event.target.closest('.sftp-files');
  if (!files) return null;
  const side = files.dataset.side, pane = sftpState[side];
  const external = !sftpDrag && [...event.dataTransfer.types].includes('Files');
  if (pane.busy || !pane.listing || (external ? side !== 'remote' : !sftpDrag || side === sftpDrag.side || sftpDrag.sessionId !== sftpState.sessionId)) return null;
  const row = event.target.closest('[data-sftp-entry]');
  const entry = row && sftpListingIndex(pane.listing).byPath.get(row.dataset.sftpEntry);
  const folder = entry?.directory && !entry.link ? entry : null;
  if (pane.listing.computer && !folder) return null;
  return { side, path: folder?.path || pane.listing.path, row: folder ? row : null, external };
}

document.addEventListener('dragstart', event => {
  const row = event.target.closest('[data-sftp-entry]');
  if (!row || !sftpVisible()) return;
  const side = row.dataset.side, pane = sftpState[side];
  const entry = pane.listing && sftpListingIndex(pane.listing).byPath.get(row.dataset.sftpEntry);
  if (!event.dataTransfer || !entry || !sftpTransferable(entry) || pane.busy || !sftpState.sessionId) { event.preventDefault(); return; }
  const entries = pane.selected.has(entry.path) ? sftpSelected(side).filter(sftpTransferable) : [entry];
  sftpDrag = { side, entries, sessionId: sftpState.sessionId, token: crypto.randomUUID() };
  // 滚动后源行可能已经脱离文档，dragend 此时无法冒泡到 document。
  const token = sftpDrag.token;
  row.addEventListener('dragend', () => {
    if (sftpDrag?.token === token) { sftpDrag = null; sftpClearDropTarget(); }
  }, { once:true });
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData(sftpDragType, sftpDrag.token);
  event.dataTransfer.setData('text/plain', entries.map(item => item.name).join('\n'));
  const preview = document.createElement('div');
  preview.className = 'sftp-drag-preview'; preview.textContent = msg`${side === 'local' ? t('上传') : t('下载')} ${entries.length} 个项目`;
  document.body.append(preview); event.dataTransfer.setDragImage(preview, 20, 20);
  setTimeout(() => preview.remove(), 0);
});

document.addEventListener('dragover', event => {
  const target = sftpDropTarget(event);
  const fileDrag = sftpDrag || [...(event.dataTransfer?.types || [])].includes('Files');
  if (!fileDrag) return;
  event.preventDefault(); sftpClearDropTarget();
  event.dataTransfer.dropEffect = target ? 'copy' : 'none';
  if (!target) return;
  const pane = $(`#sftp-${target.side}`);
  pane.classList.add('sftp-drop-active');
  pane.dataset.dropLabel = `${target.side === 'remote' ? t('松开上传到') : t('松开下载到')} ${target.row ? target.row.querySelector('.sftp-file-name > span').textContent : t('当前目录')}`;
  target.row?.classList.add('sftp-drop-folder');
});

document.addEventListener('dragleave', event => {
  const pane = event.target.closest('.sftp-pane');
  if (pane && (!event.relatedTarget || !pane.contains(event.relatedTarget))) sftpClearDropTarget();
});
document.addEventListener('dragend', () => { sftpDrag = null; sftpClearDropTarget(); });
window.addEventListener('blur', () => { sftpDrag = null; sftpClearDropTarget(); });

document.addEventListener('drop', async event => {
  const drag = sftpDrag, target = sftpDropTarget(event);
  const fileDrag = drag || [...(event.dataTransfer?.types || [])].includes('Files');
  if (!fileDrag) return;
  event.preventDefault(); sftpDrag = null; sftpClearDropTarget();
  if (!target) { if (sftpVisible()) toast(sftpState.sessionId ? '请拖到另一侧的文件列表或文件夹；下载时需选择磁盘或文件夹。' : '请先连接 SFTP 主机，再拖动文件。', true); return; }
  try {
    if (target.external) {
      // 外部拖入只转交真实 File 对象；普通文件和路径边界由原生端再次校验。
      const items = [...event.dataTransfer.items];
      if (items.some(item => item.webkitGetAsEntry?.()?.isDirectory)) throw new Error('暂不支持拖入文件夹，请打开文件夹后拖入普通文件。');
      const files = [...event.dataTransfer.files];
      if (!files.length || files.length + sftpActiveJobs().length > 100) throw new Error('请拖入普通文件，队列最多 100 个活动任务。');
      const sessionId = sftpState.sessionId, generation = authenticationGeneration;
      if (!sessionId || (sftpProductionUpload() && !await confirmSftpTransfer(true, files, target.path, sessionId))) return;
      const policy = await sftpConflictPolicy(true, files, target.path, sessionId);
      if (!policy) return;
      // 普通文件和经用户逐项核对的覆盖文件分开发送，不把整批拖放都标成可覆盖。
      for (const overwrite of [false, true]) {
        const selected = files.filter(file => !!policy(file).confirmOverwrite === overwrite);
        if (!selected.length) continue;
        if (!ready || generation !== authenticationGeneration || sessionId !== sftpState.sessionId) return;
        requireConnectionValidation();
        const jobs = await request('sftpDropUpload', { sessionId, path: target.path, ...policy(selected[0]) }, selected);
        if (generation !== authenticationGeneration || !ready) return;
        for (const job of jobs) if (!sftpState.jobs.has(job.id)) sftpState.jobs.set(job.id, job);
        if (sftpVisible()) renderSftpQueue();
      }
    } else {
      if (event.dataTransfer.getData(sftpDragType) !== drag.token) throw new Error('拖放已失效，请重新拖动文件。');
      await sftpQueueEntries(drag.side, drag.entries, target.path, drag.sessionId);
    }
  } catch (error) { toast(error.message, true); }
});

function sftpSetPaneRatio(divider, ratio) {
  const panes = divider.parentElement, available = panes.clientWidth - divider.offsetWidth;
  const minimum = Math.min(.5, Math.max(.3, 340 / available));
  sftpState.paneRatio = Math.max(minimum, Math.min(1 - minimum, ratio));
  panes.style.setProperty('--sftp-left', `${sftpState.paneRatio}fr`);
  panes.style.setProperty('--sftp-right', `${1 - sftpState.paneRatio}fr`);
  divider.setAttribute('aria-valuenow', Math.round(sftpState.paneRatio * 100));
}
document.addEventListener('pointerdown', event => {
  const divider = event.target.closest('.sftp-pane-divider');
  if (!divider || event.button !== 0) return;
  event.preventDefault(); divider.focus(); divider.setPointerCapture(event.pointerId);
  divider.classList.add('resizing');
  const move = pointer => {
    const bounds = divider.parentElement.getBoundingClientRect();
    sftpSetPaneRatio(divider, (pointer.clientX - bounds.left - divider.offsetWidth / 2) / (bounds.width - divider.offsetWidth));
  };
  const finish = () => { divider.classList.remove('resizing'); divider.removeEventListener('pointermove', move); divider.removeEventListener('lostpointercapture', finish); };
  divider.addEventListener('pointermove', move); divider.addEventListener('lostpointercapture', finish);
});
document.addEventListener('keydown', event => {
  const divider = event.target.closest?.('.sftp-pane-divider');
  if (!divider || event.isComposing || event.keyCode === 229 || event.defaultPrevented ||
      !['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
  event.preventDefault(); sftpSetPaneRatio(divider, event.key === 'Home' ? .5 : sftpState.paneRatio + (event.key === 'ArrowLeft' ? -.02 : .02));
});
document.addEventListener('dblclick', event => { const divider = event.target.closest('.sftp-pane-divider'); if (divider) sftpSetPaneRatio(divider, .5); });
window.addEventListener('resize', () => {
  const divider = $('.sftp-pane-divider');
  if (!divider || !sftpVisible()) return;
  sftpSetPaneRatio(divider, sftpState.paneRatio);
  document.querySelectorAll('.sftp-files[role="listbox"]').forEach(target => sftpPaintWindow(target, true));
});
