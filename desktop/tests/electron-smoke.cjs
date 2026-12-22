'use strict';

const { app, dialog, shell, clipboard } = require('electron');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-desktop-test-'));
app.setPath('appData', root);
app.setPath('userData', path.join(root, 'browser'));
let oidc;
let completed = false;
let clipboardReads = 0;
let clipboardWrites = 0;
let filePickers = 0;
const feedbackPages = [];
const reportFile = path.join(fs.realpathSync(root), 'diagnostic-report.json');
async function captureCurrentPage(window, filename) {
  // Hidden windows may return their previous compositor frame on the first capture.
  await window.webContents.capturePage();
  await new Promise(resolve => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(root, filename), (await window.webContents.capturePage()).toPNG());
}

async function exerciseWorkspaceDisplay(window, evaluate, waitFor) {
  await evaluate("showView('hosts')");
  await waitFor("!!$('.host-guide') && !!displayState");
  assert.equal(await evaluate("$('#sidebar-resizer').getAttribute('aria-valuenow')"), '182');
  await evaluate("$('[data-guide=quick]').click()");
  assert.equal(await evaluate("document.activeElement.id"), 'quick-address');
  await captureCurrentPage(window, 'first-host.png');
  const key = code => evaluate(`$('#sidebar-resizer').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(code)},bubbles:true,cancelable:true})); displayWrites`);
  await key('ArrowRight');
  assert.equal(await evaluate("$('.sidebar').offsetWidth"), 194);
  await key('End');
  const savedWidth = await evaluate("displayState.width");
  assert.ok(savedWidth > 194 && savedWidth <= 360);
  const zoom = window.webContents.getZoomFactor();
  try {
    for (const factor of [1.25, 1.5, 2]) {
      window.webContents.setZoomFactor(factor);
      await waitFor("$('.sidebar').offsetWidth <= maxSidebarWidth()");
      assert.equal(await evaluate("$('#page-scroll').scrollWidth <= $('#page-scroll').clientWidth + 2"), true, 'guide fits at zoom ' + factor);
      assert.equal(await evaluate("$('.guide-footer .primary-button').getBoundingClientRect().right <= innerWidth"), true);
    }
  } finally { window.webContents.setZoomFactor(zoom); }
  await waitFor("$('.sidebar').offsetWidth === displayState.width");
  await key('Enter');
  await evaluate("$('[data-guide=dismiss]').click(); displayWrites");
  assert.equal(await evaluate("$('.host-guide') === null"), true);
  await evaluate("$('[data-action=list]').click(); displayWrites");
  const read = () => evaluate("request('workspaceDisplay',{action:'read'})");
  assert.deepEqual(await read(), { width:182, list:true, recent:false, dismissed:true, tags:{} });
  await evaluate("$('[data-action=grid]').click(); displayWrites");
  assert.equal((await read()).list, false);
  await evaluate("showView('settings')");
}

