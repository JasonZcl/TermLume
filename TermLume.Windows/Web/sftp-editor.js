'use strict';

let sftpEditor = null;

function currentSftpEditor(panel) {
  return sftpEditor === panel && panel.dialog.open && ready && panel.generation === authenticationGeneration &&
    panel.sessionId === sftpState.sessionId && panel.target === sftpState.target;
}

function closeSftpEditor() {
  const panel = sftpEditor;
  if (!panel) return;
  sftpEditor = null;
  if (panel.confirming && $('#confirm-dialog').open) $('#confirm-cancel').click();
  if (panel.field) panel.field.value = '';
  panel.initial = '';
  panel.dialog.close();
  panel.dialog.replaceChildren();
  panel.dialog.remove();
}

function editorTextSize(value, bom, eol) {
  const bytes = new TextEncoder().encode(value).length;
  return bytes + (bom ? 3 : 0) + (eol === 'CRLF' ? value.split('\n').length - 1 : 0);
}

function editorMode(bits) {
  const digits = [0, 0, 0];
  for (let i = 0; i < 9; ++i) if (bits[i]) digits[Math.floor(i / 3)] |= 4 >> (i % 3);
  return digits.join('');
}

function editorFlags(mode) {
  return [...mode.slice(-3)].flatMap(digit => [4, 2, 1].map(flag => !!(Number(digit) & flag)));
}

function editorRecoveryPath(path, ticket) {
  return path.slice(0, path.lastIndexOf('/') + 1) + '.termlume-edit-' + ticket;
}

function updateSftpEditor(panel) {
  const {field, initial, permissions, info, dialog} = panel;
  const value = field.value;
  panel.dirty = !panel.readOnly && value !== initial;
  let invalid;
  if (permissions) {
    invalid = !/^[0-7]{3}$/.test(value);
    if (!invalid || panel.readOnly) {
      const flags = editorFlags(value);
      dialog.querySelectorAll('[data-editor-bit]').forEach((box, i) => { box.checked = flags[i]; });
    }
  } else {
    const bytes = editorTextSize(value, info.bom, info.eol);
    dialog.querySelector('.editor-size').textContent = sftpSize(bytes);
    invalid = bytes > 256 * 1024;
  }
  dialog.querySelector('.editor-state').textContent = panel.readOnly ? t('只读') : invalid ?
    t(permissions ? '请输入三位八进制权限，每位只能为 0 到 7。' : '仅支持编辑不超过 256 KiB 的 UTF-8 文本。') :
    panel.dirty ? t('尚未保存') : '';
  dialog.querySelector('[data-editor-save]').disabled = !panel.dirty || invalid || panel.busy || panel.spent;
}

function editorPermissionsView(info, readOnly) {
  const labels = [t('所有者'), t('所属组'), t('其他用户')];
  const actions = [t('读取'), t('写入'), t('执行')];
  const owner = t('用户 ID {0} · 组 ID {1}', info.stamp.owner, info.stamp.group);
  return ui`<section class="editor-permission">
    <div class="editor-numeric"><label for="sftp-mode">八进制权限</label>
      <input type="text" id="sftp-mode" maxlength="3" inputmode="numeric" spellcheck="false" autocomplete="off">
      <span>${escapeHtml(owner)}</span></div>
    <table><thead><tr><th></th>${actions.map(x => `<th>${escapeHtml(x)}</th>`).join('')}</tr></thead>
    <tbody>${labels.map((label, i) => `<tr><th scope="row">${escapeHtml(label)}</th>${actions.map((action, j) =>
      `<td><input type="checkbox" data-editor-bit="${i * 3 + j}" aria-label="${escapeHtml(label + ' · ' + action)}" ${readOnly ? 'disabled' : ''}></td>`
    ).join('')}</tr>`).join('')}</tbody></table>
    <p class="editor-note">仅更改所选项目，不递归修改子目录或文件。</p>
  </section>`;
}

