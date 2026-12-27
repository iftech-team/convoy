// The tools beside a session: its changes, a browser, its files, a shell, the
// checkpoints, the pull request, and its skills and helpers. Each opens as a
// tab of its own, and every session keeps its own set.

import { icons } from "./icons.js";
import { button, escape } from "./ui.js";
import { t } from "./i18n.js";
import { isRemote } from "./transport.js";
import { anySession, attempt, call, session, state, toast } from "./state.js";
import { taskOfSession } from "./views.js";
import { binding, label } from "./shortcuts.js";
import { filesBeside } from "./views-files.js";
import { helpersList } from "./views-helpers.js";
import { skillsList } from "./views-skills.js";
import { turnsBody, turnsFoot } from "./turns.js";
import { prBody, prFoot } from "./pull-requests.js";
import * as terminal from "./terminal.js";

/// Each tool's icon, its name and the shortcut that shows and hides it.
const TOOLS = {
  diff: ["diff", "Changes", "files"],
  web: ["preview", "Browser", "browser"],
  files: ["folderOpen", "Files", "fileList"],
  shell: ["terminal", "Terminal", "shell"],
  back: ["history", "Checkpoints"],
  pr: ["pull", "Pull request"],
  skills: ["sparkles", "Skills and helpers"],
};
/// These run on this computer, and there can be several of each.
const MANY = ["web", "shell"];
const offered = () => Object.keys(TOOLS).filter((kind) => !isRemote || !MANY.includes(kind));

const WIDTH_KEY = "convoy.toolsWidth";
const kindOf = (key) => key?.split(":")[0];
const web = (page) => `web:${page}`;
const keys = (action) => (action && binding(action) ? label(binding(action)) : "");

/// The tab to show once the one at `index` is gone.
export const neighbour = (list, index) => list[index] ?? list[index - 1] ?? null;

