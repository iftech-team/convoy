// The store, and the one place that talks to the backend.
//
// No framework: the app re-renders from state on every change, and the pieces
// that cannot survive that — the terminals — live outside the rendered tree.

import { invoke, isRemote } from "./transport.js";
import { icons } from "./icons.js";
import { applyThemeColors } from "./themes.js";
import { sessionStateOf, sleptBy } from "./session-state.js";
import { taskPhase, taskSteps } from "./phase.js";
import { t } from "./i18n.js";

const COLLAPSED = "convoy.collapsedProjects";
const COLLAPSED_TABS = "convoy.collapsedTabGroups";
const TAB_COLUMN = "convoy.tabColumnWidth";
export const TAB_COLUMN_MIN = 180;
export const TAB_COLUMN_MAX = 420;

function remembered(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSED, JSON.stringify([...state.collapsed]));
  } catch {
    /* not remembered */
  }
}

/// Projects folded shut in the tab strip or column. Apart from the sidebar's
/// folds: hiding a project's tabs need not hide it in the sidebar.
export function saveCollapsedTabs() {
  try {
    localStorage.setItem(COLLAPSED_TABS, JSON.stringify([...state.collapsedTabs]));
  } catch {
    /* not remembered */
  }
}

export const clampTabColumn = (width) =>
  Math.round(Math.max(TAB_COLUMN_MIN, Math.min(TAB_COLUMN_MAX, Number(width) || 240)));

export function saveTabColumn() {
  try {
    localStorage.setItem(TAB_COLUMN, String(state.tabColumnWidth));
  } catch {
    /* not remembered */
  }
}

/// Tabs pinned to the top of the column, ahead of every project.
export function savePinnedTabs() {
  try {
    localStorage.setItem("convoy.pinnedTabs", JSON.stringify([...state.pinnedTabs]));
  } catch {
    /* not remembered */
  }
}

export function saveTabColumnSlim() {
  try {
    localStorage.setItem("convoy.tabColumnSlim", state.tabColumnSlim ? "1" : "0");
  } catch {
    /* not remembered */
  }
}

/// The projects whose queue runs. The window that runs them tells the backend
/// at every change, so a device can see them (docs/remote.md); a window on
/// another host only mirrors what that host reports.
class Queues extends Set {
  add(id) {
    super.add(id);
    this.publish();
    return this;
  }

  delete(id) {
    const had = super.delete(id);
    if (had) this.publish();
    return had;
  }

  publish() {
    if (!isRemote) invoke("remote_publish_queues", { projects: [...this] }).catch(() => {});
  }

  mirror(ids) {
    super.clear();
    for (const id of ids) super.add(id);
  }
}

