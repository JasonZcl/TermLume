'use strict';

// 列表和任务状态保存在页面渲染之外，切换导航或语言时不重置连接与传输。
const sftpState = {
  sessionId: null, hostId: null, connecting: false, jobs: new Map(), refreshTimer: null, paneRatio: .5,
  target: null, resumePath: null, attempt: 0, retry: null, disconnecting: null, retryJobs: new Map(),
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
function sftpSelected(side) {
  const pane = sftpState[side];
  return (pane.listing?.entries || []).filter(entry => pane.selected.has(entry.path));
}
function sftpActiveJobs() { return [...sftpState.jobs.values()].filter(job => ['queued', 'running'].includes(job.status)); }
function sftpHasLocalDirectory() { return !!sftpState.local.listing && !sftpState.local.listing.computer; }

function cancelSftpReconnect() {
  clearTimeout(sftpState.retry?.timer);
  sftpState.retry = null;
  $('#sftp-retry')?.classList.add('hidden');
}

function resetSftpConnection() {
  clearTimeout(sftpState.rateTimer);
  closeSftpEditor();
  resetSftpPlaces();
  for (const side of ['local', 'remote']) {
    Object.assign(sftpState[side], {anchor:null, sort:'name', descending:false, hidden:false});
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
  sftpRenderIfVisible();
  try {
    const result = await request('sftpConnect', { hostId: host.id, expectedTarget: sftpState.target, route: sftpState.target.localRoute });
    if (generation !== authenticationGeneration || !ready) return;
    const pane = sftpState.remote;
    pane.revision++; pane.busy = false;
    sftpState.sessionId = result.sessionId;
    sftpState.connectedAt = performance.now();
    pane.listing = result.listing; pane.error = ''; pane.selected.clear(); pane.anchor = null;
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
    <div class="sftp-connection"><span class="sftp-connection-icon">${icon('server')}</span><div class="sftp-host-field"><label for="sftp-host">远端主机</label><select id="sftp-host" ${connected || sftpState.connecting ? 'disabled' : ''}><option value="">选择已保存的主机</option>${choices.map(item => `<option value="${escapeHtml(item.id)}" ${item.id === sftpState.hostId ? 'selected' : ''}>${escapeHtml(item.name)} · ${escapeHtml(item.username)}@${escapeHtml(item.address.includes(':') ? '[' + item.address + ']' : item.address)}:${item.port}${via(item)}</option>`).join('')}</select></div><span class="sftp-connection-state ${connected ? 'online' : ''}"><span class="status-dot"></span>${sftpState.connecting ? t('正在连接…') : connected ? t('SFTP 已连接') : t('尚未连接')}</span><button class="${connected ? 'secondary-button' : 'primary-button'}" data-action="sftpConnection" ${sftpState.connecting || (!connected && !host) ? 'disabled' : ''}>${icon(connected ? 'close' : 'bolt')}${connected ? t('断开连接') : t('连接主机')}</button></div>
    <div id="sftp-retry" class="hidden"><span role="status"></span><button class="subtle-button" data-action="sftpStopRetry">取消重连</button></div>
    <div class="sftp-panes" style="--sftp-left:${sftpState.paneRatio}fr;--sftp-right:${1 - sftpState.paneRatio}fr"><section class="sftp-pane" id="sftp-local" aria-label="本地文件"></section><div class="sftp-pane-divider" role="separator" aria-label="调整文件面板宽度" aria-orientation="vertical" aria-valuemin="30" aria-valuemax="70" aria-valuenow="${Math.round(sftpState.paneRatio * 100)}" tabindex="0" title="左右拖动调整宽度；双击复原">${icon('transfer')}</div><section class="sftp-pane" id="sftp-remote" aria-label="远端文件"></section></div>
    <div class="sftp-safety-note">${icon('lock')}文件夹传输包含隐藏项，遇到链接或同名目标会停止。外部拖入仅支持普通文件。</div><section class="sftp-transfers" id="sftp-transfers" aria-label="传输队列"></section>`;
  renderSftpRetry();
  renderSftpPane('local'); renderSftpPane('remote'); renderSftpQueue();
  if (ready && !sftpState.local.initialized) sftpLoad('local');
}

function renderSftpPane(side) {
  const element = $(`#sftp-${side}`);
  if (!element) return;
  const pane = sftpState[side], local = side === 'local';
  const selected = sftpSelected(side), fileCount = selected.filter(sftpTransferable).length;
  const connected = !!sftpState.sessionId, busy = pane.busy;
  element.innerHTML = ui`<header class="sftp-pane-header"><div class="sftp-pane-label">${icon(local ? 'computer' : 'server')}<strong>${local ? t('本地文件') : t('远端文件')}</strong>${!local && connected && typeof productionBadge === "function" ? productionBadge(sftpState.target) : ''}<small>${local ? 'THIS DEVICE' : 'REMOTE'}</small></div><div>${local ? uiHtml('<button class="icon-button" data-action="sftpComputer" aria-label="此电脑：全部磁盘" title="此电脑：全部磁盘"><svg class="icon"><use href="#i-computer"/></svg></button><button class="subtle-button" data-action="sftpPickLocal">选择文件夹</button>') : ui`<button class="icon-button" data-action="sftpMkdir" aria-label="远端新建文件夹" title="新建文件夹" ${!connected || busy ? 'disabled' : ''}>${icon('plus')}</button>`}<button class="icon-button" data-action="sftpRefresh" data-side="${side}" aria-label="刷新${local ? t('本地') : t('远端')}" ${!pane.listing || busy ? 'disabled' : ''}>${icon('refresh')}</button></div></header>
    <form class="sftp-path" data-sftp-path="${side}"><button class="icon-button" type="button" data-action="sftpUp" data-side="${side}" aria-label="${local ? t('本地') : t('远端')}上级目录" ${!pane.listing?.parent || busy ? 'disabled' : ''}>${icon('up')}</button><input aria-label="${local ? t('本地') : t('远端')}路径" value="${escapeHtml(pane.listing?.computer ? t('此电脑') : pane.listing?.path || '')}" placeholder="${local ? t('输入磁盘路径或选择文件夹') : connected ? t('输入远端路径，按 Enter') : t('连接后显示远端目录')}" ${!pane.listing || busy ? 'disabled' : ''}>${sftpPlacesToolbar(side)}<button class="icon-button" aria-label="转到${local ? t('本地') : t('远端')}路径" ${!pane.listing || busy ? 'disabled' : ''}>${icon('arrow')}</button></form>
    <div class="sftp-filter">${icon('search')}<input data-sftp-search="${side}" aria-label="筛选${local ? t('本地') : t('远端')}文件" placeholder="筛选名称…" value="${escapeHtml(pane.query)}"><button class="subtle-button ${pane.hidden ? 'selected' : ''}" data-action="sftpHidden" data-side="${side}" aria-pressed="${pane.hidden}" title="显示点开头的隐藏文件">隐藏文件${pane.hidden ? ' ✓' : ''}</button></div>
    ${pane.error ? `<div class="sftp-error" role="alert">${escapeHtml(t(pane.error))}</div>` : ''}
    <div class="sftp-file-columns">${sftpColumns(side)}</div><div class="sftp-files" data-side="${side}" aria-busy="${busy}"></div>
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

function sftpVisibleEntries(pane) {
  const query = pane.query.toLocaleLowerCase();
  const entries = (pane.listing?.entries || []).map(entry => entry.drive ? { ...entry, name: isMacOS ? entry.path === '/' ? t('系统磁盘 (/)') : entry.name : t('磁盘 ({0})', entry.path.replace(/[\\/]/g, '')) } : entry)
    .filter(entry => (pane.hidden || !entry.name.startsWith('.')) && entry.name.toLocaleLowerCase().includes(query));
  const compare = new Intl.Collator(uiLocale(), { numeric:true, sensitivity:'base' });
  return entries.sort((a,b) => {
    if (!!a.directory !== !!b.directory) return a.directory ? -1 : 1;
    const delta = pane.sort === 'size' ? (a.size || 0) - (b.size || 0) : pane.sort === 'modified' ? Date.parse(a.modified) - Date.parse(b.modified) : 0;
    return (pane.descending ? -1 : 1) * (delta || compare.compare(a.name, b.name));
  });
}

function updateSftpSelection(side, redraw = false) {
  const pane = sftpState[side], element = $(`#sftp-${side}`);
  const rows = element.querySelectorAll('[data-sftp-entry]');
  if (!redraw) rows.forEach(item => {
    const selected = pane.selected.has(item.dataset.sftpEntry);
    item.classList.toggle('selected', selected);
    item.querySelector('input').checked = selected;
  });
  const footer = element.querySelector('.sftp-pane-footer');
  footer.querySelector('span').textContent = msg`${rows.length} 项 · 已选 ${pane.selected.size} 项`;
  const count = sftpSelected(side).filter(sftpTransferable).length;
  const transfer = footer.querySelector('[data-action="sftpTransfer"]');
  transfer.disabled = !sftpState.sessionId || !sftpHasLocalDirectory() || !count || pane.busy;
  transfer.innerHTML = `${icon(side === 'local' ? 'upload' : 'download')}${side === 'local' ? t('上传') : t('下载')}${count ? ` (${count})` : ''}`;
  updateSftpMutationControls();
}

function sftpSelectEntry(pane, path, range, toggle) {
  if (range && pane.anchor) {
    const paths = sftpVisibleEntries(pane).map(item => item.path);
    const start = paths.indexOf(pane.anchor), end = paths.indexOf(path);
    if (start >= 0 && end >= 0) {
      if (!toggle) pane.selected.clear();
      for (let i = Math.min(start,end); i <= Math.max(start,end); i++) pane.selected.add(paths[i]);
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

function renderSftpRows(side) {
  const pane = sftpState[side], target = $(`#sftp-${side} .sftp-files`);
  if (!target) return;
  if (!pane.listing) {
    target.innerHTML = `<div class="sftp-empty"><div>${icon(side === 'local' ? 'folder' : 'server')}</div><h3>${side === 'local' ? pane.busy ? t('正在加载本地磁盘…') : t('本地磁盘暂不可用') : t('连接你的远端主机')}</h3><p>${side === 'local' ? pane.busy ? t('默认显示此电脑的全部磁盘。') : t('可以重新加载，或选择其他本地文件夹。') : t('使用已有主机和安全认证，浏览服务器文件。')}</p>${side === 'local' ? pane.busy ? '' : uiHtml('<button class="secondary-button" data-action="sftpDefaultLocal">重新加载</button>') : uiHtml('<span>凭据仅在你选择时保存在本机</span>')}</div>`;
    return;
  }
  const entries = sftpVisibleEntries(pane);
  // 筛选后只保留当前可见的选择，避免把隐藏文件误加入传输或编辑操作。
  const visible = new Set(entries.map(entry => entry.path));
  for (const path of pane.selected) if (!visible.has(path)) pane.selected.delete(path);
  if (!visible.has(pane.anchor)) pane.anchor = null;
  target.innerHTML = entries.length ? entries.map(entry => ui`<div class="sftp-file-row ${pane.selected.has(entry.path) ? 'selected' : ''} ${entry.link ? 'link' : ''}" data-sftp-entry="${escapeHtml(entry.path)}" data-side="${side}" draggable="${sftpTransferable(entry) && !pane.busy}" tabindex="0" aria-label="${escapeHtml(entry.name)}${entry.directory ? t(' 文件夹') : ''}" title="${escapeHtml(entry.name)}${entry.link ? t('（符号链接，不跟随）') : entry.directory ? t('（双击进入）') : side === 'remote' ? t('（双击查看或编辑文本）') : ''}"><span class="sftp-file-name"><input type="checkbox" tabindex="-1" aria-label="选择 ${escapeHtml(entry.name)}" ${pane.selected.has(entry.path) ? 'checked' : ''}>${icon(entry.drive ? 'computer' : entry.link ? 'link' : entry.directory ? 'folder' : 'file')}<span>${escapeHtml(entry.name)}</span>${entry.link ? uiHtml('<small>链接</small>') : ''}</span><span class="sftp-file-size">${entry.directory || entry.link ? '—' : sftpSize(entry.size)}</span><time>${entry.drive ? '—' : escapeHtml(new Date(entry.modified).toLocaleDateString(uiLocale()))}</time></div>`).join('') : `<div class="sftp-list-empty">${pane.query ? t('没有匹配的文件') : t('此目录中没有可显示的项目')}</div>`;
}

function sftpCanClear(job) {
  return !job.resumable && !['running', 'queued'].includes(job.status) && !sftpState.retryJobs.get(job.id)?.pending;
}

function sftpJobActions(job, running) {
  const id = escapeHtml(job.id);
  if (running) return ui`<button class="icon-button" data-action="sftpCancel" data-id="${id}" aria-label="取消传输 ${escapeHtml(job.name)}" title="取消传输">${icon('close')}</button>`;
  if (!canRetrySftpJob(job)) return '';
  const retry = ui`<button class="subtle-button" data-action="sftpRetryJob" data-id="${id}">重新传输</button>`;
  if (!job.resumable) return retry;
  return ui`<div class="sftp-job-actions">
    <button class="subtle-button" data-action="sftpResumeJob" data-id="${id}" title="核验源文件和临时文件后，从断点继续。核验会重新读取已传部分。">续传</button>
    ${retry}<button class="icon-button" data-action="sftpDiscardJob" data-id="${id}" title="放弃续传" aria-label="放弃续传">${icon('trash')}</button>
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
  const running = ['queued', 'running'].includes(job.status);
  const percent = job.total ? Math.min(100, Math.floor(job.bytes / job.total * 100)) : job.status === 'completed' ? 100 : 0;
  const progress = `${percent}% · ${sftpSize(job.bytes)} / ${sftpSize(job.total)}`;
  const status = { queued: job.bytes ? t('正在核验断点…') : t('排队中'), running: progress, completed: t('已完成'),
    cancelled: t('已取消'), failed: job.resumable ? t('已中断') + ' · ' + progress : t('失败') };
  const files = job.directory ? t('文件夹 · {0}/{1} 个文件', job.filesDone || 0, job.filesTotal || 0) : '';
  const detail = [job.direction === 'upload' ? t('上传到远端') : t('下载到本地'),files,status[job.status],!running && job.bytes > 0 && !job.resumable ? sftpSize(job.bytes) : ''].filter(Boolean).join(' · ');
  const notice = [job.error ? t(job.error) : '',job.directory && ['failed','cancelled'].includes(job.status) ? t('已传输的项目会保留，请检查目标目录。') : ''].filter(Boolean).join(' ');
  return `<span>${escapeHtml(detail)}</span>${running ? `<span class="sftp-rate">${escapeHtml(sftpRateLabel(job,performance.now()))}</span><progress max="100" value="${percent}"></progress>` : notice ? `<span class="sftp-job-error">${escapeHtml(notice)}</span>` : ''}`;
}

async function sftpCancelAll() {
  const pending = sftpActiveJobs();
  const generation = authenticationGeneration;
  if (!pending.length || !await confirmAction(t('取消所有传输？'), t('将取消当前排队和传输中的 {0} 个任务。已经传完的文件会保留。', pending.length))) return;
  // 确认窗口打开后新增的任务不在用户核对过的范围内。
  let failed = false;
  for (const {id} of pending) {
    if (!ready || generation !== authenticationGeneration) return;
    if (!['running','queued'].includes(sftpState.jobs.get(id)?.status)) continue;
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
  const rank = {running:0,queued:1};
  const ordered = jobs.slice().reverse().sort((a,b) => (rank[a.status] ?? 2) - (rank[b.status] ?? 2));
  const active = sftpActiveJobs().length;
  element.innerHTML = ui`<header><div>${icon('transfer')}<h2>传输队列</h2><span class="sftp-count">${active ? msg`${active} 个进行中` : msg`${jobs.length} 个任务`}</span></div><div>
    ${active > 1 ? ui`<button class="subtle-button" data-action="sftpCancelAll">全部取消</button>` : ''}
    <button class="subtle-button" data-action="sftpClearJobs" ${jobs.some(sftpCanClear) ? '' : 'disabled'}>清除已结束</button></div></header>
    ${jobs.some(job => job.resumable) ? ui`<p class="sftp-checkpoint-note">请在退出或切换工作区前连接原主机，选择续传或放弃。断点仅限本次会话，离线时远端可能保留临时文件。</p>` : ''}
    <div class="sftp-job-list">${jobs.length ? ordered.map(job => {
    const running = ['queued', 'running'].includes(job.status);
    return `<article class="sftp-job" data-job="${escapeHtml(job.id)}"><span class="sftp-job-icon ${job.status}">${icon(job.status === 'completed' ? 'check' : job.directory ? 'folder' : job.direction === 'upload' ? 'upload' : 'download')}</span><div class="sftp-job-details"><strong title="${escapeHtml(job.name)}">${escapeHtml(job.name)}</strong><div class="sftp-job-status">${sftpJobStatus(job)}</div></div>${sftpJobActions(job, running)}</article>`;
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
  pane.busy = true; pane.error = ''; renderSftpPane(side);
  try {
    const operation = side === 'local' ? path === undefined || path === 'computer:' ? 'sftpDefaultLocal' : 'sftpLocalList' : 'sftpList';
    const listing = await request(operation, { sessionId, path });
    if (revision !== pane.revision || (side === 'remote' && sessionId !== sftpState.sessionId)) return;
    pane.listing = listing; pane.selected.clear(); pane.anchor = null;
  } catch (error) { if (revision === pane.revision) pane.error = error.message; }
  finally {
    if (revision === pane.revision) {
      pane.busy = false;
      if (sftpVisible()) {
        renderSftpPane(side);
        if (side === 'local') renderSftpPane('remote');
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
  sftpState.sessionId = null;
  closeSftpEditor(); resetSftpPlaces('remote');
  sftpState.resumePath = null;
  sftpState.remote.revision++; sftpState.remote.busy = false;
  sftpState.remote.listing = null; sftpState.remote.selected.clear(); sftpState.remote.error = '';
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
  const summary = [t('主机 {0}', routeEndpoint(host)), t('目标目录 {0}', destination),
    t('已选 {0} 项，包含 {1} 个文件夹。', entries.length, folders),
    entries.slice(0, 5).map(item => item.name).join('\n') + (entries.length > 5 ? '\n…' : ''),
    folders ? t('将包括隐藏文件和空目录。遇到链接或同名目标时停止该任务，已传完的项目会保留。文件夹任务不能续传。') : ''].filter(Boolean).join('\n\n');
  if (!await confirmAction(title, summary)) return false;
  return ready && generation === authenticationGeneration && sessionId === sftpState.sessionId && host === sftpState.target;
}

async function sftpQueueEntries(side, entries, destination, sessionId) {
  if (!entries.length) return;
  const upload = side === 'local';
  if (sftpActiveJobs().length + entries.length > 100) throw new Error('传输队列最多 100 个活动任务，请等待部分任务结束。');
  const needConfirmation = entries.some(item => item.directory) || (upload && sftpProductionUpload());
  if (needConfirmation && !await confirmSftpTransfer(upload, entries, destination, sessionId)) return;
  for (const entry of entries) {
    if (sessionId !== sftpState.sessionId || !ready) throw new Error('SFTP 会话已切换，请重新拖动文件。');
    requireConnectionValidation();
    await queueSftpFile({ direction: upload ? 'upload' : 'download', path: upload ? destination : entry.path, localPath: upload ? entry.path : destination,
      ...(entry.directory ? {directory:true} : {}) });
  }
}

// 仅保留双栏中的普通文件重试信息。文件夹传输可能已经创建了部分目录，重试前应由用户核对。
async function queueSftpFile(payload, checkpointId = null) {
  const target = sftpState.target, sessionId = sftpState.sessionId;
  const generation = authenticationGeneration;
  const job = checkpointId ? await request('sftpResume', { id: checkpointId, sessionId })
    : await request('sftpTransfer', { ...payload, sessionId });
  if (generation !== authenticationGeneration || !ready) return;
  if (checkpointId) sftpState.jobs.delete(checkpointId);
  if (!sftpState.jobs.has(job.id)) sftpState.jobs.set(job.id, job);
  if (!payload.directory && sftpState.jobs.get(job.id).status !== 'completed') sftpState.retryJobs.set(job.id, { target, payload });
  if (sftpVisible()) renderSftpQueue();
}

function canRetrySftpJob(job) {
  const spec = sftpState.retryJobs.get(job.id);
  return !!spec && !spec.pending && ['failed', 'cancelled'].includes(job.status) && !!sftpState.sessionId &&
    sameConnectionTarget(spec.target, sftpState.target);
}

async function retrySftpFile(id, action = 'restart') {
  const job = sftpState.jobs.get(id);
  if (!job || !canRetrySftpJob(job) || (!job.resumable && action !== 'restart')) return;
  requireConnectionValidation();
  const spec = sftpState.retryJobs.get(id);
  const sessionId = sftpState.sessionId;
  const current = () => ready && sftpState.sessionId === sessionId && sftpState.retryJobs.get(id) === spec &&
    sameConnectionTarget(spec.target, sftpState.target);
  spec.pending = true;
  try {
    if (action !== 'discard' && spec.payload.direction === 'upload' && sftpProductionUpload() &&
        (!await confirmSftpTransfer(true, [job], spec.payload.path, sessionId) || !current())) return;
    if (job.resumable && action !== 'resume') {
      if (!await confirmAction(t(action === 'discard' ? '放弃续传？' : '从头重新传输？'),
        t('将删除已核验的临时文件并移除断点，不会覆盖同名文件。')) || !current()) return;
      requireConnectionValidation();
      const { removed } = await request('sftpDiscard', { sessionId, id });
      if (sftpState.retryJobs.get(id) !== spec) return;
      job.resumable = false;
      job.status = 'cancelled';
      job.error = '';
      if (!removed) toast('临时文件已更改，未删除该文件。', true);
      if (action === 'discard' || !current()) return;
      requireConnectionValidation();
    }
    await queueSftpFile(spec.payload, action === 'resume' ? id : null);
    sftpState.retryJobs.delete(id);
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
    } else if (action === 'sftpResumeJob' || action === 'sftpDiscardJob') {
      await retrySftpFile(id, action === 'sftpResumeJob' ? 'resume' : 'discard');
    } else if (action === 'sftpPickLocal') {
      const listing = await request('sftpPickLocal');
      if (listing) { sftpState.local.initialized = true; sftpState.local.revision++; sftpState.local.busy = false; sftpState.local.listing = listing; sftpState.local.selected.clear(); sftpState.local.anchor = null; sftpState.local.error = ''; sftpRenderIfVisible(); }
    } else if (action === 'sftpDefaultLocal' || action === 'sftpComputer') await sftpLoad('local');
    else if (action === 'sftpRefresh') await sftpLoad(side, sftpState[side].listing.path);
    else if (action === 'sftpUp') await sftpLoad(side, sftpState[side].listing.parent);
    else if (action === 'sftpHidden') { sftpState[side].hidden = !sftpState[side].hidden; renderSftpPane(side); }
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
      pane.anchor = null;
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
  const entry = pane.listing?.entries.find(item => item.path === row.dataset.sftpEntry);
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
document.addEventListener('keydown', event => {
  const row = event.target.closest('[data-sftp-entry]');
  if (!row || !ready || event.isComposing || event.defaultPrevented) return;
  const side = row.dataset.side, pane = sftpState[side];
  if (event.key === 'Enter') {
    event.preventDefault();
    openSftpEntry(row);
  } else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyA' && !pane.busy) {
    event.preventDefault();
    pane.selected = new Set(sftpVisibleEntries(pane).map(entry => entry.path));
    updateSftpSelection(side);
  }
});
document.addEventListener('submit', event => {
  const form = event.target.closest('[data-sftp-path]');
  if (!form) return;
  event.preventDefault(); sftpLoad(form.dataset.sftpPath, form.querySelector('input').value);
});
document.addEventListener('input', event => {
  if (!event.target.matches('[data-sftp-search]')) return;
  const side = event.target.dataset.sftpSearch;
  sftpState[side].query = event.target.value; renderSftpRows(side);
  if (sftpState[side].listing && !sftpState[side].busy) updateSftpSelection(side, true);
});
document.addEventListener('change', event => {
  if (event.target.id !== 'sftp-host' || sftpState.sessionId || sftpState.connecting) return;
  cancelSftpReconnect();
  sftpState.hostId = event.target.value;
  sftpState.remote.error = '';
  sftpRenderIfVisible();
});

function onSftpProgress(job) {
  const previous = sftpState.jobs.get(job.id);
  if (job.status === 'running') trackSftpRate(previous, job, performance.now());
  sftpState.jobs.set(job.id, job);
  // 大文件每秒会有多次进度推送。只更新当前任务，保留其他任务的位置和按钮焦点。
  if (job.status === 'running' && previous?.status === 'running') {
    if (sftpVisible()) {
      const row = $(`#sftp-transfers [data-job="${job.id}"] .sftp-job-status`);
      if (row) row.innerHTML = sftpJobStatus(job);
      else renderSftpQueue();
    }
    return;
  }
  if (job.status === 'completed') sftpState.retryJobs.delete(job.id);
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
  sftpDrag = null; sftpClearDropTarget();
  sftpState.sessionId = null;
  closeSftpEditor(); resetSftpPlaces('remote');
  const pane = sftpState.remote;
  const intentional = message.sessionId === sftpState.disconnecting;
  sftpState.resumePath = intentional ? null : pane.listing?.path;
  if (performance.now() - sftpState.connectedAt >= 30000) sftpState.attempt = 0;
  pane.revision++; pane.busy = false; pane.listing = null; pane.selected.clear();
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
  const entry = pane.listing.entries.find(item => item.path === row?.dataset.sftpEntry);
  const folder = entry?.directory && !entry.link ? entry : null;
  if (pane.listing.computer && !folder) return null;
  return { side, path: folder?.path || pane.listing.path, row: folder ? row : null, external };
}

document.addEventListener('dragstart', event => {
  const row = event.target.closest('[data-sftp-entry]');
  if (!row || !sftpVisible()) return;
  const side = row.dataset.side, pane = sftpState[side];
  const entry = pane.listing?.entries.find(item => item.path === row.dataset.sftpEntry);
  if (!event.dataTransfer || !entry || !sftpTransferable(entry) || pane.busy || !sftpState.sessionId) { event.preventDefault(); return; }
  const entries = pane.selected.has(entry.path) ? sftpSelected(side).filter(sftpTransferable) : [entry];
  sftpDrag = { side, entries, sessionId: sftpState.sessionId, token: crypto.randomUUID() };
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
      requireConnectionValidation();
      const jobs = await request('sftpDropUpload', { sessionId, path: target.path }, files);
      if (generation !== authenticationGeneration || !ready) return;
      for (const job of jobs) if (!sftpState.jobs.has(job.id)) sftpState.jobs.set(job.id, job);
      if (sftpVisible()) renderSftpQueue();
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
  const divider = event.target.closest('.sftp-pane-divider');
  if (!divider || !['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
  event.preventDefault(); sftpSetPaneRatio(divider, event.key === 'Home' ? .5 : sftpState.paneRatio + (event.key === 'ArrowLeft' ? -.02 : .02));
});
document.addEventListener('dblclick', event => { const divider = event.target.closest('.sftp-pane-divider'); if (divider) sftpSetPaneRatio(divider, .5); });
window.addEventListener('resize', () => { const divider = $('.sftp-pane-divider'); if (divider) sftpSetPaneRatio(divider, sftpState.paneRatio); });
