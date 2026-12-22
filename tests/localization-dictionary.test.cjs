'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const english = require('../TermLume.Windows/Web/locales/en.json');

async function translations() {
  const context = vm.createContext({
    document: {
      body: { dataset: {} }, documentElement: {}, querySelectorAll: () => [],
      createTreeWalker: () => ({ nextNode: () => false })
    },
    window: {}, NodeFilter: { SHOW_TEXT: 4 },
    fetch: async () => ({ ok: true, json: async () => english })
  });
  for (const file of ['platform.js', 'i18n.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web', file), 'utf8'), context);
  }
  await vm.runInContext('localeReady', context);
  return context;
}

test('English messages preserve the numbered values used by native and web dialogs', () => {
  const placeholders = value => (value.match(/\{\d+\}/g) ?? []).sort();
  for (const [key, value] of Object.entries(english)) {
    assert.equal(typeof value, 'string', key);
    assert.deepEqual(placeholders(value), placeholders(key), key);
  }
});

test('About distinguishes a published release without an installer from an up-to-date client', async () => {
  const context = await translations();
  context.document.addEventListener = () => {};
  context.escapeHtml = String;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/updates.js'), 'utf8'), context);
  const card = state => {
    context.snapshot = state;
    return vm.runInContext('updateState = snapshot; desktopUpdateSettings()', context);
  };
  const missing = { status: 'missing', unavailableVersion: '0.16.0', available: null };
  assert.match(card(missing), /TermLume 0\.16\.0 已发布，暂未提供适用于此设备的安装包。/);
  assert.doesNotMatch(card(missing), /当前已是最新版本|data-update="(?:open|skip)"/);
  context.setUiLanguage('en');
  assert.match(card(missing), /TermLume 0\.16\.0 has been released, but there’s no installer for this device yet\./);
  assert.match(card({ status: 'current' }), /You’re up to date\./);
  assert.match(card({ status: 'available', available: { version: '0.16.0', asset: 'TermLume-0.16.0-win-x64-Setup.exe' } }),
    /data-update="open"/);
});

test('About exposes only allowed delivery actions, with localized progress and retry', async () => {
  const context = await translations();
  context.document.addEventListener = () => {};
  context.escapeHtml = text => String(text).replaceAll('<', '&lt;');
  context.$ = () => null;
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../TermLume.Windows/Web/updates.js'), 'utf8'), context);
  const render = delivery => {
    context.snapshot = { status: 'available', channel: 'preview', delivery,
      available: { version: '0.18.0-rc.1', asset: 'TermLume-0.18.0-rc.1-win-x64-Setup.exe', notes: '<img onerror=alert(1)>' } };
    return vm.runInContext('updateState = snapshot; desktopUpdateSettings()', context);
  };
  for (const delivery of ['browser', 'unsigned', 'checksum']) {
    const card = render(delivery);
    assert.match(card, /data-update="open"/);
    assert.doesNotMatch(card, /data-update="(?:download|install)"|<img/);
  }
  assert.match(render('failed'), /重试下载/);
  assert.match(render('ready'), /data-update="install"/);
  assert.doesNotMatch(render('invalid'), /data-update="install"/);
  context.setUiLanguage('en');
  assert.match(render('invalid'), /Installation is blocked/);
  assert.match(render('download'), /Download update/);
  assert.match(render('download'), /value="preview" selected>Preview/);
  vm.runInContext("updateProgress = { version: '0.18.0-rc.1', percent: 0 }; updateBusy = true;", context);
  context.showUpdateProgress({ version: 'unrelated-version', received: 3, total: 4 });
  assert.match(render('download'), /Downloading 0%/);
  context.showUpdateProgress({ version: '0.18.0-rc.1', received: 3, total: 4 });
  assert.match(render('download'), /Downloading 75%/);
  assert.match(render('download'), /data-update="cancel">Cancel download/);
  context.showUpdateProgress({ version: '0.18.0-rc.1', received: 4, total: 4 });
  assert.match(render('download'), /Verifying the installer and publisher signature/);
});

test('form validation uses the application language and keeps the numeric limits intact', async () => {
  const { validationHint, setUiLanguage } = await translations();
  for (const [state, field, key, value] of [
    ['valueMissing', { tagName: 'SELECT' }, '请选择一项。'],
    ['valueMissing', { tagName: 'INPUT' }, '请填写此项。'],
    ['badInput', { type: 'number' }, '请输入有效的数字。'],
    ['rangeUnderflow', { min: '1024' }, '请输入不小于 {0} 的值。', '1024'],
    ['rangeOverflow', { max: '65535' }, '请输入不大于 {0} 的值。', '65535'],
    ['stepMismatch', { type: 'number', step: '1' }, '请输入整数。'],
    ['typeMismatch', { type: 'email' }, '请输入有效的电子邮箱地址。']
  ]) {
    const input = { ...field, validity: { [state]: true }, validationMessage: 'External system text' };
    for (const language of ['zh-CN', 'en', 'zh-CN']) {
      setUiLanguage(language);
      assert.equal(validationHint(input), (language === 'en' ? english[key] : key).replace('{0}', value));
    }
  }
});

test('the same error, confirmation and activity keys follow live language changes', async () => {
  const { t, setUiLanguage } = await translations();
  const messages = [
    '另一个 TermLume 实例正在使用登录会话，请先关闭该实例。',
    '无法访问 Windows 凭据管理器。',
    '工作区服务返回了无效数据。',
    '记录不存在或无权访问。',
    '邀请码无效、已使用或已过期。',
    '远端记录已删除或更改，无法重放这些操作。请先导出本机草稿，再放弃待同步修改。',
    '连接方式或主机信息已变化，请重新确认主机的连接方式。',
    '本地端口已被占用或无法监听，请更换端口。',
    'SFTP 文件传输失败。',
    '核验并采用服务器指纹',
    '继续',
    '已核验并采用工作区指纹参考。',
    '工作区成员权限已更新。'
  ];
  for (const language of ['zh-CN', 'en', 'zh-CN']) {
    setUiLanguage(language);
    for (const key of messages) {
      if (language === 'en') {
        assert.match(t(key), /[A-Za-z]/, key);
        assert.doesNotMatch(t(key), /\p{Script=Han}/u, key);
      } else assert.equal(t(key), key);
    }
  }
});

test('trust confirmations translate labels and preserve the original host identity', async () => {
  const { t, setUiLanguage } = await translations();
  const key = '请通过可信渠道核验下列指纹，再保存到本机。\n\n{0}:{1}\n算法：{2}\n指纹：{3}\n\n账号中的参考记录不会自动成为本机信任；已有信任不能直接覆盖。';
  const values = ['测试主机.example', 2222, 'ssh-ed25519', 'SHA256:sample+test/A'];
  setUiLanguage('en');
  const text = t(key, ...values);
  assert.ok(text.includes('测试主机.example:2222\nAlgorithm: ssh-ed25519\nFingerprint: SHA256:sample+test/A'));
  assert.doesNotMatch(text, /\{\d+\}/);
  setUiLanguage('zh-CN');
  assert.ok(t(key, ...values).includes('测试主机.example:2222\n算法：ssh-ed25519\n指纹：SHA256:sample+test/A'));
});
