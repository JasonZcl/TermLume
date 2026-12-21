'use strict';

(async () => {
  const data = await window.credential.initialize();
  const english = data.language === 'en';
  const text = (chinese, translation) => english ? translation : chinese;
  const element = id => document.getElementById(id);
  const exit = data.mode === 'exit';
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  element('title').textContent = data.title;
  element('description').textContent = exit ? text('退出将断开所有连接并取消未完成的传输，工作空间配置会保留。', 'Quitting disconnects sessions and cancels unfinished transfers. Your saved workspace is kept.') : data.endpoint;
  element('label').textContent = data.key ? text('私钥口令', 'Private key passphrase') : text('登录密码', 'Login password');
  if (!exit && !data.key && data.retry === true) {
    const warning = document.createElement('span');
    warning.className = 'password-retry';
    warning.textContent = text('服务器拒绝了密码，请重新输入。', 'The server rejected the password. Please try again.');
    element('label').append(warning);
  }
  element('secret').placeholder = data.key ? text('未加密私钥可留空', 'Leave empty for an unencrypted key') : text('输入 SSH 登录密码', 'Enter your SSH password');
  element('privacy').textContent = text('仅用于此次连接，密码和口令不会保存到磁盘。', 'Used for this connection only. Passwords are never saved to disk.');
  const capsLock = document.createElement('span');
  capsLock.className = 'caps-lock'; capsLock.hidden = true;
  capsLock.textContent = text('大写锁定已开启，请留意密码大小写。', 'Caps Lock is on. Check your password capitalization.');
  capsLock.setAttribute('role', 'status');
  element('privacy').before(capsLock);
  for (const type of ['keydown', 'keyup']) element('secret').addEventListener(type, event => { capsLock.hidden = !event.getModifierState('CapsLock'); });
  element('cancel').textContent = exit ? text('继续使用', 'Keep working') : text('取消', 'Cancel');
  element('submit').textContent = exit ? text('断开并退出', 'Disconnect and quit') : text('连接', 'Connect');
  element('reveal').textContent = text('显示', 'Show');
  element('reveal').addEventListener('click', () => {
    const visible = element('secret').type === 'password';
    element('secret').type = visible ? 'text' : 'password';
    element('reveal').textContent = visible ? text('隐藏', 'Hide') : text('显示', 'Show');
    element('reveal').setAttribute('aria-pressed', String(visible));
  });
  const finish = async value => {
    if (element('submit').disabled) return;
    element('submit').disabled = element('cancel').disabled = true;
    element('secret').value = '';
    element('prompt-error').hidden = true;
    try { await window.credential.submit(value); }
    catch {
      if (value === null) return window.close();
      element('cancel').disabled = element('submit').disabled = false;
      element('secret').type = 'password';
      element('reveal').textContent = text('显示', 'Show');
      element('reveal').setAttribute('aria-pressed', 'false');
      element('prompt-error').textContent = exit
        ? text('无法确认退出，请重试。', 'Could not confirm quitting. Try again.')
        : text('无法提交凭据，请重新输入。', 'Could not submit credentials. Please enter them again.');
      element('prompt-error').hidden = false;
      (exit ? element('cancel') : element('secret')).focus();
    }
  };
  element('cancel').addEventListener('click', () => finish(null));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); finish(null); } });
  element('form').addEventListener('submit', event => { event.preventDefault(); finish(exit ? 'confirm' : element('secret').value); });
  if (exit) {
    for (const selector of ['#label', '.secret-field', '#privacy']) document.querySelector(selector).hidden = true;
    element('stats').hidden = false;
    for (const [key, label] of [['ssh', 'SSH'], ['sftp', 'SFTP'], ['transfers', text('传输任务', 'Transfers')]]) {
      const stat = document.createElement('div'); stat.className = 'stat';
      const count = document.createElement('strong'); count.textContent = String(data.status[key]); stat.append(count, label); element('stats').append(stat);
    }
    element('cancel').focus();
  } else element('secret').focus();
})().catch(() => {
  const english = window.credential?.language === 'en';
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  document.getElementById('form').hidden = true;
  const message = document.getElementById('description');
  message.textContent = english ? 'Could not open this dialog. Close it and try again.' : '无法加载此对话框，请关闭后重试。';
  const close = document.createElement('button');
  close.className = 'secondary';
  close.textContent = english ? 'Close' : '关闭';
  close.addEventListener('click', () => window.close());
  message.after(close);
  close.focus();
});
