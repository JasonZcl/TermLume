'use strict';

(async () => {
  const data = await window.credential.initialize();
  const english = data.language === 'en';
  const text = (chinese, translation) => english ? translation : chinese;
  const element = id => document.getElementById(id);
  const exit = data.mode === 'exit';
  const manual = !exit && (!data.authMode || data.authMode === 'manual');
  const challenge = data.authMode === 'challenge';
  const agent = data.authMode === 'agent';
  const interactive = data.authMode === 'interactive';
  const saved = element('saved');
  const remember = element('remember');
  const secret = element('secret');
  const usingSaved = () => manual && data.hasSaved === true && saved.checked;
  document.documentElement.lang = english ? 'en' : 'zh-CN';
  element('title').textContent = data.title;
  element('description').textContent = exit ? text('退出会断开连接，远端任务可能终止。普通文件将尝试保留断点，其他传输会取消。', 'Quitting disconnects sessions and may stop remote tasks. TermLume will try to pause regular files and cancel other transfers.') : data.endpoint;
  if (challenge || agent) {
    element('detail').hidden = false;
    element('detail-label').textContent = challenge ? text('服务器提问', 'Server prompt') : text('SSH Agent 公钥指纹', 'SSH agent public key fingerprint');
    element('detail-value').textContent = challenge ? data.prompt : data.fingerprint;
    if (challenge) secret.setAttribute('aria-describedby', 'detail-value');
  }
  element('label').textContent = challenge ? text('验证应答', 'Response') : data.key ? text('私钥口令', 'Private key passphrase') : text('登录密码', 'Login password');
  if (manual && data.retry === true) {
    const warning = document.createElement('span');
    warning.className = 'password-retry';
    warning.textContent = data.key ? text('私钥口令不正确，请重新输入。', 'The key passphrase is incorrect. Try again.') :
      text('服务器拒绝了密码，请重新输入。', 'The server rejected the password. Please try again.');
    element('label').append(warning);
  }
  if (manual) secret.placeholder = data.key ? text('未加密私钥可留空', 'Leave empty for an unencrypted key') : text('输入 SSH 登录密码', 'Enter your SSH password');
  element('saved-label').textContent = text('使用本机已保存的凭据', 'Use the credential saved on this device');
  element('remember-label').textContent = text('在本机记住凭据', 'Remember this credential on this device');
  saved.checked = manual && data.hasSaved === true;
  remember.checked = false;
  element('saved-row').hidden = !saved.checked;
  const capsLock = document.createElement('span');
  capsLock.className = 'caps-lock'; capsLock.hidden = true;
  capsLock.textContent = text('大写锁定已开启，请留意密码大小写。', 'Caps Lock is on. Check your password capitalization.');
  capsLock.setAttribute('role', 'status');
  element('privacy').before(capsLock);
  for (const type of ['keydown', 'keyup']) element('secret').addEventListener(type, event => { capsLock.hidden = !event.getModifierState('CapsLock'); });
  element('cancel').textContent = exit ? text('继续使用', 'Keep working') : text('取消', 'Cancel');
  function updateFields() {
    const useSaved = usingSaved();
    secret.disabled = !challenge && (!manual || useSaved);
    element('input-section').hidden = secret.disabled;
    element('remember-row').hidden = !manual || !data.canRemember || useSaved;
    if (useSaved) { secret.value = ''; remember.checked = false; capsLock.hidden = true; }
    secret.type = 'password';
    element('reveal').hidden = !manual;
    element('reveal').textContent = text('显示', 'Show');
    element('reveal').setAttribute('aria-pressed', 'false');
    element('submit').textContent = exit ? text('断开并退出', 'Disconnect and quit') :
      challenge ? text('提交应答', 'Submit response') : interactive ? text('继续验证', 'Continue') :
      useSaved ? text('使用并连接', 'Use and connect') : text('连接', 'Connect');
    const privacy = element('privacy');
    privacy.hidden = exit;
    if (agent) privacy.textContent = text('请核对公钥指纹。连接时由 SSH Agent 签名，私钥留在代理中。', 'Verify the fingerprint. The SSH agent signs the connection request and keeps the private key.');
    else if (interactive) privacy.textContent = text('服务器将通过键盘交互请求验证。请核对连接目标，后续应答不会保存。', 'Verify the destination before starting keyboard-interactive authentication. Responses will not be saved.');
    else if (challenge) privacy.textContent = text('请核对账号和连接目标。应答只发送给此服务器，不会保存。', 'Verify the account and destination. Your response goes only to this server and is never saved.');
    else if (useSaved) privacy.textContent = text('取消勾选即可手动输入其他凭据。', 'Clear the checkbox to enter a different credential.');
    else if (data.canRemember) privacy.textContent = text('勾选后，凭据会在连接成功时保存在本机，不随工作区同步。', 'If selected, the credential is saved on this device after a successful connection. It never syncs with the workspace.');
    else privacy.textContent = text('输入的凭据仅用于本次连接。', 'The credential you enter is used only for this connection.');
  }
  updateFields();
  saved.addEventListener('change', () => {
    updateFields();
    element('prompt-error').hidden = true;
    if (!saved.checked) secret.focus();
  });
  if (manual) element('reveal').addEventListener('click', () => {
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
        : secret.disabled ? text('无法确认连接，请重试。', 'Could not confirm the connection. Try again.')
        : text('无法提交凭据，请重新输入。', 'Could not submit credentials. Please enter them again.');
      element('prompt-error').hidden = false;
      (secret.disabled ? element('cancel') : secret).focus();
    }
  };
  element('cancel').addEventListener('click', () => finish(null));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); finish(null); } });
  element('form').addEventListener('submit', event => {
    event.preventDefault();
    if (exit) return finish('confirm');
    if (!data.authMode) return finish(secret.value);
    const useSaved = usingSaved();
    const input = challenge || (manual && !useSaved) ? secret.value : '';
    return finish({ secret: input, remember: manual && data.canRemember === true && !useSaved && !!input && remember.checked, useSaved });
  });
  if (exit) {
    element('stats').hidden = false;
    for (const [key, label] of [['ssh', 'SSH'], ['sftp', 'SFTP'], ['transfers', text('传输任务', 'Transfers')]]) {
      const stat = document.createElement('div'); stat.className = 'stat';
      const count = document.createElement('strong'); count.textContent = String(data.status[key]); stat.append(count, label); element('stats').append(stat);
    }
    element('cancel').focus();
  } else if (usingSaved()) saved.focus();
  else if (secret.disabled) element('submit').focus();
  else secret.focus();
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