/// `opens` are the tools' own ways of reading what they show.
export function installToolPanel({ render, browser, opens }) {
  /// Each session's tabs, and the one shown; none shown is the list of tools.
  const sets = new Map();
  let wide = false;
  let width = Number(localStorage.getItem(WIDTH_KEY)) || 520;

  const setOf = (id) => sets.get(id) ?? sets.set(id, { list: [], at: null }).get(id);
  /// A page in a window of its own has no tab until it is back.
  const listed = (set) => set.list.filter((key) => kindOf(key) !== "web" || !browser().isAway(key.slice(4)));
  const shownKey = () => {
    const current = state.tools && session();
    if (!current) return null;
    const set = setOf(current.id);
    return listed(set).includes(set.at) ? set.at : null;
  };

  // ----------------------------------------------------------- the tabs ---

  function open(kind, { more = false } = {}) {
    const current = session();
    if (!current || !offered().includes(kind)) return;
    const set = setOf(current.id);
    const there = listed(set).filter((key) => kindOf(key) === kind);
    let key = there.includes(set.at) ? set.at : there.at(-1);
    if (!key || (more && MANY.includes(kind))) {
      // A page's tab waits for the page.
      if (kind === "web") key = web("");
      else if (kind === "shell") key = `shell:${1 + Math.max(0, ...set.list.filter((one) => kindOf(one) === "shell").map((one) => Number(one.slice(6))))}`;
      else key = kind;
      if (!set.list.includes(key)) set.list.push(key);
    }
    state.tools = true;
    state.menu = null;
    show(set, key);
  }

  function show(set, key) {
    set.at = key;
    render();
    if (kindOf(key) === "web") browser().focus();
    if (kindOf(key) === "shell") terminal.focus(shellId(key));
  }

  function close(key, id = state.sessionId) {
    const set = setOf(id);
    const index = set.list.indexOf(key);
    if (index < 0) return;
    if (key.length > 4 && kindOf(key) === "web") browser().close(key.slice(4));
    if (kindOf(key) === "shell") {
      call("session_stop", { id: shellId(key, id) });
      terminal.forget(shellId(key, id));
      started.delete(shellId(key, id));
    }
    drop(set, index);
    render();
  }

  function drop(set, index) {
    const [key] = set.list.splice(index, 1);
    if (set.at === key) set.at = neighbour(set.list, index);
  }

  /// The shortcut: shows a tool, and hides the panel when it is shown already.
  function toggle(kind) {
    if (kindOf(shownKey()) !== kind) return open(kind);
    state.tools = false;
    render();
  }

  // ---------------------------------------------------- the browser's pages ---

  /// The browser is there, and these pages are open. Ones with no tab yet come
  /// to the session that asked for a browser; without any it gets a new one.
  function connected(pages) {
    const set = setOf(state.sessionId);
    const index = set.list.indexOf(web(""));
    if (index < 0) return;
    const taken = new Set([...sets].filter(([id]) => anySession(id)).flatMap(([, one]) => one.list));
    const loose = pages.map(web).filter((key) => !taken.has(key));
    if (!loose.length) return browser().create();
    set.list.splice(index, 1, ...loose);
    if (set.at === web("")) set.at = loose.at(-1);
    render();
  }

  /// A page just opened: a link's goes to the session whose page had it, an
  /// agent's to the agent's session, the rest to the one on screen. It comes
  /// to the front unless another tool is being used there.
  function opened(page, { opener, driver }) {
    const parent = opener && [...sets].find(([, one]) => one.list.includes(web(opener)))?.[0];
    const id = parent ?? (anySession(driver) ? driver : state.sessionId);
    if (!id) return;
    const set = setOf(id);
    const waiting = set.list.indexOf(web(""));
    if (waiting >= 0) set.list[waiting] = web(page);
    else set.list.push(web(page));
    if (!set.at || kindOf(set.at) === "web") set.at = web(page);
    render();
  }

  function closed(page) {
    for (const set of sets.values()) if (set.list.includes(web(page))) drop(set, set.list.indexOf(web(page)));
    render();
  }

  /// Brings a page's tab to the front, where the browser is being shown.
  function front(page) {
    const found = [...sets].find(([, one]) => one.list.includes(web(page)));
    // One a window opened has had no tab yet.
    if (!found) return opened(page, {});
    found[1].at = web(page);
    render();
  }

  /// The browser went away: one tab waits for it in each session that had any.
  function lost() {
    for (const set of sets.values()) {
      const first = set.list.findIndex((key) => kindOf(key) === "web");
      if (first < 0) continue;
      const at = kindOf(set.at) === "web";
      set.list = set.list.filter((key) => kindOf(key) !== "web");
      set.list.splice(first, 0, web(""));
      if (at) set.at = web("");
    }
    render();
  }

  /// The pages of the session on screen.
  const pages = () => listed(setOf(state.sessionId)).filter((key) => kindOf(key) === "web").map((key) => key.slice(4));

  // ----------------------------------------------------------- the shells ---

  const shellId = (key, id = state.sessionId) => `shell:${id}:${key.slice(6)}`;
  const started = new Set();

  async function startShell(key) {
    const session = state.sessionId;
    const id = shellId(key);
    if (started.has(id)) return;
    started.add(id);
    const { terminal: xterm, fit } = terminal.terminalFor(id);
    // It opens at the size it is shown at, not at one it is told to leave.
    fit.fit();
    const result = await attempt("shell_open", { id: session, number: Number(key.slice(6)), cols: xterm.cols || 80, rows: xterm.rows || 24 });
    if (result.ok) return;
    toast(result.error, "error");
    close(key, session);
  }

  /// Its shell ended, by `exit` or by itself: so does its tab.
  function shellEnded(terminalId) {
    const [, id, number] = /^shell:(.*):(\d+)$/.exec(terminalId) ?? [];
    if (id) close(`shell:${number}`, id);
  }

  // -------------------------------------------------------------- drawing ---

  function strip() {
    const set = setOf(state.sessionId);
    const list = listed(set);
    if (!list.length) return "";
    const at = shownKey();
    const tab = (key) => {
      const kind = kindOf(key);
      const [icon, name] = TOOLS[kind];
      const page = kind === "web" ? browser().tab(key.slice(4)) : {};
      const number = kind === "shell" && key !== "shell:1" ? ` ${key.slice(6)}` : "";
      const title = page.name ?? `${t(name)}${number}`;
      return `<div class="tool-tab${key === at ? " tool-tab--on" : ""}">
          <button data-tool="at" data-key="${escape(key)}" aria-pressed="${key === at}" title="${escape(title)}">${page.picture ? `<img src="${escape(page.picture)}" alt="" />` : icons[icon]}<span>${escape(title)}</span></button>
          <button class="tool-tab__close" data-tool="close" data-key="${escape(key)}" aria-label="${escape(t("Close: {name}", { name: title }))}"${page.locked ? " disabled" : ""}>${icons.close}</button>
        </div>`;
    };
    return `<div class="tools__tabs" data-scroll="tool-tabs">${list.map(tab).join("")}${button({ icon: "plus", kind: at ? "quiet" : "quiet button--on", title: t("Open a tool"), data: { tool: "list" } })}</div>
      ${button({ icon: wide ? "shrink" : "expand", kind: "quiet", title: wide ? t("Make the panel narrower") : t("Fill the window with the panel"), data: { tool: "wide" } })}`;
  }

  /// The tabs alone: a page's title changes without a render.
  function draw() {
    const node = document.querySelector(".tools__strip");
    if (!node) return;
    const html = strip();
    if (node.dataset.drawn !== html) node.innerHTML = node.dataset.drawn = html;
  }

  function launcher(current) {
    const url = taskOfSession(current.id)?.task?.pr_url;
    const says = {
      diff: state.settings.git_status === false ? "" : state.git?.changed || "",
      pr: /\/(\d+)\/?$/.exec(url ?? "")?.[1]?.replace(/^/, "#") ?? "",
    };
    return `<div class="tools__launcher"><ul>${offered()
      .map((kind) => {
        const [icon, name, action] = TOOLS[kind];
        return `<li><button data-tool="open" data-key="${kind}">${icons[icon]}<span>${escape(t(name))}</span>${says[kind] ? `<span class="tools__says">${escape(String(says[kind]))}</span>` : ""}<kbd>${escape(keys(action))}</kbd></button></li>`;
      })
      .join("")}</ul></div>`;
  }

  function body(current, key) {
    const kind = kindOf(key);
    if (!kind) return launcher(current);
    if (kind === "web") return `<div class="tools__host" id="browser-host" data-page="${escape(key.slice(4))}"></div>`;
    if (kind === "shell") return '<div class="term tools__host" id="shell-host"></div>';
    const read = state.beside?.id === current.id ? state.beside : {};
    const inner = {
      diff: () => filesBeside(state.files, "changes"),
      files: () => filesBeside(state.files, "files"),
      back: () => (read.turns ? turnsBody(read.turns) + `<div class="tools__acts">${turnsFoot(read.turns)}</div>` : ""),
      pr: () => (read.pr ? prBody(read.pr) + `<div class="tools__acts">${prFoot(read.pr)}</div>` : ""),
      skills: () => skillsList(current) + helpersList(current.id),
    }[kind]();
    return `<div class="tools__body" data-scroll="tool-${kind}">${inner}</div>`;
  }

  /// The panel's place beside the session, when it is open.
  function view() {
    const current = session();
    if (!current || !state.tools) return "";
    const tabs = strip();
    return `<aside class="tools${wide ? " tools--wide" : ""}" style="--tools-width:${width}px" aria-label="${escape(t("Session tools"))}">
        <div class="tools__grip"></div>
        ${tabs ? `<div class="tools__strip">${tabs}</div>` : ""}
        ${body(current, shownKey())}
      </aside>`;
  }

  const holdsFocus = () => !!document.querySelector("#shell-host")?.contains(document.activeElement);

  /// After a render: what the tab on screen shows is put in, and read if it
  /// was not.
  function mount(refocus) {
    const grip = document.querySelector(".tools__grip");
    if (grip) drag(grip);
    const key = grip ? shownKey() : null;
    const kind = kindOf(key);
    if (kind === "shell") {
      terminal.mount(shellId(key), "#shell-host");
      startShell(key);
      if (refocus) terminal.focus(shellId(key));
    }
    const id = state.sessionId;
    if (state.beside?.id !== id) state.beside = { id };
    if (kind === "diff" || kind === "files") {
      if (state.files?.beside !== id) opens.files(kind === "diff" ? "changes" : "files");
      else if ((state.files.view === "files") !== (kind === "files")) opens.view(kind === "diff" ? "changes" : "files");
    } else if (kind === "back" && !state.beside.turns) state.beside.turns = opens.turns(session());
    else if (kind === "pr" && !state.beside.pr) state.beside.pr = opens.pr(session());
  }

  function drag(grip) {
    grip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const panel = grip.parentElement;
      const from = event.clientX;
      const before = panel.getBoundingClientRect().width;
      grip.setPointerCapture(event.pointerId);
      const move = (next) => {
        width = Math.max(320, Math.round(before + from - next.clientX));
        panel.style.setProperty("--tools-width", `${width}px`);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("lostpointercapture", () => {
        grip.removeEventListener("pointermove", move);
        width = Math.round(panel.getBoundingClientRect().width);
        localStorage.setItem(WIDTH_KEY, String(width));
      }, { once: true });
    });
  }

  /// A click anywhere. True when it was ours.
  function onClick(target) {
    const { tool, key } = target.dataset;
    if (!tool) return false;
    const set = setOf(state.sessionId);
    if (tool === "toggle") {
      state.tools = !state.tools;
      state.menu = null;
      render();
    } else if (tool === "open") open(key, { more: true });
    else if (tool === "at") show(set, key);
    else if (tool === "close") close(key);
    else if (tool === "list") show(set, null);
    else if (tool === "wide") {
      wide = !wide;
      render();
    }
    return true;
  }

  return { view, mount, holdsFocus, onClick, open, toggle, draw, shellEnded, connected, opened, closed, front, lost, pages, shows: (kind) => kindOf(shownKey()) === kind };
}