async function exerciseRoutes(window, evaluate, waitFor) {
  const button = "$('.host-card [data-action=route]')";
  const savedRoute = "request('workspaceSync').then(sync => sync.routes[workspace.hosts[0].id] ?? null)";
  const submit = "$('#editor-form').requestSubmit()";
  const choose = async (mode, visible) => {
    await evaluate(`$('#route-type').value = '${mode}'; $('#route-type').dispatchEvent(new Event('change'))`);
    assert.deepEqual(await evaluate(`['jump', 'host', 'port'].filter(key => {
      const field = $('#route-' + key);
      return !field.disabled && field.getClientRects().length > 0;
    })`), visible, mode + ' must enable only its own fields');
  };
  await evaluate("showView('hosts')");
  await evaluate(button + '.focus()');
  await waitFor(`getComputedStyle(${button}).opacity === '1'`);
  await captureCurrentPage(window, 'host-card.png');
  await evaluate(button + '.click()');
  assert.equal(await evaluate("$('#editor-dialog').open && $('#route-type').value"), 'direct');
  assert.equal(await evaluate("$('#route-auth').value"), 'default');
  assert.equal(await evaluate("$('#route-key').disabled"), true);
  await evaluate("$('#route-auth').value = 'interactive'; $('#route-auth').dispatchEvent(new Event('change'))");
  assert.match(await evaluate("$('#auth-help').textContent"), /Verification codes/);
  await evaluate(submit);
  await waitFor("!$('#editor-dialog').open");
  assert.equal((await evaluate(savedRoute)).authentication, 'interactive');
  await evaluate(button + '.click()');
  assert.equal(await evaluate("$('#route-auth').value"), 'interactive');
  // Supply one synthetic public fingerprint. This test never opens the user's SSH agent.
  await evaluate(`(() => {
    const original = request;
    request = (op, ...args) => op === 'agentKeys' ?
      Promise.resolve([{algorithm:'ssh-ed25519', fingerprint:'SHA256:' + 'A'.repeat(43)}]) : original(op, ...args);
    globalThis.restoreAgentStub = () => {request = original; delete globalThis.restoreAgentStub;};
    $('#route-auth').value = 'agentInteractive';
    $('#route-auth').dispatchEvent(new Event('change'));
  })()`);
  await waitFor("$('#route-key').options.length === 2");
  assert.equal(await evaluate("$('#route-key').value"), '', 'keys require explicit user selection');
  assert.equal(await evaluate("$('#editor-form').checkValidity()"), false);
  await evaluate("$('#route-key').selectedIndex = 1; $('#route-key').dispatchEvent(new Event('input', {bubbles:true})); $('#route-key').dispatchEvent(new Event('change'))");
  assert.doesNotMatch(await evaluate("$('#editor-dialog').innerText"), /[\u3400-\u9fff]/);
  assert.equal(await evaluate("$('#route-fingerprint').textContent"), 'SHA256:' + 'A'.repeat(43));
  assert.equal(await evaluate("$('#form-error').textContent"), '');
  await captureCurrentPage(window, 'agent-route.png');
  await evaluate(submit);
  await waitFor("!$('#editor-dialog').open");
  assert.equal((await evaluate(savedRoute)).agentFingerprint, 'SHA256:' + 'A'.repeat(43));
  await evaluate("restoreAgentStub(); " + button + '.click()');
  assert.equal(await evaluate("$('#route-key').value"), 'SHA256:' + 'A'.repeat(43));
  await evaluate("$('#route-auth').value = 'default'; $('#route-auth').dispatchEvent(new Event('change')); " + submit);
  await waitFor("!$('#editor-dialog').open");
  await evaluate(button + '.click()');
  await choose('jump', ['jump']);
  assert.equal(await evaluate("$('#route-jump').options.length"), 1, 'a target cannot be its own jump host');
  assert.equal(await evaluate("$('#editor-form').checkValidity()"), false);
  assert.equal(await evaluate("$('#form-error').textContent"), 'Select an option.');
  await choose('http', ['host', 'port']);
  await choose('socks5', ['host', 'port']);
  await evaluate("$('#route-host').value = 'socks5://127.0.0.1'; $('#route-port').value = '65536'");
  assert.equal(await evaluate("$('#editor-form').checkValidity()"), false);
  assert.equal(await evaluate("$('#form-error').textContent"), 'Enter a value of at most 65535.');
  await evaluate("$('#route-port').value = '1080'; " + submit);
  await waitFor("$('#form-error').textContent.length > 0");
  assert.equal(await evaluate("$('#form-error').textContent"), 'Enter a valid proxy address and port.');
  assert.equal(await evaluate("$('#editor-dialog').open"), true, 'reject protocols in the proxy address');
  assert.equal(await evaluate(savedRoute), null);
  await evaluate("$('#route-host').value = '127.0.0.1'; " + submit);
  await waitFor("!$('#editor-dialog').open");
  const saved = await evaluate(savedRoute);
  assert.deepEqual([saved.type, saved.proxyHost, saved.proxyPort], ['socks5', '127.0.0.1', 1080]);
  assert.match(await evaluate(button + '.title'), /SOCKS5/);
  await captureCurrentPage(window, 'host-card-socks5.png');
  await evaluate(button + '.click()');
  assert.deepEqual(await evaluate("['type', 'host', 'port'].map(key => $('#route-' + key).value)"), ['socks5', '127.0.0.1', '1080']);
  assert.doesNotMatch(await evaluate("$('#editor-dialog').innerText"), /[\u3400-\u9fff]/);
  await captureCurrentPage(window, 'connection-route.png');
  await choose('direct', []);
  await evaluate(submit);
  await waitFor("!$('#editor-dialog').open");
  assert.equal(await evaluate(savedRoute), null);
  assert.doesNotMatch(await evaluate(button + '.title'), /SOCKS5/);
}