export const state = {
  settings: {
    theme: "dark",
    default_agent: "claude",
    font_size: 13,
    scrollback: 10000,
    claude_usage: false,
    notifications: false,
    keep_awake: "off",
    hibernate_minutes: 0,
    worktree_idle_days: 14,
    archive_idle_days: 14,
    shortcuts: {},
  },
  projects: [],
  sessions: [],
  /// Every project's sessions that are not archived. `sessions` is the
  /// selected project's, archived ones included when they are shown.
  allSessions: [],
  quickCommands: [],
  storage: "",
  /// This build's version, and a newer one downloaded and waiting for a
  /// restart to install it.
  version: "",
  update: null,
  /// Settings' own check: under way, how it failed, or when it found nothing.
  updateCheck: null,
  running: [],
  projectId: null,
  sessionId: null,
  /// A second session shown beside the first. In memory only: which two
  /// terminals someone had open is not worth writing to the workspace.
  tab: "tasks",
  filter: "",
  search: "",
  // Which sessions the list shows: all, run, ask, review or archive.
  sessionsShow: "all",
  dialog: null,
  /// The Files & Changes view, when it is open.
  files: null,
  /// Specs and tasks for the selected project.
  planning: null,
  /// Projects whose queue is running. In memory only: a restart never resumes
  /// a queue on its own.
  queues: new Queues(),
  /// Why each project's queue paused: { taskId, title, reason }. Kept until
  /// the queue runs again or the person dismisses it.
  queuePaused: new Map(),
  /// What each running agent last reported, from its hooks.
  agentState: new Map(),
  /// Convoy Remote: this app's link to the relay (`remote_status`), the hosts
  /// it knows, and in a window on another host, whether that host is online.
  relay: { status: null, hosts: [] },
  /// The first-run checklist was put away, on this machine.
  checklistDismissed: (() => {
    try {
      return localStorage.getItem("convoy.onboarding.dismissed") === "1";
    } catch {
      return false;
    }
  })(),
  /// Sessions Convoy put to sleep, which stopped but keep their conversation.
  asleep: new Set(),
  /// When each terminal session started waiting, for the approvals inbox.
  waitingSince: new Map(),
  /// Inbox rows showing their full detail.
  inboxExpanded: new Set(),
  // Projects the user folded shut in the sidebar, kept across launches.
  collapsed: new Set(remembered(COLLAPSED)),
  // Projects whose tabs are folded away in the tab strip; per machine.
  collapsedTabs: new Set(remembered(COLLAPSED_TABS)),
  // Tabs pinned ahead of every project, as tiles; per machine.
  pinnedTabs: new Set(remembered("convoy.pinnedTabs")),
  // The vertical tab column narrowed to icons, widening while hovered.
  tabColumnSlim: (() => {
    try {
      return localStorage.getItem("convoy.tabColumnSlim") === "1";
    } catch {
      return false;
    }
  })(),
  // The sidebar lists every project's sessions rather than the current
  // one's, until one is picked; per machine.
  allProjects: true,
  // The second way of working (DESIGN.md, "Two modes"): every project and
  // every open session on screen, whichever is chosen; per machine.
  operator: (() => {
    try {
      return localStorage.getItem("convoy.mode") === "operator";
    } catch {
      return false;
    }
  })(),
  // In a narrow window the sidebar opens over the page.
  sidebarOver: false,
  // Where the window has been, for Back and Forward.
  trail: { back: [], forward: [], at: null, moving: false },
  // What the vertical column's filter box holds. In memory only.
  tabFilter: "",
  // The vertical tab column's width, per machine since screens differ.
  tabColumnWidth: (() => {
    try {
      return clampTabColumn(localStorage.getItem(TAB_COLUMN) ?? 240);
    } catch {
      return 240;
    }
  })(),
  // Groups as folding rows (on) or a flat list (off); per machine.
  groupHierarchy: (() => {
    try {
      return localStorage.getItem("convoy.groupHierarchy") !== "0";
    } catch {
      return true;
    }
  })(),
  // Tasks as a board (the default) or a list grouped by status; per machine.
  hideDone: (() => {
    try {
      return !!localStorage.getItem("convoy.hideDone");
    } catch {
      return false;
    }
  })(),
  taskView: (() => {
    try {
      return localStorage.getItem("convoy.taskView") === "list" ? "list" : "board";
    } catch {
      return "board";
    }
  })(),
  // The order of tasks within a phase (task-sort.js); per machine.
  taskSort: (() => {
    try {
      return localStorage.getItem("convoy.taskSort") ?? "queue";
    } catch {
      return "queue";
    }
  })(),
  // Sessions picked with ⌘-click (Ctrl-click elsewhere) in the sidebar.
  /// Rows picked to delete on the Sessions list (`s:<id>`, `c:<agent>:<id>`);
  /// null when not picking.
  picked: null,
  // Open terminal tabs, in the order shown, and what each one displays.
  tabs: [],
  tabInfo: {},
  // 1, 2 or 4 panes; what each shows; which one has focus.
  layout: 1,
  panes: [],
  focus: 0,
  // Branch and changed files per project, for detailed sidebar rows.
  projectGit: new Map(),
  // "settings" while the settings page replaces the window.
  page: null,
  settingsSection: "General",
  /// The page under Settings or a project's settings.
  behind: null,
  capturing: null,
};

let onChange = () => {};
export const observe = (handler) => {
  onChange = handler;
};
export const changed = () => onChange();

/// The models of an agent for an account, read once and kept: the sheets'
/// pickers, and a chat's before its agent has listed its own.
const modelsLoading = new Set();
export function ensureModels(agent, profileId = "") {
  const key = `${agent}:${profileId ?? ""}`;
  state.models ??= {};
  if (state.models[key] || modelsLoading.has(key)) return;
  modelsLoading.add(key);
  call("models_list", { agent, profileId: profileId || null }).then((models) => {
    modelsLoading.delete(key);
    state.models[key] = models ?? [];
    changed();
  });
}

