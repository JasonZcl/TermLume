'use strict';

const { createHash } = require('node:crypto');
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');

// Do not keep a copy of the command, invite or terminal text in a timer closure.
function expiringClipboard(clipboard) {
  let pending;
  function expire(entry, retry) {
    if (!entry || entry !== pending) return;
    clearTimeout(entry.timeout);
    try {
      const formats = clipboard.availableFormats();
      if (formats.length === 1 && formats[0] === 'text/plain' && digest(clipboard.readText()) === entry.hash)
        clipboard.clear();
    } catch {
      // Retry only briefly. Every attempt rechecks ownership, and quitting never schedules work.
      if (retry && entry === pending && entry.retries++ < 5) {
        entry.timeout = setTimeout(expire, 200, entry, true);
        return;
      }
    }
    if (entry === pending) pending = undefined;
  }
  function copy(text, delay) {
    clipboard.writeText(text);
    if (pending) clearTimeout(pending.timeout);
    pending = undefined;
    if ([15, 30, 60, 120].includes(delay)) {
      pending = { hash: digest(text), retries: 0 };
      pending.timeout = setTimeout(expire, delay * 1000, pending, true);
    }
    return true;
  }
  return { copy, clear: () => expire(pending, false) };
}
module.exports = { expiringClipboard };