async function assertTerminalFits(evaluate, count) {
  // Let ResizeObserver and xterm's renderer run before measuring the actual cell grid.
  const panes = await evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const footer = $('.statusbar').getBoundingClientRect();
    resolve([...document.querySelectorAll('.terminal-pane:not(.hidden)')].map(pane => {
      const host = pane.querySelector('.xterm').getBoundingClientRect();
      const grid = pane.querySelector('.xterm-screen').getBoundingClientRect();
      return { width: grid.width, height: grid.height,
        bottom: Math.min(footer.top, host.bottom, innerHeight) - grid.bottom,
        right: Math.min(host.right, innerWidth) - grid.right };
    }));
  })))`);
  assert.equal(panes.length, count);
  for (const pane of panes) {
    assert.ok(pane.width > 0 && pane.height > 0, 'terminal grid must be rendered');
    assert.ok(pane.bottom >= -1, 'last terminal row clipped by ' + -pane.bottom + 'px');
    assert.ok(pane.right >= -1, 'last terminal column clipped by ' + -pane.right + 'px');
  }
}

async function exerciseTerminalLayout(window, evaluate, waitFor) {
  // Use the actual browser widgets, worker and per-account layout store, with no SSH sockets.
  assert.equal(await evaluate('sessions.size'), 0);
  await evaluate(`(async () => {
    const original = request;
    globalThis.testSplit = { logins:0, inputs:[], host:workspace.hosts[0] };
    request = async (op, payload, ...rest) => {
      if (op === 'connect') { testSplit.logins++; return { workspace }; }
      if (op === 'input') { testSplit.inputs.push(payload); return true; }
      if (op === 'disconnect' || op === 'resize') return {};
      if (op === 'monitor') throw new Error('Unexpected sampling');
      return original(op, payload, ...rest);
    };
    testSplit.cleanup = async () => {
      try {
        resetTerminalTools();
        closeTerminalActions();
        for (const id of [...sessions.keys()]) await closeSession(id, false);
        await setHostProduction(testSplit.host, false);
        await layoutWrites;
      } finally { request = original; delete globalThis.testSplit; }
    };
    await connectHost(testSplit.host.id);
    testSplit.first = sessions.get(activeSession);
    testSplit.first.terminal.writeln('fixture first');
    testSplit.first.terminal.writeln('fixture second');
  })()`);
  try {
    await assertTerminalFits(evaluate, 1);
    const [width, height] = window.getContentSize();
    window.setContentSize(width - 68, height - 52);
    await assertTerminalFits(evaluate, 1);
    window.setContentSize(width, height);
    await assertTerminalFits(evaluate, 1);
    const openMenu = async index => {
      await evaluate(`$('.tab.active .tab-options').click(); $('#tab-menu [data-menu="${index}"]').click()`);
    };
    await openMenu(0);
    await waitFor("$('#editor-dialog').open && !!$('#tab-name')");
    await evaluate("$('#tab-name').value = 'Build logs'; $('#editor-form').requestSubmit()");
    await waitFor("!$('#editor-dialog').open && testSplit.first.tabName === 'Build logs'");
    await openMenu(1);
    await waitFor("!!$('.tab.pinned')");
    await openMenu(2);
    await waitFor("sessions.size === 2 && sessions.get(activeSession).status === 'connected'");
    await evaluate("showSession(testSplit.first.id); $('[data-action=splitColumns]').click()");
    await waitFor("$('#editor-dialog').open && $('#split-target')?.value.startsWith('tab:')");
    await evaluate("$('#editor-form').requestSubmit()");
    await waitFor("!$('#editor-dialog').open && $('#terminals').dataset.split === 'columns'");
    await waitFor("testSplit.first.terminal.cols > 1 && testSplit.first.terminal.cols < 80 && testSplit.first.terminal.rows > 2");
    await assertTerminalFits(evaluate, 2);
    assert.ok(await evaluate(`(() => {
      const [a, b] = [...sessions.values()].map(s => s.pane.getBoundingClientRect());
      return a.width > 100 && b.width > 100 && a.right <= b.left + 1;
    })()`));
    await evaluate("testSplit.first.pane.querySelector('.pane-heading').click()");
    await waitFor("activeSession === testSplit.first.id");
    await evaluate("setHostProduction(testSplit.host, true)");
    await waitFor("!!$('.tab.pinned .production-badge')");
    await evaluate(`void guardedTerminalPaste(testSplit.first, 'private-text')`);
    await waitFor("$('#confirm-dialog').open");
    assert.doesNotMatch(await evaluate("$('#confirm-description').textContent"), /private-text/);
    await evaluate("$('#confirm-cancel').click(); document.dispatchEvent(new KeyboardEvent('keydown', {code:'KeyF',shiftKey:true,ctrlKey:!isMacOS,metaKey:isMacOS}))");
    await waitFor("!!$('#terminal-search-input')");
    await evaluate("$('#terminal-search-input').value = 'fixture'; $('#terminal-search-input').dispatchEvent(new Event('input'))");
    await waitFor("$('#terminal-search-count')?.textContent === '1 / 2'");
    await captureCurrentPage(window, 'terminal-layout.png');
    await evaluate("closeTerminalSearch(); $('[data-action=splitRows]').click()");
    await waitFor("$('#terminals').dataset.split === 'rows'");
    await evaluate("for (let i = 0; i < 2; i++) $('#split-handle').dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp'}))");
    await assertTerminalFits(evaluate, 2);
    assert.ok(await evaluate(`(() => {
      const [a, b] = [...sessions.values()].map(s => s.pane.getBoundingClientRect());
      return a.height > 60 && a.height < b.height && a.bottom <= b.top + 1;
    })()`));
    await evaluate("$('#monitor-button').click()");
    await waitFor("$('#server-monitor')?.open");
    await evaluate("closeServerMonitor(); $('[data-action=broadcast]').click()");
    await waitFor("$('#broadcast-dialog')?.open");
    assert.equal(await evaluate("$('#broadcast-preview').disabled && !$('#broadcast-dialog input:checked')"), true);
    await evaluate(`
      $('#broadcast-command').value = 'pwd';
      $('#broadcast-dialog input[data-target="0"]').click();
      $('#broadcast-preview').click()
    `);
    await waitFor("$('#broadcast-send')?.disabled && !!$('#broadcast-production-confirm')");
    assert.equal(await evaluate("testSplit.inputs.length"), 0);
    await evaluate("$('#broadcast-production-confirm').click(); $('#broadcast-send').click()");
    await waitFor("!!$('#broadcast-results [data-state=queued]')");
    assert.ok(await evaluate("testSplit.inputs.length === 1 && testSplit.inputs[0].sessionId === testSplit.first.id && testSplit.inputs[0].data === 'pwd\\r'"));
    await evaluate("testSplit.inputs.length = 0; closeTerminalActions(); document.dispatchEvent(new KeyboardEvent('keydown', {code:'KeyP',shiftKey:true,ctrlKey:!isMacOS,metaKey:isMacOS}))");
    await waitFor("$('#command-palette')?.open");
    await evaluate("closeTerminalActions()");
    assert.ok(await evaluate(`(async () => {
      await layoutWrites;
      const snapshot = await request('terminalLayout', {action:'read'});
      for (const id of [...sessions.keys()]) await closeSession(id, false);
      restoreTerminalLayout(snapshot);
      const first = [...sessions.values()][0];
      showSession(first.id);
      return first.pinned && first.tabName === 'Build logs' && first.split?.direction === 'rows'
        && first.split.ratio === 40 && [...sessions.values()].every(s => s.status === 'closed')
        && testSplit.logins === 2 && !testSplit.inputs.length && isProductionHost(first.host);
    })()`));
  } finally {
    await evaluate('testSplit.cleanup()');
  }
}

async function exerciseSftpTools(window, evaluate, waitFor) {
  // Run the actual UI with synthetic listings and an in-memory transport. No local browsing or real SSH writes.
  await evaluate(`(() => {
    const original = request;
    const entries = [
      {name:'deploy', directory:true, size:0},
      {name:'empty', directory:true, size:0},
      {name:'notes.txt', size:18},
      {name:'build.log', size:239091},
      {name:'.hidden', size:12},
      {name:'link', link:true, size:12}
    ];
    const listing = path => ({path, parent:'/', entries:entries.map(item=>({...item, path:path+'/'+item.name, modified:'2026-09-10T10:30:00Z'}))});
    const remote = listing('/srv/remote');
    const fake = globalThis.fileTest = { writes:[], transfers:[] };
    const host = workspace.hosts[0];
    Object.assign(sftpState, {hostId:host.id, target:connectionSnapshot(host), sessionId:'synthetic-session'});
    Object.assign(sftpState.local, {initialized:true, listing:listing('/fixture')});
    sftpState.remote.listing = remote;
    const stamp = {directory:false, size:18, owner:1000, group:1000, mode:'644'};
    request = async (op, data, ...rest) => {
      if (op === 'sftpList') return remote;
      if (op === 'sftpCheckpoints') return [];
      if (op === 'sftpPlaces') return {favorites:data.action === 'pin' ? [data.path] : [],recent:[data.path],remember:true};
      if (op === 'sftpEditor') {
        if (['read','permissions'].includes(data.action))
          return {ticket:'fake',stamp,text:'<em>demo</em>\\n',bom:false,eol:'LF'};
        fake.writes.push(data);
        return {cleanup:true};
      }
      if (op === 'sftpTransfer') {
        fake.transfers.push(data);
        return {id:'task1',sessionId:data.sessionId,name:'deploy',status:'queued',direction:data.direction, directory:true};
      }
      if (op.startsWith('sftp')) throw new Error('Unexpected synthetic operation: ' + op);
      return original(op, data, ...rest);
    };
    fake.cleanup = () => {
      resetSftpConnection();
      sftpState.sessionId = null;
      for (const pane of [sftpState.local,sftpState.remote]) {
        pane.listing = null;
        pane.initialized = false;
        pane.selected.clear();
      }
      sftpState.jobs.clear();
      request = original;
      delete globalThis.fileTest;
      showView('hosts');
    };
    showView('sftp');
  })()`);
  try {
    await evaluate("$('[data-sftp-places=remote]').click()");
    await waitFor("$('[data-place-action=favorite]')?.disabled === false");
    await evaluate("$('[data-place-action=favorite]').click()");
    await waitFor("!!$('[data-sftp-places=remote].pinned')");
    await evaluate("$('[data-place-action=close]').click(); $('#sftp-remote [data-field=size]').click()");
    assert.equal(await evaluate("$('#sftp-remote .sftp-file-row:nth-child(3)').dataset.sftpEntry"), '/srv/remote/build.log');
    const select = `$('[data-sftp-entry="/srv/remote/notes.txt"]').click()`;
    await evaluate(select);
    await evaluate("$('[data-action=sftpEditFile]').click()");
    await waitFor("!!$('#sftp-text')");
    assert.equal(await evaluate("$('#sftp-text').value"), '<em>demo</em>\n');
    await evaluate("$('#sftp-text').value = 'new text'; $('#sftp-text').dispatchEvent(new Event('input', {bubbles:true})); $('[data-editor-save]').click()");
    await waitFor("$('#confirm-dialog').open");
    assert.equal(await evaluate("fileTest.writes.length"), 0);
    await evaluate("$('#confirm-accept').click()");
    await waitFor("!$('#sftp-editor') && !sftpState.remote.busy && fileTest.writes.length === 1");
    assert.equal(await evaluate("fileTest.writes[0].text"), 'new text');
    await evaluate(select);
    await evaluate("$('[data-action=sftpPermissions]').click()");
    await waitFor("$('#sftp-mode')?.value === '644'");
    await captureCurrentPage(window, 'sftp-permissions.png');
    await evaluate("$('#sftp-mode').value = '640'; $('#sftp-mode').dispatchEvent(new Event('input', {bubbles:true})); $('[data-editor-save]').click()");
    await waitFor("$('#confirm-dialog').open");
    await evaluate("$('#confirm-cancel').click()");
    assert.equal(await evaluate("fileTest.writes.length"), 1);
    await evaluate("$('[data-editor-close]').click()");
    await waitFor("$('#confirm-dialog').open");
    await evaluate("$('#confirm-accept').click()");
    await waitFor("!$('#sftp-editor')");
    await evaluate(`$('[data-sftp-entry="/fixture/deploy"]').click(); $('#sftp-local [data-action=sftpTransfer]').click()`);
    await waitFor("$('#confirm-dialog').open");
    assert.equal(await evaluate("fileTest.transfers.length"), 0);
    await evaluate("$('#confirm-accept').click()");
    await waitFor("$('#sftp-conflict')?.open");
    await evaluate("$('[data-sftp-conflict=rename]').click()");
    await waitFor("sftpState.jobs.size === 1");
    assert.equal(await evaluate("fileTest.transfers[0].conflict"), 'rename');
    assert.equal(await evaluate("fileTest.transfers[0].directory"), true);
    await evaluate(`(() => {
      const job = sftpState.jobs.get('task1');
      onSftpProgress({...job,status:'running',bytes:1024,total:102400,filesDone:1,filesTotal:7});
      sftpState.jobs.get('task1').sample.at -= 1000;
      onSftpProgress({...job,status:'running',bytes:30720,total:102400,filesDone:3,filesTotal:7});
    })()`);
    await waitFor("$('.sftp-rate')?.textContent.includes('/s')");
    assert.ok(await evaluate("$('[data-action=sftpPermissions]').disabled && $('.sftp-job-status').innerText.includes('3/7')"));
    await captureCurrentPage(window, 'sftp-workspace.png');
    const [width, height] = window.getContentSize();
    try {
      window.setContentSize(960, 720);
      await evaluate("uiLanguage='zh-CN'; renderSftp()");
      await waitFor("$('#sftp-local .sftp-file-columns').innerText.includes('名称')");
      assert.ok(await evaluate("[...document.querySelectorAll('.sftp-pane-footer')].every(node => node.scrollWidth <= node.clientWidth + 1)"));
      await captureCurrentPage(window, 'sftp-compact.png');
    } finally {
      window.setContentSize(width, height);
      await evaluate("uiLanguage='en'");
    }
  } finally {
    await evaluate('fileTest.cleanup()');
  }
}

async function exerciseForwarding(window, evaluate, waitFor) {
  // The credential test deliberately cancels the only SSH login. Simulate just that tab's
  // transport to exercise the real xterm, toolbar, native dialog and forms without opening sockets.
  assert.equal(await evaluate('sessions.size'), 0);
  await evaluate(`(async () => {
    const original = request;
    let id;
    let forwards = [{ localPort: 15432, remoteHost: 'db.example.test', remotePort: 5432 }];
    request = async (op, payload, ...rest) => {
      if (op === 'connect' && payload.hostId === workspace.hosts[0].id && !id) {
        id = payload.sessionId;
        return { workspace };
      }
      if (id && payload?.sessionId === id) {
        if (['resize', 'input', 'disconnect'].includes(op)) return {};
        if (op === 'forwardTemplates') return { templates: [] };
        if (op !== 'forwarding') throw new Error('Unexpected synthetic operation: ' + op);
        const { action, localPort, remoteHost, remotePort } = payload;
        if (action === 'start') forwards.push({ localPort, remoteHost, remotePort });
        else if (action === 'stop') forwards = forwards.filter(item => item.localPort !== localPort);
        else if (action !== 'list') throw new Error('Unexpected forwarding action: ' + action);
        return { forwards: structuredClone(forwards) };
      }
      return original(op, payload, ...rest);
    };
    globalThis.removeTestTerminal = async () => {
      try { if (id) await closeSession(id, false); }
      finally { request = original; delete globalThis.removeTestTerminal; }
    };
    await connectHost(workspace.hosts[0].id);
  })()`);
  try {
    assert.equal(await evaluate("$('#forwarding-button').disabled"), false);
    await evaluate(`(() => {
      openSnippetLauncher({ name: 'Example', command: 'df {{var:path}} {{var:path}}' });
      const input = $('#var-path');
      input.value = '/var/log';
      input.dispatchEvent(new Event('input'));
    })()`);
    assert.equal(await evaluate("$('#snippet-preview').value"), 'df /var/log /var/log');
    await evaluate("$('#editor-dialog').close()");
    await waitFor("$('#var-path').value === '' && $('#snippet-preview').value === ''");
    await evaluate("$('#forwarding-button').click()");
    await waitFor("$('#forwarding-dialog')?.open && $('[data-stop-port=\"15432\"]') !== null");
    await evaluate(`(() => {
      const form = $('#forwarding-dialog form');
      form.elements.localPort.value = '18080';
      form.elements.remoteHost.value = '::1';
      form.elements.remotePort.value = '8080';
      form.requestSubmit();
    })()`);
    await waitFor("$('#forwarding-dialog').querySelectorAll('[data-stop-port]').length === 2");
    const text = await evaluate("$('#forwarding-dialog').innerText");
    assert.match(text, /127\.0\.0\.1:15432/);
    assert.match(text, /\[::1\]:8080/);
    assert.doesNotMatch(text, /[\u3400-\u9fff]/);
    assert.equal(await evaluate("$('#forwarding-dialog').scrollWidth <= $('#forwarding-dialog').clientWidth + 1"), true);
    await captureCurrentPage(window, 'forwarding.png');
    await evaluate(`$('[data-stop-port="15432"]').click()`);
    await waitFor("$('#forwarding-dialog').querySelectorAll('[data-stop-port]').length === 1");
    assert.doesNotMatch(await evaluate("$('#forwarding-dialog').innerText"), /db\.example\.test/);
  } finally {
    await evaluate('removeTestTerminal()');
  }
  await waitFor("!$('#forwarding-dialog') && !activeSession && sessions.size === 0");
}

clipboard.readText = () => { clipboardReads++; return 'synthetic-clipboard-only'; };
clipboard.writeText = () => { clipboardWrites++; };
dialog.showOpenDialog = async () => { filePickers++; return { canceled: true, filePaths: [] }; };
dialog.showSaveDialog = async () => ({ canceled: false, filePath: reportFile });
const timeout = setTimeout(() => { console.error('Desktop smoke test timed out'); app.exit(1); }, 65000);
dialog.showErrorBox = (_title, message) => { console.error(message); clearTimeout(timeout); app.exit(1); };
app.on('browser-window-created', (_event, window) => {
  window.show = () => {};
  window.webContents.setBackgroundThrottling(false);
  window.webContents.on('console-message', details => { if (details.level === 'error') console.error(details.message); });
  window.webContents.on('did-fail-load', (_failure, code, message) => { console.error(code, message); app.exit(1); });
  window.webContents.once('did-finish-load', async () => {
    try {
      if (window.webContents.getURL() === 'termlume://app/credential.html') {
        for (let attempt = 0; attempt < 100 && !await window.webContents.executeJavaScript("document.getElementById('cancel').textContent.length > 0"); attempt++) await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(await window.webContents.executeJavaScript('typeof require'), 'undefined');
        assert.equal(await window.webContents.executeJavaScript("document.getElementById('secret').type"), 'password');
        assert.equal(await window.webContents.executeJavaScript("document.querySelector('img.badge').decode().then(() => true)"), true);
        assert.equal(await window.webContents.executeJavaScript("document.getElementById('cancel').textContent"), 'Cancel');
        await window.webContents.executeJavaScript("document.getElementById('cancel').click()").catch(error => {
          // 提交取消会立即销毁模态窗口，Electron 可能来不及送回 executeJavaScript 的结果。
          if (!window.isDestroyed() || !/Render frame was disposed/.test(error.message)) throw error;
        });
        return;
      }
      assert.equal(window.webContents.getURL(), 'termlume://app/index.html');
      assert.equal(await window.webContents.executeJavaScript('typeof require'), 'undefined');
      assert.equal(await window.webContents.executeJavaScript('window.termlume.platform'), process.platform);
      for (let attempt = 0; attempt < 100 && !await window.webContents.executeJavaScript('!!authenticationState.issuer'); attempt++) await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(await window.webContents.executeJavaScript('ready'), false);
      assert.equal(await window.webContents.executeJavaScript("document.body.classList.contains('authentication-required')"), true);
      assert.equal(await window.webContents.executeJavaScript("request('workspace').then(() => false, () => true)"), true);
      for (const op of ['paste', 'copy', 'pickKey']) {
        assert.equal(await window.webContents.executeJavaScript(`request('${op}', { text: 'synthetic' }).then(() => false, () => true)`), true, `${op} must require login`);
      }
      assert.equal(clipboardReads + clipboardWrites + filePickers, 0, 'unauthenticated requests must not reach native capabilities');
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('.authentication-brand img').decode().then(() => true)"), true);
      await captureCurrentPage(window, 'login.png');
      await window.webContents.executeJavaScript("document.querySelector('[data-action=accountLogin]').click()");
      for (let attempt = 0; attempt < 100 && !await window.webContents.executeJavaScript('ready'); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(await window.webContents.executeJavaScript('ready'), true);
      assert.equal(await window.webContents.executeJavaScript("request('copy', { text: 'synthetic' })"), true);
      assert.equal(await window.webContents.executeJavaScript("request('paste')"), 'synthetic-clipboard-only');
      assert.equal(await window.webContents.executeJavaScript("request('pickKey')"), null);
      assert.equal(clipboardReads, 1); assert.equal(clipboardWrites, 1); assert.equal(filePickers, 1);
      assert.equal(await window.webContents.executeJavaScript('localeLoadError === null'), true);
      await window.webContents.executeJavaScript("showView('collaboration')");
      for (let attempt = 0; attempt < 100 && !await window.webContents.executeJavaScript('collaborationData !== null || !!collaborationError'); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(await window.webContents.executeJavaScript('collaborationError'), '');
      assert.equal(await window.webContents.executeJavaScript('collaborationData[0].role'), 'owner');
      assert.equal(await window.webContents.executeJavaScript("document.querySelectorAll('.collaboration-tabs button').length"), 8);
      await captureCurrentPage(window, 'workspaces-0.8.png');
      for (const tab of ['members', 'history', 'trash', 'devices', 'activity', 'audit', 'trust']) {
        await window.webContents.executeJavaScript(`collaborationTab = '${tab}'; resetCollaboration(); renderCollaboration()`);
        for (let attempt = 0; attempt < 100 && !await window.webContents.executeJavaScript('collaborationData !== null || !!collaborationError'); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(await window.webContents.executeJavaScript('collaborationError'), '', tab + ' must load through the native API bridge');
        assert.equal(await window.webContents.executeJavaScript("document.querySelector('#page').scrollWidth <= document.querySelector('#page').clientWidth + 2"), true, tab + ' must fit the page');
        if (tab === 'devices') await captureCurrentPage(window, 'devices-0.8.png');
      }
      await window.webContents.executeJavaScript(`collaborationTab = 'workspaces'; collaborationData = [{ id: 'a'.repeat(32), name: '<img src=x onerror=alert(1)>', kind: 'shared', role: 'viewer', canWrite: false, canManage: false }]; renderCollaboration()`);
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('#page img') === null"), true, 'workspace names are escaped');
      await window.webContents.executeJavaScript("settingsSection = 'account'; showView('settings')");
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('[data-collab=export]') !== null && document.querySelector('[data-collab=activityToggle]') !== null"), true);
      await captureCurrentPage(window, 'account-0.8.png');
      const evaluate = expression => window.webContents.executeJavaScript(expression);
      const waitFor = async expression => {
        for (let i = 0; i < 100; i++) {
          if (await evaluate(expression)) return;
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.fail('Timed out waiting for: ' + expression);
      };
      await exerciseWorkspaceDisplay(window, evaluate, waitFor);
      await evaluate("settingsSection = 'connections'; renderSettings()");
      await evaluate("openProfileSync()");
      await waitFor('profileSyncPanel?.dialog.open');
      assert.equal(await evaluate("profileSyncPanel.dialog.querySelectorAll('[data-category]').length"), 4);
      await evaluate('closeProfileSync()');
      assert.equal(await evaluate("$('#connection-keepAliveSeconds').value"), '25');
      await evaluate("$('#auto-reconnect').click()");
      await waitFor('!savingConnectionSettings && connectionSettings.autoReconnect');
      await evaluate("$('#connection-keepAliveSeconds').value = '0'; $('#connection-keepAliveSeconds').dispatchEvent(new Event('change'))");
      await waitFor('!savingConnectionSettings && connectionSettings.keepAliveSeconds === 0');
      assert.equal(await evaluate("request('connectionSettings').then(value => value.keepAliveSeconds)"), 0);
      await captureCurrentPage(window, 'connections.png');
      await evaluate(`(() => {
        const original = request, operations = [];
        request = (op, payload, ...args) => {
          if (op !== 'sshCredentials') return original(op, payload, ...args);
          operations.push(payload);
          return Promise.resolve(payload.action === 'list' ? [{hostId: 'fixture', name: '<em>test</em>', key: true}] : []);
        };
        globalThis.restoreVaultStub = () => {request = original; delete globalThis.restoreVaultStub; return operations;};
        renderSettings();
      })()`);
      await waitFor("!!$('#saved-credentials [data-forget]')");
      assert.equal(await evaluate("$('#saved-credentials em')"), null);
      await evaluate("$('#saved-credentials [data-forget]').click(); $('#confirm-cancel').click()");
      await evaluate("$('#saved-credentials [data-forget]').click(); $('#confirm-accept').click()");
      await waitFor("!$('#saved-credentials [data-forget]')");
      assert.deepEqual(await evaluate('restoreVaultStub()'), [{action:'list', hostId:undefined},{action:'forget', hostId:'fixture'}]);
      await evaluate("$('#connection-defaults').click()");
      await waitFor('!savingConnectionSettings && connectionSettings.autoReconnect && connectionSettings.keepAliveSeconds === 25');
      await evaluate("$('#auto-reconnect').click()");
      await waitFor('!savingConnectionSettings && !connectionSettings.autoReconnect');
      await evaluate("settingsSection = 'about'; renderSettings()");
      assert.equal(await evaluate("$('#desktop-diagnostics h3').textContent"), '诊断与反馈');
      await waitFor("!updateBusy && !!updateState && $('#automatic-updates').checked");
      await evaluate("$('#automatic-updates').click()");
      await waitFor('!updateBusy && !updateState.automatic');
      await captureCurrentPage(window, 'updates.png');

      assert.equal(await window.webContents.executeJavaScript("JSON.stringify(workspace.hosts)"), '[]');
      await window.webContents.executeJavaScript("showView('settings'); settingsSection = 'privacy'; renderSettings();");
      await waitFor("!!$('#clear-clipboard-after') && !!$('#delete-account') && !!$('#check-device-alerts')");
      assert.equal(await evaluate("$('#clear-clipboard-after').value"), "0");
      await evaluate("$('#clear-clipboard-after').value='30'; $('#clear-clipboard-after').dispatchEvent(new Event('change'))");
      await waitFor("!$('#clear-clipboard-after').disabled && $('#clear-clipboard-after').value==='30'");
      assert.equal(await evaluate("request('localSecurity',{action:'status'}).then(s => s.seconds)"), 30);
      const cachePath = await window.webContents.executeJavaScript("document.querySelector('.settings-data-path').textContent");
      assert.ok(cachePath.includes(path.sep + 'accounts' + path.sep));
      assert.ok(cachePath.endsWith(path.sep + 'workspace.json'));
      // 真实后端报错、已经显示的提醒和保存下来的 SFTP 错误都按当前语言渲染。
      await evaluate(`request('connectionSettings', {settings:{}}).then(
        () => { throw new Error('invalid settings accepted'); },
        error => { sftpState.remote.error = error.message; toast(error.message, true); })`);
      const originalMessage = await evaluate("$('#toast').textContent");
      assert.match(originalMessage, /连接设置/);
      for (const language of ['en', 'zh-CN', 'en']) {
        await evaluate("updatePreferences({language:'" + language + "'})");
        const displayed = await evaluate("$('#toast').textContent");
        if (language === 'en') {
          assert.match(displayed, /settings/i);
          assert.doesNotMatch(displayed, /[\u3400-\u9fff]/);
        } else assert.equal(displayed, originalMessage);
        await evaluate("showView('sftp')");
        assert.equal(await evaluate("$('#sftp-remote .sftp-error').textContent"), displayed);
        await evaluate("showView('settings')");
      }
      await evaluate("sftpState.remote.error = ''");
      assert.equal(await window.webContents.executeJavaScript('document.documentElement.lang'), 'en');
      for (const section of ['connections', 'about']) {
        await evaluate("settingsSection = '" + section + "'; renderSettings()");
        if (section === 'connections') await waitFor("$('#saved-credentials').innerText.includes('No saved SSH credentials')");
        assert.doesNotMatch(await evaluate("$('.settings-content').innerText"), /[\u3400-\u9fff]/);
      }
      assert.equal(await evaluate("$('#desktop-diagnostics h3').textContent"), 'Diagnostics and feedback');
      assert.equal(await evaluate("$('[data-report-preview]').hidden"), true);
      await evaluate("$('[data-diagnostics=preview]').click()");
      await waitFor("!$('[data-report-preview]').hidden");
      const review = await evaluate("$('[data-report-preview] p').textContent");
      assert.equal(JSON.parse(review).language, 'en');
      assert.equal(fs.existsSync(reportFile), false);
      await evaluate("$('[data-diagnostics=export]').click()");
      await waitFor("!$('[data-diagnostics=export]').disabled");
      assert.equal(fs.readFileSync(reportFile, 'utf8'), review);
      assert.deepEqual(feedbackPages, []);
      await evaluate("$('[data-diagnostics=feedback]').click()");
      await waitFor("!$('[data-diagnostics=feedback]').disabled");
      assert.deepEqual(feedbackPages, ['https://github.com/JasonZcl/TermLume/issues/new']);
      assert.equal(await window.webContents.executeJavaScript("(async () => JSON.stringify(await request('sftpDefaultLocal')).includes('computer:'))()"), true);
      assert.equal(await window.webContents.executeJavaScript(`(async () => {
        const saved = await request('saveHost', { name: 'Synthetic cancelled host', address: '127.0.0.1', port: 9, username: 'synthetic', authType: 'password', group: 'Test', note: '', privateKeyPath: '' });
        refreshWorkspace(saved);
        try { await request('connect', { hostId: saved.hosts[0].id, sessionId: crypto.randomUUID() }); return false; }
        catch { return true; }
      })()`), true);
      await exerciseRoutes(window, evaluate, waitFor);
      await exerciseForwarding(window, evaluate, waitFor);
      await exerciseTerminalLayout(window, evaluate, waitFor);
      await exerciseSftpTools(window, evaluate, waitFor);
      const context = window.webContents.getLastWebPreferences();
      assert.equal(context.nodeIntegration, false); assert.equal(context.contextIsolation, true); assert.equal(context.sandbox, true);
      await window.webContents.executeJavaScript("settingsSection = 'account'; showView('settings')");
      assert.ok((await window.webContents.executeJavaScript("document.querySelector('.account-details').textContent")).includes('Synthetic <account>'));
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('.account-details account') === null"), true);
      await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.writeFileSync(path.join(root, 'account.png'), (await window.webContents.capturePage()).toPNG());
      await window.webContents.executeJavaScript(`(() => { openEditor(editorHeader('Synthetic private editor', '') + '<input value="synthetic-private-draft">' + editorFooter('Confirm'), async () => {}); globalThis.syntheticPendingConfirmation = confirmAction('Synthetic confirmation', 'synthetic-private-description'); return true; })()`);
      await window.webContents.executeJavaScript("request('authLogout').then(result => receiveAuthentication(result.authentication))");
      assert.equal(await window.webContents.executeJavaScript('ready'), false);
      assert.equal(await window.webContents.executeJavaScript('workspace.hosts.length'), 0);
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('#editor-form').children.length"), 0);
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('#confirm-description').textContent"), '');
      assert.equal(await window.webContents.executeJavaScript('globalThis.syntheticPendingConfirmation'), false);
      for (const op of ['paste', 'copy', 'pickKey']) {
        assert.equal(await window.webContents.executeJavaScript(`request('${op}', { text: 'synthetic' }).then(() => false, () => true)`), true, `${op} must remain protected after logout`);
      }
      assert.equal(clipboardReads, 1); assert.equal(clipboardWrites, 1); assert.equal(filePickers, 1);
      const otherButton = "document.querySelector('[data-action=accountLoginOther]')";
      assert.equal(await window.webContents.executeJavaScript(otherButton + '.textContent'), 'Sign in with another account');
      const beforeSwitch = oidc.requests.length;
      oidc.setBehavior({ expectLoginPrompt: true, deny: true });
      await window.webContents.executeJavaScript(otherButton + '.click()');
      for (let attempt = 0; attempt < 100 && await window.webContents.executeJavaScript('loginPending'); attempt++) await new Promise(resolve => setTimeout(resolve, 50));
      const switchPaths = oidc.requests.slice(beforeSwitch).map(request => request.path);
      assert.ok(switchPaths.includes('/oauth/authorize'));
      assert.ok(!switchPaths.includes('/oauth/token'), 'Declined sign-in must not attempt a token exchange');
      assert.equal(await window.webContents.executeJavaScript('!loginPending && !ready && !authenticationState.isAuthenticated && !!authenticationError'), true);
      assert.equal(await window.webContents.executeJavaScript("request('workspace').then(() => false, () => true)"), true);
      assert.deepEqual(oidc.browserErrors, []);
      completed = true;
      clearTimeout(timeout);
      console.log(`PASS: isolated Electron login gate, browser callback, account, logout, sandbox, localization, workspace administration, terminal layout, search, actions, SFTP tools and native credentials (${root})`);
      window.close();
    } catch (error) { console.error(error); clearTimeout(timeout); app.exit(1); }
  });
});
app.on('quit', () => { if (!completed) process.exitCode = 1; });
(async () => {
  oidc = await createOidcFixture();
  process.env.TERMLUME_IAM_ISSUER = oidc.issuer;
  process.env.TERMLUME_IAM_CLIENT_ID = 'termlume-desktop';
  process.env.TERMLUME_IAM_REDIRECT_URI = await oidc.callbackUri();
  process.env.TERMLUME_WORKSPACE_API_URL = oidc.issuer;
  shell.openExternal = async raw => {
    if (raw.startsWith('https://github.com/')) { feedbackPages.push(raw); return; }
    await oidc.openBrowser(raw);
  };
  app.on('quit', () => { void oidc.close(); });
  require('../main.cjs');
})().catch(error => { console.error(error); app.exit(1); });