/// Records what an agent is doing and, in the app's own window, tells Convoy
/// Remote: this window is the one that knows what its sidebar shows, and a
/// device that connects later asks for it. In a window on another host the
/// state comes from that host and is not sent back. Nothing means idle.
export function setAgentState(id, next) {
  if (next) state.agentState.set(id, next);
  else state.agentState.delete(id);
  if (!isRemote) invoke("remote_publish_state", { id, state: next && next !== "ended" ? next : "idle" }).catch(() => {});
}

// ------------------------------------------------------------------ toast --

const toastHost = () => document.querySelector("#toasts");

/// The most toasts shown at once: older ones give way, so a burst never
/// covers the page.
const TOASTS = 3;

/// An error toast's mark, so an error is told apart by more than its colour.
const ERROR_MARK =
`<span class="toast__mark">${icons.warn}</span>`;

export function toast(message, kind = "info") {
  const host = toastHost();
  if (!host) return;
  const error = kind === "error";
  // The same thing said again while it still shows is not news.
  const said = String(message).replace(/^Error:\s*/, "");
  if ([...host.children].some((shown) => shown.textContent === said && !shown.classList.contains("toast--leaving"))) return;
  const element = document.createElement("div");
  element.className = `toast${error ? " toast--error" : ""}`;
  // An error is read out at once; anything else waits its turn.
  if (error) element.setAttribute("role", "alert");
  const text = document.createElement("span");
  // A raw error reads "Error: …"; the mark already says so.
  text.textContent = said;
  if (error) element.insertAdjacentHTML("afterbegin", ERROR_MARK);
  element.append(text);
  // A click dismisses it; an error stays longer, to be read.
  element.addEventListener("click", () => element.remove());
  while (host.children.length >= TOASTS) host.firstElementChild.remove();
  host.append(element);
  setTimeout(() => {
    if (!element.isConnected) return;
    element.classList.add("toast--leaving");
    setTimeout(() => element.remove(), 180);
  }, error ? 12000 : 4000);
}

// ------------------------------------------------------------------- call --

// `undefined` means the call failed, never `null`: a command returning unit
// resolves to `null`, and using that as the failure signal would make a
// successful save look rejected.
export async function call(command, args) {
  try {
    return await invoke(command, args);
  } catch (error) {
    toast(error, "error");
    return undefined;
  }
}

/// True when the call went through, for commands that return nothing.
export async function done(command, args) {
  return (await call(command, args)) !== undefined;
}

