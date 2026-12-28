// The terminals.
//
// One xterm per session, created once and kept. The element lives outside the
// rendered tree and is moved into place: rebuilding it would detach xterm from
// its canvas and lose the scrollback, which in a session that has been running
// for an hour is the whole history.

import { invoke, isRemote, listen } from "./transport.js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { anySession, call, done, ensureWorktree, isRunning, state, changed, loadWorkspace, setAgentState, toast } from "./state.js";
import { viewOf } from "./views-chat.js";
import { t } from "./i18n.js";
import { applyThemeColors } from "./themes.js";
import { clipboardText } from "./osc52.js";
import { isMac } from "./shortcuts.js";

const terminals = new Map();

/// The terminal the keyboard was in last.
let lastUsed = null;

/// A link clicked in a terminal or in Markdown opens in the default browser. xterm's own
/// handlers would ask with window.confirm, which the dialog plugin turns into
/// a command the window is not allowed, or navigate the webview away.
export function openLink(event, uri) {
  event?.preventDefault?.();
  if (!/^(https?|mailto):/i.test(uri)) return;
  invoke("plugin:opener|open_url", { url: uri }).catch(() => toast(t("Could not open the link")));
}

/// Text a program in a terminal copied (OSC 52), put on the clipboard. The
/// webview writes the clipboard only while it handles a click or a key, and
/// the request comes later, as output; the backend sets it where it can.
async function copyFromTerminal(text) {
  try {
    if (await invoke("clipboard_write", { text })) return;
    await navigator.clipboard.writeText(text);
  } catch {
    toast(t("Could not copy to the clipboard"), "bad");
  }
}

/// The chosen theme for the window's light or dark appearance, all 16 ANSI
/// colours included.
function theme() {
  return { ...applyThemeColors() };
}

/// xterm lifts any text colour that reads below this against its background,
/// so a program's dim grey or pale colour stays legible on every theme.
const MIN_CONTRAST = 4.5;

// ------------------------------------------------------------------- zoom --

// Each terminal's zoom, as an offset from the Settings size so a change there
// still moves every terminal. Kept per session across launches.
const ZOOM_KEY = "convoy.zoom";
let zooms = {};
try {
  zooms = JSON.parse(localStorage.getItem(ZOOM_KEY) ?? "{}") ?? {};
} catch {
  zooms = {};
}

const sizeFor = (id) => Math.max(8, Math.min(32, state.settings.font_size + (zooms[id] ?? 0)));

/// ⌘+ / ⌘− / ⌘0: one terminal larger, smaller, or back to the Settings size.
export function zoom(id, step) {
  const entry = terminals.get(id);
  if (!entry) return;
  zooms[id] = step === 0 ? 0 : (zooms[id] ?? 0) + step;
  if (!zooms[id]) delete zooms[id];
  try {
    localStorage.setItem(ZOOM_KEY, JSON.stringify(zooms));
  } catch {
    /* not remembered */
  }
  entry.terminal.options.fontSize = sizeFor(id);
  if (entry.host.isConnected) entry.fit.fit();
  return entry.terminal.options.fontSize;
}

const MAC_KEYS = { ArrowLeft: "\x01", ArrowRight: "\x05", Backspace: "\x15" };

/// How often typing says the terminal's size again, at most.
const CLAIM_EVERY = 5000;

/// Back in this window, every terminal it shows takes its size back.
window.addEventListener("focus", () => {
  for (const entry of terminals.values()) entry.claim();
});

/// Claude's words when a session's conversation is gone.
const MISSING = /no conversation found with session id/i;

