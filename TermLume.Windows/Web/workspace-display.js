'use strict';

// 仅保存本机工作区的界面状态。主机标签不进入共享主机、搜索历史或云端同步队列。
const defaultSidebarWidth = 182;
let displayState = null;
let displayWrites = Promise.resolve();
let sidebarDrag = null;
let sidebarFrame = 0;

function hostTagsFor(id) {
  const tags = displayState?.tags;
  return tags && Object.hasOwn(tags, id) ? tags[id] : [];
}

function resetWorkspaceDisplay(state = null) {
  sidebarDrag = null;
  cancelAnimationFrame(sidebarFrame);
  sidebarFrame = 0;
  document.body.classList.remove('resizing-sidebar');
  displayState = state;
  displayWrites = Promise.resolve();
  listView = !!state?.list;
  sortRecent = !!state?.recent;
  query = '';
  applySidebarWidth(state?.width ?? defaultSidebarWidth);
}

function writeDisplay(data) {
  const generation = authenticationGeneration;
  const workspaceId = workspaceSyncState.context?.id ?? null;
  const current = () => ready && generation === authenticationGeneration &&
      workspaceId === (workspaceSyncState.context?.id ?? null);
  const change = displayWrites.then(async () => {
    if (!current()) return;
    if (!displayState) throw new Error(t('本机界面配置无法读取。请检查 workspace-display.json 文件。'));
    const result = await request('workspaceDisplay', { ...data, workspaceId });
    if (!current()) return;
    if (data.action === 'tags') displayState.tags = result.tags;
    return result;
  });
  displayWrites = change.catch(() => {});
  return change;
}

async function saveHostTags(hostId, tags) {
  await writeDisplay({ action: 'tags', hostId, tags });
}

function persistDisplay() {
  if (!ready || !displayState) return;
  const generation = authenticationGeneration;
  writeDisplay({ action: 'layout', width: displayState.width, list: listView, recent: sortRecent,
    dismissed: displayState.dismissed }).catch(error => {
    if (generation === authenticationGeneration) toast(error.message, true);
  });
}

function maxSidebarWidth() { return Math.min(360, Math.max(168, Math.floor(innerWidth * 0.32))); }

function applySidebarWidth(width) {
  const handle = $('#sidebar-resizer');
  const max = maxSidebarWidth();
  const actual = Math.min(max, Math.max(168, Math.round(width)));
  document.documentElement.style.setProperty('--sidebar-width', actual + 'px');
  handle.setAttribute('aria-valuemax', String(max));
  handle.setAttribute('aria-valuenow', String(actual));
  return actual;
}

function setSidebarWidth(width) {
  const actual = applySidebarWidth(width);
  if (displayState && displayState.width !== actual) {
    displayState.width = actual;
    persistDisplay();
  }
}

function bindSidebarResizer() {
  const handle = $('#sidebar-resizer');
  const adjust = width => {
    if (ready && !document.body.classList.contains('sidebar-collapsed')) setSidebarWidth(width);
  };
  handle.addEventListener('pointerdown', event => {
    if (!ready || sidebarDrag || event.button !== 0 || !event.isPrimary) return;
    handle.setPointerCapture(event.pointerId);
    sidebarDrag = { id: event.pointerId, x: event.clientX, start: Number(handle.getAttribute('aria-valuenow')) };
    document.body.classList.add('resizing-sidebar');
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (!sidebarDrag || event.pointerId !== sidebarDrag.id) return;
    sidebarDrag.next = sidebarDrag.start + event.clientX - sidebarDrag.x;
    if (!sidebarFrame) sidebarFrame = requestAnimationFrame(() => {
      sidebarFrame = 0;
      if (sidebarDrag) applySidebarWidth(sidebarDrag.next);
    });
  });
  const finish = (event, commit) => {
    if (!sidebarDrag || event.pointerId !== sidebarDrag.id) return;
    const drag = sidebarDrag;
    sidebarDrag = null;
    cancelAnimationFrame(sidebarFrame);
    sidebarFrame = 0;
    document.body.classList.remove('resizing-sidebar');
    if (commit) adjust(drag.start + event.clientX - drag.x);
    else applySidebarWidth(displayState?.width ?? drag.start);
  };
  handle.addEventListener('pointerup', event => finish(event, true));
  handle.addEventListener('lostpointercapture', event => finish(event, false));
  handle.addEventListener('pointercancel', event => finish(event, false));
  handle.addEventListener('dblclick', () => adjust(defaultSidebarWidth));
  handle.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    const step = event.shiftKey ? 1 : 12;
    const current = Number(handle.getAttribute('aria-valuenow'));
    const widths = { ArrowLeft: current - step, ArrowRight: current + step, Home: 168, End: maxSidebarWidth(), Enter: defaultSidebarWidth };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    adjust(widths[event.key]);
  });
  window.addEventListener('resize', () => {
    if (!sidebarDrag) applySidebarWidth(displayState?.width ?? defaultSidebarWidth);
  });
}

function firstRunHosts() {
  const context = workspaceSyncState.context;
  if ((context?.canEditHosts ?? context?.canWrite) === false)
    return ui`<section class="guide-readonly">${icon('shield')}<h2>这个工作区还没有主机</h2>
      <p>你可以切换到个人工作区，或联系有编辑权限的成员添加主机。</p>
      <button class="secondary-button" data-view="collaboration">切换工作区</button></section>`;
  if (displayState?.dismissed) return '';
  return ui`<section class="host-guide" aria-labelledby="guide-title">
    <div class="guide-intro">
      <span class="guide-logo">${icon('terminal')}</span>
      <div><h2 id="guide-title">连接你的第一台主机</h2>
      <p>准备好服务器地址和 SSH 用户名，就可以开始了。</p></div>
      <button class="icon-button" data-guide="dismiss" title="收起入门指引" aria-label="收起入门指引">${icon('close')}</button>
    </div>
    <ol class="guide-steps">
      <li>${icon('server')}<strong>添加主机</strong><p>填写地址、端口和用户名，选择密码、私钥或 SSH Agent。</p></li>
      <li>${icon('shield')}<strong>核对指纹</strong><p>首次连接时，向管理员核对服务器指纹后再信任。</p></li>
      <li>${icon('transfer')}<strong>开始工作</strong><p>双击主机打开终端，或从 SFTP 传输文件。</p></li>
    </ol>
    <div class="guide-footer"><button class="primary-button" data-action="newHost">${icon('plus')}新建主机</button>
      <button class="subtle-button" data-guide="quick">在搜索框输入 SSH 地址 ${icon('arrow')}</button>
    </div>
  </section>`;
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-guide]');
  if (!button || !ready) return;
  if (button.dataset.guide === 'quick') {
    $('#quick-address')?.focus();
  } else if (button.dataset.guide === 'dismiss') {
    if (displayState) displayState.dismissed = true;
    persistDisplay();
    renderHosts();
    $('#quick-address')?.focus();
  }
});
