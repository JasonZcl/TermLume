'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { Backend } = require('../backend.cjs');
const { createOidcFixture } = require('../../tests/oidc-fixture.cjs');

const runtime = (process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux') + '-' + process.arch;
const executable = process.env.TERMLUME_TEST_BACKEND || path.resolve(__dirname, '../backend', runtime, process.platform === 'win32' ? 'TermLume.DesktopBackend.exe' : 'TermLume.DesktopBackend');

async function until(predicate) {
  const end = Date.now() + 12000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Timed out waiting for editor fixture');
    await delay(25);
  }
}

test('SFTP text editor and nonrecursive Unix permissions', { timeout: 100000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-editor-')));
  const remote = path.join(root, 'remote');
  const oidc = await createOidcFixture();
  const fixture = spawn(process.env.TERMLUME_TEST_PYTHON || 'python',
    [path.resolve(__dirname, '../../tests/sftp_editor_fixture.py'), root],
    { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let backend, sessionId, errors = '';
  fixture.stderr.on('data', chunk => { errors += chunk.toString(); });
  fixture.on('error', error => { errors += error.message; });
  const request = (op, payload = {}) => backend.request({ id:crypto.randomUUID(), op, payload });
  const call = async (op, payload) => {
    const reply = await request(op, payload);
    assert.equal(reply.ok, true, op + ' ' + reply.error);
    return reply.result;
  };
  const editor = (action, file, args = {}) => call('sftpEditor', {sessionId, action, path:'/' + file, ...args});
  const reject = async (action, file, args = {}) => {
    const result = await request('sftpEditor', {sessionId, action, path:'/' + file, ...args});
    assert.equal(result.ok, false, action + ' unexpectedly succeeded for ' + file);
    return result.error;
  };
  const local = file => path.join(remote, file);
  const stages = () => fs.readdirSync(remote).filter(name => name.startsWith('.termlume-edit-'));
  const save = (ticket, text) => ({ticket, text, confirmed:true});
  try {
    const port = path.join(root, 'port.txt');
    await until(() => {
      if (errors || fixture.exitCode !== null) throw new Error(errors || 'Editor fixture stopped');
      return fs.existsSync(port) && Number(fs.readFileSync(port, 'utf8')) > 0;
    });
    const env = {
      TERMLUME_IAM_ISSUER:oidc.issuer, TERMLUME_IAM_CLIENT_ID:'termlume-desktop',
      TERMLUME_IAM_REDIRECT_URI:await oidc.callbackUri(), TERMLUME_WORKSPACE_API_URL:oidc.issuer
    };
    const original = Object.keys(env).map(key => [key, process.env[key]]);
    Object.assign(process.env, env);
    try {
      backend = new Backend(executable, path.join(root, 'workspace'), () => {}, async (op, payload) => {
        if (op === 'openBrowser') {
          assert.equal(new URL(payload.url).origin, oidc.issuer);
          await oidc.openBrowser(payload.url);
          return true;
        }
        if (op === 'credential') return 'test-only';
        if (op === 'trustHost') return true;
        throw new Error('Unexpected dialog ' + op);
      }, () => {});
    } finally {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    await call('authLogin');
    await call('workspace');
    const profile = { address:'127.0.0.1', port:Number(fs.readFileSync(port, 'utf8')), username:'sftp',
      name:'Editor', group:'Loopback', authType:'password', note:'', privateKeyPath:'' };
    await call('saveGroup', {name:profile.group});
    const host = (await call('saveHost', profile)).hosts[0];
    const connect = async () => { sessionId = (await call('sftpConnect', {hostId:host.id, expectedTarget:host})).sessionId; };
    await connect();
    await t.test('BOM, newline styles, permissions and ownership survive replacement', async () => {
      for (const [eol, newline, prefix] of [['CRLF','\r\n','\ufeff'], ['CR','\r',''], ['LF','\n','']]) {
        fs.writeFileSync(local(eol), prefix + '原始' + newline + 'abc');
        const item = await editor('read', eol);
        assert.equal(item.text, '原始\nabc');
        assert.equal(item.eol, eol);
        assert.equal(item.bom, !!prefix);
        assert.equal(item.stamp.mode, '640');
        assert.deepEqual(await editor('save', eol, save(item.ticket, '新内容\n🙂\n')), {cleanup:true});
        assert.equal(fs.readFileSync(local(eol), 'utf8'), prefix + '新内容' + newline + '🙂' + newline);
        const { stamp } = await editor('permissions', eol);
        assert.deepEqual([stamp.mode, stamp.owner, stamp.group], ['640',123,456]);
        await reject('save', eol, save(item.ticket, 'stale'));
      }
      assert.deepEqual(stages(), []);
    });
    await t.test('strict reads and writes reject invalid UTF-8, controls, large files, links and unconfirmed changes', async () => {
      for (const [name, value] of [['binary',Buffer.from([0,13])], ['invalid',Buffer.from([0xc0,0x80])], ['large','a'.repeat(262145)], ['link','abc']]) {
        fs.writeFileSync(local(name), value);
        await reject('read', name);
      }
      await reject('permissions', 'link');
      await reject('read', '../port.txt');
      fs.writeFileSync(local('empty'), '');
      const { ticket } = await editor('read', 'empty');
      await reject('save', 'empty', {ticket,text:'no confirm'});
      await reject('save', 'empty', save(ticket, '\u0000'));
      await reject('save', 'empty', save(ticket, '您'.repeat(90000)));
      await reject('save', 'binary', save(ticket,'other'));
      assert.equal(fs.statSync(local('empty')).size, 0);
      for (const [name, value] of [['mixed','a\nb\r\n'], ['special','abc'], ['readonly.txt','def']]) {
        fs.writeFileSync(local(name), value);
        const before = await editor('read', name);
        await reject('save', name, save(before.ticket, 'xyz'));
        assert.equal(fs.readFileSync(local(name), 'utf8'), value);
      }
      assert.deepEqual(stages(), []);
    });
    await t.test('same-size same-time content changes, stale modes and previous sessions invalidate tickets', async () => {
      const file = local('version');
      fs.writeFileSync(file, 'first');
      const time = new Date(1700000000000);
      fs.utimesSync(file, time, time);
      const rev = await editor('read','version');
      fs.writeFileSync(file, 'other');
      fs.utimesSync(file, time, time);
      await reject('save', 'version', save(rev.ticket,'should not overwrite'));
      const perms = await editor('permissions','version');
      fs.appendFileSync(file, ' file');
      await reject('chmod','version',{ticket:perms.ticket,confirmed:true,mode:'600'});
      const next = await editor('read','version');
      await call('sftpDisconnect', {sessionId});
      await connect();
      await reject('save','version',save(next.ticket,'different connection'));
      assert.equal(fs.readFileSync(file,'utf8'), 'other file');
    });
    await t.test('chmod is nonrecursive, octal only and ordinary modes only', async () => {
      fs.mkdirSync(local('dir'));
      fs.writeFileSync(local('dir/file'), 'cfg');
      const { ticket } = await editor('permissions','dir');
      await reject('chmod','dir',{ticket,mode:'700'});
      for (const mode of ['1777','7777','888','-1','0755','rwx',700])
        await reject('chmod','dir',{ticket,mode,confirmed:true});
      await editor('chmod','dir',{ticket,mode:'701',confirmed:true});
      assert.equal((await editor('permissions','dir')).stamp.mode, '701');
      const file = await editor('permissions','dir/file');
      assert.equal(file.stamp.mode,'640');
      await editor('chmod','dir/file',{ticket:file.ticket,mode:'604',confirmed:true});
      const read = await editor('read','dir/file');
      await editor('save','dir/file',save(read.ticket,'new'));
      assert.equal((await editor('permissions','dir/file')).stamp.mode,'604');
      const special = await editor('permissions','special');
      assert.equal(special.stamp.mode,'4640');
      await reject('chmod','special',{ticket:special.ticket,mode:'600',confirmed:true});
    });
    await t.test('successful edits log only the operation, without paths, tickets or content', async () => {
      const filename = 'secret-draft-test.txt', content = 'sample-only-text-4567';
      fs.writeFileSync(local(filename),'old');
      const snapshot = await editor('read',filename);
      await editor('save', filename, save(snapshot.ticket,content));
      const entries = (await call('logs')).entries.filter(e => e.event === 'sftp.fileChanged');
      assert.ok(entries.some(e => e.details.operation === 'save'));
      assert.ok(entries.some(e => e.details.operation === 'chmod'));
      for (const value of [filename,content,snapshot.ticket]) assert.ok(!JSON.stringify(entries).includes(value));
    });

    await t.test('staging and commit failures keep the original file', async () => {
      fs.writeFileSync(local('safe'), 'unchanged');
      for (const trigger of ['deny-chmod','fail-commit']) {
        const rev = await editor('read','safe');
        fs.writeFileSync(path.join(root,trigger),'');
        try { await reject('save','safe',save(rev.ticket,'replacement')); }
        finally { fs.unlinkSync(path.join(root,trigger)); }
        assert.equal(fs.readFileSync(local('safe'),'utf8'), 'unchanged');
        assert.deepEqual(stages(), []);
      }
    });
    await t.test('unexpected creation during commit leaves the new target and original backup intact', async () => {
      fs.writeFileSync(local('collision'), 'original');
      const rev = await editor('read','collision');
      fs.writeFileSync(path.join(root,'race-commit'),'');
      await reject('save','collision',save(rev.ticket,'draft'));
      assert.equal(fs.readFileSync(local('collision'),'utf8'),'concurrent creation');
      assert.equal(fs.readFileSync(local('.termlume-edit-' + rev.ticket + '/original.bak'),'utf8'),'original');
    });
  } finally {
    if (backend && !backend.stopped) {
      await request('authLogout').catch(() => {});
      await backend.close().catch(() => {});
      await until(() => backend.stopped).catch(() => backend.child.kill());
    }
    fixture.stdin.end('stop\n');
    await until(() => fixture.exitCode !== null || fixture.signalCode !== null).catch(() => fixture.kill());
    await oidc.close();
    await fs.promises.rm(root, {recursive:true, force:true, maxRetries:3});
  }
});
