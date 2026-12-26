// What the browser panel does with what is typed, apart from the panel so it
// can be tested without a window.

/// What was typed into the address field, as a page to open: an address, a
/// local server, or else a search.
export function address(text) {
  const value = text.trim();
  if (!value) return null;
  if (/^(https?|file):\/\//i.test(value) || value === "about:blank") return value;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(value)) return `http://${value}`;
  if (/^[^\s/?#@]+\.[^\s/?#@.]{2,}(:\d+)?([/?#]\S*)?$/.test(value) || /^\d+(\.\d+){3}(:\d+)?([/?#]\S*)?$/.test(value)) return `https://${value}`;
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

/// Whether a page `width` wide, in a window `across` wide, was given no size: it
/// fills the window. On Windows that has a frame on both sides, 16 pixels in all
/// or near it. The window is 1283 wide (convoy-core browser.rs), so none of the
/// widths this takes is one an agent would ask for.
export function fillsWindow(width, across) {
  const frame = across - width;
  return frame === 0 || (frame >= 8 && frame <= 24);
}

export const MAC = /Mac/.test(globalThis.navigator?.platform ?? "");
/// Chrome without a window has no menu, so on macOS it does not know these.
const MAC_COMMANDS = {
  "Meta+a": "selectAll",
  "Meta+z": "undo",
  "Meta+Shift+z": "redo",
  "Meta+ArrowLeft": "moveToBeginningOfLine",
  "Meta+ArrowRight": "moveToEndOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+Shift+ArrowLeft": "moveToBeginningOfLineAndModifySelection",
  "Meta+Shift+ArrowRight": "moveToEndOfLineAndModifySelection",
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Alt+ArrowLeft": "moveWordLeft",
  "Alt+ArrowRight": "moveWordRight",
  "Alt+Shift+ArrowLeft": "moveWordLeftAndModifySelection",
  "Alt+Shift+ArrowRight": "moveWordRightAndModifySelection",
  "Alt+Backspace": "deleteWordBackward",
};

/// A key press as Chrome takes it, or null for one that stays Convoy's own:
/// a shortcut with ⌘ (Ctrl elsewhere) the page has no use for.
export function keyPress(event, mac = MAC) {
  const modifiers = (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  const press = { type: "keyDown", key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers };
  // By the key's place, so ⌘A works on a Russian layout too.
  const letter = /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : event.key;
  const held = ["metaKey", "altKey", "shiftKey"].filter((name) => event[name]).map((name) => ({ metaKey: "Meta", altKey: "Alt", shiftKey: "Shift" })[name]);
  const command = mac && !event.ctrlKey ? MAC_COMMANDS[[...held, letter].join("+")] : undefined;
  if (command) return { ...press, type: "rawKeyDown", commands: [command] };
  if (mac ? event.metaKey : event.ctrlKey && !event.altKey) {
    return !mac && (["a", "z", "y"].includes(letter) || event.key.length > 1) ? { ...press, type: "rawKeyDown" } : null;
  }
  if (event.key === "Enter") return { ...press, text: "\r" };
  return [...event.key].length === 1 ? { ...press, text: event.key } : { ...press, type: "rawKeyDown" };
}

/// Words from a page on one line and without control characters: they go into
/// a terminal, where some of those would act as keys.
const plain = (text, limit) => {
  const line = String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
};

/// What a comment on a part of a page says to the agent. An area has no
/// selector; the picture beside it shows it.
export function elementNote({ url, selector, text, comment }) {
  const words = plain(text, 80);
  const place = selector ? `, element \`${plain(selector, 200)}\`${words ? ` ("${words}")` : ""}` : ", the outlined area";
  return `[In the browser: ${plain(url, 300)}${place}]\n${comment.trim()}\n`;
}

/// A page's errors and warnings, the latest thirty.
export const consoleNote = (url, lines) =>
  `[Console of ${plain(url, 300)}]\n${lines.slice(-30).map((line) => `- ${plain(line, 300)}`).join("\n")}\n`;
