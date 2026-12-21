'use strict';

// Only compare portable fields. Historical snapshots omit personal state.
const reviewFields = {
  name: '名称', address: '地址', username: '用户名', port: '端口', group: '分组', color: '颜色',
  authType: '认证方式', note: '备注', command: '命令', favorite: '收藏', lastConnectedAt: '最近连接',
  language: '语言', fontSize: '字号', terminalTheme: '终端主题', fontFamily: '字体', lineHeight: '行高',
  scrollback: '回滚行数', cursorStyle: '光标样式', cursorBlink: '光标闪烁', accent: '强调色',
  density: '界面密度', sidebarCollapsed: '收起侧栏', shortcuts: '快捷键'
};

function reviewIndex(source, personal = false) {
  const result = new Map();
  for (const name of source.groups) result.set('group/' + name, { name });
  for (const { id, name, address, port, username, group, color, authType, note, favorite, lastConnectedAt } of source.hosts) {
    result.set('host/' + id, { name, address, port, username, group, color, authType, note, ...(personal ? { favorite, lastConnectedAt } : {}) });
  }
  for (const { id, name, command, group } of source.snippets) result.set('snippet/' + id, { name, group: group || '', command });
  if (personal) result.set('preferences', source.preferences);
  return result;
}

function reviewText(value) {
  if (typeof value === 'boolean') return t(value ? '是' : '否');
  if (value && typeof value === 'object') return Object.keys(value).sort().map(key => key + ' = ' + value[key]).join('\n');
  return value == null ? '' : String(value);
}

function reviewRows(key, records) {
  const fields = Object.keys(reviewFields).filter(field => records.some(record => record?.[field] !== undefined));
  const changed = fields.filter(field => new Set(records.map(record => reviewText(record?.[field]))).size > 1);
  const kind = { host: '主机', group: '主机分组', snippet: '命令片段', preferences: '个人偏好' }[key.split('/')[0]];
  const title = [t(kind), records.find(item => item?.name)?.name].filter(Boolean).join(' · ');
  return { title, changed, fields, records };
}

function historyDifferences(current, historical) {
  const left = reviewIndex(current), right = reviewIndex(historical);
  const changes = [];
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const row = reviewRows(key, [left.get(key), right.get(key)]);
    if (row.changed.length) changes.push({ ...row, status: !left.has(key) ? '新增' : !right.has(key) ? '移除' : '修改' });
  }
  return changes;
}

function reviewTable(row, headings) {
  const header = headings.map(label => `<th>${escapeHtml(label)}</th>`).join('');
  const lines = (row.changed.length ? row.changed : row.fields).map(field => {
    const values = row.records.map(record => `<td><bdi>${escapeHtml(record ? reviewText(record[field]) || '—' : t('无此记录'))}</bdi></td>`).join('');
    return `<tr><th scope="row">${escapeHtml(t(reviewFields[field]))}</th>${values}</tr>`;
  });
  return `<table><thead><tr><th>${escapeHtml(t('字段'))}</th>${header}</tr></thead><tbody>${lines.join('')}</tbody></table>`;
}

function reviewSection(row, headings, controls, expanded) {
  return `<article><details ${expanded ? 'open' : ''}><summary>${escapeHtml(row.title)}<span>${escapeHtml(t(row.status))}</span></summary>${reviewTable(row, headings)}</details>${controls}</article>`;
}

let workspaceReviewEpoch = 0;
function resetWorkspaceReview() { workspaceReviewEpoch++; }