/// Like `call`, but the caller handles the failure itself.
export async function attempt(command, args) {
  try {
    return { ok: true, value: await invoke(command, args) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

// ----------------------------------------------------------------- lookups --

export const project = () =>
  state.projects.find((item) => item.id === state.projectId);
export const session = () =>
  state.sessions.find((item) => item.id === state.sessionId);
export const isRunning = (id) => state.running.includes(id);

/// Where a session stands, in the one vocabulary every view uses
/// (session-state.js). `running` defaults to the process list.
export const sessionState = (item, running = isRunning(item.id)) =>
  sessionStateOf(item, { running, agent: state.agentState.get(item.id), asleep: state.asleep.has(item.id) });

/// What the window knows of a session, for telling a working stage from a
/// stalled one.
const live = {
  session(id) {
    const item = id ? anySession(id) : null;
    return item ? { running: isRunning(id), started: !!item.started, agent: state.agentState.get(id) } : null;
  },
};

/// Who does a step: its session's agent, DeepSeek when it runs on that
/// account, or the one expected to while there is no session.
export function agentAt({ session: id, agent }) {
  const item = id ? anySession(id) : null;
  if (!item) return agent ?? null;
  return (state.profiles ?? []).find((profile) => profile.id === item.profile_id)?.provider === "deepseek" ? "deepseek" : item.agent;
}

/// Where a task stands, in five phases (phase.js), from what is running now,
/// and its `agent`: the one at that step, or the builder when nothing more
/// runs. Null while Convoy itself works, as when it opens a pull request.
export function phaseOf(task) {
  const phase = taskPhase(task, live);
  if (phase.phase === "working" && !phase.label.startsWith("{agent}")) return { ...phase, agent: null };
  const at = ["ready", "done"].includes(phase.phase) ? "build" : phase.step;
  const step = stepsOf(task, state.projects.find((item) => item.id === task.project_id)).find((item) => item.key === at);
  return { ...phase, agent: (step && agentAt(step)) ?? task.agent };
}
/// Its six steps (phase.js), from what is running now.
export const stepsOf = (task, project) => taskSteps(task, project, live);

/// Which stopped sessions are asleep, from each one's newest start or stop in
/// the activity feed (newest first). A session the feed says nothing about
/// keeps what its exit said.
export function noteSleep(events) {
  const seen = new Set();
  for (const event of events ?? []) {
    if (!event.session_id || seen.has(event.session_id)) continue;
    if (!["started", "resumed", "hibernated", "exited"].includes(event.kind)) continue;
    seen.add(event.session_id);
    if (sleptBy(event)) state.asleep.add(event.session_id);
    else state.asleep.delete(event.session_id);
  }
}
/// A project's page in the tab strip, beside the session tabs.
export const PROJECT_TAB = "project:";
export const projectTab = (id) => PROJECT_TAB + id;
export const isProjectTab = (id) => typeof id === "string" && id.startsWith(PROJECT_TAB);
/// The tab of what the main area shows: the open session, or the page of
/// the selected project. `null` on Home, Files, Settings and the like.
export function currentTab() {
  if (filesPage() || (state.page && state.page !== "project")) return null;
  if (state.sessionId) return state.sessionId;
  return state.projectId ? projectTab(state.projectId) : null;
}
/// Open tabs in a column of their own; without it the sidebar's sessions
/// are the only list. An operator's sidebar has no sessions, so the column is
/// always there.
export const tabsVertical = () => state.operator || state.settings.tab_layout === "vertical";
/// Only an operator's sidebar has a side; the column takes the other one.
export const sidebarRight = () => state.operator && state.settings.sidebar_side === "right";
export const columnRight = () => (state.operator ? !sidebarRight() : state.settings.tab_side === "right");

/// What Focus lists: every project, or the chosen one alone. An operator
/// always has them all, and what Focus was left on is kept for the way back.
const focusAll = () => {
  try {
    return localStorage.getItem("convoy.allProjects") !== "0";
  } catch {
    return true;
  }
};
state.allProjects = state.operator || focusAll();

/// Switches between the two modes. Tabs, panes and the open session stay as
/// they are. Returns the project Focus goes back to, when it was on one.
export function setOperator(on) {
  if (on === state.operator) return null;
  let back = null;
  try {
    if (on) localStorage.setItem("convoy.focusProject", (!state.allProjects && state.projectId) || "");
    else back = localStorage.getItem("convoy.focusProject");
    localStorage.setItem("convoy.mode", on ? "operator" : "focus");
  } catch {
    /* not remembered */
  }
  state.operator = on;
  state.allProjects = on || focusAll();
  return !state.allProjects && state.projects.some((item) => item.id === back) ? back : null;
}
/// Tabs drawn under a header per project, which folds.
export const tabsGrouped = () => state.settings.tab_grouping !== false;
/// The group key pinned tabs share, never a project id.
export const PINNED = "\u0000pinned";
/// Files & Changes as a page of its own; beside a session it is a tab of the
/// panel, and holds the same.
export const filesPage = () => (state.files && !state.files.beside ? state.files : null);

export const anySession = (id) =>
  state.sessions.find((item) => item.id === id) ??
  state.allSessions.find((item) => item.id === id);

/// A session set aside for long lost its worktree to free the space: it is
/// brought back before its agent starts. False when that failed.
export async function ensureWorktree(id) {
  const item = anySession(id);
  if (!item?.worktree_removed || item.archived) return true;
  toast(t("Bringing back the worktree of “{title}”…", { title: item.title }));
  const result = await attempt("worktree_restore", { id });
  if (!result.ok) {
    toast(result.error, "error");
    return false;
  }
  // The checkout is there; only its setup failed, which the agent can finish.
  if (result.value) toast(result.value, "error");
  await loadWorkspace();
  return true;
}

/// The account last used per agent, which new sessions start with, as the
/// macOS app's "active" account. Per machine; an empty string is the system
/// login.
const ACCOUNT_KEY = "convoy.activeAccount";

export function activeAccount(agent) {
  try {
    const id = JSON.parse(localStorage.getItem(ACCOUNT_KEY) ?? "{}")?.[agent] ?? "";
    return (state.profiles ?? []).some((item) => item.id === id && item.agent === agent && !item.provider) ? id : "";
  } catch {
    return "";
  }
}

export function rememberAccount(agent, id) {
  try {
    const saved = JSON.parse(localStorage.getItem(ACCOUNT_KEY) ?? "{}") ?? {};
    saved[agent] = id || "";
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(saved));
  } catch {
    /* not remembered */
  }
}

/// The model and effort last picked per agent, as Claude Code and Codex keep
/// the last /model: every new session and task starts with them, and what is
/// picked in one dialog belongs to that session or task alone. Per machine.
const CHOICE_KEY = "convoy.lastModel";

export function lastChoice(agent) {
  try {
    const saved = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}")?.[agent] ?? {};
    return {
      model: typeof saved.model === "string" && saved.model !== "__loading" ? saved.model : "",
      effort: typeof saved.effort === "string" ? saved.effort : "",
    };
  } catch {
    return { model: "", effort: "" };
  }
}

export function rememberChoice(agent, model, effort) {
  try {
    const saved = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}") ?? {};
    saved[agent] = { model: model && model !== "__loading" ? model : "", effort: effort || "" };
    localStorage.setItem(CHOICE_KEY, JSON.stringify(saved));
  } catch {
    /* not remembered */
  }
}

