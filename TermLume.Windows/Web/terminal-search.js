'use strict';

// 本文件同时是同源 Worker 入口。远端输出和用户输入的正则只在独立线程匹配，
// 主页面只接收 UTF-16 偏移。每次新查询都可直接终止上一个 Worker。
function findTerminalMatches({ lines, query, matchCase, regex }) {
  if (!query || query.length > 256) return { error: '搜索内容不能超过 256 个字符。' };
  const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let expression;
  try { expression = new RegExp(pattern, matchCase ? 'gu' : 'giu'); }
  catch { return { error: '正则表达式无效，请检查输入。' }; }
  const offsets = [];
  let base = 0;
  for (const line of lines) {
    for (const match of line.matchAll(expression)) {
      if (!match[0].length) continue;
      if (offsets.length === 100000) return { offsets, limited: true };
      const start = base + match.index;
      offsets.push(start, start + match[0].length - 1);
    }
    base += line.length + 1;
  }
  return { offsets };
}

if (typeof document === 'undefined' && typeof self !== 'undefined') {
  self.onmessage = event => self.postMessage(findTerminalMatches(event.data));
}

// 物理行不等于逻辑行。保留软折行间的空格，只去掉宽字符换行前 xterm 的占位格。
async function terminalSearchSnapshot(buffer, current) {
  const lines = [], parts = [], starts = [];
  const length = buffer.length;
  let total = 0;
  let deadline = performance.now() + 5;
  for (let row = 0; row < length; row++) {
    if (row % 128 === 0 && performance.now() >= deadline) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current()) return null;
      deadline = performance.now() + 5;
    }
    const line = buffer.getLine(row);
    if (!line) return null;
    const next = buffer.getLine(row + 1);
    const wrapped = next?.isWrapped;
    let text = line.translateToString(!wrapped);
    if (wrapped && next.getCell(0)?.getWidth() === 2) {
      const last = line.getCell(line.length - 1);
      if (last?.getWidth() === 1 && !last.getChars()) text = text.slice(0, -1);
    }
    starts.push(total);
    total += text.length;
    // 软折行和组合字符可能使可见格数远小于实际文本长度。限制发给 Worker 的副本。
    if (total > 32 * 1024 * 1024) return { error: '终端历史过大，请减少滚动缓冲行数后重试。' };
    parts.push(text);
    if (!wrapped) {
      lines.push(parts.join(''));
      parts.length = 0;
      total++; // 对应 Worker 中逻辑行的分隔符
    }
  }
  return { lines, starts };
}

// 用 xterm 的格宽处理 CJK、组合字符和代理对，避免按字符串长度选偏。
// 对每次导航只转换命中首尾两行，长输出不会创建每个字符的坐标表。
function terminalSearchCell(buffer, starts, offset, end) {
  let row = 0, high = starts.length;
  while (row + 1 < high) {
    const mid = (row + high) >>> 1;
    if (starts[mid] <= offset) row = mid;
    else high = mid;
  }
  const line = buffer.getLine(row);
  if (!line) return null;
  let index = starts[row];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell.getWidth()) continue;
    index += cell.getChars().length || 1;
    if (index > offset) return { row, x: x + (end ? cell.getWidth() : 0) };
  }
  return null;
}

let terminalSearch = null;

function closeTerminalSearch() {
  terminalSearch?.dispose();
  terminalSearch = null;
}

