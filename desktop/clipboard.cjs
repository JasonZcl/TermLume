'use strict';

const { createHash } = require('node:crypto');
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');

// Do not keep a copy of the command, invite or terminal text in a timer closure.
function expiringClipboard(clipboard) {
  let pending;
  function clear() {
    if (!pending) return;
    const { timeout, hash } = pending;
    clearTimeout(timeout);
    pending = undefined;
    try {
      const formats = clipboard.availableFormats();
      if (formats.length === 1 && formats[0] === 'text/plain' && digest(clipboard.readText()) === hash)
        clipboard.clear();
    } catch { /* Clipboard unavailable during logout or shutdown. */ }
  }
  function copy(text, delay) {
    clipboard.writeText(text);
    if (pending) clearTimeout(pending.timeout);
    pending = [15, 30, 60, 120].includes(delay) ?
      { hash: digest(text), timeout: setTimeout(clear, delay * 1000) } : undefined;
    return true;
  }
  return { copy, clear };
}
module.exports = { expiringClipboard };