export function terminalFor(id) {
  if (terminals.has(id)) return terminals.get(id);

  const host = document.createElement("div");
  host.className = "terminal__surface";

  const style = getComputedStyle(document.documentElement);
  const terminal = new Terminal({
    fontFamily: style.getPropertyValue("--font-mono").trim(),
    fontSize: sizeFor(id),
    // The font's own line height, as SwiftTerm draws it in the macOS app.
    lineHeight: 1,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: state.settings.scrollback,
    theme: theme(),
    minimumContrastRatio: MIN_CONTRAST,
    // Links an agent prints with OSC 8, such as Claude's.
    linkHandler: { activate: openLink },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(new WebLinksAddon(openLink));
  const search = new SearchAddon();
  terminal.loadAddon(search);
  search.onDidChangeResults(({ resultIndex, resultCount }) => findListener(id, resultIndex, resultCount));

  terminal.parser.registerOscHandler(52, (data) => {
    const text = clipboardText(data);
    if (text !== null) copyFromTerminal(text);
    return true;
  });

  // A phone, or a window on another computer, may have set the agent's
  // terminal to its own size, and this window would go on drawing it at that
  // width. Whoever uses the terminal has it: this window says its size again
  // when it is focused or typed into. The same size again changes nothing.
  let claimed = 0;
  const claim = () => {
    if (!entry.opened || !host.isConnected) return;
    claimed = Date.now();
    call("terminal_resize", { id, cols: terminal.cols, rows: terminal.rows });
  };
  terminal.onData((data) => {
    if (Date.now() - claimed > CLAIM_EVERY) claim();
    // An agent that is not running has nobody to type to, which its bar says.
    if (anySession(id) && !isRunning(id)) invoke("terminal_write", { id, data }).catch(() => {});
    else call("terminal_write", { id, data });
  });
  // The Mac's own editing keys, as its terminals send them: to the line's
  // start and end, and delete back to its start.
  if (isMac()) {
    terminal.attachCustomKeyEventHandler((event) => {
      const data = event.metaKey && !event.shiftKey && !event.altKey && !event.ctrlKey && MAC_KEYS[event.key];
      if (!data) return true;
      event.preventDefault();
      if (event.type === "keydown") terminal.input(data);
      return false;
    });
  }
  terminal.onResize(({ cols, rows }) => call("terminal_resize", { id, cols, rows }));
  host.addEventListener("focusin", () => {
    lastUsed = id;
    claim();
  });

  // `restored`: saved output is already shown. `saved`: the text last kept.
  // `missing`: the agent said the conversation it was asked to resume is gone.
  const entry = { terminal, fit, host, search, claim, opened: false, restored: false, saved: "", missing: false };
  terminals.set(id, entry);
  // The space a terminal has changes without the window changing: the tab
  // column opening, being resized or narrowed, panes splitting. It fits
  // again then, rather than drawing at its old width over what is beside it.
  // Once it settles: a shell writes its prompt anew at every size it is told.
  let fitting = 0;
  new ResizeObserver(() => {
    if (!entry.opened || !host.isConnected || !host.clientWidth) return;
    clearTimeout(fitting);
    fitting = setTimeout(() => host.isConnected && fit.fit(), 60);
  }).observe(host);
  return entry;
}

/// The keyboard is moving along the tabs, on one not opened yet: a render
/// meanwhile must not take it to the session on screen.
export const onOtherTab = () => !!document.activeElement?.matches(".tab-item:not(.tab-item--selected)");

export function mount(id, slotSelector = "#terminal-host") {
  const slot = document.querySelector(slotSelector);
  if (!slot) return;
  const entry = terminalFor(id);
  slot.append(entry.host);
  if (!entry.opened) {
    entry.terminal.open(entry.host);
    entry.opened = true;
  }
  requestAnimationFrame(() => {
    entry.fit.fit();
    if (!entry.host.contains(document.activeElement)) takeKeyboard(id, entry.terminal);
  });
}

/// After a render, gives the keyboard to the session on screen, unless a
/// field, a dialog or the settings window has it. The shell in the tools
/// panel gets it back if it had it: a button or the palette used meanwhile
/// must not leave the user typing to the agent.
export function takeKeyboard(id, field) {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (state.dialog || state.menu || state.page || state.sessionId !== id || typing || onOtherTab()) return;
  const shell = lastUsed?.startsWith("shell:") && terminals.get(lastUsed);
  (shell && shell.host.isConnected ? shell.terminal : field).focus();
}

/// The terminal a node of the page is in.
export const at = (node) => [...terminals].find(([, entry]) => entry.host.contains(node))?.[0];

export const focus = (id) => terminals.get(id)?.terminal.focus();

// ------------------------------------------------------------------- find --

let findListener = () => {};
/// Told "match n of m" whenever a search's results change.
export const onFindResults = (handler) => {
  findListener = handler;
};

/// Finds `term` in one terminal's scrollback, highlighting every match.
/// `incremental` keeps the current match while the term is still being typed.
export function find(id, term, { previous = false, caseSensitive = false, incremental = false } = {}) {
  const entry = terminals.get(id);
  if (!entry) return false;
  if (!term) {
    entry.search.clearDecorations();
    findListener(id, -1, 0);
    return false;
  }
  const style = getComputedStyle(document.documentElement);
  const read = (name) => style.getPropertyValue(name).trim();
  const options = {
    caseSensitive,
    incremental,
    decorations: {
      matchBackground: read("--term-find"),
      matchOverviewRuler: read("--term-find"),
      activeMatchBackground: read("--term-find-active"),
      activeMatchColorOverviewRuler: read("--term-find-active"),
    },
  };
  return previous ? entry.search.findPrevious(term, options) : entry.search.findNext(term, options);
}

export function endFind(id) {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.search.clearDecorations();
  entry.terminal.clearSelection();
  entry.terminal.focus();
}

/// Types text into the terminal the way a paste does: to the agent, not run.
export function insert(id, text) {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.terminal.paste(text);
  entry.terminal.focus();
}

export function refit() {
  for (const entry of terminals.values()) {
    if (entry.host.isConnected) entry.fit.fit();
  }
}

/// Font, size, scrollback and colours reach terminals that are already open, so
/// a settings change is visible without restarting a session.
export function applySettings() {
  for (const [id, entry] of terminals) {
    entry.terminal.options.fontSize = sizeFor(id);
    entry.terminal.options.scrollback = state.settings.scrollback;
    entry.terminal.options.theme = theme();
    entry.terminal.options.fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    if (entry.host.isConnected) entry.fit.fit();
  }
}

/// The sessions whose terminal is on screen now, for the host to send only
/// their output (`remote_watch`).
export const shownIds = () =>
  [...terminals].filter(([, entry]) => entry.opened && entry.host.isConnected).map(([id]) => id).sort();

/// Output sent while the link to the host was down never arrived: what the host
/// kept of the terminal is shown in place of what this window has. Output that
/// comes while it is asked for waits and follows it, and if the host does not
/// answer, nothing is cleared.
export async function reload(id) {
  const entry = terminals.get(id);
  if (!entry) return;
  const waiting = [];
  entry.waiting = waiting;
  const text = await call("session_output", { id });
  entry.waiting = null;
  if (typeof text === "string") {
    entry.terminal.reset();
    entry.restored = false;
    restore(id, text);
  }
  for (const data of waiting) entry.terminal.write(data);
}

/// Whether any output of the session has reached this window.
export const hasOutput = (id) => !!terminals.get(id)?.restored;

export function forget(id) {
  const entry = terminals.get(id);
  if (!entry) return;
  entry.terminal.dispose();
  entry.host.remove();
  terminals.delete(id);
}

export async function start(id, { background = false } = {}) {
  const { terminal, fit } = terminalFor(id);
  if (!background) { state.sessionId = id; changed(); fit.fit(); }
  if (!(await ensureWorktree(id))) return false;
  const started = await done("session_start", { id, cols: terminal.cols, rows: terminal.rows });
  await loadWorkspace();
  return started;
}

export async function stop(id) {
  await done("session_stop", { id });
}

/// Stopping an agent that has gone idle since it reported a finished turn.
/// The process ends the same way, but the task it belongs to goes to review
/// rather than being recorded as a failure.
export async function hibernate(id) {
  await done("session_hibernate", { id });
}

/// Text typed into a running agent, bracketed and without an Enter unless
/// asked for.
export async function paste(id, text, submit = false) {
  return done("terminal_paste", { id, text, submit });
}

let exitHandler = () => {};
export const onExit = (handler) => {
  exitHandler = handler;
};

/// When each terminal last printed something: how long an agent that reports
/// no state of its own has been quiet.
export const lastOutput = new Map();

export async function wire() {
  await listen("terminal:data", ({ payload }) => {
    lastOutput.set(payload.id, Date.now());
    const entry = terminalFor(payload.id);
    entry.restored = true;
    entry.live = true;
    if (entry.waiting) entry.waiting.push(payload.data);
    else entry.terminal.write(payload.data);
    if (!entry.missing && MISSING.test(payload.data)) {
      entry.missing = true;
      changed();
    }
  });

  // The exit rules are applied in the backend, where they do not depend on a
  // window being there to answer. If one of them fails, say so.
  await listen("terminal:trouble", ({ payload }) => toast(String(payload), "bad"));

  await listen("terminal:exit", async ({ payload }) => {
    const entry = terminals.get(payload.id);
    if (entry) {
      const how =
        payload.cause === "hibernated"
          ? t("session hibernated")
          : payload.cause === "stopped"
            ? t("session stopped")
            : t("session exited with code {code}", { code: payload.code });
      entry.terminal.write(`\r\n\x1b[2m── ${how} ──\x1b[0m\r\n`);
    }
    // An ended session reports nothing: idle, for the devices that ask.
    setAgentState(payload.id, null);
    await snapshot(payload.id);
    await loadWorkspace();
    exitHandler(payload);
  });
}

/// A stopped session's saved output, shown where its terminal would be — as
/// the macOS app does — until the agent is resumed.
export function restore(id, text) {
  const entry = terminalFor(id);
  if (entry.restored) return;
  entry.restored = true;
  entry.saved = text;
  if (!text) return;
  if (MISSING.test(text)) entry.missing = true;
  entry.terminal.write(`\x1b[2m── ${t("saved output · resume to reconnect")} ──\x1b[0m\r\n${text.replace(/\r?\n/g, "\r\n")}\r\n`);
}

export const missingConversation = (id) => !!terminals.get(id)?.missing;

/// Whether a stopped session has nothing worth showing as a terminal: it did
/// not run in this window, and its saved output, once read, is empty or a
/// line or two such as the agent's resume hint. Only then does the
/// conversation stand in for it; until the output is read, the terminal
/// stays.
export function thinOutput(id) {
  const entry = terminals.get(id);
  if (!entry?.restored || entry.live) return false;
  const lines = (entry.saved ?? "").split("\n").filter((line) => /[\p{L}\p{N}]/u.test(line));
  return lines.length < 3;
}

/// Whether the session printed to a terminal since the window opened; a chat
/// never does.
export const ranInTerminal = (id) => !!terminals.get(id)?.live;

/// Keeps what a terminal shows, as rendered, so reviews, the saved output and
/// the next launch have it. Only when it changed.
export async function snapshot(id) {
  const entry = terminals.get(id);
  // A window on another host sees only what it watched; the host keeps its own.
  // A host nobody looks at keeps it too, from terminals it never opened.
  if (!entry || isRemote || !(entry.opened || state.relay.status?.hostEnabled)) return;
  // A chat keeps its own saved output; an old terminal must not replace it.
  if (viewOf(anySession(id)) === "chat") return;
  const text = buffer(id, 1500);
  if (!text || text === entry.saved) return;
  entry.saved = text;
  await call("session_snapshot", { id, text });
}

export async function snapshotRunning() {
  for (const id of state.running) await snapshot(id);
}

/// The buffer, or its last `limit` lines, for anything that quotes the agent.
export function buffer(id, limit = Infinity) {
  const entry = terminals.get(id);
  if (!entry) return "";
  const lines = [];
  const active = entry.terminal.buffer.active;
  for (let row = Math.max(0, active.length - limit); row < active.length; row += 1) {
    lines.push(active.getLine(row)?.translateToString(true) ?? "");
  }
  return lines.join("\n").trimEnd();
}

export { toast };