function openTerminalSearch() {
  const session = sessions.get(activeSession);
  if (!ready || !session?.terminal.element) return;
  if (terminalSearch?.session === session) { terminalSearch.focus(); return; }
  closeTerminalSearch();
  const terminal = session.terminal;
  const bar = document.createElement('div');
  bar.id = 'terminal-search';
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', t('搜索终端内容'));
  bar.innerHTML = ui`<div class="terminal-find-controls">
    <label>${icon('search')}<input type="text" id="terminal-search-input" maxlength="257" spellcheck="false" autocomplete="off" autocapitalize="off" placeholder="搜索终端内容" aria-label="搜索终端内容"></label>
    <button type="button" data-find="case" title="区分大小写" aria-label="区分大小写" aria-pressed="false">Aa</button>
    <button type="button" data-find="regex" title="正则表达式" aria-label="正则表达式" aria-pressed="false">.*</button>
    <output id="terminal-search-count" aria-live="polite"></output>
    <button type="button" data-find="previous" title="上一个匹配项 (Shift+Enter)" aria-label="上一个匹配项" disabled>${icon('chevron')}</button>
    <button type="button" data-find="next" title="下一个匹配项 (Enter)" aria-label="下一个匹配项" disabled>${icon('chevron')}</button>
    <button type="button" data-find="close" title="关闭搜索 (Esc)" aria-label="关闭搜索">${icon('close')}</button>
  </div><div class="terminal-find-notice" role="status"></div>`;
  $('.terminal-body').append(bar);
  const input = bar.querySelector('input');
  const count = bar.querySelector('output');
  const notice = bar.querySelector('.terminal-find-notice');
  const button = id => bar.querySelector(`[data-find="${id}"]`);
  const pressed = id => button(id).getAttribute('aria-pressed') === 'true';
  const current = () => terminalSearch?.session === session && ready && sessions.get(activeSession) === session;
  let timer, timeout, worker, revision = 0;
  let starts = [], offsets = [], index = 0, selected = null;
  let suspended = false, pending = false, dirty = false;

  function stop() {
    revision++;
    pending = false;
    clearTimeout(timer);
    clearTimeout(timeout);
    worker?.terminate();
    worker = null;
  }

  function clearHighlight() {
    const range = terminal.getSelectionPosition();
    if (range && selected && ['start', 'end'].every(key =>
      range[key].x === selected[key].x && range[key].y === selected[key].y)) terminal.clearSelection();
    selected = null;
  }

  function showMatch(delta = 0) {
    const size = offsets.length / 2;
    if (!size || !current()) return;
    index = (index + delta + size) % size;
    const buffer = terminal.buffer.active;
    const start = terminalSearchCell(buffer, starts, offsets[index * 2], false);
    const end = terminalSearchCell(buffer, starts, offsets[index * 2 + 1], true);
    if (!start || !end) { schedule(false); return; }
    terminal.select(start.x, start.row, (end.row - start.row) * terminal.cols + end.x - start.x);
    selected = terminal.getSelectionPosition();
    if (start.row < buffer.viewportY + 3 || end.row >= buffer.viewportY + terminal.rows)
      terminal.scrollToLine(Math.max(0, start.row - Math.floor(terminal.rows / 3)));
    // 结果在缓冲区顶部时无法继续向上滚动，必要时把浮层移到底部。
    const screen = terminal.element.querySelector('.xterm-screen')?.getBoundingClientRect();
    if (screen) {
      const top = screen.top + (start.row - buffer.viewportY) * screen.height / terminal.rows;
      const right = start.row === end.row ? screen.left + end.x * screen.width / terminal.cols : screen.right;
      const edge = bar.parentElement.getBoundingClientRect().top + bar.offsetHeight + 10;
      bar.classList.toggle('find-at-bottom', top < edge && right > bar.getBoundingClientRect().left);
    }
    count.textContent = `${index + 1} / ${size}`;
  }

  function fail(message) {
    stop();
    clearHighlight();
    offsets = starts = [];
    button('next').disabled = button('previous').disabled = true;
    suspended = true;
    count.textContent = '';
    notice.textContent = t(message);
  }

  async function search(id) {
    const valid = () => id === revision && current();
    dirty = false;
    const snapshot = await terminalSearchSnapshot(terminal.buffer.active, valid);
    if (!valid()) return;
    if (!snapshot) { schedule(false); return; }
    if (snapshot.error) { fail(snapshot.error); return; }
    const { lines, starts: rows } = snapshot;
    const task = worker = new Worker('terminal-search.js');
    task.onmessage = event => {
      if (!valid()) return;
      stop();
      const result = event.data;
      if (result.error) { fail(result.error); return; }
      offsets = result.offsets;
      starts = rows;
      button('next').disabled = button('previous').disabled = !offsets.length;
      notice.textContent = '';
      if (result.limited) notice.textContent = t('匹配项过多，仅显示前 50000 个结果。');
      if (!offsets.length) {
        clearHighlight();
        count.textContent = t('无匹配');
      } else showMatch();
      if (dirty) schedule(false);
    };
    task.onerror = event => {
      event.preventDefault();
      if (valid()) fail('终端搜索暂不可用，请重试。');
    };
    task.postMessage({ lines, query: input.value, matchCase: pressed('case'), regex: pressed('regex') });
    timeout = setTimeout(() => {
      if (valid()) fail('搜索超时，请简化搜索内容或正则表达式。');
    }, 1500);
  }

  function schedule(reset) {
    stop();
    const id = revision;
    if (reset) {
      offsets = starts = [];
      clearHighlight();
      index = 0;
      suspended = false;
      notice.textContent = '';
      button('next').disabled = button('previous').disabled = true;
      count.textContent = input.value ? '…' : '';
    }
    if (!input.value) return;
    if (input.value.length > 256) { fail('搜索内容不能超过 256 个字符。'); return; }
    pending = true;
    timer = setTimeout(() => search(id).catch(() => {
      if (id === revision && current()) fail('终端搜索暂不可用，请重试。');
    }), reset ? 120 : 300);
  }

  function exit() {
    closeTerminalSearch();
    if (ready && sessions.get(activeSession) === session) terminal.focus();
  }
  input.addEventListener('input', event => { if (!event.isComposing) schedule(true); });
  input.addEventListener('compositionend', () => schedule(true));
  bar.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') exit();
    else if (event.target === input && event.key === 'Enter') showMatch(event.shiftKey ? -1 : 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  bar.addEventListener('click', event => {
    const target = event.target.closest('[data-find]');
    if (!target || target.disabled) return;
    const action = target.dataset.find;
    if (action === 'close') { exit(); return; }
    if (action === 'previous' || action === 'next') showMatch(action === 'previous' ? -1 : 1);
    else {
      target.setAttribute('aria-pressed', String(!pressed(action)));
      schedule(true);
    }
    input.focus();
  });

  function refresh() {
    // 有持续输出（如 tail -f）时只排一次刷新，避免每次写入都取消查询。
    if (!current() || !input.value || suspended) return;
    if (pending) dirty = true;
    else schedule(false);
  }
  const subscriptions = [terminal.onWriteParsed(refresh), terminal.onResize(() => {
    if (current() && input.value && !suspended) schedule(true);
  })];
  terminalSearch = {
    session,
    focus() { input.focus(); input.select(); },
    dispose() {
      stop();
      for (const subscription of subscriptions) subscription.dispose();
      if (terminal.element?.isConnected) clearHighlight();
      input.value = '';
      bar.remove();
    }
  };
  terminalSearch.focus();
}