function fillSftpEditor(panel, info) {
  const {dialog, permissions} = panel;
  const notice = info.stamp.mode.length !== 3 ? '含特殊权限位的项目仅支持查看。' :
    info.eol === 'mixed' ? '文件含混合换行符，仅支持查看。' : '';
  panel.readOnly = !!notice;
  panel.info = {ticket:info.ticket, stamp:info.stamp, bom:info.bom, eol:info.eol};
  const body = dialog.querySelector('.editor-body');
  body.innerHTML = permissions ? editorPermissionsView(info, panel.readOnly) : ui`
    <textarea id="sftp-text" aria-label="远端文件内容" dir="ltr" wrap="off" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></textarea>
    <div class="editor-encoding"><span>${info.bom ? 'UTF-8 BOM' : 'UTF-8'}</span>
      <span>${info.eol === 'mixed' ? t('混合换行') : info.eol}</span><span class="editor-size"></span>
      <span>${panel.readOnly ? '' : (isMacOS ? '⌘ S' : 'Ctrl + S')}</span></div>`;
  const field = panel.field = body.querySelector(permissions ? '#sftp-mode' : '#sftp-text');
  field.readOnly = panel.readOnly;
  field.value = panel.initial = permissions ? info.stamp.mode : info.text;
  const error = dialog.querySelector('.form-error');
  if (notice) error.textContent = t(notice);
  body.addEventListener('input', event => {
    if (event.target.hasAttribute('data-editor-bit')) {
      field.value = editorMode([...body.querySelectorAll('[data-editor-bit]')].map(box => box.checked));
    }
    updateSftpEditor(panel);
  }, true);
  dialog.querySelector('[data-editor-save]').hidden = panel.readOnly;
  updateSftpEditor(panel);
  field.focus();
  if (permissions) field.select();
}

async function askSftpEditor(panel, title, message) {
  panel.confirming = true;
  try { return await confirmAction(title, message) && currentSftpEditor(panel); }
  finally { panel.confirming = false; }
}

async function saveSftpEditor(panel) {
  const {dialog, info, field, permissions, sessionId, path, target} = panel;
  if (!field || !currentSftpEditor(panel) || panel.confirming || panel.busy || panel.spent ||
      dialog.querySelector('[data-editor-save]').disabled) return;
  const value = field.value;
  const production = isProductionHost(target);
  const title = permissions ? (production ? '确认修改生产环境权限？' : '确认修改远端权限？') :
    (production ? '确认保存到生产环境？' : '确认保存远端文件？');
  const note = permissions ?
    t('权限将从 {0} 改为 {1}。只更改这一项，错误设置可能导致无法访问或允许其他用户访问。', panel.initial, value) :
    t('将用新文件替换原文件。会保留普通权限和所有者，硬链接、ACL 和扩展属性可能变化。请确认已备份重要内容。');
  if (!await askSftpEditor(panel, t(title), routeEndpoint(target) + '\n' + path + '\n\n' + note)) return;
  const error = dialog.querySelector('.form-error');
  if (field.value !== value || production !== isProductionHost(target) || authenticationState.validationPending) {
    error.textContent = t('会话已变化，请重新选择。');
    return;
  }
  panel.busy = panel.spent = true;
  field.readOnly = true;
  dialog.querySelectorAll('button, input').forEach(item => { item.disabled = true; });
  error.textContent = '';
  dialog.querySelector('.editor-state').textContent = t('正在保存更改…');
  const recoveryPath = editorRecoveryPath(path, info.ticket);
  try {
    const payload = {sessionId, path, confirmed:true, ticket:info.ticket, ...(permissions ?
      {action:'chmod', mode:value} : {action:'save', text:value})};
    const result = await request('sftpEditor', payload);
    if (!currentSftpEditor(panel)) return;
    panel.dirty = false;
    if (result.cleanup === false) {
      error.textContent = t('保存成功，临时目录未能清理。请核对 {0}', recoveryPath);
      dialog.querySelector('.editor-state').textContent = '';
    } else {
      closeSftpEditor();
      toast(permissions ? '远端权限已更新' : '远端文件已保存');
    }
    if (sftpState.remote.listing?.path === panel.directory) await sftpLoad('remote', panel.directory);
  } catch (problem) {
    if (!currentSftpEditor(panel)) return;
    error.textContent = t(problem.message) + (permissions ? '' :
      '\n' + t('可复制草稿后重新打开。若保存中断，请检查原文件及临时目录 {0}', recoveryPath));
    dialog.querySelector('.editor-state').textContent = t('请重新打开');
  } finally {
    panel.busy = false;
    dialog.querySelectorAll('[data-editor-close]').forEach(item => { item.disabled = false; });
  }
}