// -------------------------------------------------------------- loading ---

/// Whether the chat is offered at all: Settings → Agents, off until turned on.
export const chatOffered = () => !!state.settings.chat_view;

export async function loadSettings() {
  const settings = await call("settings_read");
  if (!settings) return;
  state.settings = settings;
  state.storage = settings.storage;
  applyTheme();
}

export function applyTheme() {
  const root = document.documentElement;
  if (state.settings.theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", state.settings.theme);
  applyThemeColors();
  paintFrame();
}

/// The window's own frame, its title bar and what shows before a page is
/// drawn, in the page's colours. Not every system can; there it stays as is.
async function paintFrame() {
  const { theme } = state.settings;
  const color = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(theme === "system" ? null : theme);
    await getCurrentWindow().setBackgroundColor(color);
  } catch {
    /* unsupported here */
  }
}

/// `required` is for the first load: a workspace that cannot be read at all is
/// not a passing failure to toast, it is the reason the window is empty, and
/// the caller paints it. Later loads stay quiet so a transient failure does not
/// replace a working window.
export async function loadWorkspace({ required = false } = {}) {
  const result = await attempt("workspace_read");
  if (!result.ok) {
    if (required) throw new Error(result.error);
    toast(result.error, "bad");
    return;
  }
  const view = result.value;
  state.projects = view.projects;
  state.allSessions = view.sessions ?? [];
  state.running = view.running;
  state.storage = view.storage;
  if (!state.projectId && view.projects.length) {
    state.projectId = view.projects[0].id;
  }
  if (state.projectId && !view.projects.some((p) => p.id === state.projectId)) {
    state.projectId = view.projects[0]?.id ?? null;
    state.sessionId = null;
  }
  await loadSessions();
}

export async function loadSessions() {
  const { projectId } = state;
  if (!projectId) {
    state.sessions = [];
    return changed();
  }
  const sessions = await call("sessions_for", {
    projectId,
    archived: state.sessionsShow === "archive",
  });
  // Another project was picked meanwhile: this answer is not its list.
  if (state.projectId !== projectId) return loadSessions();
  state.sessions = sessions ?? [];
  // The selected project's list is the fresher one.
  state.allSessions = [
    ...state.allSessions.filter((item) => item.project_id !== projectId),
    ...state.sessions.filter((item) => !item.archived),
  ];
  // A pane showing a session of this project that has since been archived
  // or removed would draw something that is not there.
  state.panes = state.panes.map((id) => {
    const item = state.sessions.find((entry) => entry.id === id);
    return item && item.archived ? null : id;
  });
  if (state.sessionId && !state.sessions.some((s) => s.id === state.sessionId)) {
    state.sessionId = null;
  }
  const commands = await call("quick_commands_read", { projectId });
  if (state.projectId === projectId) state.quickCommands = commands ?? [];
  changed();
}

export async function loadPlanning() {
  if (!state.projectId) return;
  state.planning = await call("planning_read", { projectId: state.projectId });
  changed();
}