async function reviewHistory(revision) {
  const epoch = ++workspaceReviewEpoch, expectedRevision = workspaceSyncState.revision;
  const item = await adminRequest('workspace.historyItem', { revision });
  if (!ready || epoch !== workspaceReviewEpoch || collaborationTab !== 'history' || currentView !== 'collaboration') return;
  if (workspaceSyncState.revision !== expectedRevision) throw new Error('工作区已更新，请刷新后重新对比。');
  const rows = historyDifferences(workspace, item);
  const writable = workspaceSyncState.context?.canWrite && !workspaceSyncState.pending && rows.length;
  const subtitle = rows.length ? ['新增', '修改', '移除'].map(status => t(status) + ' ' + rows.filter(row => row.status === status).length).join('  ·  ') : t('与当前配置一致。');
  const comparison = rows.map((row, index) => reviewSection(row, [t('当前配置'), t('版本') + ' ' + revision], '', index === 0)).join('');
  const footer = writable ? editorFooter(t('恢复此版本')) : ui`<div class="dialog-footer"><button type="button" class="secondary-button" data-action="closeEditor">关闭</button></div>`;
  openEditor(editorHeader(t('历史版本') + ' ' + revision, escapeHtml(subtitle), 'WORKSPACE HISTORY') +
    `<section class="workspace-review">${comparison}</section>` +
    (workspaceSyncState.pending ? ui`<p class="settings-note">请先处理待同步修改，再执行此操作。</p>` : '') + footer, async () => {
    if (!writable || !await confirmAction(t('恢复此版本？'), t('将用选定版本替换主机、分组和命令片段。个人偏好与本机信任保留。')) || epoch !== workspaceReviewEpoch) return;
    await adminRequest('workspace.restore', { revision, expectedRevision });
    if (epoch !== workspaceReviewEpoch) return;
    await refreshWorkspaceSynchronization();
    await reloadCollaboration();
  });
}

function conflictRows(preview) {
  const indexes = [preview.baseline, preview.remote, preview.local].map(value => reviewIndex(value, true));
  return preview.targets.map(({ key, operations, allowed }) => {
    const records = indexes.map(index => index.get(key));
    const [baseline, remote, local] = records;
    const row = reviewRows(key, records);
    const differs = (a, b) => row.fields.some(field => reviewText(a?.[field]) !== reviewText(b?.[field]));
    const blocked = !allowed || (baseline && !remote) || (key.startsWith('group/') && remote) || (!baseline && remote);
    const concurrent = differs(baseline, remote) && differs(remote, local);
    const status = !allowed ? '无写入权限' : blocked ? '远端已删除或已存在' : concurrent ? '两端均有更改' : !local ? '移除' : '本机修改';
    return { ...row, key, status, operations, blocked: !!blocked, keep: !blocked && !concurrent && differs(remote, local) };
  });
}

async function reviewPendingChanges() {
  const epoch = ++workspaceReviewEpoch;
  const preview = await request('workspaceConflicts', { action: 'preview' });
  if (!ready || epoch !== workspaceReviewEpoch || !workspaceSyncState.conflict) return;
  const rows = conflictRows(preview);
  const html = rows.map((row, index) => {
    const choices = ui`<label><input type="checkbox" name="keep" value="${index}" ${row.keep ? 'checked' : ''} ${row.blocked ? 'disabled' : ''}>保留本机修改</label>`;
    return reviewSection(row, [t('共同版本'), t('云端版本'), t('本机草稿')], choices, index === 0);
  }).join('');
  openEditor(editorHeader(t('处理同步冲突'), t('勾选要保留的本机修改，未勾选的记录将采用云端版本。建议先导出草稿。'), 'WORKSPACE SYNC') +
    `<section class="workspace-review">${html}</section>` + editorFooter(t('应用选择')), async form => {
    const keep = new FormData(form).getAll('keep').map(index => rows[Number(index)].key);
    if (!await confirmAction(t('确认合并修改？'), t('保留 {0} 项本机修改，另外 {1} 项采用云端版本。被放弃的本机草稿无法撤销。', keep.length, rows.length - keep.length)) || epoch !== workspaceReviewEpoch) return;
    const value = await request('workspaceConflicts', { action: 'apply', ticket: preview.ticket, keep });
    if (epoch !== workspaceReviewEpoch) return;
    refreshWorkspace(value);
    await refreshWorkspaceSynchronization();
    await reloadCollaboration();
  });
}
