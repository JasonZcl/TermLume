'use strict';

// A place only supplies a path to the regular directory loader after a click.
// A restored bookmark must never trigger a filesystem or SSH request on its own.
const sftpPlaces = { local: null, remote: null };
let sftpPlacesPanel = null;

function currentSftpPlaces(scope) {
  return !!scope && ready && sftpPlaces[scope.side] === scope &&
    scope.generation === authenticationGeneration && scope.workspaceId === (workspaceSyncState.context?.id ?? null) &&
    (scope.side === 'local' || scope.sessionId === sftpState.sessionId);
}

function closeSftpPlaces() {
  if (!sftpPlacesPanel) return;
  const { dialog } = sftpPlacesPanel;
  sftpPlacesPanel = null;
  dialog.close();
  dialog.replaceChildren();
  dialog.remove();
}

function resetSftpPlaces(side) {
  if (!side || sftpPlacesPanel?.scope.side === side) closeSftpPlaces();
  if (!side || side === 'local') sftpPlaces.local = null;
  if (!side || side === 'remote') sftpPlaces.remote = null;
}

function sftpPlacePinned(scope, path) {
  if (!path || !scope.data) return false;
  const insensitive = scope.side === 'local' && platformName === 'Windows';
  return scope.data.favorites.some(item => insensitive ? item.toUpperCase() === path.toUpperCase() : item === path);
}

function changeSftpPlaces(scope, action, path) {
  // Serialize history writes with explicit actions. Discard replies after an account, workspace or server change.
  scope.pending++;
  scope.chain = scope.chain.then(async () => {
    if (!currentSftpPlaces(scope)) return;
    try {
      const { side, sessionId, workspaceId } = scope;
      const data = await request('sftpPlaces', { side, sessionId, workspaceId, action, path });
      if (!currentSftpPlaces(scope)) return;
      scope.data = data;
      scope.error = '';
    } catch (error) {
      if (currentSftpPlaces(scope)) scope.error = error.message;
    } finally {
      scope.pending--;
      if (currentSftpPlaces(scope) && !scope.pending) {
        $(`[data-sftp-places="${scope.side}"]`)?.classList.toggle('pinned', sftpPlacePinned(scope, scope.path));
        if (sftpPlacesPanel?.scope === scope) renderSftpPlaces();
      }
    }
  });
  return scope.chain;
}

function sftpPlacesToolbar(side) {
  const { listing, busy } = sftpState[side];
  const sessionId = side === 'remote' ? sftpState.sessionId : null;
  const available = !!listing && (side === 'local' || !!sessionId);
  let scope = sftpPlaces[side];
  if (!currentSftpPlaces(scope)) {
    resetSftpPlaces(side);
    scope = null;
  }
  if (available && !busy && ready) {
    scope ??= sftpPlaces[side] = {
      side, sessionId, generation: authenticationGeneration, workspaceId: workspaceSyncState.context?.id ?? null,
      pending: 0, chain: Promise.resolve(), data: null, error: '', path: undefined
    };
    const path = listing.computer ? null : listing.path;
    if (scope.path !== path) {
      scope.path = path;
      if (path && scope.data?.remember !== false) changeSftpPlaces(scope, 'visit', path);
      else if (!scope.data) changeSftpPlaces(scope, 'read');
    }
  }
  const pinned = scope && sftpPlacePinned(scope, scope.path);
  return ui`<button type="button" data-sftp-places="${side}" class="icon-button${pinned ? ' pinned' : ''}"
    title="目录收藏与最近访问" aria-label="目录收藏与最近访问" aria-haspopup="dialog"
    ${!available || busy ? 'disabled' : ''}>${icon('star')}</button>`;
}

