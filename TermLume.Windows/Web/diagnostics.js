'use strict';

function desktopDiagnosticsSettings() {
  return ui`<section class="preference-card" id="desktop-diagnostics">
    <div class="preference-card-heading">
      <h3>诊断与反馈</h3>
      <p>诊断报告仅包含软件和系统版本、架构、界面语言、同步及更新状态。你可以先预览，再保存到本机。</p>
    </div>
    <div class="update-release" data-report-preview hidden>
      <p tabindex="0" aria-live="polite"></p>
      <div class="update-actions">
        <button type="button" class="primary-button" data-diagnostics="export">保存诊断报告</button>
      </div>
    </div>
    <div class="update-actions">
      <button type="button" class="secondary-button" data-diagnostics="preview">预览诊断报告</button>
      <button type="button" class="subtle-button" data-diagnostics="feedback">在 GitHub 反馈</button>
    </div>
    <p class="settings-footnote">GitHub 问题公开可见。报告不会自动上传，请勿公开凭据、主机信息或未脱敏的日志。</p>
  </section>`;
}

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-diagnostics]');
  const card = button?.closest('#desktop-diagnostics');
  if (!card || !ready || button.disabled) return;
  const action = button.dataset.diagnostics;
  const preview = card.querySelector('[data-report-preview]');
  if (action === 'export' && (preview.hidden || !preview.dataset.id)) return;
  const generation = authenticationGeneration;
  const workspaceId = workspaceSyncState.context?.id;
  const current = () => ready && card.isConnected && generation === authenticationGeneration &&
    workspaceSyncState.context?.id === workspaceId;
  const buttons = card.querySelectorAll('button');
  for (const item of buttons) item.disabled = true;
  try {
    const result = await request('diagnostics', action === 'export' ? { action, previewId: preview.dataset.id } : { action });
    if (!current()) return;
    if (action === 'preview') {
      preview.dataset.id = result.previewId;
      const text = preview.querySelector('p');
      text.textContent = result.json;
      preview.hidden = false;
      text.focus();
    } else if (action === 'export' && result) toast('诊断报告已保存到本机。');
  } catch (error) {
    if (!current()) return;
    if (action === 'preview') preview.hidden = true;
    toast(action === 'preview' ? '暂时无法生成诊断报告，请重试。'
      : action === 'feedback' ? '无法打开反馈页面，请检查默认浏览器设置。' : error.message, true);
  } finally {
    for (const item of buttons) item.disabled = false;
  }
});
