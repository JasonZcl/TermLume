'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function teamPage() {
  const page = {}, notice = { classList: { toggle() {} } };
  const controls = { newHost: {}, editHost: {}, deleteHost: {}, newGroup: {}, newSnippet: {}, editSnippet: {}, deleteSnippet: {}, import: {} };
  const env = vm.createContext({
    document: {
      addEventListener() {},
      querySelectorAll: selectors => Object.entries(controls)
        .filter(([key]) => selectors.includes(`="${key}"`)).map(([, button]) => button)
    },
    $: selector => ({ '#workspace-sync-notice': notice, '#page': page })[selector],
    ready: true, toast() {}, t: text => text, escapeHtml: text => text, heading: (...args) => args.join(''), icon: () => '',
    workspaceSyncState: { connected: true }
  });
  const run = js => vm.runInContext(js, env);
  run(fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/collaboration.js'), 'utf8'));
  function refresh(context) {
    env.workspaceSyncState.context = context;
    run("collaborationTab = 'workspaces'; collaborationData = []; renderCollaboration(); updateSynchronizationNotice()");
  }
  return { run, refresh, page, notice, controls };
}

test('invites default to viewer and member changes retain the current scoped grant', () => {
  const { run, refresh, page } = teamPage();
  const options = run('roleOptions()');
  assert.match(options, /value="viewer" selected/);
  assert.doesNotMatch(options, /value="owner"/);
  refresh({ kind: 'shared', role: 'owner', canManage: true, canWrite: true });
  for (const role of ['hostEditor', 'snippetEditor']) {
    assert.ok(options.includes(`value="${role}"`));
    run(`collaborationTab = 'members'; collaborationData = { members: [{ id: 'member1', role: '${role}' }], invites: [] }; renderCollaboration()`);
    assert.match(page.innerHTML, /data-collab="invite"/);
    assert.ok(page.innerHTML.includes(`value="${role}" selected`));
  }
});

test('workspace changes refresh host, snippet, trash and import actions independently', () => {
  const { run, refresh, page, notice, controls } = teamPage();
  for (const [context, hosts, snippets, info] of [
    [{ canWrite: false, canEditHosts: true, canEditSnippets: false }, true, false, /命令片段只读/],
    [{ canWrite: false, canEditHosts: false, canEditSnippets: true }, false, true, /主机与主机分组只读/],
    [{ canWrite: false }, false, false, /当前工作区为只读/],
    [{ canWrite: true }, true, true]
  ]) {
    refresh(context);
    for (const key of ['newHost', 'editHost', 'deleteHost', 'newGroup']) assert.equal(controls[key].disabled, !hosts, key);
    for (const key of ['newSnippet', 'editSnippet', 'deleteSnippet']) assert.equal(controls[key].disabled, !snippets, key);
    assert.equal(controls.import.disabled, !context.canWrite);
    assert.equal(page.innerHTML.includes('data-collab-tab="trash"'), hosts);
    assert.equal(run("canOpenEditor('canEditHosts')"), hosts, 'host shortcut');
    assert.equal(run("canOpenEditor('canEditSnippets')"), snippets, 'snippet shortcut');
    controls.editHost = {}; controls.editSnippet = {};
    run("updateWorkspaceEditControls('hosts'); updateWorkspaceEditControls('snippets')");
    assert.equal(controls.editHost.disabled, !hosts, 'host search');
    assert.equal(controls.editSnippet.disabled, !snippets, 'snippet search');
    if (info) assert.match(notice.innerHTML, info);
  }
});