function renderSftpPlaces() {
  const panel = sftpPlacesPanel;
  if (!panel || !currentSftpPlaces(panel.scope)) return;
  const { dialog, scope, tab } = panel;
  const { data, error, path, pending } = scope;
  const saved = tab === 'favorites';
  const paths = data?.[tab] || [];
  const pinned = sftpPlacePinned(scope, path);
  const currentAction = t(pinned ? '取消收藏' : '收藏当前目录');
  const focus = dialog.querySelector(':focus')?.dataset.placeAction;
  dialog.innerHTML = ui`<div class="dialog-heading">
      <div><h2 id="sftp-places-title">${t(scope.side === 'local' ? '本地目录' : '远端目录')}</h2>
      <p>${t(scope.side === 'local' ? '仅保存在本机当前工作区。' : '按主机和远端账号区分。可在连接设置中手动同步收藏，最近目录留在本机。')}</p></div>
      <button class="icon-button" data-place-action="close" aria-label="关闭">${icon('close')}</button>
    </div>
    ${path ? `<div class="sftp-place-current">${icon('folder')}<bdi title="${escapeHtml(path)}">${escapeHtml(path)}</bdi>
      <button class="subtle-button ${pinned ? 'pinned' : ''}" data-place-action="favorite" ${!data || pending ? 'disabled' : ''}>
      ${icon('star')}${escapeHtml(currentAction)}</button></div>` : ''}
    <div class="sftp-place-tabs">
      <button data-place-action="favorites" aria-pressed="${saved}">${icon('star')}目录收藏 <span>${data?.favorites.length ?? ''}</span></button>
      <button data-place-action="recent" aria-pressed="${!saved}">${icon('clock')}最近目录 <span>${data?.recent.length ?? ''}</span></button>
    </div>
    ${error ? ui`<div class="sftp-error" role="alert">${escapeHtml(t(error))}<button class="subtle-button" data-place-action="retry">重试</button></div>` : ''}
    <section class="sftp-place-list" aria-busy="${!!pending}">
    ${paths.map((item, i) => {
      const marked = sftpPlacePinned(scope, item);
      const label = escapeHtml(t(marked ? '取消收藏' : '收藏目录'));
      return `<div class="sftp-place-row">
        <button class="sftp-place-open" data-place-index="${i}" data-place-action="open" title="${escapeHtml(item)}">${icon('folder')}<bdi>${escapeHtml(item)}</bdi></button>
        <button class="icon-button ${marked ? 'pinned' : ''}" title="${label}" aria-label="${label}"
          data-place-index="${i}" data-place-action="toggle" ${pending ? 'disabled' : ''}>${icon('star')}</button>
      </div>`;
    }).join('')}
    ${paths.length || error ? '' : `<p>${!data ? t('读取中…') : saved ? t('打开常用目录后，点击「收藏当前目录」。') :
      data.remember ? t('最近访问的目录会显示在这里。') : t('已停止记录最近目录。')}</p>`}
    </section>
    ${!saved && data ? ui`<footer>
      <button class="subtle-button" data-place-action="history" ${pending ? 'disabled' : ''}>${t(data.remember ? '停止记录并清空' : '启用最近目录')}</button>
      <button class="subtle-button" data-place-action="clear" ${pending || !paths.length ? 'disabled' : ''}>清空记录</button>
    </footer>` : ''}
  `;
  if (focus) (dialog.querySelector(`[data-place-action="${focus}"]`) || dialog.querySelector('[aria-pressed=true]'))?.focus();
}

function openSftpPlaces(scope) {
  if (!currentSftpPlaces(scope) || !sftpVisible() || document.querySelector('dialog[open]')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'sftp-places-dialog';
  dialog.setAttribute('aria-labelledby', 'sftp-places-title');
  const panel = sftpPlacesPanel = { dialog, scope, tab: 'favorites' };
  dialog.addEventListener('close', () => { if (sftpPlacesPanel === panel) closeSftpPlaces(); });
  dialog.addEventListener('click', event => {
    const button = event.target.closest('[data-place-action]');
    if (!button || button.disabled || panel !== sftpPlacesPanel || !currentSftpPlaces(scope)) return;
    const action = button.dataset.placeAction;
    const path = scope.data?.[panel.tab]?.[Number(button.dataset.placeIndex)];
    if (action === 'close') return closeSftpPlaces();
    if (action === 'favorites' || action === 'recent') { panel.tab = action; return renderSftpPlaces(); }
    if (action === 'open' && path) {
      closeSftpPlaces();
      if (sftpVisible() && currentSftpPlaces(scope)) void sftpLoad(scope.side, path);
      return;
    }
    if (scope.pending) return;
    if (action === 'toggle' || action === 'favorite') {
      const target = action === 'favorite' ? scope.path : path;
      if (!target) return;
      changeSftpPlaces(scope, sftpPlacePinned(scope, target) ? 'unpin' : 'pin', target);
    } else if (action === 'clear') changeSftpPlaces(scope, 'clear');
    else if (action === 'history') changeSftpPlaces(scope, scope.data.remember ? 'pause' : 'resume');
    else if (action === 'retry') changeSftpPlaces(scope, 'read');
  });
  document.body.append(dialog);
  renderSftpPlaces();
  dialog.showModal();
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-sftp-places]');
  if (button && !button.disabled) openSftpPlaces(sftpPlaces[button.dataset.sftpPlaces]);
});
