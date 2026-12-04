'use strict';

// ======================================================================================
// The prompt box: typing a quote or bracket over selected text wraps the selection
// ======================================================================================
//
// Select some text in a cell's prompt box and type ' " ` ( [ or { and the selection is wrapped
// in that pair instead of being replaced, as code editors do. The text stays selected inside
// the pair, so typing again wraps it again (` twice gives ``x``). With nothing selected the
// key types as usual. wrapSelection knows nothing of the page, so tests/compose.test.cjs runs
// it as it is; wrapKeydown is the prompt box's keydown step.

const WRAP_PAIRS = { "'": "'", '"': '"', '`': '`', '(': ')', '[': ']', '{': '}' };

/**
 * What typing `key` over value[start..end] gives, or null when the key does not wrap (not a
 * wrapping key, or nothing selected). `insert` replaces the selection; `start`/`end` select the
 * wrapped text inside its pair afterwards.
 */
function wrapSelection(value, start, end, key) {
  const close = Object.prototype.hasOwnProperty.call(WRAP_PAIRS, key) ? WRAP_PAIRS[key] : null;
  if (close == null || typeof value !== 'string') return null;
  const a = Math.min(start, end), b = Math.max(start, end);
  if (!(a >= 0) || b > value.length || a === b) return null;
  const inner = value.slice(a, b);
  return {
    insert: key + inner + close,
    value: value.slice(0, a) + key + inner + close + value.slice(b),
    start: a + key.length,
    end: a + key.length + inner.length,
  };
}

/**
 * The prompt box's keydown: wraps the selection when the key is a wrapping one. True when it
 * handled the key. Undo (Ctrl+Z) takes the wrap back in one step, as the text is put in with
 * the browser's own insert command, which also sends the input event that saves the draft.
 */
function wrapKeydown(input, e) {
  // Ctrl or Cmd with the key is a shortcut. Ctrl+Alt is AltGr, which types { [ on many keyboards.
  if (e.defaultPrevented || e.isComposing || e.metaKey || (e.ctrlKey && !e.altKey)) return false;
  const w = wrapSelection(input.value, input.selectionStart, input.selectionEnd, e.key);
  if (!w) return false;
  e.preventDefault();
  const a = Math.min(input.selectionStart, input.selectionEnd), b = Math.max(input.selectionStart, input.selectionEnd);
  const before = input.value;
  let done = false;
  try {
    done = document.execCommand('insertText', false, w.insert);
  } catch { /* not supported: set the text directly below */ }
  if (!done || input.value === before) {
    input.setRangeText(w.insert, a, b);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.setSelectionRange(w.start, w.end);
  return true;
}