async function startSftpEditor(entry, permissions) {
  if (!ready || !entry || sftpEditor || document.querySelector('dialog[open]')) return;
  const sessionId = sftpState.sessionId;
  const {target, remote} = sftpState;
  if (!sessionId || !target || !remote.listing || !remote.listing.entries.includes(entry) || remote.busy) return;
  if (entry.link || (!permissions && entry.directory)) return toast('仅支持普通文件和目录，不跟随符号链接。', true);
  if (!permissions && entry.size > 256 * 1024) return toast('仅支持编辑不超过 256 KiB 的 UTF-8 文本。', true);
  if (authenticationState.validationPending) return toast('正在重新验证登录，请稍后再试。', true);
  const dialog = document.createElement('dialog');
  dialog.id = 'sftp-editor';
  dialog.classList.toggle('sftp-permissions', permissions);
  dialog.setAttribute('aria-labelledby', 'sftp-editor-title');
  const panel = sftpEditor = {dialog, permissions, sessionId, target, generation:authenticationGeneration,
    path:entry.path, directory:remote.listing.path};
  dialog.innerHTML = ui`<div class="dialog-heading"><div>
    <h2 id="sftp-editor-title">${t(permissions ? '远端权限' : '编辑远端文件')} ${productionBadge(target)}</h2>
    <p>${escapeHtml(routeEndpoint(target))}</p><bdi dir="ltr">${escapeHtml(entry.path)}</bdi>
    </div><button class="icon-button" data-editor-close aria-label="关闭">${icon('close')}</button></div>
    <div class="editor-body"><p>正在读取远端项目…</p></div>
    <div class="form-error" role="alert"></div>
    <div class="dialog-footer"><span class="editor-state" role="status"></span>
      <button class="secondary-button" data-editor-close>关闭</button>
      <button class="primary-button" data-editor-save disabled>${t(permissions ? '应用权限' : '保存更改')}</button></div>`;
  async function dismiss() {
    if (!currentSftpEditor(panel) || panel.confirming || panel.busy) return;
    if (!panel.dirty || await askSftpEditor(panel, t('放弃未保存的更改？'), entry.path)) closeSftpEditor();
  }
  dialog.addEventListener('cancel', event => { event.preventDefault(); void dismiss(); });
  dialog.addEventListener('close', () => { if (sftpEditor === panel) closeSftpEditor(); });
  dialog.querySelectorAll('[data-editor-close]').forEach(button => button.addEventListener('click', dismiss));
  dialog.querySelector('[data-editor-save]').addEventListener('click', () => saveSftpEditor(panel));
  dialog.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.code !== 'KeyS' || !(isMacOS ? event.metaKey : event.ctrlKey) || event.altKey || event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.isComposing && !event.repeat) void saveSftpEditor(panel);
  });
  document.body.append(dialog);
  dialog.showModal();
  try {
    const info = await request('sftpEditor', {sessionId, path:entry.path, action:permissions ? 'permissions' : 'read'});
    if (currentSftpEditor(panel)) fillSftpEditor(panel, info);
  } catch (error) {
    if (!currentSftpEditor(panel)) return;
    dialog.querySelector('.editor-body').replaceChildren();
    dialog.querySelector('.form-error').textContent = t(error.message);
  }
}

function openSftpEditor(entry) { return startSftpEditor(entry, false); }
function openSftpPermissions(entry) { return startSftpEditor(entry, true); }
