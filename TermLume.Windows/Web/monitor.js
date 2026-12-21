'use strict';

// 一次打开只绑定一个当前连接。服务器的原始命令输出不会进入渲染器。
let serverMonitor = null;

function monitorSession() {
  const session = sessions.get(activeSession);
  return ready && authenticationState.isAuthenticated && !authenticationState.validationPending &&
    session?.generation === authenticationGeneration && session.status === 'connected' && !session.stopping ? session : null;
}

function currentMonitor(panel) {
  return serverMonitor === panel && panel.dialog.open && panel.sessionId === activeSession &&
    panel.session === monitorSession();
}

function closeServerMonitor() {
  const panel = serverMonitor;
  if (!panel) return;
  serverMonitor = null;
  clearTimeout(panel.timer);
  if (panel.sampleId) {
    request('monitor', { action: 'cancel', sessionId: panel.sessionId, sampleId: panel.sampleId }).catch(() => {});
  }
  if (panel.dialog.open) panel.dialog.close();
  panel.dialog.remove();
}

function renderMonitorSample(panel, sample) {
  function size(value) {
    if (!Number.isFinite(value) || value < 0) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return value.toLocaleString(uiLocale(), {maximumFractionDigits: 1}) + ' ' + units[unit];
  }
  function gauge(label, percent, detail) {
    const value = Math.max(0, Math.min(100, percent));
    return `<div class="monitor-meter">
      <span>${label}</span><strong>${value.toLocaleString(uiLocale(), { maximumFractionDigits: 1 })}%</strong>
      <progress max="100" value="${value}" aria-label="${label}"></progress>
      <small>${detail}</small>
    </div>`;
  }
  function space(label, used, total) {
    return gauge(label, 100 * used / total, size(used * 1024) + ' / ' + size(total * 1024));
  }
  function rate(label, arrow, value) {
    const speed = Number.isFinite(value) && value >= 0 ? size(value) + '/s' : '—';
    return `<div><span>${icon(arrow)}${label}</span><strong>${speed}</strong></div>`;
  }

  const time = new Date().toLocaleTimeString(uiLocale());
  panel.content.innerHTML = ui`
    <div class="monitor-summary">
      ${gauge('CPU', sample.cpuPercent, t('约 1 秒平均值'))}
      ${space(t('内存'), sample.memoryUsedKiB, sample.memoryTotalKiB)}
      ${space(t('根分区 /'), sample.diskUsedKiB, sample.diskTotalKiB)}
    </div>
    <div class="monitor-network">
      ${rate(t('网络接收'), 'download', sample.receiveRate)}
      ${rate(t('网络发送'), 'upload', sample.sendRate)}
    </div>
    <div class="monitor-caption"><span>非回环接口合计</span><span>${t('采样时间 {0}', time)}</span></div>`;
}

function scheduleMonitorSample(panel) {
  clearTimeout(panel.timer);
  if (currentMonitor(panel) && panel.started && !panel.sampleId && panel.automatic.checked) {
    panel.timer = setTimeout(() => readMonitorSample(panel), 5000);
  }
}

async function readMonitorSample(panel) {
  if (!currentMonitor(panel)) {
    if (serverMonitor === panel) closeServerMonitor();
    return;
  }
  if (panel.sampleId) return;
  clearTimeout(panel.timer);
  panel.sampleId = crypto.randomUUID();
  panel.error.textContent = '';
  panel.refresh.disabled = true;
  panel.refresh.textContent = t('正在采样…');
  panel.content.setAttribute('aria-busy', 'true');
  try {
    const sample = await request('monitor', { action: 'sample', sessionId: panel.sessionId, sampleId: panel.sampleId });
    if (!currentMonitor(panel)) return;
    renderMonitorSample(panel, sample);
    panel.started = true;
  } catch (error) {
    if (!currentMonitor(panel)) return;
    panel.automatic.checked = false;
    panel.error.textContent = t(error.message);
  } finally {
    panel.sampleId = null;
    if (currentMonitor(panel)) {
      panel.content.setAttribute('aria-busy', 'false');
      panel.refresh.disabled = false;
      panel.refresh.textContent = t(panel.started ? '刷新' : '开始监控');
      scheduleMonitorSample(panel);
    } else if (serverMonitor === panel) closeServerMonitor();
  }
}

function openServerMonitor() {
  const session = monitorSession();
  if (!session || serverMonitor?.dialog.open) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'server-monitor';
  dialog.setAttribute('aria-labelledby', 'monitor-title');
  dialog.setAttribute('aria-describedby', 'monitor-disclosure');
  dialog.innerHTML = ui`
    <div class="dialog-heading">
      <div><h2 id="monitor-title">服务器监控</h2>
        <p>${icon('server')}<bdi>${escapeHtml(routeEndpoint(session.host))}</bdi></p>
      </div>
      <button type="button" class="icon-button" aria-label="关闭">${icon('close')}</button>
    </div>
    <p id="monitor-disclosure">仅支持 Linux。开始后将通过独立 SSH 通道执行固定的只读命令，读取 /proc 和 df 统计。结果仅在此窗口显示，关闭后停止采样。</p>
    <div class="monitor-content" aria-live="polite">
      <div class="monitor-intro">${icon('grid')}<span>查看 CPU、内存、根分区用量和网络速率</span></div>
    </div>
    <div class="form-error" role="alert"></div>
    <div class="monitor-controls">
      <label><input type="checkbox" checked>每 5 秒自动刷新</label>
      <button type="button" class="primary-button">开始监控</button>
    </div>`;
  const panel = serverMonitor = {
    dialog, session, sessionId: activeSession, started: false, sampleId: null,
    refresh: dialog.querySelector('.primary-button'), automatic: dialog.querySelector('input'),
    content: dialog.querySelector('.monitor-content'), error: dialog.querySelector('.form-error')
  };
  panel.refresh.addEventListener('click', () => readMonitorSample(panel));
  panel.automatic.addEventListener('change', () => scheduleMonitorSample(panel));
  dialog.querySelector('.icon-button').addEventListener('click', closeServerMonitor);
  dialog.addEventListener('close', () => { if (serverMonitor === panel) closeServerMonitor(); });
  document.body.append(dialog);
  dialog.showModal();
}
