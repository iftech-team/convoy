// Bootstrap, rendering and every action the window offers.

import { installTasks } from "./tasks.js";
import { agentName, joinDetails, newTaskDefaults, splitDetails, taskModeOf } from "./task-defaults.js";
import { acpAgents, deepseekProfile, fromKey, hasTerminal, isAcp, isProviderAccount, loadAcpAgents, loadAcpRegistry, pickedAgent, splitCommand } from "./agents.js";
import * as motion from "./motion.js";
import { dropStatus, movable, nextStep } from "./phase.js";
import { canTest, presetPatch } from "./presets.js";
import { sessionLabel } from "./session-state.js";
import { icons } from "./icons.js";
import { getVersion } from "@tauri-apps/api/app";
import { emitLocal, emitTo, invoke, isRemote, listen, listenLocal, remoteName } from "./transport.js";
import { open as openDialogNative, save as saveDialogNative } from "@tauri-apps/plugin-dialog";
import {
  chatOffered,
  applyTheme,
  attempt,
  call,
  changed,
  done,
  ensureWorktree,
  isRunning,
  noteSleep,
  phaseOf,
  sessionState,
  loadPlanning,
  loadSessions,
  loadSettings,
  loadWorkspace,
  anySession,
  saveCollapsed,
  activeAccount,
  rememberAccount,
  lastChoice,
  rememberChoice,
  observe,
  project,
  session,
  state,
  toast,
  ensureModels,
  PROJECT_TAB,
  projectTab,
  isProjectTab,
  currentTab,
  tabsGrouped,
  columnRight,
  setOperator,
  sidebarRight,
  tabsVertical,
  saveCollapsedTabs,
  saveTabColumn,
  clampTabColumn,
  savePinnedTabs,
  saveTabColumnSlim,
  setAgentState,
  PINNED,
  filesPage,
} from "./state.js";
import { groupBounds, moveGroup, normalizeOrder } from "./tab-groups.js";
import { escape, plural, value } from "./ui.js";
import { language, setLanguage, t } from "./i18n.js";
import { SHORTCUTS, binding, capture, label, matches } from "./shortcuts.js";
import { applyZoom, percent, setZoom, stepZoom, uiZoom } from "./zoom.js";
import { chooseTheme } from "./themes.js";
import { applyMonoFont, chooseMonoFont, setCustomMonoFont } from "./fonts.js";
import { dialogView, effortLevels, sweepChoices, sweepGroups, sweepProject, sweepVisible } from "./dialogs.js";
import * as terminal from "./terminal.js";
import { addImage, answer, chatEvent, chatExited, chatSnapshot, chatText, dropFiles, historyChanged, insertDraft, mountChat, pickImages, reloadHistories, rememberScroll, syncApprovals, sendText, shownAsTranscript, viewOf, waitingFor } from "./views-chat.js";
import { inboxItems } from "./views-inbox.js";
import {
  header,
  quickMenu,
  taskOfSession,
  pickableKeys,
  sessionsView,
  sidebar,
  contextMenu,
  narrow,
  nav,
  sidebarShown,
  statusBar,
  tabInfo,
  tabProject,
  tabKey,
  columnTabs,
  shownTabs,
  verticalTabs,
  workbench,
} from "./views.js";
import { filesView, remoteMenu } from "./views-files.js";
import { leaveTaskPage, pageTask, showStep, taskPage, tickTimes } from "./views-task.js";
import { SECTIONS, settingsWindow, settingsSectionOf } from "./views-settings.js";
import { projectSettingsWindow } from "./views-project.js";
import { forgetIcon, onIconLoaded } from "./icons.js";
import { phaseLine, runnable, tasksView } from "./views-planning.js";
import { checklistCard, dashboardView, gettingStarted, homeView } from "./views-home.js";
import { welcomeView } from "./views-welcome.js";
import { toggleHistoryCollapsed } from "./views-history.js";
import { PROJECT_DOC, docsView } from "./views-docs.js";
import { installHints } from "./hints.js";
import { installAutomations } from "./automations.js";
import { automationsView } from "./views-automations.js";
import * as fleet from "./views-fleet.js";
import * as stagePicker from "./stage-picker.js";
import * as composer from "./composer.js";
import { findKeys } from "./secrets.js";
import { fitSkills, installSkills } from "./skills.js";
import { installUsage } from "./usage.js";
import { usageView } from "./views-usage.js";
import { installRemote, otherHosts, tellDevices } from "./remote.js";
import { installTurns } from "./turns.js";
import { installPullRequests } from "./pull-requests.js";
import { installMcp } from "./mcp-connect.js";
import { installHandoff } from "./handoff.js";
import { cleanedLabel, installCleanup } from "./cleanup.js";
import { installPreview } from "./preview.js";
import { installBrowser } from "./browser.js";
import { installToolPanel } from "./tool-panel.js";
import { listening, toggleDictation } from "./voice.js";
import { commentFrom, commentsMessage } from "./review-comments.js";
import { commentTarget } from "./views-files.js";

const app = document.querySelector("#app");
const imports = installTasks({ state, escape, icons, call, callDone: done, toast, render,
  loadWorkspace: async () => { await loadWorkspace(); await loadPlanning(); },
  start: (id) => startSession(id), launch: (id) => startSession(id, { background: true }) });
// Wrapped: the dialog helpers are defined further down.
const automations = installAutomations({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  closeDialog: () => closeDialog(),
  selectProject: (id) => selectProject(id),
  loadWorkspace: () => loadWorkspace(),
});
const turns = installTurns({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
});
const pullRequests = installPullRequests({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  applyPipeline: (actions) => applyPipeline(actions),
});
const handoff = installHandoff({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  openSession: (id) => openSession(id),
  loadWorkspace: () => loadWorkspace(),
});
const browser = installBrowser({
  savePref: (patch) => savePref(patch),
  share: (what) => shareFromBrowser(what),
  // The panel is made from the browser, so it is looked up when it is used.
  panel: Object.fromEntries(["connected", "opened", "closed", "front", "lost", "pages", "draw"].map((name) => [name, (...given) => tools[name](...given)])),
});
const tools = installToolPanel({
  render: () => render(),
  browser: () => browser,
  opens: {
    files: (view) => openFiles(view),
    view: (view) => showFilesView(view),
    turns: (session) => turns.open(session),
    pr: (session) => pullRequests.begin("session", session.id, session.title),
  },
});
const cleanup = installCleanup({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  closeDialog: () => closeDialog(),
  loadWorkspace: () => loadWorkspace(),
});
const preview = installPreview({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
});
const mcp = installMcp({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
});
const skills = installSkills({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  closeDialog: () => closeDialog(),
  openSettings: (section) => openSettings(section),
  loadWorkspace: () => loadWorkspace(),
});
const usage = installUsage({ render: () => render() });
const remote = installRemote({
  render: () => render(),
  openModal: (dialog) => openModal(dialog),
  notifyHere: (payload) => notifyFromHost(payload),
  startQueue: (projectId) => runQueue(projectId),
  stopQueue: (projectId) => pauseQueue(projectId),
  reread: rereadHost,
});
const hints = installHints();
const isImportDialog = () => ["import", "integrations", "connection"].includes(state.dialog?.kind);

// A thrown error used to leave a black window and no clue about it. Painting
// the message is the difference between "Convoy is broken" and a line the user
// can act on — a corrupt workspace file says so.
function fatal(detail) {
  const where = state.storage
    ? `<p>${escape(t("The workspace file is at {path}.", { path: "\u0000" })).replace("\u0000", `<code>${escape(state.storage)}</code>`)}</p>`
    : "";
  app.innerHTML = `
    <div class="fatal">
      <h1>${escape(t("Convoy could not start"))}</h1>
      <pre>${escape(detail)}</pre>
      ${where}
    </div>`;
}

/// Once the window is up, a stray error is reported and the app keeps
/// running; only a failure while starting replaces the window.
let started = false;
function failed(detail) {
  if (!started) return fatal(detail);
  console.error(detail);
  toast(String(detail).split("\n")[0].slice(0, 200));
}
window.addEventListener("error", (event) => failed(event.error?.stack ?? event.message));
window.addEventListener("unhandledrejection", (event) => failed(event.reason?.stack ?? String(event.reason)));

// ----------------------------------------------------------------- render --

/// The pages that stand over every project, not in one.
const PAGES = ["home", "dashboard", "usage", "start"];

function content() {
  if (state.page === "start") return composer.startView();
  if (state.page === "home") return homeView();
  if (state.page === "dashboard") return dashboardView();
  if (state.page === "usage") return usageView();
  if (filesPage()) return filesView();
  if (!state.projects.length) return welcomeView();
  if (!project()) {
    return `<div class="empty">
      <span class="empty__mark">📁</span>
      <h2 class="empty__title">${escape(t("No project selected"))}</h2>
      <p class="empty__text">${escape(t("Open a folder to begin."))}</p>
      ${gettingStarted().complete ? "" : `<div class="empty__checklist">${checklistCard({ dismissible: false })}</div>`}
    </div>`;
  }
  if (state.sessionId) return workbench(tools.view());
  switch (state.tab) {
    case "home":
      return homeView(state.projectId);
    case "tasks":
      if (pageTask()) return taskPage();
      leaveTaskPage();
      return tasksView();
    case "docs":
      return docsView();
    case "automations":
      return automationsView();
    case "fleet":
      return fleet.fleetEnabled() ? fleet.fleetView() : sessionsView();
    default:
      return sessionsView();
  }
}

let shown = null;
let shownWindow = null;
let placeOnScreen = null;
let shownTool;

/// Settings or a project's settings, when one of them is open.
const windowed = () => (state.page === "settings" || (state.page === "project" && state.projectDraft) ? state.page : null);

/// Opens one of them over the page there is.
function openWindow(page) {
  if (!windowed()) state.behind = state.page;
  state.page = page;
}

// ------------------------------------------------------------------- tabs --

const TABS_KEY = "convoy.tabs";

/// Every project's tasks are being fetched for a task form's related picker.
let allTasksLoading = false;

try {
  state.sidebarHidden = localStorage.getItem("convoy.sidebarHidden") === "1";
} catch {
  state.sidebarHidden = false;
}

try {
  const saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? "null");
  if (saved?.tabs) {
    state.tabs = saved.tabs;
    state.tabInfo = saved.info ?? {};
  }
} catch {
  /* no saved tabs */
}

function saveTabs() {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: state.tabs, info: state.tabInfo }));
  } catch {
    /* the tabs simply are not restored next launch */
  }
}

// ------------------------------------------------------------------ panes --

const PANES_KEY = "convoy.panes";

try {
  const saved = JSON.parse(localStorage.getItem(PANES_KEY) ?? "null");
  if (saved && [1, 2, 4].includes(saved.layout)) {
    state.layout = saved.layout;
    state.panes = saved.panes ?? [];
    state.focus = Math.min(saved.focus ?? 0, saved.layout - 1);
  }
} catch {
  /* single pane */
}

function savePanes() {
  try {
    localStorage.setItem(PANES_KEY, JSON.stringify({ layout: state.layout, panes: state.panes, focus: state.focus }));
  } catch {
    /* the layout simply is not restored */
  }
}

/// One, two or four panes. The open session stays in view, in the focused
/// pane; panes beyond the layout keep their session for when it grows back.
function setLayout(count) {
  state.menu = null;
  state.layout = count;
  if (state.sessionId) {
    const at = state.panes.indexOf(state.sessionId);
    if (at >= 0 && at < count) state.focus = at;
    else {
      state.focus = Math.min(state.focus, count - 1);
      state.panes[state.focus] = state.sessionId;
    }
  } else {
    state.focus = 0;
  }
  savePanes();
  render();
  requestAnimationFrame(terminal.refit);
}

function focusPane(index) {
  if (index === state.focus && state.panes[index] === state.sessionId) return;
  state.focus = index;
  savePanes();
  const id = state.panes[index];
  if (id) return openTab(id);
  render();
}

function closePane(index) {
  state.panes[index] = null;
  if (index === state.focus) {
    const other = state.panes.findIndex((id, at) => id && at < state.layout);
    if (other >= 0) {
      state.focus = other;
      savePanes();
      return openTab(state.panes[other]);
    }
    state.sessionId = null;
  }
  savePanes();
  render();
}

function stepPane(step) {
  if (state.layout < 2) return;
  return focusPane((state.focus + step + state.layout) % state.layout);
}


/// Gives the selected project's page a tab. Only going to the page does
/// this: opening one of its sessions passes through it without a tab.
function keepProjectTab() {
  if (!state.projectId) return;
  const id = projectTab(state.projectId);
  if (!state.tabs.includes(id)) placeTab(id, state.projectId);
}


/// Adds a tab beside its project's other tabs, after the last of them, so a
/// new session opens next to its project rather than at the far end.
function placeTab(id, projectId) {
  let at = -1;
  if (projectId) state.tabs.forEach((tab, index) => tabProject(tab) === projectId && (at = index));
  if (at < 0) state.tabs.push(id);
  else state.tabs.splice(at + 1, 0, id);
}

/// The open session always has a tab, as does a project page once gone to,
/// and a tab remembers what it shows so it can be drawn while another
/// project is open. Archived sessions and removed projects leave.
function syncTabs() {
  let touched = false;
  const current = currentTab();
  if (current && !isProjectTab(current) && !state.tabs.includes(current)) {
    placeTab(current, tabProject(current) ?? state.projectId);
    touched = true;
  }
  if (current && isProjectTab(current) && !state.page && state.tabs.includes(current)) {
    const info = { kind: "project", project_id: state.projectId, view: state.tab };
    if (JSON.stringify(state.tabInfo[current]) !== JSON.stringify(info)) {
      state.tabInfo[current] = info;
      touched = true;
    }
  }
  if (state.projects.length) {
    const gone = state.tabs.filter((id) => isProjectTab(id) && !state.projects.some((item) => projectTab(item.id) === id));
    if (gone.length) {
      state.tabs = state.tabs.filter((id) => !gone.includes(id));
      for (const id of gone) delete state.tabInfo[id];
      touched = true;
    }
  }
  for (const item of state.sessions) {
    if (!state.tabs.includes(item.id)) continue;
    if (item.archived) {
      state.tabs = state.tabs.filter((id) => id !== item.id);
      touched = true;
      continue;
    }
    const info = { title: item.title, agent: item.agent, project_id: item.project_id, started: item.started };
    if (JSON.stringify(state.tabInfo[item.id]) !== JSON.stringify(info)) {
      state.tabInfo[item.id] = info;
      touched = true;
    }
  }
  // Grouped, a project's tabs sit together, so the order kept is the order
  // drawn and moving a tab by one moves it by one on screen.
  // Pinned tabs lead, whether grouped or not.
  const order = normalizeOrder(state.tabs, tabKey, PINNED);
  if (order !== state.tabs) {
    state.tabs = order;
    touched = true;
  }
  const pinned = [...state.pinnedTabs].filter((id) => state.tabs.includes(id));
  if (pinned.length !== state.pinnedTabs.size) {
    state.pinnedTabs = new Set(pinned);
    savePinnedTabs();
  }
  autoFold();
  if (touched) saveTabs();
}

async function openTab(id) {
  const info = tabInfo(id);
  if (!info) return;
  if (isProjectTab(id)) {
    if (state.page === "project") closeProjectSettings();
    state.page = null;
    state.capturing = null;
    await quietly(() => selectProject(info.project_id));
    return showTab(info.view ?? state.tab);
  }
  state.page = null;
  if (info.project_id && info.project_id !== state.projectId) await quietly(() => selectProject(info.project_id));
  if (!state.sessions.some((item) => item.id === id)) {
    // The session is gone — removed or archived elsewhere.
    state.tabs = state.tabs.filter((tab) => tab !== id);
    saveTabs();
    return render();
  }
  openSession(id);
}

/// Closes a tab. An agent still at work finishes first; then it is put to
/// sleep, so a closed session does not hold memory. Opening it again resumes
/// the same conversation.
function closeTab(id) {
  dropTab(id);
}

// ------------------------------------------------- closed tabs go to sleep --

/// Sessions whose tab was closed while their agent ran, kept across reloads.
const CLOSED_KEY = "convoy.sleepWhenClosed";
/// How long an agent that reports no state (Codex in a terminal) must be
/// quiet, or one waiting for an answer nobody will see, before it sleeps.
const QUIET_MS = 10 * 60000;
const closedRunning = new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) || "[]"));
const saveClosedRunning = () => localStorage.setItem(CLOSED_KEY, JSON.stringify([...closedRunning]));
// The shown session has a tab; a split may show one whose tab was closed.
// Panes beyond the layout only remember theirs, and one pane is the tab.
const onScreen = (id) => state.tabs.includes(id) || (state.layout > 1 && state.panes.slice(0, state.layout).includes(id));

function sleepWhenClosed(id) {
  // A window on another host leaves the host's agents to the host.
  if (isRemote || isProjectTab(id) || !isRunning(id)) return;
  closedRunning.add(id);
  saveClosedRunning();
  if (state.agentState.get(id) === "working") {
    toast(t("“{title}” keeps working and sleeps when it finishes.", { title: anySession(id)?.title ?? t("Session") }));
  }
  sleepClosed();
}

/// Puts each closed session's agent to sleep once it is done: at once when
/// it finished or sits idle, never while it works, and after a quiet spell
/// when it waits for an answer or does not say.
let sleeping = false;
async function sleepClosed() {
  if (sleeping || !closedRunning.size) return;
  sleeping = true;
  try {
    for (const id of [...closedRunning]) {
      if (!isRunning(id) || onScreen(id)) {
        closedRunning.delete(id);
        continue;
      }
      const now = state.agentState.get(id);
      if (now === "working") continue;
      const quiet = Date.now() - (terminal.lastOutput.get(id) ?? 0) > QUIET_MS;
      if (now === "done" || now === "idle" || quiet) {
        closedRunning.delete(id);
        await terminal.hibernate(id);
      }
    }
  } finally {
    saveClosedRunning();
    sleeping = false;
  }
}

/// Stops a running agent, after asking, then closes its tab.
function stopAndCloseTab(id) {
  if (state.running.includes(id)) {
    return openModal({
      kind: "confirm",
      title: t("Stop this agent and close the tab?"),
      body: t("Recent output stays saved and the session can be resumed later."),
      confirmLabel: t("Stop and close"),
      danger: true,
      run: async () => {
        await terminal.stop(id);
        dropTab(id, { stopped: true });
      },
    });
  }
  dropTab(id);
}

function dropTab(id, { stopped = false } = {}) {
  if (!stopped && state.tabs.includes(id)) setTimeout(() => sleepWhenClosed(id));
  const listed = columnTabs();
  if (state.tabs.includes(id)) {
    const earlier = closedTabs.indexOf(id);
    if (earlier >= 0) closedTabs.splice(earlier, 1);
    closedTabs.push(id);
  }
  const shown = currentTab() === id;
  state.tabs = state.tabs.filter((tab) => tab !== id);
  delete state.tabInfo[id];
  saveTabs();
  if (!isProjectTab(id) && !state.running.includes(id)) terminal.forget(id);
  if (shown) {
    // Without the column nothing says which tab is next: the project shows.
    const left = listed.filter((tab) => tab !== id);
    const next = tabsVertical() || isProjectTab(id) ? left[Math.min(listed.indexOf(id), left.length - 1)] : null;
    if (next) return openTab(next);
    // A project page left on screen would take its tab straight back.
    if (isProjectTab(id)) return state.allProjects ? openHome() : openStart();
    state.sessionId = null;
  }
  render();
}

function moveTab(id, target) {
  // A tab moves only among its own group: the pinned tabs, or its
  // project's when grouped.
  const [first, last] = groupBounds(state.tabs, tabKey, id);
  if (first >= 0) target = Math.max(first, Math.min(target, last));
  const tabs = state.tabs.filter((tab) => tab !== id);
  tabs.splice(Math.max(0, Math.min(target, tabs.length)), 0, id);
  state.tabs = tabs;
  saveTabs();
  render();
}

/// Moves a tab past its neighbour in the column.
function nudgeTab(id, step) {
  const tabs = columnTabs();
  const next = tabs[tabs.indexOf(id) + step];
  if (next) moveTab(id, state.tabs.indexOf(next));
}

/// Ctrl+Tab and Ctrl+Shift+Tab, through the tabs on screen: a folded
/// project's tabs are skipped.
const openListed = (id) => (isProjectTab(id) ? openTab(id) : openAnywhere(id));

/// The order Ctrl+Tab and ⌘1–9 go in: the open tabs while they have a column,
/// else the sessions as the sidebar lists them.
const listedTabs = () =>
  tabsVertical() || !sidebarShown() ? shownTabs() : [...app.querySelectorAll(".sidebar .side-session__open")].map((row) => row.dataset.open);

function stepTabs(step) {
  const tabs = listedTabs();
  if (tabs.length < 2) return stepSession(step);
  const at = tabs.indexOf(currentTab());
  return openListed(tabs[(Math.max(at, 0) + step + tabs.length) % tabs.length]);
}

/// With Fold automatically on, opening a tab of another project folds every
/// project but that one. Only a change of project does it, so a project
/// unfolded by hand stays open until then.
let autoFoldedFor = null;
function autoFold() {
  const current = currentTab();
  const projectId = current ? tabProject(current) : null;
  if (!projectId || projectId === autoFoldedFor) return;
  autoFoldedFor = projectId;
  if (!state.settings.tab_auto_fold || !tabsGrouped()) return;
  hideOtherTabs(projectId);
}

/// Folds every project's tabs but this one's.
function hideOtherTabs(projectId) {
  for (const other of new Set(state.tabs.map(tabProject))) if (other && other !== projectId) state.collapsedTabs.add(other);
  state.collapsedTabs.delete(projectId);
  saveCollapsedTabs();
}

/// Closes tabs whose agent is not running, as Arc's Clear does: in one
/// project, or everywhere. The tab on screen and pinned tabs stay.
function cleanTabs(projectId = null) {
  const current = currentTab();
  const idle = state.tabs.filter(
    (id) =>
      id !== current &&
      !state.pinnedTabs.has(id) &&
      !isProjectTab(id) &&
      !state.running.includes(id) &&
      (projectId === null || tabProject(id) === projectId),
  );
  for (const id of idle) dropTab(id);
  if (!idle.length) render();
  toast(idle.length ? t("Closed {tabs}", { tabs: plural(idle.length, "tab") }) : t("Every tab is running"));
}

/// Closes a project's tabs. The tab on screen goes last, so the others close
/// without each handing the screen to the next; a running agent's tab is
/// only hidden, as with its own close.
function closeProjectTabs(projectId) {
  const current = currentTab();
  const closing = state.tabs.filter((tab) => tabProject(tab) === projectId);
  for (const tab of [...closing.filter((tab) => tab !== current), ...closing.filter((tab) => tab === current)]) dropTab(tab);
}

/// Folds a project's tabs away in the tab strip, or brings them back.
function toggleTabGroup(projectId, folded = !state.collapsedTabs.has(projectId)) {
  if (folded) state.collapsedTabs.add(projectId);
  else state.collapsedTabs.delete(projectId);
  saveCollapsedTabs();
}

// Every change re-renders the whole window from state, and a timer or an
// agent reporting re-renders every few seconds. Two things the markup does not
// hold would go with it: what is typed into a field that saves on change (a
// project's test commands, a role's instructions, a setting) before it is
// left, and how far a scroller without a `data-scroll` key was scrolled. Both
// are carried over while the same view stays on screen.
let renderedView = null;
// A field whose value was handed over — a change event saved it — is not
// carried over: whatever saved it decides what it shows next.
const committed = new WeakSet();
// Replacing the markup takes a focused field away, and the browser may fire
// its change as it goes: that would save half a word and drop the caret. The
// render carries what was typed over instead, so the change is not one.
let replacing = false;
app.addEventListener("input", (event) => committed.delete(event.target), true);
app.addEventListener(
  "change",
  (event) => {
    if (replacing) {
      event.stopImmediatePropagation();
      return;
    }
    // Nothing saves a comment on the plan until it is sent.
    if (event.target.id !== "plan-comment") committed.add(event.target);
  },
  true,
);

const viewSignature = () =>
  [state.page, state.tab, state.projectId, state.sessionId, filesPage() ? "files" : "", state.dialog?.kind ?? "", state.dialog?.id ?? ""].join("|");

// Where a node sits among the window's nodes that look the same: its id, or
// its first data attribute, or its classes, and which of those it is.
function nodeKey(node) {
  const data = [...node.attributes].find((attribute) => attribute.name.startsWith("data-") && attribute.name !== "data-scroll");
  const name = node.id
    ? `#${node.id}`
    : data
      ? `${node.tagName}[${data.name}="${data.value}"]`
      : `${node.tagName}.${[...node.classList].join(".")}`;
  return name;
}

function keyed(nodes) {
  const counts = new Map();
  return nodes.map((node) => {
    const name = nodeKey(node);
    const index = counts.get(name) ?? 0;
    counts.set(name, index + 1);
    return [`${name}@${index}`, node];
  });
}

// The control with the keyboard, found again after a render by where it
// sits, not only by id: most selects have none, and a dialog then lost focus
// and jumped back to its first field.
const FOCUSABLE = "input, select, textarea, button, [tabindex]";
function focusKey() {
  const active = document.activeElement;
  if (!active || active === document.body || !app.contains(active)) return null;
  return keyed([...app.querySelectorAll(FOCUSABLE)]).find(([, node]) => node === active)?.[0] ?? null;
}
function refocus(key, position) {
  const node = keyed([...app.querySelectorAll(FOCUSABLE)]).find(([name]) => name === key)?.[1];
  if (!node) return false;
  // The scroll was put back already; focusing must not move it again.
  node.focus({ preventScroll: true });
  if (position != null && node.setSelectionRange) {
    try {
      node.setSelectionRange(position, position);
    } catch {
      /* a number input or a select has no selection range */
    }
  }
  return true;
}

// A select's list is drawn by the system (GTK on Linux) over a node a render
// would replace: the list then closes, or picks into a select that is gone.
// While one is open, renders from elsewhere — a timer, an agent reporting —
// wait, and run once it closes.
let openSelect = null;
let renderWaiting = false;
function closeSelect() {
  if (!openSelect) return;
  openSelect = null;
  if (renderWaiting) {
    renderWaiting = false;
    render();
  }
}
app.addEventListener(
  "pointerdown",
  (event) => {
    const select = event.target.closest?.("select");
    if (select && !select.disabled) openSelect = select;
    else closeSelect();
  },
  true,
);
app.addEventListener(
  "keydown",
  (event) => {
    if (event.target.tagName !== "SELECT") return;
    if (event.key === "Escape" || event.key === "Tab") return closeSelect();
    if (event.key === " " || event.key === "Enter" || event.key === "F4" || (event.altKey && event.key === "ArrowDown")) openSelect = event.target;
  },
  true,
);
// Picking closes the list before the change is handled, so its render runs.
app.addEventListener("change", (event) => event.target === openSelect && closeSelect(), true);
app.addEventListener("focusout", (event) => event.target === openSelect && closeSelect(), true);

const TEXT_FIELDS = 'textarea, input:not([type]), input[type="text"], input[type="search"], input[type="url"], input[type="email"], input[type="number"], input[type="password"]';
// Terminals and chats are mounted after a render and keep their own scroll;
// a `data-scroll` node is restored by its key, though what is inside it is
// walked.
const MOUNTED = "[id^='terminal-host'], [id^='chat-host'], .xterm";

function scrollable() {
  const nodes = [];
  const walker = document.createTreeWalker(app, NodeFilter.SHOW_ELEMENT, (node) =>
    node.matches(MOUNTED) ? NodeFilter.FILTER_REJECT : node.dataset.scroll != null ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT,
  );
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

const textFields = () => [...app.querySelectorAll(TEXT_FIELDS)].filter((node) => !node.closest(MOUNTED));

function keepUnsaved() {
  // A render from inside a key press or click is that action's own: the
  // field it came from is left to it, as when Enter adds what was typed.
  const acting = window.event?.target;
  const fields = keyed(textFields())
    .filter(([, node]) => node !== acting && !committed.has(node) && node.value !== node.defaultValue)
    .map(([key, node]) => [key, { value: node.value, was: node.defaultValue, focused: node === document.activeElement, start: node.selectionStart, end: node.selectionEnd }]);
  // Keys count every node of the walk, so they match the same walk after the
  // render.
  const all = scrollable();
  const scrolls = all.some((node) => node.scrollTop || node.scrollLeft)
    ? keyed(all)
        .filter(([, node]) => node.scrollTop || node.scrollLeft)
        .map(([key, node]) => [key, [node.scrollTop, node.scrollLeft]])
    : [];
  return { fields: new Map(fields), scrolls: new Map(scrolls) };
}

function restoreUnsaved({ fields, scrolls }) {
  if (fields.size) {
    for (const [key, node] of keyed(textFields())) {
      const typed = fields.get(key);
      // The field still shows what it showed before: nothing saved or reset
      // it in between, so what was typed is still the latest.
      if (!typed || node.defaultValue !== typed.was) continue;
      node.value = typed.value;
      // The browser saw this value arrive from a script, not from typing, so
      // leaving the field would not fire the change that saves it.
      node.addEventListener(
        "blur",
        () => {
          if (!replacing && node.isConnected && !committed.has(node) && node.value !== node.defaultValue) {
            node.dispatchEvent(new Event("change", { bubbles: true }));
          }
        },
        { once: true },
      );
      if (typed.focused) {
        node.focus({ preventScroll: true });
        try {
          node.setSelectionRange(typed.start, typed.end);
        } catch {
          // A number field has no selection.
        }
      }
    }
  }
  if (scrolls.size) {
    for (const [key, node] of keyed(scrollable())) {
      const at = scrolls.get(key);
      if (!at) continue;
      node.scrollTop = at[0];
      node.scrollLeft = at[1];
    }
  }
}

/// The timer of a sidebar on its way in or out; the render at its end is what
/// the window's own changes meanwhile wait for.
let sliding = 0;

/// A page with no bar of its own: Home, Usage, Files, a project's settings,
/// the welcome screen. Without the sidebar it gets a strip for the window's
/// buttons.
const barless = () => !!(filesPage() || state.page || !project());

// ----------------------------------------------------------------- trail --

/// What the window shows, as little as brings it back.
const placeNow = () =>
  PAGES.includes(state.page)
    ? { page: state.page }
    : state.page
      ? { page: state.page, project: state.projectId }
      : state.sessionId
        ? { project: state.projectId, session: state.sessionId, files: !!filesPage() }
        : { project: state.projectId, tab: state.tab, task: state.taskId, files: !!filesPage() };

// One press may pass through a page on its way (another project's session
// selects the project first), so only the first change after an input leaves
// a step behind; later ones move the place it led to.
let pressed = false;
for (const type of ["pointerdown", "keydown"]) addEventListener(type, () => (pressed = true), true);

/// Notes where the window went, for Back and Forward.
function followTrail() {
  if (windowed()) return;
  const { trail } = state;
  const now = placeNow();
  if (JSON.stringify(now) === JSON.stringify(trail.at)) return;
  if (trail.at && pressed && !trail.moving) {
    trail.back = [...trail.back, trail.at].slice(-50);
    trail.forward = [];
    pressed = false;
  }
  trail.at = now;
}

const placeStands = (place) =>
  (!place.project || state.projects.some((item) => item.id === place.project)) && (!place.session || !!anySession(place.session));

async function step(from, to) {
  const { trail } = state;
  let place;
  do place = trail[from].pop();
  while (place && !placeStands(place));
  if (!place) return render();
  trail[to].push(trail.at);
  trail.moving = true;
  try {
    if (PAGES.includes(place.page)) return await (place.page === "start" ? openStart(state.start?.projectId) : openHome(place.page));
    if (state.page === "project") closeProjectSettings();
    if (place.session) await openAnywhere(place.session);
    else {
      await selectProject(place.project);
      await showTab(place.tab);
      if (place.task) {
        state.taskId = place.task;
        render();
      }
    }
    if (place.files) await openFiles();
  } finally {
    trail.moving = false;
    pressed = false;
  }
}

function shellClass() {
  const classes = ["shell"];
  if (narrow() || state.sidebarHidden) classes.push("shell--nosidebar");
  if (tabsVertical()) classes.push("shell--vtabs", columnRight() ? "shell--vtabs-right" : "shell--vtabs-left");
  if (state.operator) classes.push("shell--operator");
  if (sidebarRight()) classes.push("shell--sidebar-right");
  return classes.join(" ");
}

/// Set while a way to something reads its lists: it draws once, at the end.
let held = 0;
async function quietly(load) {
  held += 1;
  try {
    return await load();
  } finally {
    held -= 1;
  }
}

/// A redraw for what goes on beside the work: a figure, a feed, another
/// agent's state. It waits until the typing, the scrolling or the answer on
/// screen pauses, five seconds at most, and joins a redraw that comes sooner.
let aside = 0;
let busyAt = -Infinity;
for (const name of ["keydown", "wheel"]) window.addEventListener(name, () => (busyAt = performance.now()), { capture: true, passive: true });
function renderAside() {
  if (aside) return;
  const latest = performance.now() + 5000;
  const wait = () => {
    const left = Math.min(busyAt + 600, latest) - performance.now();
    if (left > 0) aside = setTimeout(wait, left);
    else render();
  };
  aside = setTimeout(wait, 50);
}

function render() {
  clearTimeout(aside);
  aside = 0;
  if (openSelect) {
    if (openSelect.isConnected) {
      renderWaiting = true;
      return;
    }
    openSelect = null;
  }
  syncTabs();
  followTrail();
  // The sessions list ends with the conversations no session holds yet.
  if (state.tab === "sessions") ensureHistory();
  // A sheet choosing a model asks for the agent's list the first time.
  if (state.dialog?.kind === "task") ensureModels(state.dialog.agent, state.dialog.profile_id ?? "");
  // Related tasks are picked from every project.
  if (state.dialog?.kind === "task" && !state.allTasks && !allTasksLoading) {
    allTasksLoading = true;
    loadAllTasks().then(() => {
      allTasksLoading = false;
      render();
    });
  }
  if (["session", "review"].includes(state.dialog?.kind) && state.dialog.agent) ensureModels(state.dialog.agent, state.dialog.account ?? "");
  if (state.dialog && isImportDialog()) {
    ensureModels("claude");
    ensureModels("codex");
  }
  const caret = focusKey();
  const position = document.activeElement?.selectionStart;
  // Every change re-renders, and a scroller that jumps to the top each time
  // makes a long dialog or a long file list unusable.
  // Both ways: the tab strip scrolls sideways.
  const scrolled = new Map(
    [...document.querySelectorAll("[data-scroll]")].map((node) => [
      node.dataset.scroll,
      [node.scrollTop, node.scrollLeft],
    ]),
  );
  const selectedTab = document.querySelector(".tab-item--selected")?.dataset.tabOpen;
  const was = motion.before(app, keyed);
  const view = viewSignature();
  const kept = view === renderedView ? keepUnsaved() : null;
  renderedView = view;
  rememberScroll();

  clearTimeout(sliding);
  sliding = 0;

  const browsing = browser.holdsFocus();
  const inShell = tools.holdsFocus();
  // Settings float over what was open, which is drawn as it was.
  const over = windowed();
  if (over) state.page = state.behind;
  const inSession = !!state.sessionId && !state.page && !filesPage();
  const place = [state.page, state.projectId, inSession ? "session" : [state.tab, state.taskId, !!filesPage()]].join("|");
  // The start page is typed into right away, so it does not fade in.
  const moved = place !== placeOnScreen && !inSession && state.page !== "start";
  placeOnScreen = place;
  replacing = true;
  try {
    app.innerHTML = `<div class="${shellClass()}" style="--vtabs-width:${state.tabColumnWidth}px">
          ${sidebarShown() ? sidebar() : ""}
          ${narrow() && sidebarShown() ? `<button class="sidebar-scrim" data-action="toggle-sidebar" aria-label="${escape(t("Hide sidebar"))}"></button>` : ""}
          ${tabsVertical() ? verticalTabs() : ""}
          <main class="main">${barless() ? '<div class="strip"></div>' : ""}${filesPage() || state.page || state.sessionId || state.taskId ? "" : header()}${content()}</main>
          ${state.operator ? statusBar() : ""}
          ${nav()}
        </div>`;
  } finally {
    replacing = false;
    if (over) state.page = over;
  }
  if (over) app.insertAdjacentHTML("beforeend", over === "settings" ? settingsWindow() : projectSettingsWindow());

  hints.afterRender();
  growStart();
  if (state.menu === "quick") app.insertAdjacentHTML("beforeend", quickMenu());
  if (state.menu === "remote") app.insertAdjacentHTML("beforeend", remoteMenu());
  if (state.menu?.kind) app.insertAdjacentHTML("beforeend", contextMenu(state.menu));
  // A menu stays inside the window, measured rather than guessed: one opened
  // near an edge moves until all of it shows. By its layout, not its box: it
  // is still growing.
  for (const menu of app.querySelectorAll(".menu--context, .menu--anchored, .menu--awake, .menu--running, .menu--status, .limits, .inbox")) {
    const { offsetTop: top, offsetLeft: left, offsetWidth: width, offsetHeight: height } = menu;
    if (top + height > window.innerHeight - 8 && !menu.style.bottom) menu.style.top = `${Math.max(8, window.innerHeight - height - 8)}px`;
    if (left + width > window.innerWidth - 8 && menu.style.left) Object.assign(menu.style, { left: "auto", right: "8px" });
  }
  if (state.dialog) app.insertAdjacentHTML("beforeend", isImportDialog() ? imports.dialog() : dialogView());
  if (state.dialog?.kind === "login") terminal.mount(state.dialog.id, "#login-host");

  // Every click re-renders, and a dialog rebuilt from markup replays its
  // opening animation — the whole modal blinked on each toggle. Only the
  // render that opens a dialog or menu animates it.
  const overlay = state.dialog ?? state.menu;
  const opened = !!state.dialog && overlay !== shown;
  const fresh = { overlay: !!overlay && overlay !== shown, window: !!over && over !== shownWindow };
  shown = overlay;
  shownWindow = over;

  for (const [key, [top, left]] of scrolled) {
    const node = document.querySelector(`[data-scroll="${key}"]`);
    if (!node) continue;
    node.scrollTop = top;
    node.scrollLeft = left;
  }
  motion.after(app, was, keyed, { fresh, moved });
  if (kept) restoreUnsaved(kept);
  // The palette's arrow keys move the highlight; it stays in sight.
  document.querySelector(".palette__row--on")?.scrollIntoView({ block: "nearest" });
  // A tab selected from elsewhere (the sidebar, ⌘1–9) is brought into view;
  // one clicked in the column is already there, so nothing moves.
  const tab = document.querySelector(".tab-item--selected");
  if (tab && tab.dataset.tabOpen !== selectedTab) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  const tool = document.querySelector(".tool-tab--on");
  if (tool && tool.textContent !== shownTool) tool.scrollIntoView({ block: "nearest", inline: "nearest" });
  shownTool = tool?.textContent;
  // The tab column is one stop for the Tab key: its selected tab, else its first.
  for (const strip of document.querySelectorAll(".vtabs__list")) {
    const items = strip.querySelectorAll(".tab-item");
    if (items.length && ![...items].some((item) => item.tabIndex === 0)) items[0].tabIndex = 0;
  }

  // A freshly opened editor starts with the caret at the end of the file.
  if (state.docs?.focusEditor) {
    state.docs.focusEditor = false;
    const editor = document.querySelector("#doc-editor");
    if (editor) {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    }
  }

  if (state.sessionId && !filesPage() && !(over ? state.behind : state.page)) {
    // A pane shows its session as a chat or as a terminal.
    const place = (id, suffix) =>
      viewOf(anySession(id)) === "chat" || shownAsTranscript(anySession(id))
        ? mountChat(id, `#chat-host${suffix}`)
        : terminal.mount(id, `#terminal-host${suffix}`);
    if (state.layout > 1) {
      state.panes.forEach((id, index) => id && index < state.layout && place(id, `-${index}`));
    } else {
      place(state.sessionId, "");
    }
  }

  tools.mount(inShell);
  browser.mount(browsing);

  // Typing re-renders, so the caret goes back where it was.
  if (caret && refocus(caret, position)) {
    // Back where it was.
  } else if (opened) {
    // Only a dialog just opened starts in its first field; a later render
    // must not pull a scrolled form back up to it.
    document.querySelector(".modal input, .modal textarea")?.focus();
  } else if (state.menu?.kind === "approvals") {
    // A redraw — a row answered elsewhere, a new one arriving — keeps the
    // keyboard in the inbox.
    const active = document.activeElement;
    if (!active || active === document.body) document.querySelector(".inbox")?.focus();
  }
  usage.afterRender();
  remote.watch();
}

observe(() => sliding || held || render());
onIconLoaded(() => render());

// -------------------------------------------------------------- selection --

async function selectProject(id) {
  if (state.page === "project") closeProjectSettings();
  if (state.projectId === id) {
    // Picked at start-up, with nothing read for it yet.
    if (!state.planning && ["tasks", "docs"].includes(state.tab)) await loadPlanning();
    return;
  }
  state.projectId = id;
  state.sessionId = null;
  state.picked = null;
  state.files = null;
  state.planning = null;
  // The project left behind lists nothing here while this one's are read.
  state.sessions = state.allSessions.filter((item) => item.project_id === id);
  await loadSessions();
  if (["tasks", "docs"].includes(state.tab)) await loadPlanning();
}

/// Shows a project's own page, from the sidebar or the palette: off Home,
/// the Dashboard, Usage or Settings, and, as on macOS, out of its session or
/// files when it is already the selected one.
async function showProject(id) {
  if (state.page && state.page !== "project") {
    state.page = null;
    state.capturing = null;
  }
  state.taskId = null;
  if (state.projectId === id) {
    state.sessionId = null;
    state.files = null;
  }
  await quietly(() => selectProject(id));
  if (!state.sessionId && !filesPage()) keepProjectTab();
  render();
}

/// Picked in the project switcher or by ⌘P: the sidebar follows it, but for
/// an operator's.
function switchProject(id) {
  state.menu = null;
  setAllProjects(false);
  return showProject(id);
}

/// Picked in Settings, which stay open over whatever there was.
async function switchMode(operator) {
  const back = setOperator(operator);
  // Home was every project's; the one gone back to has its own.
  if (back && state.behind === "home") state.behind = null;
  if (back && back !== state.projectId) {
    state.taskId = null;
    await quietly(() => selectProject(back));
  }
  render();
  terminal.refit();
}

/// The project on screen, for what is started without naming one: with the
/// sidebar on all projects, a project's page, its task or its session still
/// says which. On the start page it is the draft's own.
function shownProject() {
  const page = state.page === "settings" ? state.behind : state.page;
  if (page === "start") return state.start?.projectId ?? (state.allProjects ? null : state.projectId);
  return state.allProjects && PAGES.includes(page) ? null : state.projectId;
}

/// Opens a session of any project, selecting its project first.
async function openAnywhere(id) {
  const target = anySession(id);
  if (!target) return;
  state.page = null;
  if (target.project_id !== state.projectId) await quietly(() => selectProject(target.project_id));
  if (!state.sessions.some((item) => item.id === id)) return render();
  openSession(id);
}

/// Session ids by most recent use, for the ⌘E switcher.
const recent = [];
/// Tabs closed this run, most recent last, for ⇧⌘T.
const closedTabs = [];

function reopenTab() {
  while (closedTabs.length) {
    const id = closedTabs.pop();
    if (isProjectTab(id) && state.projects.some((item) => projectTab(item.id) === id)) {
      state.tabInfo[id] = { kind: "project", project_id: id.slice(PROJECT_TAB.length), view: "sessions" };
      return openTab(id);
    }
    if (anySession(id)) return openAnywhere(id);
  }
}

/// A stopped session shows its saved output in place of a live terminal.
async function showSaved(id) {
  if (isRunning(id)) return;
  const text = await call("session_output", { id });
  if (text === undefined || isRunning(id)) return;
  terminal.restore(id, text);
  // Read only now: it may turn out too thin to show, or a missing conversation.
  if (terminal.missingConversation(id) || terminal.thinOutput(id)) render();
}

/// Home or the Agent Dashboard, with what they show brought up to date.
async function openHome(page = "home") {
  // With a project chosen, Home is that project's.
  if (page === "home" && !state.allProjects && project()) {
    state.menu = null;
    return showTab("home");
  }
  if (state.page === "project") closeProjectSettings();
  state.page = page;
  state.sessionId = null;
  state.files = null;
  state.menu = null;
  render();
  if (page === "usage") usage.load();
  await Promise.all([
    loadWorkspace(),
    loadAllTasks(),
    state.diagnostics && state.setupChecks ? null : loadProfiles().then(loadSetup),
  ]);
  render();
}

function openSession(id) {
  if (PAGES.includes(state.page)) state.page = null;
  showSaved(id);
  const seen = recent.indexOf(id);
  if (seen >= 0) recent.splice(seen, 1);
  recent.unshift(id);
  if (state.find && state.sessionId !== id) closeFind();
  // A session already in a pane takes the focus there; otherwise it goes
  // into the focused pane, as on macOS.
  if (state.layout > 1) {
    const at = state.panes.indexOf(id);
    if (at >= 0 && at < state.layout) state.focus = at;
    else state.panes[state.focus] = id;
    savePanes();
  }
  state.sessionId = id;
  state.files = null;
  render();
  refreshGitStatus();
}

async function refreshGitStatus() {
  const current = session();
  if (!current || state.settings.git_status === false) {
    state.git = null;
    return;
  }
  const result = await attempt("git_status", { id: current.id });
  const next = result.ok ? { branch: result.value.branch, changed: result.value.changed_files } : null;
  if (JSON.stringify(next) !== JSON.stringify(state.git)) {
    state.git = next;
    renderAside();
  }
  if (!tools.shows("diff") || !state.files?.snapshot) return;
  // The list follows the agent's work, unless it is being read or written in.
  const files = state.files;
  const now = await attempt("files_snapshot", { id: files.id });
  if (!now.ok || state.files !== files || files.selection || JSON.stringify(now.value) === JSON.stringify(files.snapshot)) return;
  files.snapshot = now.value;
  renderAside();
}

// ------------------------------------------------------------- dialogs ----

const closeDialog = () => {
  if (state.dialog?.kind === "login") {
    const id = state.dialog.id;
    call("session_stop", { id });
    terminal.forget(id);
    loadProfiles().then(render);
    // A system login is what the first-run checklist checks.
    if (state.dialog.system) loadSetup().then(render);
  }
  state.dialog = null;
  state.menu = null;
  render();
};

const openModal = (dialog) => {
  state.dialog = dialog;
  state.menu = null;
  render();
};

/// Reads whatever the open dialog's fields currently hold, so a re-render
/// caused by a toggle does not lose typing.
/// A dialog's text fields and the draft key each one fills.
const DRAFT_FIELDS = {
  "draft-title": "title",
  "rename-title": "title",
  "draft-model": "model",
  "draft-effort": "effort",
  "draft-prompt": "prompt",
  "draft-notes": "notes",
  "draft-provider": "provider_id",
  "draft-brief": "brief",
  "draft-branch": "branch",
  "draft-feedback": "feedback",
  "draft-base": "base",
  "draft-account": "account",
  "draft-label": "label",
  "draft-text": "text",
  "draft-group": "group",
  "draft-icon": "icon",
  "draft-shared": "shared_paths",
  "draft-setup": "setup_command",
  "draft-review": "review_template",
  "task-spec": "spec_id",
  "plan-comment": "plan_comment",
  "task-project": "project_id",
  ...Object.fromEntries(["title", "problem", "requirements", "acceptance", "constraints", "plan"].map((key) => [`spec-${key}`, key])),
  ...Object.fromEntries(["title", "details", "criteria", "findings"].map((key) => [`task-${key}`, key])),
};

function captureDraft() {
  const dialog = state.dialog;
  if (!dialog) return;
  for (const [id, key] of Object.entries(DRAFT_FIELDS)) {
    const element = document.querySelector(`#${id}`);
    if (element) dialog[key] = element.value;
  }
}

// -------------------------------------------------------------- actions ---

const ACTIONS = {
  // projects
  "open-folder": openFolder,
  settings: () => (state.page === "settings" ? closeSettings() : openSettings(gettingStarted().complete ? undefined : "Get started")),
  accounts: openAccounts,
  palette: () => openPalette(),
  "import-history": openTranscripts,
  "import-all-history": openHistorySweep,
  "history-sweep-run": runHistorySweep,
  "project-settings": () => openProjectSettings(),
  "project-tracker": () => openProjectSettings("tracker"),
  "project-pipeline": () => openProjectSettings("pipeline"),
  "stages-more": () => {
    state.stagesMore = !state.stagesMore;
    render();
  },
  "project-file-write": async () => {
    const path = await call("project_file_write", { id: state.projectDraft.id });
    if (!path) return;
    toast(t("Wrote {path}. Commit it so your team gets the same settings.", { path }));
    const found = await attempt("project_file_status", { id: state.projectDraft.id });
    state.projectFile = found.ok ? found.value : null;
    render();
  },
  // Home's "How it works": the three steps, shown or put away.
  "home-new-task": () => {
    const projectId = state.projectId ?? state.projects.find((item) => !item.is_group)?.id;
    if (!projectId) return toast(t("Open a folder first."));
    ACTIONS["new-task"]();
    Object.assign(state.dialog, { project_id: projectId, pickProject: true });
    render();
  },
  glossary: async () => {
    await openSettings("Get started");
    document.querySelector("#glossary")?.scrollIntoView({ block: "start" });
  },
  "sync-suggest": () => {
    const link = state.projectDraft?.link;
    if (link?.sync && state.syncChoices?.suggested) return saveProjectLink({ ...link, sync: { ...link.sync, map: state.syncChoices.suggested } });
  },
  "checklist-dismiss": () => {
    state.checklistDismissed = true;
    try {
      localStorage.setItem("convoy.onboarding.dismissed", "1");
    } catch {
      /* not remembered */
    }
    render();
  },
  "task-back": () => {
    state.taskId = null;
    render();
  },
  "task-page-edit": () => editTask(findTask(state.taskId)),
  "task-qa-open": () => {
    const session = findTask(panelTaskId())?.qa?.session_id;
    if (!session) return;
    closeDialog();
    return openAnywhere(session);
  },
  "task-qa-run": () => {
    const id = panelTaskId();
    if (id) return startQa(id);
  },
  "plan-approve": () => approvePlan(panelTaskId()),
  "plan-changes": async () => {
    captureDraft();
    const id = panelTaskId();
    const box = document.querySelector("#plan-comment");
    const comment = (box?.value ?? state.dialog?.plan_comment ?? "").trim();
    if (!id) return;
    if (!comment) return toast(t("Say what should change in the plan."));
    const actions = await call("plan_request_changes", { taskId: id, comment });
    if (!actions) return;
    if (state.dialog) state.dialog.plan_comment = "";
    // A render meanwhile may have replaced the field.
    const sent = document.querySelector("#plan-comment");
    if (sent) sent.value = "";
    toast(t("Sent to the planner. The new plan shows here when it is written."));
    await applyPipeline(actions);
    refreshTaskDialog(id);
    render();
  },
  "plan-open": () => {
    const session = findTask(panelTaskId())?.plan?.session_id;
    if (!session) return;
    closeDialog();
    return openAnywhere(session);
  },
  "review-open": () => {
    const task = findTask(panelTaskId());
    const session = task?.review?.session_id ?? task?.review_session_id;
    if (!session) return;
    closeDialog();
    return openAnywhere(session);
  },
  "review-skip": async () => {
    const id = panelTaskId();
    if (!id) return;
    const actions = await call("review_skip", { taskId: id });
    if (actions) await applyPipeline(actions);
    refreshTaskDialog(id);
    render();
  },
  "task-docs-write": () => writeTaskDoc(panelTaskId()),
  "task-publish": async () => {
    const id = panelTaskId();
    if (!id) return;
    const actions = await call("task_publish_start", { taskId: id });
    if (actions) await applyPipeline(actions);
  },

  "task-mark-done": async () => {
    const id = panelTaskId();
    if (id && (await done("task_status", { id, status: "done" }))) {
      if (state.dialog) closeDialog();
      await reloadTasks();
      render();
    }
  },
  "qa-detect": async () => {
    const id = state.projectDraft?.id;
    const found = id ? await call("qa_suggest_commands", { projectId: id }) : null;
    if (!found) return;
    if (!found.length) return toast(t("No test commands found in this project's files."));
    await saveProjectField({ test_commands: found.join("\n") });
    toast(t("Found {commands}", { commands: found.join(", ") }));
  },
  "task-sync-retry": async () => {
    const id = panelTaskId();
    if (id && (await done("task_sync_retry", { id }))) {
      toast(t("Sending to the tracker again…"));
      await reloadTasks();
      if (state.dialog?.id === id) Object.assign(state.dialog, { sync: findTask(id)?.sync });
      render();
    }
  },
  "close-project-settings": closeProjectSettings,
  "tabs-clean": () => cleanTabs(state.allProjects ? null : state.projectId),
  "tabs-slim": () => {
    state.tabColumnSlim = !state.tabColumnSlim;
    saveTabColumnSlim();
    render();
  },
  "go-back": () => step("back", "forward"),
  "go-forward": () => step("forward", "back"),
  "projects-menu": () => openMenu("projects"),
  "new-task-menu": () => openMenu("new-task"),
  "panes-menu": () => openMenu("panes"),
  "all-projects": () => {
    setAllProjects(true);
    return openStart(null);
  },
  "layout-1": () => setLayout(1),
  "layout-2": () => setLayout(2),
  "layout-4": () => setLayout(4),
  "awake-settings": () => openSettings("General"),
  "workspace-menu": () => {
    state.menu = state.menu?.kind === "workspace" ? null : { kind: "workspace" };
    render();
  },
  "account-menu": async () => {
    const agent = state.actionData?.agent ?? "claude";
    await loadProfiles();
    state.menu = { kind: "account", agent };
    render();
  },
  "running-menu": async () => {
    state.menu = state.menu?.kind === "running" ? null : { kind: "running" };
    render();
    // Why each agent runs needs every project's tasks.
    if (state.menu) {
      await loadAllTasks();
      render();
    }
  },
  "awake-menu": () => {
    state.menu = state.menu?.kind === "awake" ? null : { kind: "awake" };
    render();
  },
  "stop-session": () => {
    const current = session();
    state.menu = null;
    return openModal({
      kind: "confirm",
      title: t("Stop this agent?"),
      body: t("This interrupts current work. The saved conversation stays with the agent."),
      confirmLabel: t("Stop"),
      danger: true,
      run: () => terminal.stop(current.id),
    });
  },
  "start-session": () => {
    state.menu = null;
    return startSession(session().id);
  },
  "session-view": () => {
    const current = session();
    if (!current) return;
    const view = viewOf(current) === "chat" ? "terminal" : "chat";
    if (!current.running) return switchView(current.id, view, false);
    return openModal({
      kind: "confirm",
      title: t("Switch to {view}?", { view: t(view === "chat" ? "Chat" : "Terminal") }),
      body: t("The agent stops and resumes in {view}. The conversation carries over.", { view: t(view === "chat" ? "Chat" : "Terminal") }),
      confirmLabel: t("Switch"),
      danger: false,
      run: () => switchView(current.id, view, true),
    });
  },
  "sleep-session": async () => {
    state.menu = null;
    render();
    await done("session_hibernate", { id: session().id });
  },
  "toggle-sidebar": () => {
    if (narrow()) return slideOver();
    state.sidebarHidden = !state.sidebarHidden;
    try {
      localStorage.setItem("convoy.sidebarHidden", state.sidebarHidden ? "1" : "");
    } catch {
      /* not remembered */
    }
    // The classes carry it from wherever it is, so a second press turns it
    // back; the render at the end only tidies up.
    const shell = app.querySelector(".shell");
    if (!shell.querySelector(".sidebar")) {
      shell.insertAdjacentHTML("afterbegin", sidebar());
      void shell.offsetWidth;
    }
    shell.classList.add("shell--sliding");
    shell.classList.toggle("shell--nosidebar", state.sidebarHidden);
    clearTimeout(sliding);
    sliding = setTimeout(() => {
      render();
      terminal.refit();
    }, 260);
  },
  // Home: every project at once. The project's own page
  // is a click on the project.
  home: () => openHome(),
  dashboard: () => openHome("dashboard"),
  "usage-page": () => openHome("usage"),
  "remove-project": () =>
    openModal({
      kind: "remove-project",
      id: state.projectId,
      path: project()?.path ?? "",
      children: state.projects.some((item) => item.parent_id === state.projectId),
    }),
  "confirm-remove-project": async () => {
    const id = state.dialog.id;
    if (await done("project_remove", { id })) {
      state.projectId = null;
      closeDialog();
      await loadWorkspace();
    }
  },
  "remove-all-projects": () => {
    state.menu = null;
    const running = state.allSessions.filter((item) => isRunning(item.id)).length;
    openModal({ kind: "remove-all-projects", projects: state.projects.length, sessions: state.allSessions.length, running });
  },
  "confirm-remove-all-projects": async () => {
    const count = state.dialog.projects;
    if (!(await done("projects_remove_all"))) return;
    state.projectId = null;
    state.sessionId = null;
    closeDialog();
    await loadWorkspace();
    openHome();
    toast(t("Removed {count}", { count: plural(count, "project") }));
  },
  "reveal-project": () => call("path_reveal", { path: project()?.path ?? "" }),
  "copy-path": async () => {
    await navigator.clipboard.writeText(project()?.path ?? "");
    toast(t("Path copied"));
  },
  "reconnect-project": reconnectProject,

  // sessions
  "new-session": () => openStart(),
  "start-send": sendStart,
  "start-more-done": () => {
    captureDraft();
    closeDialog();
  },
  "edit-session": openEditSession,
  "rename-current": () => withSession((current) => openRename(current.id)),
  "save-session": saveSession,
  "rename-session": renameSessionNow,
  "pin-session": async () => {
    const current = session();
    state.menu = null;
    if (await done("session_pin", { id: current.id, pinned: !current.pinned })) {
      await loadSessions();
    }
  },
  "archive-session": async () => {
    const current = session();
    state.menu = null;
    if (await done("session_archive", { id: current.id, archived: !current.archived })) {
      if (!current.archived) state.sessionId = null;
      await loadSessions();
    }
  },
  // A copy of the conversation in a new session, resumed at once; the
  // original carries on as it was.
  "fork-session": async () => {
    const from = session();
    state.menu = null;
    const id = await call("session_fork", { id: from.id });
    if (!id) return render();
    await loadSessions();
    openSession(id);
    toast(t("Forked “{title}”. The original is unchanged.", { title: from.title }));
    await startSession(id);
  },
  "recover-session": async () => {
    const id = await call("session_recover", { id: session().id });
    state.menu = null;
    if (!id) return;
    await loadSessions();
    openSession(id);
  },
  "start-review": openReview,
  "create-review": createReview,
  // As on macOS: the reviewer's output, ready to trim, under a short ask.
  "send-feedback": () =>
    openModal({
      kind: "feedback",
      feedback: `Please address the review findings below, verify the changes, and report what you fixed.\n\n${(viewOf(session()) === "chat"
        ? chatText(state.sessionId)
        : terminal.buffer(state.sessionId)
      ).slice(-18000)}`,
    }),
  "start-fresh": async () => {
    const id = await call("session_recover", { id: state.actionData?.fresh ?? session().id });
    if (!id) return;
    await loadSessions();
    openSession(id);
    await startSession(id);
  },
  "insert-feedback": insertFeedback,
  "saved-output": openSavedOutput,
  "connect-agent": () => mcp.open(),
  "pull-request": () => {
    tools.open("pr");
  },
  preview: () => {
    const current = session();
    state.menu = null;
    if (!current) return;
    // The browser is this computer's, so a window on another host has only
    // the app's output and its buttons.
    if (isRemote) preview.open(current);
    else {
      tools.open("web");
      browser.runApp();
    }
  },
  handoff: () => {
    const current = session();
    state.menu = null;
    if (current) handoff.open(current);
  },
  checkpoints: () => {
    tools.open("back");
  },
  usage: openUsage,
  "git-status": async () => {
    state.menu = null;
    render();
    await refreshGitStatus();
  },
  back: () => {
    state.sessionId = null;
    render();
  },
  refresh: () => loadWorkspace(),
  "macos-import": () => offerMacImport(false),
  "mac-import-offer": () => offerMacImport(true),
  "pick-start": () => {
    state.picked = new Set();
    render();
  },
  "pick-all": () => {
    for (const key of pickableKeys()) state.picked.add(key);
    render();
  },
  "pick-none": () => {
    state.picked = new Set();
    render();
  },
  "pick-done": () => {
    state.picked = null;
    render();
  },
  "pick-delete": () => confirmDelete([...state.picked]),
  "pick-remove": () =>
    confirmRemove([...state.picked].filter((key) => key.startsWith("s:")).map((key) => key.slice(2))),
  "history-fold": () => {
    toggleHistoryCollapsed();
    render();
  },
  "find-next": () => findStep(),
  "find-previous": () => findStep({ previous: true }),
  "find-case": () => {
    state.find.caseSensitive = !state.find.caseSensitive;
    findStep({ incremental: true });
    render();
  },
  "find-close": () => closeFind(),
  "macos-import-run": runMacImport,
  "refresh-activity": loadActivity,

  // menus
  quit: () => call("quit_now"),
  "update-check": checkForUpdate,
  "update-restart": restartToUpdate,
  "update-install": installUpdate,
  "open-split": () => setLayout(2),
  "close-split": () => setLayout(1),
  "session-menu": () => {
    state.menu = state.menu?.kind === "session" ? null : { kind: "session", id: state.sessionId };
    render();
  },
  "quick-menu": () => {
    state.menu = "quick";
    render();
  },
  "skills-menu": () => {
    const id = state.actionData?.skillsSession;
    if (id && id !== state.sessionId) openSession(id);
    tools.open("skills");
  },
  "hide-done": () => {
    state.hideDone = !state.hideDone;
    remember("convoy.hideDone", state.hideDone ? "1" : "");
    render();
  },
  "task-filters": () => {
    state.menu = state.menu?.kind === "task-filters" ? null : { kind: "task-filters" };
    render();
  },
  "manage-commands": () =>
    openModal({ kind: "commands", title: "", text: "", submit: false, scoped: true }),
  "add-command": addQuickCommand,

  // worktrees
  "create-worktree": () =>
    openModal({ kind: "worktree", branch: suggestBranch(session()?.title ?? "") }),
  "confirm-worktree": confirmWorktree,
  "confirm-setup": async () => {
    const id = state.dialog.id;
    closeDialog();
    if (await done("worktree_setup", { id })) toast(t("Worktree setup finished"));
  },
  "remove-worktree": openRemoveWorktree,
  "confirm-remove-worktree": async () => {
    const id = state.dialog.id;
    closeDialog();
    if (await done("worktree_remove", { id })) {
      if (state.sessionId === id) state.sessionId = null;
      await loadWorkspace();
    }
  },

  // settings
  "close-settings": closeSettings,
  "relay-connect": () => remote.connect(),
  "relay-forget": () => remote.forget(),
  "relay-pair": () => remote.pair(),
  "relay-devices": () => remote.devices(),
  "host-path-ok": async () => {
    const dialog = state.dialog;
    const path = document.querySelector("#host-path")?.value.trim();
    if (!path) return toast(t("Enter a path."));
    closeDialog();
    await dialog.run(path);
  },
  "run-diagnostics": runDiagnostics,
  browser: () => tools.toggle("web"),
  "files-more": () => openMenu("files"),
  "file-more": () => openMenu("file"),
  "commit-open": () => {
    state.files.committing = true;
    render();
    document.querySelector("#commit-message")?.focus();
  },
  "reveal-worktrees": () => call("path_reveal", { path: state.worktrees }),
  "reset-shortcuts": () => savePref({ shortcuts: {} }),
  limits: () => (state.menu?.kind === "limits" ? closeDialog() : openLimits()),
  "limits-refresh": () => refreshLimits(true),
  "limits-settings": () => openSettings("AI Limits"),
  "page-add-profile": addPageProfile,
  "acp-add": addAcpAgent,
  "deepseek-save": async () => {
    const key = value("deepseek-key").trim();
    if (!key) return toast(t("Paste the API key first."));
    if (!(await done("api_provider_set", { provider: "deepseek", key }))) return;
    await loadProfiles();
    toast(t("DeepSeek connected"));
    render();
  },
  "deepseek-remove": () =>
    openModal({
      kind: "confirm",
      title: t("Disconnect DeepSeek?"),
      body: t("Its API key is deleted from this computer."),
      confirmLabel: t("Disconnect"),
      danger: true,
      run: async () => {
        if (!(await done("api_provider_remove", { provider: "deepseek" }))) return;
        await loadProfiles();
      },
    }),
  "acp-refresh": () => Promise.all([loadAcpAgents(true), loadAcpRegistry({ reload: true, network: true })]).then(() => loadAcpAgents(true)).then(render),
  "add-profile": addProfile,
  "scan-transcripts": scanTranscripts,

  // planning
  "new-spec": () =>
    openModal({
      kind: "spec",
      title: "",
      problem: "",
      requirements: "",
      acceptance: "",
      constraints: "",
      plan: "",
    }),
  "save-spec": saveSpec,
  "approve-spec": approveSpec,
  "new-task": () => {
    // Its spec picker lists the project's spec files.
    if (state.projectId && state.docs?.projectId !== state.projectId) loadDocs().then(render);
    return openModal({
      kind: "task",
      title: "",
      details: "",
      findings: "",
      ...newTask(),
      spec_id: "",
    });
  },
  "save-task": () => saveTask(false),
  "spec-new-task": () => {
    const spec = state.dialog;
    openModal({
      kind: "task",
      title: spec.title,
      details: "",
      findings: "",
      ...newTask(),
      spec_id: spec.id,
    });
  },
  "run-task-now": () => saveTask(true),
  "delete-task": () => {
    const id = state.dialog?.id;
    if (!id) return;
    closeDialog();
    state.menu = { kind: "task", id };
    return runTaskMenu("task-delete", id);
  },
  "queue-start": startQueue,
  "queue-stop": () => pauseQueue(state.projectId),
  "confirm-queue": async () => {
    closeDialog();
    await runQueue(state.projectId);
  },

  // files
  files: () => (session() ? tools.open("diff") : openFiles()),
  "files-close": () => {
    state.files = null;
    render();
  },
  "files-refresh": () => loadFiles(),
  "files-split": async () => {
    state.files.sideBySide = !state.files.sideBySide;
    await readSelection();
  },
  "files-remote": () => {
    state.menu = "remote";
    render();
  },
  stage: () => mutate({ action: "stage", path: selectedPath(), original: selectedOriginal() }),
  unstage: () => mutate({ action: "unstage", path: selectedPath(), original: selectedOriginal() }),
  "stage-all": () => mutate({ action: "stageAll" }),
  "unstage-all": () => mutate({ action: "unstageAll" }),
  // Resolving a conflict is staging the file once its markers are gone.
  resolve: () => mutate({ action: "stage", path: selectedPath(), original: selectedOriginal() }),
  "commit-push": async () => {
    if (await commit(false)) await mutate({ action: "push" });
  },
  "file-open": () => fileAct(false),
  "file-reveal": () => fileAct(true),
  "file-copy": async () => {
    const path = selectedPath();
    if (!path) return toast(t("Select a file first."));
    const root = state.files.snapshot?.directory ?? "";
    await navigator.clipboard.writeText(`${root}${/[\\/]$/.test(root) ? "" : "/"}${path}`);
    toast(t("Path copied"));
  },
  discard: () =>
    confirmThen(t("Discard changes to this file?"), selectedPath(), () =>
      mutate({ action: "discard", path: selectedPath() }),
    ),
  trash: trashFile,
  "discard-hunk": openHunkChoice,
  "confirm-hunk": confirmHunk,
  commit: () => commit(false),
  amend: () =>
    confirmThen(
      t("Amend the latest commit?"),
      t("The previous commit is replaced. Do not amend something already pushed."),
      () => commit(true),
    ),
  generate: generateMessage,
  fetch: () => mutate({ action: "fetch" }),
  pull: () => mutate({ action: "pull" }),
  push: () => mutate({ action: "push" }),
  pr: createPullRequest,
  revert: () =>
    confirmThen(t("Revert this commit?"), selectedCommit(), () =>
      mutate({ action: "revert", commit: selectedCommit() }),
    ),
  "reset-soft": () =>
    confirmThen(t("Reset to this commit, keeping the index?"), selectedCommit(), () =>
      mutate({ action: "resetSoft", commit: selectedCommit() }),
    ),
  "reset-mixed": () =>
    confirmThen(t("Reset to this commit and clear the index?"), selectedCommit(), () =>
      mutate({ action: "resetMixed", commit: selectedCommit() }),
    ),
  "switch-branch": () =>
    state.files.branch ? mutate({ action: "switch", branch: state.files.branch }) : null,
  "new-branch": () => openModal({ kind: "branch", branch: "" }),
  "confirm-branch": async () => {
    const branch = value("draft-branch");
    const base = value("draft-base").trim();
    closeDialog();
    await mutate(base ? { action: "branchFrom", branch, base } : { action: "branch", branch });
  },
  "copy-sha": () => copyCommit("id"),
  "copy-subject": () => copyCommit("subject"),
  "files-wrap": () => {
    state.files.wrap = !state.files.wrap;
    render();
  },
  "files-raw": () => {
    state.files.raw = !state.files.raw;
    render();
  },
  "files-load-all": () => {
    state.files.loadAll = true;
    render();
  },
  // Enter in the automation editor's fields.
  "automation-save": () => automations.onClick({ dataset: { action: "automation-save" } }),
  "confirm-generic": async () => {
    const run = state.dialog.run;
    closeDialog();
    await run();
    // What it removed or changed shows at once.
    render();
  },
  "copy-markdown": async () => {
    await navigator.clipboard.writeText(state.dialog.text);
    toast(t("Copied"));
  },
};

/// What each bound key does. Kept beside the bindings rather than inside the
/// key handler, so adding an action is one entry in two places and not a
/// branch in a growing chain of ifs.
const SHORTCUT_ACTIONS = {
  palette: () => openPalette(),
  newSession: () => ACTIONS["new-session"](),
  // Beside a session it is a tab of the panel, and the same keys hide it.
  files: () => (session() ? tools.toggle("diff") : openFiles()),
  fileList: () => (session() ? tools.toggle("files") : openFiles("files")),
  browser: () => withSession(() => tools.toggle("web")),
  shell: () => withSession(() => tools.toggle("shell")),
  sidebar: () => ACTIONS["toggle-sidebar"](),
  next: () => stepTabs(1),
  previous: () => stepTabs(-1),
  closeTab: () => state.sessionId && closeTab(state.sessionId),
  settings: () => (state.page === "settings" ? closeSettings() : openSettings(gettingStarted().complete ? undefined : "Get started")),
  // ⌘F finds in the terminal on screen, and anything else otherwise.
  search: () => (terminalShown() ? openFind() : openPalette()),
  back: () => ACTIONS["go-back"](),
  forward: () => ACTIONS["go-forward"](),
  switcher: () => openPalette("terminals"),
  searchAll: () => openPalette("search"),
  projects: () => openPalette("projects"),
  moveTabLeft: () => state.sessionId && nudgeTab(state.sessionId, -1),
  moveTabRight: () => state.sessionId && nudgeTab(state.sessionId, 1),
  foldTabs: () => {
    const projectId = currentTab() ? tabProject(currentTab()) : state.projectId;
    if (!projectId) return;
    toggleTabGroup(projectId);
    render();
  },
  foldOtherTabs: () => {
    const projectId = currentTab() ? tabProject(currentTab()) : state.projectId;
    if (!projectId) return;
    hideOtherTabs(projectId);
    render();
  },
  claudeUsage: () => withProject(openClaudeUsage),
  projectRefresh: () => withProject(() => refreshProjects(state.projectId)),
  home: () => openHome(),
  dashboard: () => (state.page === "dashboard" ? openHome() : openHome("dashboard")),
  usage: () => openHome("usage"),
  automationsTab: () => withProject(() => showTab("automations")),
  reopenTab: () => reopenTab(),

  // sessions — each acts on the open session, and does nothing without one
  resume: () => withSession((current) => !current.running && startSession(current.id)),
  stop: () =>
    withSession((current) =>
      current.running &&
      openModal({
        kind: "confirm",
        title: t("Stop this agent?"),
        body: t("This interrupts current work. The saved conversation stays with the agent."),
        confirmLabel: t("Stop"),
        danger: true,
        run: () => terminal.stop(current.id),
      }),
    ),
  sleep: () => withSession((current) => current.running && done("session_hibernate", { id: current.id })),
  pin: () => withSession(() => ACTIONS["pin-session"]()),
  rename: () => withSession((current) => openRename(current.id)),
  edit: () => withSession(() => openEditSession()),
  review: () => withSession(() => openReview()),
  feedback: () => withSession((current) => current.review_of && ACTIONS["send-feedback"]()),
  // ⌘/ as on macOS: the palette over this project's quick commands.
  quick: () => withSession(() => openPalette("quick")),
  split: () => setLayout(state.layout === 2 ? 1 : 2),
  layout1: () => setLayout(1),
  layout2: () => setLayout(2),
  layout4: () => setLayout(4),
  paneNext: () => stepPane(1),
  panePrevious: () => stepPane(-1),
  paneClose: () => state.layout > 1 && closePane(state.focus),

  // project
  openFolder: () => openFolder(),
  newTask: () => withProject(async () => {
    await showTab("tasks");
    ACTIONS["new-task"]();
  }),
  newSpec: () => withProject(async () => {
    await showTab("docs");
    ACTIONS["doc-new-spec"]();
  }),
  importIssues: () => withProject(async () => {
    await showTab("tasks");
    await imports.loadTasks();
    await imports.onClick({ dataset: { action: "import" } });
  }),
  sessionsTab: () => withProject(() => showTab("sessions")),
  reviewsTab: () => withProject(() => {
    state.sessionsShow = "review";
    return showTab("sessions");
  }),
  specsTab: () => withProject(() => showTab("docs")),
  tasksTab: () => withProject(() => showTab("tasks")),
  docsTab: () => withProject(() => showTab("docs")),
  activity: () => ACTIONS.activity(),
  approvals: () => ACTIONS.approvals(),
  nextTab: () => withProject(() => stepTab(1)),
  previousTab: () => withProject(() => stepTab(-1)),
  reveal: () => withProject(() => ACTIONS["reveal-project"]()),
  copyPath: () => withProject(() => ACTIONS["copy-path"]()),
  gitRefresh: () => withSession(() => ACTIONS["git-status"]()),

  // general
  theme: () =>
    savePref({ theme: { system: "light", light: "dark", dark: "system" }[state.settings.theme] ?? "system" }),
  wake: () => {
    // As on macOS: on means "while agents run", the setting most people want.
    const next = state.settings.keep_awake === "off" ? "sessions" : "off";
    toast(next === "off" ? t("Sleep allowed") : t("Keeping the computer awake while agents run"));
    return savePref({ keep_awake: next });
  },
  limits: () => openLimits(),
  limitsRefresh: () => refreshLimits(true),
};

const TAB_ORDER = ["home", "tasks", "sessions", "docs", "automations"];

const withSession = (run) => (session() ? run(session()) : undefined);
const withProject = (run) => (project() ? run(project()) : undefined);

/// Shows a project tab, leaving a session, Files or the settings page.
async function showTab(tab) {
  // Specs live in Docs now; the old tab's shortcut lands there.
  if (tab === "specs") tab = "docs";
  state.page = null;
  state.tab = tab;
  state.taskId = null;
  state.sessionId = null;
  state.files = null;
  keepProjectTab();
  render();
  if (["tasks", "docs", "fleet"].includes(tab)) await loadPlanning();
  if (tab === "docs") await loadDocs();
  if (tab === "automations") await automations.reload();
  if (tab === "home") {
    await Promise.all([loadWorkspace(), loadAllTasks(), automations.reload()]);
    render();
  }
}

function stepTab(step) {
  const at = TAB_ORDER.indexOf(state.tab);
  return showTab(TAB_ORDER[(Math.max(at, 0) + step + TAB_ORDER.length) % TAB_ORDER.length]);
}

/// The next or previous session of the selected project, wrapping round. Does
/// nothing when the list is empty, and opens the first when none is chosen.
function stepSession(step) {
  const { sessions } = state;
  if (!sessions.length) return;
  const at = sessions.findIndex((item) => item.id === state.sessionId);
  const next = at < 0 ? 0 : (at + step + sessions.length) % sessions.length;
  return openSession(sessions[next].id);
}

// --------------------------------------------------------------- handlers --

/// Keeps a choice of this window's; one that cannot be kept is not an error.
function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* not remembered */
  }
}

/// The next menu opens under this control; over the composer, above it.
function anchorTo(target) {
  const box = (target.closest(".switcher") ?? target).getBoundingClientRect();
  state.anchor = { top: box.bottom + 4, right: Math.max(8, window.innerWidth - box.right), left: box.left };
  if (target.closest(".chat__composer, .launch, .status")) state.anchor.bottom = window.innerHeight - box.top + 6;
  state.anchor.status = !!target.closest(".status");
}

app.addEventListener("click", async (event) => {
  const anchor = event.target.closest("a[href]");
  if (anchor) return terminal.openLink(event, anchor.getAttribute("href"));
  const target = event.target.closest(
    "[data-action],[data-project],[data-tab],[data-start],[data-stop],[data-open]," +
      "[data-set],[data-toggle],[data-dismiss],[data-quick],[data-files-view]," +
      "[data-change],[data-file],[data-commit],[data-branch],[data-task],[data-spec]," +
      "[data-approve],[data-export],[data-prepare],[data-remove-profile],[data-acp-login],[data-acp-install],[data-acp-remove],[data-acp-registry-add]," +
      "[data-remove-command],[data-import],[data-task-view],[data-palette],[data-split],"
      + "[data-capture],[data-expand],[data-project-more],[data-session-more],[data-menu-act],[data-settings-section]," +
      "[data-pref-set],[data-pref-toggle],[data-icon-tab],[data-proj-color],[data-proj-icon],[data-sync-toggle],[data-intake-toggle]," +
      "[data-proj-toggle],[data-proj-clear],[data-icon-source],[data-doc],[data-activity-open]," +
      "[data-inbox-answer],[data-inbox-open],[data-inbox-expand],[data-tab-close],[data-tab-open],[data-tab-group-toggle],[data-tab-group-act],[data-related-remove],[data-tab-act],[data-awake],[data-pane-pick],[data-pane-close]," +
      "[data-layout],[data-needs-you],[data-spec-brief],[data-group-toggle],[data-workspace-option],[data-account-pick],[data-split-into],[data-pane-new],[data-command-edit],[data-shortcut-reset],[data-history-copy],[data-history-resume],[data-history-delete],[data-knowledge-remove],[data-pick-row],[data-sweep-group],[data-sweep-all],[data-settings-open],[data-checklist-do],[data-sessions-show],[data-project-tab],[data-preset],[data-plan-approve],[data-queue-toggle],[data-task-scope],[data-task-sort],[data-task-run],[data-task-pr],[data-task-more],.step--begun,[data-use-account],[data-login-account],[data-issue],[data-conn-add],[data-conn-edit],[data-conn-remove],[data-conn-auth],[data-issue-source],[data-auto],[data-auto-day],[data-skill],[data-skill-pick],[data-skill-toggle],[data-usage-days],[data-usage-agent],[data-usage-table],[data-price-add],[data-price-remove],[data-price-reset],[data-price-save],[data-task-doc-open],[data-task-spec-open],[data-task-doc-reveal],[data-task-doc],[data-repo-remove],[data-task-pr-extra],[data-import-pick],[data-import-all],[data-import-scope],[data-import-project],[data-import-role],[data-import-auto],[data-relay-how],[data-relay-host],[data-relay-open],[data-relay-revoke],[data-running-sleep],[data-queue-open],[data-queue-dismiss],[data-queue-retry],[data-task-retry],[data-fleet-pick],[data-fleet-send],[data-fleet-broadcast],[data-stage-menu],[data-stage-set],[data-stage-reset],[data-stage-switch],[data-tool],[data-compose],[data-compose-set],[data-chat-unattach]",
  );
  if (!target) return;
  const data = target.dataset;
  if (state.sidebarOver && target.closest(".sidebar, .nav") && (data.open || data.project || data.tab || ["home", "new-session", "palette", "settings"].includes(data.action))) state.sidebarOver = false;
  // Something picked in one of these menus: the menu has done its job.
  if (data.action && target.closest(".menu") && (["projects", "new-task", "panes", "files", "file", "compose"].includes(state.menu?.kind) || target.closest(".limits__rows") || data.action === "project-pipeline")) state.menu = null;
  if (target.closest(".menu__item") && state.menu?.kind === "task-filters") state.menu = null;
  if (tools.onClick(target)) return;
  if (await automations.onClick(target)) return;
  if (await fleet.onClick(target, { root: app, render, toast })) return;
  if (await skills.onClick(target)) return;
  if ((data.stageMenu || data.compose) && !target.closest(".menu")) anchorTo(target);
  if (await composer.onClick(target, composing)) return;
  if (await stagePicker.onClick(target, { render, reload: reloadStages })) return;
  if (data.stageSwitch) return switchStage(data.stageSwitch);
  if (await turns.onClick(target)) return;
  if (await pullRequests.onClick(target)) return;
  if (await mcp.onClick(target)) return;
  if (await handoff.onClick(target)) return;
  if (await cleanup.onClick(target)) return;
  if (await preview.onClick(target)) return;
  if (data.action === "dictate") return dictate(target.dataset.field);
  if (data.action?.startsWith("line-") && (await lineComment(target, event))) return;
  if (usage.onClick(target)) return;
  // A double click on a session's name renames it, in the Sessions list and
  // a pinned row (the header's menu has Rename). Counted from the click
  // itself, since the first click redraws the list and a dblclick never
  // reaches the new row.
  if (event.detail === 2 && !state.picked) {
    const rename = target.classList.contains("side-session__open")
      ? data.open
      : target.matches(".row[data-open]") && event.target.closest(".row__title")
        ? data.open
        : null;
    if (rename) return openRename(rename);
  }
  if (data.issueSource) return done("issue_open", { id: data.issueSource });
  if (data.action === "import" || data.action === "integrations") await imports.loadTasks();
  if (data.menuAct) return runMenu(data.menuAct);
  if (data.awake) {
    state.menu = null;
    return savePref({ keep_awake: data.awake });
  }
  if (data.needsYou) return openTab(data.needsYou);
  if (data.inboxAnswer) {
    // Busy until the backend says it was resolved; the row then goes.
    return answer(data.inboxSession, data.inboxRequest, data.inboxAnswer);
  }
  if (data.inboxOpen) {
    state.menu = null;
    return openAnywhere(data.inboxOpen);
  }
  if (data.inboxExpand) {
    if (!state.inboxExpanded.delete(data.inboxExpand)) state.inboxExpanded.add(data.inboxExpand);
    return render();
  }
  if (data.relatedRemove && state.dialog?.kind === "task") {
    captureDraft();
    state.dialog.related = (state.dialog.related ?? []).filter((id) => id !== data.relatedRemove);
    return render();
  }
  if (data.tabClose) return closeTab(data.tabClose);
  if (data.tabOpen) return openTab(data.tabOpen);
  if (data.tabGroupToggle) {
    toggleTabGroup(data.tabGroupToggle);
    return render();
  }
  if (data.tabGroupAct) {
    const id = state.menu?.id;
    state.menu = null;
    if (data.tabGroupAct === "toggle") toggleTabGroup(id);
    if (data.tabGroupAct === "all") {
      state.collapsedTabs.clear();
      saveCollapsedTabs();
    }
    if (data.tabGroupAct === "others") hideOtherTabs(id);
    if (data.tabGroupAct === "close") return closeProjectTabs(id);
    if (data.tabGroupAct === "clean") return cleanTabs(id);
    return render();
  }
  if (data.tabAct) {
    const id = state.menu?.id;
    state.menu = null;
    if (data.tabAct.startsWith("pane-")) {
      const pane = Number(data.tabAct.slice(5));
      state.panes[pane] = id;
      state.focus = pane;
      savePanes();
      return openTab(id);
    }
    if (data.tabAct === "left") return nudgeTab(id, -1);
    if (data.tabAct === "right") return nudgeTab(id, 1);
    if (data.tabAct === "close") return closeTab(id);
    if (data.tabAct === "pin") {
      if (!state.pinnedTabs.delete(id)) state.pinnedTabs.add(id);
      savePinnedTabs();
      return render();
    }
    if (data.tabAct === "stop") return stopAndCloseTab(id);
    if (data.tabAct === "others") {
      for (const other of [...columnTabs()]) if (other !== id) dropTab(other);
      return openTab(id);
    }
  }
  if (data.doc) return openDoc(data.doc);
  if (data.activityOpen) {
    state.menu = null;
    if (!data.activityProject) return openAnywhere(data.activityOpen);
    if (data.activityProject && data.activityProject !== state.projectId) await selectProject(data.activityProject);
    await loadSessions();
    if (state.sessions.some((item) => item.id === data.activityOpen)) return openSession(data.activityOpen);
    return render();
  }
  if (state.page === "project" && !state.dialog) {
    if (data.iconTab) {
      state.iconTab = data.iconTab;
      return render();
    }
    if (data.projColor !== undefined) return saveProjectField({ color: data.projColor });
    if (data.projIcon !== undefined) return saveProjectField({ icon: data.projIcon });
    if (data.projToggle) return saveProjectField({ [data.projToggle]: !state.projectDraft[data.projToggle] });
    if (data.syncToggle) return toggleSync(data.syncToggle);
    if (data.intakeToggle) return saveIntake({ [data.intakeToggle]: !state.projectDraft?.link?.intake?.[data.intakeToggle] });
    if (data.projClear) return saveProjectField({ [data.projClear]: "" });
    if (data.iconSource) return setProjectImage(data.iconSource);
  }
  if (data.sessionMore) {
    const box = target.getBoundingClientRect();
    return openContextMenu("session", data.sessionMore, box.left, box.bottom + 4);
  }
  if (data.projectMore) {
    const box = target.getBoundingClientRect();
    return openContextMenu("project", data.projectMore, box.left, box.bottom + 4);
  }
  if (data.expand) {
    if (state.collapsed.has(data.expand)) state.collapsed.delete(data.expand);
    else state.collapsed.add(data.expand);
    saveCollapsed();
    return render();
  }
  if (state.page === "settings" && !state.dialog) {
    if (data.settingsSection) {
      const section = settingsSectionOf(data.settingsSection);
      state.settingsSection = section;
      state.capturing = null;
      render();
      if (section === "Usage & limits") usage.loadPrices();
      if (section === "Get started" && !state.diagnostics) await runDiagnostics();
      if (section === "Get started") checkMacImport().then(render);
      if (section === "Remote access") remote.devices();
      return;
    }
    if (data.relayHow) return remote.joinHow(data.relayHow);
    if (data.relayHost) return remote.setHost(data.relayHost === "on");
    if (data.relayOpen) return remote.openHost(data.relayOpen);
    if (data.relayRevoke) return remote.revoke(data.relayRevoke);
    if (data.prefSet === "language") {
      setLanguage(data.value);
      return render();
    }
    if (data.prefSet === "profile_agent") {
      state.profileAgent = data.value;
      return render();
    }
    if (data.prefSet === "mode") return switchMode(data.value === "operator");
    if (data.prefSet) return savePref({ [data.prefSet]: data.value });
    // Kept per machine, not in the workspace file.
    if (data.prefToggle === "fleet") {
      fleet.setFleetEnabled(!fleet.fleetEnabled());
      if (!fleet.fleetEnabled() && state.tab === "fleet") state.tab = "tasks";
      return render();
    }
    if (data.prefToggle) return savePref({ [data.prefToggle]: !state.settings[data.prefToggle] });
    if (data.capture) {
      state.capturing = state.capturing === data.capture ? null : data.capture;
      return render();
    }
  }
  if (data.connAdd || data.connEdit || data.connRemove) {
    await imports.onClick(target);
    return;
  }
  if (isImportDialog() || ["import", "integrations"].includes(data.action)) {
    if (await imports.onClick(target)) return;
  }

  if (data.dismiss) {
    if (event.target.closest(".modal, .menu, .window") && !target.classList.contains("button")) return;
    if (target.classList.contains("scrim--window")) return state.page === "settings" ? closeSettings() : closeProjectSettings();
    return closeDialog();
  }
  if (data.action) {
    // Menus open under the control that asked for them.
    // One opened from a menu takes that menu's place on the screen.
    if (!target.closest(".menu")) anchorTo(target);
    const handler = ACTIONS[data.action];
    // What else the clicked control says, for actions that need it.
    state.actionData = { ...data };
    if (handler) return handler();
    return;
  }
  if (data.project) {
    if (target.closest(".projects-menu")) return switchProject(data.project);
    return showProject(data.project);
  }
  if (data.settingsOpen) return openSettings(data.settingsOpen);
  if (data.planApprove) return approvePlan(data.planApprove);
  if (data.queueToggle) return state.queues.has(data.queueToggle) ? pauseQueue(data.queueToggle) : runQueue(data.queueToggle);
  // A first-run step's button: set up the agent, open a folder, or write
  // the first task in the first project.
  if (data.checklistDo) {
    if (data.checklistDo === "setup") return openSettings("Get started");
    if (data.checklistDo === "login") return openLogin("", data.checklistAgent);
    if (data.checklistDo === "open-folder") return openFolder();
    if (data.checklistDo === "first-task") {
      if (!state.projectId && state.projects[0]) await showProject(state.projects[0].id);
      if (!state.projectId) return openFolder();
      await showTab("tasks");
      return ACTIONS["new-task"]();
    }
    return;
  }
  if (data.projectTab) {
    state.projectSettingsTab = data.projectTab;
    return render();
  }
  // A preset writes its settings in one go; Autopilot says first what it
  // will let run by itself.
  if (data.preset) {
    const draft = state.projectDraft;
    const patch = draft && presetPatch(data.preset, draft);
    if (!patch) return;
    if (data.preset !== "autopilot") return saveProjectField(patch);
    return openModal({
      kind: "confirm",
      title: t("Run this project's tasks on autopilot?"),
      body: patch.qa_auto
        ? t("New tasks are planned and their plans approved by themselves, then built, reviewed, tested and published as pull requests, {count} at a time. The queue starts the next task when one finishes.", { count: patch.max_parallel })
        : t("New tasks are planned and their plans approved by themselves, then built, reviewed and published as pull requests, {count} at a time. The queue starts the next task when one finishes.", { count: patch.max_parallel }),
      confirmLabel: t("Use Autopilot"),
      run: () => saveProjectField(patch),
    });
  }
  if (data.sessionsShow) {
    const archive = [state.sessionsShow, data.sessionsShow].includes("archive");
    state.sessionsShow = data.sessionsShow;
    state.picked = state.picked && new Set();
    render();
    return archive ? loadSessions() : undefined;
  }
  if (data.tab) return showTab(data.tab);
  if (data.start) {
    // From Home or the Dashboard it may be another project's session.
    if (!state.sessions.some((item) => item.id === data.start)) await openAnywhere(data.start);
    return startSession(data.start);
  }
  if (data.stop) return terminal.stop(data.stop);
  if (data.open) {
    // Opened from the helpers menu: the menu has done its job.
    if (state.menu?.kind === "helpers") state.menu = null;
    return openAnywhere(data.open);
  }
  if (data.split || data.splitInto) {
    const [pane, id] = data.splitInto
      ? [Number(data.splitInto.split(":")[0]), data.splitInto.slice(data.splitInto.indexOf(":") + 1)]
      : [state.dialog?.pane ?? state.focus, data.split];
    state.dialog = null;
    state.panes[pane] = id;
    state.focus = pane;
    savePanes();
    return openAnywhere(id);
  }
  if (data.paneNew !== undefined) {
    state.focus = Number(data.paneNew);
    return ACTIONS["new-session"]();
  }
  if (data.paneMax !== undefined) {
    const id = state.panes[Number(data.paneMax)];
    await setLayout(1);
    return id ? openAnywhere(id) : render();
  }
  if (data.paneQuick !== undefined) {
    await focusPane(Number(data.paneQuick));
    return ACTIONS["quick-menu"]();
  }
  if (data.panePick !== undefined) {
    state.focus = Number(data.panePick);
    return openModal({ kind: "split", pane: Number(data.panePick) });
  }
  if (data.paneClose !== undefined) return closePane(Number(data.paneClose));
  if (data.layout) return setLayout(Number(data.layout));
  if (data.quick) {
    state.menu = null;
    if (state.page === "start") {
      composer.insertText("new", state.quickCommands.find((item) => item.id === data.quick)?.text ?? "");
      return render();
    }
    render();
    if (viewOf(session()) === "chat") return quickInChat(state.sessionId, data.quick);
    return done("quick_command_send", {
      sessionId: state.sessionId,
      commandId: data.quick,
    });
  }
  // DeepSeek is Claude Code on the DeepSeek account.
  if (data.set === "agent" && data.value === "deepseek") {
    captureDraft();
    const account = deepseekProfile()?.id ?? "";
    state.dialog.agent = "claude";
    if (state.dialog.kind === "task") state.dialog.profile_id = account;
    else state.dialog.account = account;
    Object.assign(state.dialog, { model: "", effort: "" });
    ensureModels("claude", account);
    if (Array.isArray(state.dialog.skills)) {
      fitSkills(state.dialog, "claude", state.dialog.projectId ?? state.dialog.project_id ?? state.projectId);
    }
    return render();
  }
  if (data.set) {
    captureDraft();
    state.dialog[fieldFor(data.set)] = data.value;
    if (["session", "review"].includes(state.dialog.kind) && data.set === "agent") {
      state.dialog.account = activeAccount(data.value);
      Object.assign(state.dialog, lastChoice(data.value));
    }
    // The skills offered follow the agent.
    if (data.set === "agent" && Array.isArray(state.dialog.skills)) {
      fitSkills(state.dialog, data.value, state.dialog.projectId ?? state.dialog.project_id ?? state.projectId);
    }
    // An account and a model belong to one agent; switching lets them go.
    if (state.dialog.kind === "task" && data.set === "agent") {
      const own = (state.profiles ?? []).some((item) => item.id === state.dialog.profile_id && item.agent === data.value && !item.provider);
      if (!own) state.dialog.profile_id = "";
      Object.assign(state.dialog, lastChoice(data.value));
    }
    return render();
  }
  if (data.toggle) {
    captureDraft();
    state.dialog[data.toggle] = !state.dialog[data.toggle];
    return render();
  }
  if (data.filesView) {
    state.files.view = data.filesView;
    state.files.selection = null;
    state.files.preview = null;
    state.menu = null;
    return render();
  }
  if (data.change || data.file) {
    const path = data.change ?? data.file;
    const change = state.files.snapshot?.changes.find((item) => item.path === path);
    // In the panel a row opens in place, and closes the same way.
    if (state.files.beside) {
      const open = state.files.selection?.path === path;
      Object.assign(state.files, { selection: null, preview: null });
      if (open) return render();
    }
    state.files.selection = data.file
      ? { kind: "file", path }
      : change?.untracked
        ? { kind: "untracked", path }
        : change?.staged
          ? { kind: "staged", path }
          : { kind: "unstaged", path };
    return readSelection();
  }
  if (data.commit) {
    state.files.selection = { kind: "commit", commit: data.commit };
    return readSelection();
  }
  if (data.branch) {
    state.files.branch = data.branch;
    return render();
  }
  if (data.commandEdit) {
    const command = state.quickCommands.find((item) => item.id === data.commandEdit);
    if (!command) return;
    Object.assign(state.dialog, {
      editing: command.id,
      title: command.title,
      text: command.text,
      submit: command.submit,
      scoped: !!command.project_id,
    });
    return render();
  }
  if (data.shortcutReset) {
    const next = { ...(state.settings.shortcuts ?? {}) };
    delete next[data.shortcutReset];
    return savePref({ shortcuts: next });
  }
  if (data.groupToggle) {
    const key = `group:${data.groupToggle}`;
    if (state.collapsed.has(key)) state.collapsed.delete(key);
    else state.collapsed.add(key);
    saveCollapsed();
    return render();
  }
  if (data.workspaceOption) {
    state.menu = null;
    if (data.workspaceOption === "hierarchy") {
      state.groupHierarchy = !state.groupHierarchy;
      try {
        localStorage.setItem("convoy.groupHierarchy", state.groupHierarchy ? "1" : "0");
      } catch {}
      return render();
    }
    if (data.workspaceOption === "sort") return savePref({ sort_projects: !state.settings.sort_projects });
    if (data.workspaceOption === "compact") return savePref({ compact_sidebar: state.settings.compact_sidebar === false });
  }
  if (data.accountPick) {
    const [agent, id] = data.accountPick.split(":");
    rememberAccount(agent, id);
    state.menu = null;
    return render();
  }
  if (data.specBrief) {
    const brief = await call("review_brief", { id: data.specBrief });
    if (brief === undefined) return;
    await navigator.clipboard.writeText(brief);
    return toast(t("Review brief copied"));
  }
  if (data.historyCopy) {
    await navigator.clipboard.writeText(data.historyCopy);
    return toast(t("Conversation ID copied"));
  }
  if (data.historyResume) return resumeHistory(data.historyResume);
  if (data.historyDelete) return confirmDelete([data.historyDelete]);
  if (data.knowledgeRemove && state.dialog?.kind === "session") {
    captureDraft();
    state.dialog.knowledge = state.dialog.knowledge.filter((item) => item.key !== data.knowledgeRemove);
    return render();
  }
  // The checkbox itself is handled as a change; the rest of the row toggles it.
  if (data.pickRow && state.picked && !event.target.matches("[data-pick]")) {
    togglePick(data.pickRow, !state.picked.has(data.pickRow));
    return render();
  }
  if (data.sweepGroup && state.dialog?.kind === "history-sweep") {
    const dialog = state.dialog;
    const key = data.sweepGroup === "-" ? "" : data.sweepGroup;
    const group = sweepGroups(dialog).find((item) => item.key === key);
    for (const row of group?.rows ?? []) if (sweepProject(dialog, row)) dialog.checked[row.provider_id] = data.value === "all";
    return render();
  }
  // Select all picks what the search shows; Deselect all clears every row,
  // shown or not, so nothing hidden is imported by surprise.
  if (data.sweepAll && state.dialog?.kind === "history-sweep") {
    if (data.sweepAll === "all") for (const row of sweepVisible(state.dialog)) state.dialog.checked[row.provider_id] = true;
    else state.dialog.checked = {};
    return render();
  }
  if (data.taskScope) {
    state.taskScope = data.taskScope;
    if (data.taskScope === "all") await loadAllTasks();
    return render();
  }
  if (data.taskSort) {
    state.taskSort = data.taskSort;
    try {
      localStorage.setItem("convoy.taskSort", state.taskSort);
    } catch {
      /* not remembered */
    }
    return render();
  }
  if (data.taskRun) return runTask(data.taskRun);
  if (data.taskRetry) return retryTask(data.taskRetry, { fresh: data.fresh === "1" });
  if (data.runningSleep) {
    await terminal.hibernate(data.runningSleep);
    await loadWorkspace();
    return render();
  }
  if (data.queueOpen) {
    state.menu = null;
    await selectProject(data.queueOpen);
    return showTab("tasks");
  }
  if (data.queueRetry) {
    // The task that paused the queue runs again, and the queue carries on.
    const projectId = findTask(data.queueRetry)?.project_id ?? state.projectId;
    await retryTask(data.queueRetry, { background: true });
    state.queues.add(projectId);
    return render();
  }
  if (data.queueDismiss) {
    state.queuePaused.delete(data.queueDismiss);
    return render();
  }
  if (data.taskPr) return done("task_pr_open", { id: data.taskPr });
  if (data.taskPrExtra) {
    const [id, index] = data.taskPrExtra.split(":");
    return done("task_pr_open", { id, extra: Number(index) });
  }
  if (data.repoRemove && state.dialog?.kind === "task") {
    captureDraft();
    state.dialog.extra_projects = (state.dialog.extra_projects ?? []).filter((id) => id !== data.repoRemove);
    return render();
  }
  if (data.taskDocOpen) return done("task_doc_open", { projectId: state.dialog?.project_id ?? state.projectId, path: data.taskDocOpen });
  if (data.taskDocReveal) return done("task_doc_reveal", { projectId: state.dialog?.project_id ?? state.projectId, path: data.taskDocReveal });
  if (data.taskDoc) return openTaskDoc(data.taskDoc);
  if (data.step) {
    // The current step is followed as the task moves on; another stays put.
    showStep(target.matches(".step--current") ? null : data.step);
    return render();
  }
  if (data.taskMore) {
    const box = target.getBoundingClientRect();
    return openContextMenu("task", data.taskMore, box.left - 180, box.bottom + 4);
  }
  if (data.taskView) {
    state.taskView = data.taskView;
    try {
      localStorage.setItem("convoy.taskView", state.taskView);
    } catch {
      /* not remembered */
    }
    return render();
  }
  if (data.taskSpecOpen) {
    await showTab("docs");
    return openDoc(data.taskSpecOpen);
  }
  if (data.task) return openTask(data.task);
  if (data.spec) return openSpec(data.spec);
  if (data.approve) {
    if (await done("spec_approve", { id: data.approve, revision: Number(data.revision) })) {
      await loadPlanning();
    }
    return;
  }
  if (data.export) return exportSpec(data.export);
  if (data.prepare) return prepareTask(data.prepare);
  if (data.useAccount) {
    const [agent, id] = data.useAccount.split(":");
    rememberAccount(agent, id);
    return render();
  }
  if (data.loginAccount) return openLogin(data.loginAccount);
  if (data.acpLogin) return openLogin("", data.acpLogin);
  if (data.acpInstall) {
    if (/^https:\/\//.test(data.acpInstall)) {
      invoke("plugin:opener|open_url", { url: data.acpInstall }).catch(() => toast(t("Could not open the link")));
    }
    return;
  }
  if (data.acpRemove) return removeAcpAgent(data.acpRemove);
  if (data.acpRegistryAdd) return addRegistryAgent(data.acpRegistryAdd);
  if (data.removeProfile) {
    const profile = (state.profiles ?? []).find((item) => item.id === data.removeProfile);
    return openModal({
      kind: "confirm",
      title: t("Remove the account {name}?", { name: profile?.label ?? "" }),
      body: t("Its sign-in is deleted from this computer. Sessions that used it will need another account."),
      confirmLabel: t("Remove"),
      danger: true,
      run: async () => {
        if (await done("profile_remove", { id: data.removeProfile })) await loadProfiles();
      },
    });
  }
  if (data.removeCommand) {
    if (await done("quick_command_remove", { id: data.removeCommand })) await loadSessions();
    return render();
  }
  if (data.import) return importTranscript(data.import, data.title);
  if (data.palette) return runPalette(Number(data.palette));
});

const fieldFor = (key) =>
  ({ agent: "agent", spec: "spec_id", mode: "mode", profile: "profile", hunk: "hunk" })[key] ?? key;

app.addEventListener("input", (event) => {
  const field = event.target;
  if (usage.onInput(field)) return;
  if (handoff.onInput(field)) return;
  // Anything re-renders — an agent reporting, the activity feed — and a
  // dialog is rebuilt from its state, so what is typed goes into that state
  // as it is typed. Reading the fields back at render time instead would undo
  // a handler that had just set them.
  const draftKey = DRAFT_FIELDS[field.id];
  if (draftKey && state.dialog && !isImportDialog() && field.closest(".modal")) state.dialog[draftKey] = field.value;
  if (isImportDialog() && imports.onInput(field)) return;
  if (automations.onInput(field)) return;
  if (skills.onInput(field)) return;
  if (field.id === "start-prompt") {
    state.start.prompt = field.value;
    growStart();
    // The commands, as the empty field says.
    if (field.value === "/" && state.menu !== "quick") {
      anchorTo(field);
      state.menu = "quick";
      render();
    }
    return;
  }
  if (field.id === "session-filter") {
    state.filter = field.value;
    return render();
  }
  if (field.id === "doc-editor") {
    const first = !state.docs.dirty;
    state.docs.text = field.value;
    state.docs.dirty = true;
    if (first) render();
    return;
  }
  if (field.id === "activity-filter") {
    state.activityFilter = field.value;
    return render();
  }
  if (field.id === "vtabs-filter") {
    state.tabFilter = field.value;
    return render();
  }
  if (field.id === "commit-message") {
    state.files.message = field.value;
    return;
  }
  if (field.id === "files-filter") {
    state.files.filter = field.value;
    return render();
  }
  if (state.dialog?.kind === "session" && (field.id === "draft-title" || field.id === "draft-branch")) {
    if (field.id === "draft-branch") state.dialog.branchEdited = true;
    else if (!state.dialog.branchEdited) {
      state.dialog.branch = suggestBranch(field.value || "session", state.dialog.projectId);
      const branch = document.querySelector("#draft-branch");
      if (branch) branch.value = state.dialog.branch;
    }
    return;
  }
  if (field.id === "sweep-filter" && state.dialog?.kind === "history-sweep") {
    state.dialog.query = field.value;
    return render();
  }
  if (field.id === "dashboard-filter") {
    state.dashboardFilter = field.value;
    return render();
  }
  if (field.id === "find-term") {
    state.find.term = field.value;
    findStep({ incremental: true });
    return render();
  }
  if (field.id === "palette-input") {
    state.dialog.query = field.value;
    state.dialog.results = paletteResults(field.value, state.dialog.mode);
    state.dialog.index = 0;
    if (state.dialog.mode === "search") searchConversations(field.value);
    return render();
  }
});

app.addEventListener("change", async (event) => {
  if (state.page === "project" && (onLinkChange(event.target) || onSyncChange(event.target))) return;
  if (automations.onChange(event.target)) return;
  if (skills.onChange(event.target)) return;
  if (usage.onChange(event.target)) return;
  if (cleanup.onInput(event.target)) return;
  if (handoff.onInput(event.target)) return;
  if (event.target.dataset?.linkTask && event.target.value) {
    const id = event.target.dataset.linkTask;
    if (await done("task_link_session", { id, sessionId: event.target.value })) {
      await loadWorkspace();
      await loadPlanning();
      toast(t("Session linked"));
    }
    return render();
  }
  if (event.target.dataset?.relatedAdd && state.dialog?.kind === "task" && event.target.value) {
    captureDraft();
    state.dialog.related = [...(state.dialog.related ?? []), event.target.value];
    return render();
  }
  if (event.target.dataset?.dependsOn !== undefined && state.dialog?.kind === "task") {
    const picked = [...document.querySelectorAll("[data-depends-on]:checked")].map((box) => box.dataset.dependsOn);
    state.dialog.depends_on = picked;
    return;
  }
  if (event.target.id === "sweep-filter") return;
  if (event.target.dataset?.pick && state.picked) {
    togglePick(event.target.dataset.pick, event.target.checked);
    return render();
  }
  if (state.dialog?.kind === "history-sweep") {
    const { sweepCheck, sweepPick } = event.target.dataset ?? {};
    if (sweepCheck) state.dialog.checked[sweepCheck] = event.target.checked;
    // Picking a project for an unassigned conversation selects it.
    if (sweepPick) {
      state.dialog.picks[sweepPick] = event.target.value;
      state.dialog.checked[sweepPick] = !!event.target.value;
    }
    if (sweepCheck || sweepPick) return render();
  }
  if (event.target.id === "files-repo" && state.files) {
    state.files = { ...state.files, id: event.target.value, snapshot: null, selection: null, preview: null, branch: null };
    render();
    return loadFiles();
  }
  // Picking a conversation adds it as a chip; the menu goes back to its prompt.
  if (state.dialog?.kind === "session" && event.target.id === "draft-knowledge") {
    captureDraft();
    const key = event.target.value;
    if (!key) return;
    const draft = state.dialog;
    const entry = key.startsWith("s:")
      ? anySession(key.slice(2))
      : draft.saved?.find((item) => `c:${item.agent}:${item.provider_id}` === key);
    if (entry && !draft.knowledge.some((item) => item.key === key)) {
      draft.knowledge.push({ key, agent: entry.agent, title: entry.title || t("Untitled conversation") });
    }
    return render();
  }
  if (["session", "review"].includes(state.dialog?.kind) && event.target.id === "draft-account") {
    state.dialog.account = event.target.value;
    return render();
  }
  // The effort levels follow the model picked.
  if (["session", "review"].includes(state.dialog?.kind) && event.target.id === "draft-model") {
    captureDraft();
    return render();
  }
  if (state.dialog?.kind === "task" && event.target.dataset?.repoAdd && event.target.value) {
    captureDraft();
    state.dialog.extra_projects = [...(state.dialog.extra_projects ?? []), event.target.value];
    return render();
  }
  if (state.dialog?.kind === "task" && event.target.id === "task-plan-auto") {
    state.dialog.plan_auto_approve = { yes: true, no: false }[event.target.value] ?? null;
    return render();
  }
  if (state.dialog?.kind === "task" && ["task-account", "task-spec", "task-model"].includes(event.target.id)) {
    state.dialog[DRAFT_FIELDS[event.target.id]] = event.target.value;
    return render();
  }
  // A role's instructions: the whole map is saved. The reviewer's replaces
  // the older review template, which is cleared so it no longer shows through.
  const projectRole = event.target.dataset?.projRole;
  if (projectRole) {
    const roles = { ...(state.projectDraft?.role_instructions ?? {}), [projectRole]: event.target.value };
    return saveProjectField({ role_instructions: roles, ...(projectRole === "review" ? { review_template: "" } : {}) });
  }
  const intakeKey = event.target.dataset?.intakeText ?? event.target.dataset?.intakeSelect ?? event.target.dataset?.intakeCheck;
  if (intakeKey) {
    const value = event.target.dataset.intakeCheck ? event.target.checked : event.target.dataset.intakeSelect ? Number(event.target.value) : event.target.value;
    return saveIntake({ [intakeKey]: value });
  }
  const globalRole = event.target.dataset?.prefRole;
  if (globalRole) {
    const roles = { ...(state.settings.role_instructions ?? {}), [globalRole]: event.target.value };
    return savePref({ role_instructions: roles, ...(globalRole === "review" ? { review_template: "" } : {}) });
  }
  const projectKey = event.target.dataset?.projText ?? event.target.dataset?.projSelect;
  if (projectKey) {
    const numeric = ["qa_timeout", "max_fix_rounds", "max_parallel", "task_retries", "budget_task", "budget_day"].includes(projectKey);
    return saveProjectField({ [projectKey]: numeric ? Number(event.target.value) : event.target.value });
  }
  const choiceKey = event.target.dataset?.prefSelect;
  const themeKind = /^terminal_theme_(light|dark)$/.exec(choiceKey ?? "")?.[1];
  if (themeKind) {
    chooseTheme(themeKind, event.target.value);
    applyTheme();
    terminal.applySettings();
    return render();
  }
  if (choiceKey === "mono_font") {
    chooseMonoFont(event.target.value);
    await applyMonoFont();
    terminal.applySettings();
    return render();
  }
  if (event.target.dataset?.monoCustom != null) {
    setCustomMonoFont(event.target.value);
    await applyMonoFont();
    terminal.applySettings();
    return render();
  }
  if (choiceKey === "ui_zoom") {
    await setZoom(event.target.value);
    terminal.refit();
    return render();
  }
  if (choiceKey) {
    const { value } = event.target;
    return savePref({ [choiceKey]: typeof state.settings[choiceKey] === "number" ? Number(value) : value });
  }
  const textKey = event.target.dataset?.prefText;
  if (textKey) return savePref({ [textKey]: event.target.value });
  const key = event.target.dataset?.prefNumber;
  if (key) {
    const parsed = Number(event.target.value);
    if (Number.isFinite(parsed)) return savePref({ [key]: Math.round(parsed) });
    return render();
  }
  if (isImportDialog() && imports.onChange(event.target)) return;
  if (event.target.dataset.toggleState) {
    state[event.target.dataset.toggleState] = event.target.checked;
    await loadSessions();
  }
});

/// A focused tab: the arrows, Home and End move along its strip, Enter or
/// Space opens it and Delete closes it.
addEventListener("keydown", (event) => {
  const tab = event.target.closest?.(".tab-item");
  if (!tab || event.metaKey || event.ctrlKey || event.altKey) return;
  const items = [...tab.closest(".vtabs__list")?.querySelectorAll(".tab-item") ?? []];
  const at = items.indexOf(tab);
  const next = {
    ArrowRight: at + 1,
    ArrowDown: at + 1,
    ArrowLeft: at - 1,
    ArrowUp: at - 1,
    Home: 0,
    End: items.length - 1,
  }[event.key];
  if (next !== undefined) {
    event.preventDefault();
    const target = items[Math.max(0, Math.min(items.length - 1, next))];
    for (const item of items) item.tabIndex = item === target ? 0 : -1;
    target?.focus();
  } else if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    openTab(tab.dataset.tabOpen);
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    tab.querySelector(".tab-item__close")?.click();
  }
});

/// A focused card: the arrows move along its column and to the next one that
/// has cards.
addEventListener("keydown", (event) => {
  const card = event.target.closest?.(".card[data-task-card]");
  const [across, along] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key] ?? [];
  if (!card || across === undefined || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  const columns = [...card.closest(".board").querySelectorAll(".board__cards")].map((column) => [...column.children]).filter((cards) => cards.length);
  const at = columns.findIndex((cards) => cards.includes(card));
  const cards = columns[at + across];
  cards?.[Math.min(columns[at].indexOf(card) + along, cards.length - 1)]?.focus();
});

addEventListener("keydown", async (event) => {
  // The shortcut editor on the settings page takes the next press whole.
  if (state.page === "settings" && state.capturing && !state.dialog) {
    event.preventDefault();
    if (event.key === "Escape") {
      state.capturing = null;
      return render();
    }
    const action = state.capturing;
    // Backspace or Delete leaves the action unbound, as on macOS.
    if (event.key === "Backspace" || event.key === "Delete") {
      state.capturing = null;
      return savePref({ shortcuts: { ...(state.settings.shortcuts ?? {}), [action]: "" } });
    }
    const pressed = capture(event);
    if (!pressed) return;
    const taken = SHORTCUTS.find(([other]) => other !== action && binding(other) === pressed);
    if (taken) {
      toast(t("{key} is already “{action}”. Change that one first, or press another.", { key: label(pressed), action: t(taken[2]) }));
      return;
    }
    state.capturing = null;
    return savePref({ shortcuts: { ...(state.settings.shortcuts ?? {}), [action]: pressed } });
  }
  if (event.target.id === "find-term" && (event.key === "Enter" || event.key === "Escape")) {
    event.preventDefault();
    if (event.key === "Escape") return closeFind();
    return findStep({ previous: event.shiftKey });
  }
  if (event.key === "Escape") {
    // Claimed whatever it does: an Escape the page leaves alone reaches the
    // macOS window, which takes it to mean leave full screen. It closes a
    // menu or dialog first; outside one, a search box still clears, as it
    // would by default.
    event.preventDefault();
    if (state.menu || state.dialog) return closeDialog();
    const field = event.target;
    if (field?.type === "search" && field.value) {
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (state.page === "settings") return closeSettings();
    if (state.page === "project") return closeProjectSettings();
    if (filesPage()) return ACTIONS["files-close"]();
    return;
  }
  if (state.dialog?.kind === "palette") {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const count = state.dialog.results.length || 1;
      state.dialog.index = (state.dialog.index + step + count) % count;
      return render();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      return runPalette(state.dialog.index);
    }
    return;
  }
  if (event.key === "Enter" && event.target.id === "start-prompt" && !event.shiftKey && !event.altKey && !event.isComposing) {
    event.preventDefault();
    return sendStart();
  }
  if (event.key === "Enter" && state.dialog && event.target.tagName === "INPUT") {
    if (isImportDialog() && imports.onEnter(event.target)) { event.preventDefault(); return; }
    const confirmAction = document
      .querySelector(".modal__foot .button--primary, .modal__foot .button--danger-solid")
      ?.getAttribute("data-action");
    if (confirmAction && ACTIONS[confirmAction]) {
      event.preventDefault();
      ACTIONS[confirmAction]();
    }
  }
});

// Bindings are matched while the event is still on its way down, before the
// terminal sees it: xterm consumes keys like Tab and stops them there, so a
// bubbling listener never learned of ⌃Tab or ⌘. pressed inside a session.
// Keys nothing is bound to pass through untouched.
addEventListener(
  "keydown",
  (event) => {
    if (state.capturing) return;
    // The palette keeps its keys, but for the one that prints elsewhere.
    if (state.dialog?.kind === "palette" && !matches(event, binding("projects"))) return;
    // ⌘1–⌘9 (Ctrl elsewhere) open the sidebar's sessions, or the open tabs
    // while they have a column.
    const primary = /mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    // ⌘+ / ⌘− / ⌘0 zoom the terminal that has the keyboard, and the whole
    // window anywhere else, as a browser zooms its page.
    if (primary && !event.altKey && ["Equal", "NumpadAdd", "Minus", "NumpadSubtract", "Digit0", "Numpad0"].includes(event.code)) {
      event.preventDefault();
      event.stopPropagation();
      const step = /Equal|Add/.test(event.code) ? 1 : /Minus|Subtract/.test(event.code) ? -1 : 0;
      const typed = !state.dialog && terminal.at(event.target);
      const size = typed ? terminal.zoom(typed, step) : 0;
      if (size) return toast(t("Terminal text {size} pt", { size }));
      stepZoom(step).then((factor) => {
        toast(t("Interface zoom {percent}", { percent: percent(factor) }));
        terminal.refit();
        if (state.page === "settings") render();
      });
      return;
    }
    const digit = /^Digit([1-9])$/.exec(event.code ?? "");
    const numbered = primary && digit && !event.altKey && !event.shiftKey && listedTabs()[Number(digit[1]) - 1];
    if (numbered) {
      event.preventDefault();
      event.stopPropagation();
      return openListed(numbered);
    }
    const bound = SHORTCUTS.find(([action]) => matches(event, binding(action)));
    if (!bound) return;
    event.preventDefault();
    event.stopPropagation();
    SHORTCUT_ACTIONS[bound[0]]();
  },
  true,
);

addEventListener("resize", terminal.refit);

// Crossing the width where the sidebar opens over the page redraws the bars.
matchMedia("(max-width: 900px)").addEventListener("change", () => {
  state.sidebarOver = false;
  render();
});

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (state.settings.theme !== "system") return;
  applyTheme();
  terminal.applySettings();
});

// ------------------------------------------------------------ operations --

// ---------------------------------------------------------------- projects --

/// Puts a project just before another. Across groups it joins the target's
/// group, which is what a drag onto that group's row reads as.
async function placeProject(id, before) {
  const index = state.projects.findIndex((item) => item.id === before);
  const from = state.projects.findIndex((item) => item.id === id);
  if (index < 0 || from < 0) return;
  const moving = state.projects[from];
  const target = state.projects[index];
  if ((moving.group ?? "") !== (target.group ?? "")) {
    return toast(moving.group || target.group ? t("Projects move within their group.") : "");
  }
  if (await done("project_move", { id, index: from < index ? index - 1 : index })) await loadWorkspace();
}

/// Move up or down among the projects of the same group.
async function moveProject(id, step) {
  const moving = state.projects.find((item) => item.id === id);
  const peers = state.projects.filter((item) => (item.group ?? "") === (moving?.group ?? ""));
  const at = peers.findIndex((item) => item.id === id);
  const next = peers[at + step];
  if (!next) return render();
  const index = state.projects.findIndex((item) => item.id === next.id);
  if (await done("project_move", { id, index })) await loadWorkspace();
}

async function refreshProjects(id) {
  const added = await call("project_refresh", { id });
  if (added === undefined) return;
  await loadWorkspace();
  toast(added ? t("Added {count}", { count: plural(added, "project") }) : t("No new projects in this folder"));
}

// ----------------------------------------------------------------- history --

async function loadHistory() {
  const projectId = state.projectId;
  if (!projectId) return;
  const sessions = state.sessions.length;
  const entries = await call("history_scan", { projectId });
  if (state.projectId !== projectId) return;
  // A failed read is kept as empty, so the next render does not retry it.
  state.history = { projectId, sessions, entries: entries ?? [] };
  render();
}

/// Reads the project's saved conversations when the list shows a project it
/// has not read, or the project's sessions changed — a resume or an import
/// moves a conversation out of the list.
let historyLoading = null;
function ensureHistory() {
  const key = `${state.projectId}:${state.sessions.length}`;
  const read = state.history && `${state.history.projectId}:${state.history.sessions}`;
  if (!state.projectId || key === read || historyLoading === key) return;
  historyLoading = key;
  loadHistory().finally(() => {
    if (historyLoading === key) historyLoading = null;
  });
}

function togglePick(key, on) {
  if (on) state.picked.add(key);
  else state.picked.delete(key);
}

/// Asks first, then deletes sessions and saved conversations: each
/// conversation goes to the Trash and its session leaves Convoy.
function confirmDelete(keys) {
  if (!keys.length) return;
  const items = keys.map((key) => {
    if (key.startsWith("s:")) return { session_id: key.slice(2) };
    const [, agent, provider_id] = key.split(":");
    return { agent, provider_id };
  });
  const [key] = keys;
  const name =
    keys.length !== 1
      ? null
      : key.startsWith("s:")
        ? state.sessions.find((item) => item.id === key.slice(2))?.title
        : state.history?.entries.find((entry) => `c:${entry.agent}:${entry.provider_id}` === key)?.title;
  openModal({
    kind: "confirm",
    title: name
      ? t('Delete "{name}"?', { name })
      : t("Delete {count}?", { count: plural(keys.length, "conversation") }),
    body: t("The saved conversation moves to the Trash and leaves Convoy. You can put it back from the Trash."),
    confirmLabel: t("Delete"),
    danger: true,
    run: () => deleteConversations(items),
  });
}

/// Takes sessions out of Convoy, leaving their conversations on disk; they
/// show again under "Not in Convoy yet".
function confirmRemove(ids) {
  if (!ids.length) return;
  const name = ids.length === 1 ? state.sessions.find((item) => item.id === ids[0])?.title : null;
  openModal({
    kind: "confirm",
    title: name
      ? t('Remove "{name}" from Convoy?', { name })
      : t("Remove {count} from Convoy?", { count: plural(ids.length, "session") }),
    body: t("Only Convoy forgets them. The conversations stay with their agent and show under “Not in Convoy yet”."),
    confirmLabel: t("Remove"),
    run: async () => {
      const report = await call("sessions_remove", { ids });
      if (!report) return render();
      const [removed, running] = report;
      for (const id of ids) if (state.tabs.includes(id) && !isRunning(id)) closeTab(id);
      if (ids.includes(state.sessionId) && !isRunning(state.sessionId)) state.sessionId = null;
      if (state.picked) state.picked = new Set();
      await loadWorkspace();
      await loadSessions();
      await loadHistory();
      const kept = running ? t("{count} running — stop first", { count: plural(running, "session") }) : "";
      toast([t("Removed {count} from Convoy", { count: plural(removed, "session") }), kept].filter(Boolean).join(" · "));
    },
  });
}

async function deleteConversations(items) {
  const report = await call("sessions_delete", { items });
  if (!report) return render();
  const gone = new Set(items.map((item) => item.session_id).filter(Boolean));
  for (const id of gone) {
    if (!anySession(id)) continue;
    if (state.tabs.includes(id)) closeTab(id);
  }
  if (gone.has(state.sessionId)) state.sessionId = null;
  if (state.picked) state.picked = new Set();
  await loadWorkspace();
  await loadSessions();
  await loadHistory();
  const notes = [
    report.running ? t("{count} running — stop first", { count: plural(report.running, "session") }) : "",
    report.failed ? t("{count} could not be moved to the Trash", { count: plural(report.failed, "conversation") }) : "",
  ].filter(Boolean);
  toast([t("Deleted {count}", { count: plural(report.deleted, "conversation") }), ...notes].join(" · "));
}

/// Opens the conversation's session, recording one first when there is none,
/// and resumes it.
async function resumeHistory(providerId) {
  const entry = state.history?.entries.find((item) => item.provider_id === providerId);
  if (!entry) return;
  let id = entry.session_id;
  if (!id) {
    id = await call("transcripts_import", {
      projectId: state.projectId,
      agent: entry.agent,
      providerId: entry.provider_id,
      title: entry.title || t("Imported conversation"),
      profileId: entry.profile_id,
      directory: entry.directory,
    });
    if (!id) return;
    await loadWorkspace();
    await loadHistory();
  }
  await openAnywhere(id);
  if (!isRunning(id)) await startSession(id);
}

/// Every Claude Code and Codex conversation on this computer that is not in
/// Convoy yet, matched to a project for review. Scanning reads the disk off
/// the main thread; the dialog shows a spinner until it is done.
async function openHistorySweep() {
  const dialog = { kind: "history-sweep", rows: null, checked: {}, picks: {}, query: "", busy: false };
  openModal(dialog);
  const rows = await call("history_sweep_scan");
  if (state.dialog !== dialog) return;
  if (rows === undefined) return closeDialog();
  dialog.rows = rows;
  for (const row of rows) if (row.project_id) dialog.checked[row.provider_id] = true;
  render();
}

/// Records the checked conversations as resumable sessions. Nothing starts.
async function runHistorySweep() {
  const dialog = state.dialog;
  if (dialog?.kind !== "history-sweep" || dialog.busy) return;
  const choices = sweepChoices(dialog);
  if (!choices.length) return;
  dialog.busy = true;
  render();
  const report = await call("history_sweep_import", { choices });
  if (!report) {
    dialog.busy = false;
    return render();
  }
  if (state.dialog === dialog) closeDialog();
  await loadWorkspace();
  if (state.tab === "sessions") await loadHistory();
  const failed = report.failed ? t("{count} could not be copied", { count: plural(report.failed, "conversation") }) : "";
  toast([t("Imported {count}", { count: plural(report.imported, "conversation") }), failed].filter(Boolean).join(" · "));
}

/// Settings' "Check for updates": says what it found, a failure included.
async function checkForUpdate() {
  if (state.updateCheck?.busy) return;
  state.updateCheck = { busy: true };
  render();
  const result = await attempt("update_check");
  state.updateCheck = result.ok ? { checked: Date.now() } : { error: result.error };
  if (result.ok && result.value) state.update = result.value;
  render();
}

/// Installing restarts Convoy, which stops every agent, so with any
/// running it asks first. A login terminal is not an agent.
function restartToUpdate() {
  if (!state.update || state.updating) return;
  const running = state.running.filter((id) => !/^(login|shell):/.test(id)).length;
  if (running) return openModal({ kind: "update", running, version: state.update.version });
  installUpdate();
}

async function installUpdate() {
  if (!state.update || state.updating) return;
  if (state.dialog?.kind === "update") closeDialog();
  state.updating = true;
  render();
  // On success the app restarts before this returns.
  if (!(await done("update_install"))) {
    state.updating = false;
    render();
  }
}

/// ⌥⌘U as on macOS: a Claude session in this project that runs /usage, or
/// the one already open.
async function openClaudeUsage() {
  const existing = state.sessions.find((item) => item.agent === "claude" && item.title === "Claude usage" && isRunning(item.id));
  if (existing) {
    openSession(existing.id);
    return toast(t("Claude usage session selected. Run /usage there to refresh."));
  }
  const id = await call("session_create", {
    projectId: state.projectId,
    agent: "claude",
    title: "Claude usage",
    prompt: "/usage",
    model: "",
    profileId: activeAccount("claude") || null,
    notes: null,
    // /usage is the agent's own screen; only the terminal shows it.
    view: "terminal",
  });
  if (!id) return;
  await loadWorkspace();
  openSession(id);
  await startSession(id);
}

async function copyCommit(what) {
  const id = selectedCommit();
  if (!id) return toast(t("Select a commit first."));
  const commit = state.files?.snapshot?.log.find((entry) => entry.id === id);
  await navigator.clipboard.writeText(what === "id" ? id : (commit?.subject ?? ""));
  toast(what === "id" ? t("SHA copied") : t("Subject copied"));
}

/// A folder on the machine the window works on: picked here, or in a window on
/// another host, typed — its disk is not this one's.
async function chooseFolder(title, then) {
  if (isRemote) return remote.askPath(title, then);
  const chosen = await openDialogNative({ directory: true, multiple: false });
  if (chosen) await then(chosen);
}

async function openFolder() {
  return chooseFolder(t("Open a folder on {host}", { host: remoteName }), addFolder);
}

async function addFolder(chosen) {
  // The first project opened goes straight on to its first task.
  const first = !state.projects.length;
  const known = new Set(state.projects.map((item) => item.id));
  const added = await call("project_open", { path: chosen });
  if (added === undefined) return;
  if (added > 1) toast(t("Added {count}", { count: plural(added, "project") }));
  await loadWorkspace();
  // The folder just opened is what to start in, or to show next.
  if (state.page === "start") return openStart(state.projects.find((item) => !item.is_group && !known.has(item.id))?.id);
  if (PAGES.includes(state.page)) state.page = null;
  if (!state.page && !state.sessionId && !filesPage()) keepProjectTab();
  render();
  if (["tasks", "docs"].includes(state.tab)) await loadPlanning();
  render();
  if (first && state.projectId && !state.dialog) ACTIONS["new-task"]();
}

async function reconnectProject() {
  const id = state.projectId;
  return chooseFolder(t("Find the folder on {host}", { host: remoteName }), async (chosen) => {
    if (await done("project_reconnect", { id, path: chosen })) {
      await loadWorkspace();
    }
  });
}

/// The project's settings, on one of its four parts (views-project.js); by
/// default the part last shown.
async function openProjectSettings(tab) {
  if (typeof tab === "string") state.projectSettingsTab = tab;
  if (!(await reloadProjectDraft())) return;
  await loadProjectLink();
  const found = await attempt("project_file_status", { id: state.projectDraft.id });
  state.projectFile = found.ok ? found.value : null;
  const icon = state.projectDraft.icon ?? "";
  state.iconTab = icon.startsWith("sf:") ? "symbol" : /^(gh|img):/.test(icon) ? "image" : "emoji";
  openWindow("project");
  state.menu = null;
  state.dialog = null;
  render();
}

async function reloadProjectDraft() {
  const detail = await call("project_detail", { id: state.projectId });
  if (!detail) return false;
  // The link is read on its own, so a field saved elsewhere keeps it.
  const previous = state.projectDraft?.id === state.projectId ? state.projectDraft : null;
  state.projectDraft = { ...project(), ...detail, connections: previous?.connections, link: previous?.link };
  return true;
}

// ------------------------------------------------------- integration link --

/// The connections, the project's link to one of them, and the workspaces
/// and projects it can narrow to.
async function loadProjectLink() {
  const id = state.projectDraft.id;
  const [connections, link] = await Promise.all([
    call("integrations_list", { projectId: id }),
    call("project_link_get", { projectId: id }),
  ]);
  if (state.projectDraft?.id !== id) return;
  state.projectDraft.connections = connections ?? [];
  state.projectDraft.link = link ?? null;
  state.linkLevels = {};
  await loadLinkLevels();
}

const linkConnection = () =>
  state.projectDraft?.connections?.find((item) => item.id === state.projectDraft.link?.connection_id);

/// Reads whichever level lists the link needs and does not have yet.
async function loadLinkLevels() {
  const link = state.projectDraft?.link;
  const connection = linkConnection();
  if (!link || !connection || connection.auth === "mcp") return render();
  const levels = (state.linkLevels ??= {});
  const read = async (slot, owner, parent) => {
    if (levels[slot]?.for === owner) return;
    levels[slot] = { for: owner, loading: true, items: [] };
    render();
    const answer = await attempt("integration_scopes", { connectionId: connection.id, parent });
    if (levels[slot]?.for !== owner) return;
    levels[slot] = answer.ok ? { for: owner, items: answer.value } : { for: owner, items: [], error: answer.error };
  };
  await read("workspaces", connection.id, null);
  if (link.workspace && connection.levels[1]) await read("projects", `${connection.id}:${link.workspace.id}`, link.workspace);
  render();
  if (link.sync?.enabled) await loadSyncChoices();
}

// ------------------------------------------------------------ status sync --

/// The tracker's statuses for the mapping, read again whenever the link
/// points somewhere else.
async function loadSyncChoices() {
  const link = state.projectDraft?.link;
  if (!link) return;
  const key = [link.connection_id, link.workspace?.id, link.project?.id].join("/");
  if (state.syncChoices?.for === key && !state.syncChoices.error) return;
  state.syncChoices = { for: key, loading: true, statuses: [], suggested: {} };
  render();
  const answer = await attempt("tracker_statuses", { projectId: state.projectDraft.id });
  if (state.syncChoices?.for !== key) return;
  state.syncChoices = answer.ok ? { for: key, ...answer.value } : { for: key, statuses: [], suggested: {}, error: answer.error };
  // A sync switched on before the statuses were read starts from the suggestion.
  const sync = state.projectDraft?.link?.sync;
  if (answer.ok && sync?.enabled && !Object.keys(sync.map ?? {}).length && Object.keys(answer.value.suggested).length) {
    return saveProjectLink({ ...state.projectDraft.link, sync: { ...sync, map: answer.value.suggested } });
  }
  render();
}

function toggleSync(field) {
  const link = state.projectDraft?.link;
  if (!link) return;
  const sync = link.sync ?? { enabled: false, map: {}, link_pr: true };
  const next = { ...sync, [field]: !sync[field] };
  if (field === "enabled" && next.enabled && !Object.keys(next.map ?? {}).length) next.map = state.syncChoices?.suggested ?? {};
  return saveProjectLink({ ...link, sync: next });
}

function onSyncChange(field) {
  if (!field.dataset?.syncStatus) return false;
  const link = state.projectDraft?.link;
  if (!link?.sync) return false;
  const map = { ...link.sync.map };
  const picked = state.syncChoices?.statuses.find((status) => status.name === field.value);
  if (picked) map[field.dataset.syncStatus] = picked;
  else delete map[field.dataset.syncStatus];
  saveProjectLink({ ...link, sync: { ...link.sync, map } });
  return true;
}

async function saveProjectLink(link) {
  const projectId = state.projectDraft?.id;
  if (!projectId || !(await done("project_link_save", { projectId, link }))) return;
  state.projectDraft.link = link;
  await loadLinkLevels();
}

/// The three pickers on the project page: connection, then workspace, then
/// project, each emptying the ones below it.
function onLinkChange(field) {
  const link = state.projectDraft?.link;
  const pick = (slot) => state.linkLevels?.[slot]?.items.find((item) => item.id === field.value) ?? null;
  let next;
  if (field.id === "link-connection") {
    state.linkLevels = {};
    next = field.value ? { connection_id: field.value, workspace: null, project: null } : null;
  } else if (field.id === "link-workspace" && link) {
    next = { ...link, workspace: pick("workspaces"), project: null };
  } else if (field.id === "link-project" && link) {
    next = { ...link, project: pick("projects") };
  } else {
    return false;
  }
  saveProjectLink(next);
  return true;
}

function closeProjectSettings() {
  state.page = state.behind;
  state.projectDraft = null;
  render();
}

/// Saves one change. The page then shows what was stored — a rejected value
/// is reported and put back.
/// Dictation into a field: heard words land in its draft; nothing is sent.
function dictate(fieldId) {
  const field = document.getElementById(fieldId);
  if (!field) return;
  const mark = () => {
    for (const button of document.querySelectorAll('[data-action="dictate"]')) {
      button.setAttribute("aria-pressed", String(listening(document.getElementById(button.dataset.field))));
    }
  };
  toggleDictation(field, {
    lang: language(),
    onChange: mark,
    onError: (reason) =>
      toast(
        reason === "unavailable"
          ? t("Dictation is not available in this window. On a Mac, press Fn twice, or the microphone key, to dictate into any field.")
          : reason === "denied"
            ? t("Convoy may not use the microphone. Allow it in System Settings → Privacy & Security → Microphone.")
            : t("Dictation stopped: {reason}", { reason }),
        "error",
      ),
  });
  field.focus();
}

/// After a stage's agent changed: the project's window or the task's page.
async function reloadStages(scope) {
  if (scope === "task") return reloadTasks();
  await loadWorkspace();
  await reloadProjectDraft();
  render();
}

/// Turns one of the project's stages on or off. Testing with nothing to test
/// with gets the builder's agent for it.
async function switchStage(step) {
  const draft = state.projectDraft;
  const key = { plan: "plan_first_default", review: "review_auto", test: "qa_auto", document: "docs_auto" }[step];
  if (!key) return saveProjectField({ task_mode: taskModeOf(draft) === "none" ? "pr" : "none" });
  if (step === "test" && !draft.qa_auto && !canTest(draft)) await stagePicker.setStage("project", draft.id, "qa", stagePicker.projectStage(draft, "build"));
  return saveProjectField({ [key]: !draft[key] });
}

async function saveProjectField(input) {
  const id = state.projectDraft?.id;
  if (!id) return;
  const saved = await done("project_edit", { id, input });
  await loadWorkspace();
  await reloadProjectDraft();
  render();
  return saved;
}

async function setProjectImage(source) {
  const id = state.projectDraft?.id;
  let value = "";
  if (source === "upload") {
    // The picture would be a file on this machine, and the host reads its own.
    if (isRemote) return toast(t("Not available in a window on another host."));
    const chosen = await openDialogNative({
      multiple: false,
      filters: [{ name: t("Image"), extensions: ["png", "jpg", "jpeg"] }],
    });
    if (!chosen) return;
    value = chosen;
  }
  if (source === "favicon") {
    value = document.querySelector("#proj-favicon")?.value.trim() ?? "";
    if (!value) return toast(t("Enter a domain such as example.com."));
  }
  state.iconBusy = true;
  render();
  const icon = await call("project_icon_set", { id, source, value });
  state.iconBusy = false;
  if (icon) forgetIcon(icon.replace(/^(gh|img):/, ""));
  await loadWorkspace();
  await reloadProjectDraft();
  render();
}

// ---------------------------------------------------------- new session ---

/// A session's name from its first message, else the agent and the time —
/// the macOS app's rule.
function autoTitle(agent, prompt) {
  const first = (prompt ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/^[#*>\-\s]+/, "");
  if (first) return first.length > 60 ? `${first.slice(0, 57).trim()}…` : first;
  const when = new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return `${agentName(agent)} · ${when}`;
}

/// The page a session starts from: the message in the middle, and under it
/// where, by whom and how it is done. What was typed stays until it is sent.
async function openStart(projectId = shownProject()) {
  // Drawn at once with the accounts already known: only the first time are
  // they waited for.
  if (!state.profiles) await loadProfiles();
  if (state.page === "project") closeProjectSettings();
  state.start ??= { kind: "session", title: "", model: "", prompt: "", notes: "", setup: "run", images: [], permission_mode: "", view: composer.preferredView() };
  const draft = state.start;
  Object.assign(state, { page: "start", sessionId: null, files: null, menu: null });
  const ready = sessionProject(draft, projectId);
  document.getElementById("start-prompt")?.focus();
  await ready;
  // The branch's name comes from the message, unless it is given one.
  if (!draft.branchEdited) draft.branch = "";
}

const growStart = () => {
  const field = document.getElementById("start-prompt");
  if (!field) return;
  field.style.height = "auto";
  field.style.height = `${Math.min(field.scrollHeight, 200)}px`;
};

async function sendStart() {
  const draft = state.start;
  if (!draft || draft.busy) return;
  if (!draft.projectId) {
    toast(t("Choose a project first."));
    anchorTo(document.querySelector('[data-compose="project~new"]'));
    state.menu = { kind: "compose", at: "project~new" };
    return render();
  }
  if (draft.view === "chat" && !draft.task && !draft.prompt.trim() && !draft.images.length) return document.getElementById("start-prompt")?.focus();
  // A key in the message goes to the provider: said once, sent when sent again.
  const keys = findKeys(draft.prompt);
  if (keys.length && draft.keyWarned !== draft.prompt) {
    draft.keyWarned = draft.prompt;
    return toast(t("This message holds what looks like a {kind}. The agent's provider would get it, and it would stay in the conversation. Send again to send it anyway, or take it out.", { kind: t(keys[0].kind) }), "error");
  }
  return draft.task ? startTask(draft) : createSession(draft);
}

/// The first message of a terminal, which takes a picture as the path to its
/// file: each is kept in Convoy's folder and named after the text. Null when
/// one could not be saved, which is said.
async function withPictures(draft) {
  const paths = [];
  for (const image of draft.images ?? []) {
    const saved = await attempt("attachment_save", { id: "new", name: image.name || "image.png", data: image.data });
    if (!saved.ok) {
      toast(saved.error, "error");
      return null;
    }
    paths.push(saved.value);
  }
  return paths.length ? `${draft.prompt.trim()} ${typed(paths)}`.trim() : draft.prompt;
}

/// The start page's task: its agent begins on the task's own brief, with what
/// was typed after it. Where it works is the task's to say.
async function startTask(draft) {
  const { task } = draft;
  const chat = draft.view === "chat" || !hasTerminal(draft.agent);
  const role = nextStep(task);
  const acp = isAcp(draft.agent);
  const who = { agent: pickedAgent(draft.agent, draft.account), profile_id: acp ? "" : draft.account, model: acp ? "" : draft.model, effort: acp ? "" : draft.effort };
  const own = task.stages?.[role] ?? {};
  draft.busy = true;
  render();
  const prompt = chat ? draft.prompt : await withPictures(draft);
  if (prompt === null) {
    draft.busy = false;
    return render();
  }
  const changed = Object.keys(who).some((key) => (who[key] || "") !== (own[key] || ""));
  if (changed && !(await stagePicker.setStage("task", task.id, role, { ...who, profile_id: who.profile_id || null, model: who.model || null, effort: who.effort || null }))) {
    draft.busy = false;
    return render();
  }
  if (chat && !chatOffered() && !acp) await savePref({ chat_view: true });
  // Pictures are the chat's to send, once the agent is there.
  const images = chat ? draft.images : [];
  const id = await call("task_prepare", { id: task.id, profileId: null, by: "you", note: images.length ? null : prompt.trim() || null });
  draft.busy = false;
  if (!id) return render();
  if (draft.permission_mode && !acp) await call("session_set_permission_mode", { id, mode: draft.permission_mode });
  await call("session_view", { id, view: chat ? "chat" : "terminal" });
  state.start = null;
  await loadWorkspace();
  await loadSessions();
  await knowSession(id);
  await openAnywhere(id);
  const started = await startSession(id);
  await reloadTasks();
  if (!started || !images.length) return;
  for (const image of images) addImage(id, image);
  return sendText(id, draft.prompt);
}

/// What the composer's menus ask of the window.
const composing = {
  render,
  loadTasks: loadAllTasks,
  setProject: async (id) => {
    await sessionProject(state.start, id);
    if (!state.start.branchEdited) state.start.branch = "";
  },
  // The rest of the draft, in the window that has all of it.
  more: () => {
    const draft = state.start;
    if (!draft.branch) draft.branch = suggestBranch(draft.title || draft.prompt.split("\n")[0] || "session", draft.projectId ?? undefined);
    openModal(draft);
  },
  // The window's own picker; the page's, for a session on another computer.
  pickFiles: async (id) => {
    if (isRemote) return id === "new" ? toast(t("Pictures can be added once the session is open.")) : pickImages(id);
    const chosen = await openDialogNative({ multiple: true });
    if (chosen?.length) await composer.attachPaths(id, chosen, typed);
    render();
  },
};

/// Points the sheet at a project: its default agent, its refs, and whether
/// it is a repository at all.
async function sessionProject(draft, projectId) {
  const target = state.projects.find((item) => item.id === projectId);
  draft.projectId = projectId || null;
  if (draft.task?.project_id !== projectId) draft.task = null;
  const picked = fromKey(target?.default_agent || state.settings.default_agent, activeAccount);
  draft.agent = picked.agent;
  draft.account = picked.account;
  if (!isProviderAccount(picked.account)) Object.assign(draft, lastChoice(draft.agent));
  draft.worktree = !!state.settings.worktree_by_default;
  draft.branchEdited = false;
  draft.branch = suggestBranch(draft.title || "session", projectId);
  draft.refs = [];
  draft.repo = false;
  draft.base = "";
  draft.saved = [];
  draft.knowledge ??= [];
  fitSkills(draft, draft.agent, projectId);
  if (!hasTerminal(draft.agent)) draft.view = "chat";
  render();
  if (!projectId) return;
  const [refs, detail, history, git] = await Promise.all([
    call("git_refs", { projectId }),
    call("project_detail", { id: projectId }),
    call("history_scan", { projectId }),
    attempt("git_status", { id: projectId }),
  ]);
  if (state.start !== draft || draft.projectId !== projectId) return;
  // Saved conversations no session holds, for the knowledge picker.
  draft.saved = (history ?? []).filter((entry) => !entry.session_id);
  draft.refs = refs ?? [];
  draft.repo = draft.refs.length > 0;
  draft.current = git?.value?.branch ?? "";
  draft.defaultBase = detail?.base_ref || draft.refs.find((ref) => !ref.startsWith("origin/") && !ref.startsWith("tag:")) || "";
  draft.setupPreview = [state.settings.worktree_setup, detail?.setup_command]
    .filter((part) => part && part.trim())
    .join("\n");
  render();
}

async function createSession(draft) {
  const title = draft.title.trim() || autoTitle(draft.agent, draft.prompt);
  const target = draft.projectId;
  const chat = draft.view === "chat" || !hasTerminal(draft.agent);
  // Without a worktree the agent works on the branch the folder is on.
  const local = draft.repo && !draft.worktree && draft.base && draft.base !== draft.current;
  draft.busy = true;
  render();
  const prompt = chat ? draft.prompt : await withPictures(draft);
  if (prompt === null) {
    draft.busy = false;
    return render();
  }
  if (local && (await call("files_mutate", { id: target, mutation: { action: "switch", branch: draft.base } })) === undefined) {
    draft.busy = false;
    return render();
  }
  // The chat is offered from the first session that asks for it.
  if (chat && !chatOffered() && !isAcp(draft.agent)) await savePref({ chat_view: true });
  // Pictures go with the first message, which then is the chat's to send.
  const images = chat ? draft.images ?? [] : [];
  // An ACP agent has no accounts or models here, and opens as a chat when
  // it has no terminal of its own.
  const acp = isAcp(draft.agent);
  const id = await call("session_create", {
    projectId: target,
    agent: draft.agent,
    title,
    prompt: images.length ? "" : prompt,
    model: acp ? "" : draft.model,
    effort: !acp && effortLevels(draft.agent, draft.account ?? "", draft.model ?? "").includes(draft.effort) ? draft.effort : null,
    profileId: acp ? null : draft.account || null,
    notes: draft.notes,
    view: chat ? "chat" : "terminal",
    permissionMode: acp ? null : draft.permission_mode || null,
    knowledge: (draft.knowledge ?? []).map((item) => {
      if (item.key.startsWith("s:")) return { session_id: item.key.slice(2) };
      const [, agent, provider_id] = item.key.split(":");
      return { agent, provider_id, title: item.title };
    }),
    manager: !!draft.supervisor,
    supervisor: !!draft.supervisor,
    skills: draft.skills ?? null,
  });
  draft.busy = false;
  if (!id) return render();
  if (!isProviderAccount(draft.account)) {
    rememberAccount(draft.agent, draft.account);
    rememberChoice(draft.agent, draft.model, draft.effort);
  }
  const wantsWorktree = draft.repo && draft.worktree;
  const branch = (draft.branch ?? "").trim() || suggestBranch(title, target);
  const base = (draft.base ?? "").trim();
  const setup = draft.setup;
  state.start = null;
  await quietly(async () => {
    await loadWorkspace();
    if (target !== state.projectId) await selectProject(target);
  });
  openSession(id);

  if (wantsWorktree) {
    const made = await attempt("worktree_create", { id, branch, base: base || null });
    if (!made.ok) {
      toast(t("Started in the project folder: {error}", { error: made.error }));
    } else {
      await loadSessions();
      const plan = made.value;
      if (setup !== "skip" && (plan.shared_paths.length || plan.setup_command)) {
        toast(t("Running worktree setup…"));
        if (!(await done("worktree_setup", { id }))) return;
      }
    }
  }
  if (images.length) {
    for (const image of images) addImage(id, image);
    return sendText(id, draft.prompt);
  }
  // Creating is starting, as on macOS; the first message goes with it. The
  // window may show something else by now: a worktree takes its time.
  await startSession(id, { background: state.sessionId !== id });
}

/// The rename sheet, with the name selected so typing replaces it.
function openRename(id) {
  const target = anySession(id);
  if (!target) return;
  openModal({ kind: "rename", id, title: target.title });
  document.querySelector("#rename-title")?.select();
}

async function renameSessionNow() {
  captureDraft();
  const dialog = state.dialog;
  if (dialog?.kind !== "rename") return;
  const title = dialog.title.trim();
  if (!title) return toast(t("Give the session a name."));
  if (!(await done("session_edit", { id: dialog.id, input: { title } }))) return;
  closeDialog();
  await loadWorkspace();
  await loadSessions();
  render();
}

async function openEditSession() {
  const current = session();
  const detail = await call("session_detail", { id: current.id });
  if (!detail) return render();
  openModal({ kind: "edit-session", ...detail });
}

async function saveSession() {
  captureDraft();
  const dialog = state.dialog;
  const input = { title: dialog.title, notes: dialog.notes };
  if (!dialog.running) input.provider_id = dialog.provider_id;
  if (!(await done("session_edit", { id: dialog.id, input }))) return;
  closeDialog();
  await loadSessions();
}

async function openReview() {
  const current = session();
  state.menu = null;
  const brief = await call("review_brief", { id: current.id });
  if (brief === undefined) return;
  // The project's reviewer, or else the other agent: a second opinion from a
  // different model. Claude and Codex review each other, and Claude reviews
  // any other agent.
  const key = state.projects.find((item) => item.id === current.project_id)?.review_agent || (current.agent === "claude" ? "codex" : "claude");
  const { agent, account } = fromKey(key, activeAccount);
  openModal({ kind: "review", id: current.id, brief, agent, ...(isProviderAccount(account) ? {} : lastChoice(agent)), account });
}

async function createReview() {
  captureDraft();
  const dialog = state.dialog;
  const id = await call("review_create", {
    id: dialog.id,
    prompt: dialog.brief,
    agent: dialog.agent,
    model: isAcp(dialog.agent) || dialog.model === "__loading" ? "" : dialog.model ?? "",
    effort: !isAcp(dialog.agent) && effortLevels(dialog.agent, dialog.account ?? "", dialog.model ?? "").includes(dialog.effort) ? dialog.effort : null,
    profileId: isAcp(dialog.agent) ? null : dialog.account || null,
  });
  if (!id) return;
  rememberChoice(dialog.agent, dialog.model, dialog.effort);
  closeDialog();
  await loadSessions();
  openSession(id);
}

async function insertFeedback() {
  captureDraft();
  const text = value("draft-feedback") || state.dialog.feedback || "";
  const builder = await call("review_builder", { id: state.sessionId });
  if (!builder) return;
  if (viewOf(anySession(builder)) === "chat") {
    closeDialog();
    insertDraft(builder, text, { replace: true });
    return toast(t("Feedback is in the builder's message box; send it from there"));
  }
  if (await terminal.paste(builder, text, false)) {
    closeDialog();
    toast(t("Feedback inserted; press Enter in the builder to send it"));
  }
}

async function openSavedOutput() {
  const current = session();
  state.menu = null;
  const text = await call("session_output", { id: current.id });
  if (text === undefined) return;
  openModal({ kind: "output", title: current.title, text: text || t("Nothing saved yet.") });
}

async function openUsage() {
  const current = session();
  const dialog = { kind: "usage", loading: true };
  openModal(dialog);
  const usage = await call("usage_read", { id: current.id });
  if (state.dialog !== dialog) return;
  state.dialog = { kind: "usage", loading: false, ...(usage ?? { windows: [], note: "" }) };
  render();
}

/// A branch name from a title, under the project's branch prefix, else the
/// one set in Settings.
const suggestBranch = (title, projectId = state.projectId) =>
  `${state.projects.find((item) => item.id === projectId)?.branch_prefix || state.settings.branch_prefix || "convoy"}/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "work"}`;

async function confirmWorktree() {
  captureDraft();
  const dialog = state.dialog;
  const branch = dialog.branch;
  const id = state.sessionId;
  const plan = await call("worktree_create", { id, branch });
  if (!plan) return;
  await loadSessions();
  if (plan.shared_paths.length || plan.setup_command) {
    openModal({
      kind: "worktree-setup",
      id,
      shared: plan.shared_paths,
      command: plan.setup_command ?? "",
      directory: plan.directory,
    });
  } else {
    if (state.dialog === dialog) closeDialog();
    toast(t("Worktree created on {branch}", { branch: plan.branch }));
  }
}

async function openRemoveWorktree() {
  state.menu = null;
  const plan = await call("worktree_plan_remove", { id: state.sessionId });
  if (!plan) return;
  openModal({ kind: "remove-worktree", id: state.sessionId, ...plan });
}

/// Every change in Settings is saved as it is made.
async function openSettings(section) {
  openWindow("settings");
  if (section) state.settingsSection = settingsSectionOf(section);
  state.capturing = null;
  state.menu = null;
  state.dialog = null;
  state.profileAgent ??= state.settings.default_agent;
  render();
  await Promise.all([
    loadProfiles(),
    call("integrations_list").then((list) => {
      if (list) state.integrations = list;
    }),
    call("worktrees_path").then((path) => {
      if (path) state.worktrees = path;
    }),
  ]);
  render();
  if (state.settingsSection === "Get started") runDiagnostics();
  if (state.settingsSection === "Usage & limits") usage.loadPrices();
  checkMacImport().then(render);
}

/// The macOS app's workspace, when this Mac has one. The welcome screen and
/// Settings → Get started offer it; nothing opens it unasked.
async function checkMacImport() {
  state.macImport = (await call("macos_import_preview", { settings: false })) ?? null;
  return state.macImport;
}

async function offerMacImport(offer) {
  const settings = offer;
  const report = await call("macos_import_preview", { settings });
  if (!report) return toast(t("There is no macOS app workspace on this Mac."));
  openModal({ kind: "macos-import", report, settings, offer });
}

async function runMacImport() {
  const dialog = state.dialog;
  if (!dialog || dialog.busy) return;
  dialog.busy = true;
  render();
  const report = await call("macos_import_run", { settings: !!dialog.settings });
  if (!report) {
    dialog.busy = false;
    return render();
  }
  closeDialog();
  if (dialog.settings) {
    await loadSettings();
    applyTheme();
  }
  await loadWorkspace();
  await loadPlanning();
  loadActivity();
  checkMacImport();
  toast(t("Imported {projects} and {sessions}", { projects: plural(report.projects, "project"), sessions: plural(report.sessions, "session") }));
  if (report.warnings.length) openModal({ kind: "macos-import-done", warnings: report.warnings });
}

async function runDiagnostics() {
  state.diagnostics = null;
  state.setupChecks = null;
  render();
  await loadSetup();
  render();
}

/// The tools, then everything else the macOS Setup check looks at, for the
/// accounts new sessions start with.
async function loadSetup() {
  const [tools, checks] = await Promise.all([
    call("diagnostics_run"),
    call("setup_checks", { claudeProfile: activeAccount("claude") || null, codexProfile: activeAccount("codex") || null }),
  ]);
  state.diagnostics = tools ?? [];
  state.setupChecks = checks ?? [];
}

function closeSettings() {
  state.page = state.behind;
  state.capturing = null;
  render();
}

/// Saves one change. The core validates the whole set, so a rejected value
/// is reported and the page shows what is actually stored.
async function savePref(patch) {
  const input = { ...state.settings, shortcuts: { ...(state.settings.shortcuts ?? {}) }, ...patch };
  const saved = await done("settings_save", { input });
  await loadSettings();
  if (saved) {
    // The backend says how each session is shown.
    if ("chat_view" in patch) await loadWorkspace();
    terminal.applySettings();
    await applyKeepAwake();
    if (["git_status", "git_poll_seconds", "compact_sidebar"].some((key) => key in patch)) scheduleGitPolling();
  }
  render();
}

/// The user's own ACP agents, as Settings stores them: every agent not
/// shipped with Convoy, and shipped ones they changed.
const ownAcpAgents = () =>
  acpAgents()
    .filter((agent) => !agent.builtin)
    .map(({ key, installed, terminal, builtin, ...definition }) => definition);

async function saveAcpAgents(agents) {
  if (!(await done("acp_agents_save", { agents }))) return false;
  await Promise.all([loadAcpAgents(true), loadSettings()]);
  render();
  return true;
}

async function addAcpAgent() {
  const name = value("acp-name").trim();
  const [command, ...args] = splitCommand(value("acp-command"));
  if (!name || !command) return toast(t("Give the agent a name and the command that starts it."));
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!id) return toast(t("Give the agent a name with letters or digits."));
  if (acpAgents().some((agent) => agent.id === id && !agent.builtin)) return toast(t("An agent with that name exists."));
  const [tuiCommand, ...tuiArgs] = splitCommand(value("acp-tui"));
  const env = {};
  for (const line of value("acp-env").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  const loginCommand = value("acp-login").trim();
  const agent = { id, name, command, args, env, tuiArgs, ...(tuiCommand ? { tuiCommand } : {}), ...(loginCommand ? { loginCommand } : {}) };
  if (await saveAcpAgents([...ownAcpAgents().filter((item) => item.id !== id), agent])) {
    toast(t("Added {name}", { name }));
  }
}

/// Adds an agent from the registry; a download is installed first, which
/// can take a while, so its row says so meanwhile.
async function addRegistryAgent(id) {
  state.acpInstalling ??= new Set();
  if (state.acpInstalling.has(id)) return;
  state.acpInstalling.add(id);
  render();
  const added = await done("acp_registry_add", { id });
  state.acpInstalling.delete(id);
  await Promise.all([loadAcpAgents(true), loadAcpRegistry({ reload: true }), loadSettings()]);
  render();
  const name = state.acpRegistry?.find((agent) => agent.id === id)?.name ?? id;
  if (added) toast(t("Added {name}", { name }));
}

function removeAcpAgent(id) {
  const agent = ownAcpAgents().find((item) => item.id === id);
  openModal({
    kind: "confirm",
    title: t("Remove {name}?", { name: agent?.name ?? id }),
    body: t("Its sessions stay, but cannot start again until it is added back."),
    confirmLabel: t("Remove"),
    danger: true,
    run: () => saveAcpAgents(ownAcpAgents().filter((item) => item.id !== id)),
  });
}

async function addPageProfile() {
  const label = value("pref-profile-label").trim();
  if (!label) return toast(t("Give the account a label."));
  const before = new Set((state.profiles ?? []).map((item) => item.id));
  if (!(await done("profile_add", { label, agent: state.profileAgent }))) return;
  await loadProfiles();
  render();
  // As on macOS: a new account opens its login straight away.
  const added = state.profiles.find((item) => !before.has(item.id));
  if (added) await openLogin(added.id);
}

/// The provider's own login for an account, in a terminal of its own. It is
/// not a session: closing the dialog ends it, and nothing is saved. With no
/// account it signs in `agent`'s system login, from the first-run checklist.
async function openLogin(profileId, agent) {
  const profile = profileId ? (state.profiles ?? []).find((item) => item.id === profileId) : null;
  if (profileId ? !profile : !agent) return;
  const id = profile ? `login:${profileId}` : `login:system-${agent}`;
  openModal({ kind: "login", id, label: profile?.label ?? agentName(agent), agent: profile?.agent ?? agent, system: !profile, finished: false });
  terminal.mount(id, "#login-host");
  const { terminal: xterm } = terminal.terminalFor(id);
  const started = await call("account_login", { profileId: profile ? profileId : "", agent: profile ? null : agent, cols: xterm.cols || 100, rows: xterm.rows || 28 });
  if (started === undefined && state.dialog?.id === id) closeDialog();
  xterm.focus();
}

/// Right-click and "…" menus in the sidebar.
/// Opens a menu under the control that was pressed, or closes it.
function openMenu(kind) {
  state.menu = state.menu?.kind === kind ? null : { kind };
  render();
}

/// The sidebar over a narrow window comes in from its edge and leaves by it.
function slideOver() {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const away = still ? { opacity: 0 } : { transform: `translateX(${sidebarRight() ? "" : "-"}100%)` };
  const slide = (frames, duration) => {
    const options = { duration, easing: "cubic-bezier(0.32, 0.72, 0, 1)", fill: "both" };
    app.querySelector(".sidebar-scrim")?.animate([{ opacity: 0 }, { opacity: 1 }], { ...options, direction: frames[0] === away ? "normal" : "reverse" });
    return app.querySelector(".sidebar--over")?.animate(frames, options);
  };
  state.sidebarOver = !state.sidebarOver;
  if (state.sidebarOver) {
    render();
    slide([away, {}], 240);
    return;
  }
  const leaving = slide([{}, away], 180);
  if (!leaving) return render();
  sliding = setTimeout(render, 180);
}

/// Whether the sidebar lists every project's sessions or the current one's.
function setAllProjects(on) {
  if (state.operator) return;
  state.allProjects = on;
  try {
    localStorage.setItem("convoy.allProjects", on ? "1" : "0");
  } catch {
    /* not remembered */
  }
}

function openContextMenu(kind, id, x, y) {
  state.dialog = null;
  state.menu = { kind, id, x, y };
  render();
}

async function runMenu(act) {
  const menu = state.menu;
  if (act === "more") {
    state.menu = { ...menu, more: true };
    return render();
  }
  state.menu = null;
  if (!menu?.kind) return render();
  if (menu.kind === "project" && act === "tabs-fold") {
    toggleTabGroup(menu.id);
    return render();
  }
  if (menu.kind === "project" && act === "tabs-close") return closeProjectTabs(menu.id);
  if (menu.kind === "project") {
    const target = state.projects.find((item) => item.id === menu.id);
    if (!target) return render();
    if (state.projectId !== target.id) await selectProject(target.id);
    switch (act) {
      case "new-session":
        return openStart(target.id);
      case "import-history":
        return openTranscripts();
      case "reveal":
        render();
        return call("path_reveal", { path: target.path });
      case "copy-path":
        await navigator.clipboard.writeText(target.path);
        render();
        return toast(t("Path copied"));
      case "reconnect":
        render();
        return reconnectProject();
      case "refresh":
        return refreshProjects(target.id);
      case "move-up":
        return moveProject(target.id, -1);
      case "move-down":
        return moveProject(target.id, 1);
      case "project-settings":
        return openProjectSettings();
      case "remove":
        return ACTIONS["remove-project"]();
    }
    return render();
  }
  if (menu.kind === "task") return runTaskMenu(act, menu.id);
  // A pinned session may belong to another project.
  const owner = anySession(menu.id)?.project_id;
  if (owner && owner !== state.projectId) await selectProject(owner);
  const target = state.sessions.find((item) => item.id === menu.id);
  if (!target) return render();
  // What only the session on screen can do: it is opened first.
  const here = { view: "session-view", fork: "fork-session", recover: "recover-session", handoff: "handoff", app: "preview", feedback: "send-feedback", output: "saved-output", "create-worktree": "create-worktree", git: "git-status", usage: "usage", spend: "usage-page", quick: "quick-menu" }[act];
  if (here) {
    if (state.sessionId !== target.id) openSession(target.id);
    return ACTIONS[here]();
  }
  switch (act) {
    case "maximize":
      openSession(target.id);
      return setLayout(1);
    case "open":
      return openSession(target.id);
    case "open-task": {
      const owned = taskOfSession(target.id);
      return owned ? openTask(owned.taskId) : render();
    }
    case "pin":
      if (await done("session_pin", { id: target.id, pinned: !target.pinned })) await loadSessions();
      return render();
    case "start":
      return startSession(target.id);
    case "sleep":
      await done("session_hibernate", { id: target.id });
      return render();
    case "stop":
      return openModal({
        kind: "confirm",
        title: t("Stop this agent?"),
        body: t("This interrupts current work. The saved conversation stays with the agent."),
        confirmLabel: t("Stop"),
        danger: true,
        run: () => terminal.stop(target.id),
      });
    case "rename":
      return openRename(target.id);
    case "edit":
      state.sessionId = target.id;
      return openEditSession();
    case "review":
      state.sessionId = target.id;
      return openReview();
    case "archive":
      if (await done("session_archive", { id: target.id, archived: !target.archived })) {
        if (!target.archived && state.sessionId === target.id) state.sessionId = null;
        await loadSessions();
      }
      return render();
    case "delete":
      return confirmDelete([`s:${target.id}`]);
    case "remove":
      return confirmRemove([target.id]);
    case "reveal-worktree":
      render();
      return call("path_reveal", { path: target.working_directory });
    case "copy-worktree":
      await navigator.clipboard.writeText(target.working_directory);
      render();
      return toast(t("Path copied"));
    case "remove-worktree":
      state.sessionId = target.id;
      return openRemoveWorktree();
  }
  return render();
}

async function loadProfiles() {
  state.profiles = (await call("profiles_read")) ?? [];
}

async function openAccounts() {
  await openSettings("Accounts");
}

async function addProfile() {
  captureDraft();
  const dialog = state.dialog;
  if (!(await done("profile_add", { label: dialog.label, agent: dialog.agent }))) return;
  await loadProfiles();
  state.dialog.label = "";
  render();
}

async function openTranscripts() {
  await loadProfiles();
  openModal({
    kind: "transcripts",
    // History import reads Claude's and Codex's own files.
    agent: ["claude", "codex"].includes(state.settings.default_agent) ? state.settings.default_agent : "claude",
    profile: "",
    found: null,
    scanning: false,
  });
}

async function scanTranscripts() {
  const dialog = state.dialog;
  dialog.scanning = true;
  render();
  const found = await call("transcripts_scan", {
    projectId: state.projectId,
    agent: dialog.agent,
    profileId: dialog.profile || null,
  });
  dialog.scanning = false;
  dialog.found = found ?? [];
  render();
}

async function importTranscript(providerId, title) {
  const dialog = state.dialog;
  const id = await call("transcripts_import", {
    projectId: state.projectId,
    agent: dialog.agent,
    providerId,
    title: title ?? "",
    profileId: dialog.profile || null,
  });
  if (!id) return;
  await loadSessions();
  toast(t("Imported"));
}

async function addQuickCommand() {
  captureDraft();
  const dialog = state.dialog;
  const saved = await done("quick_command_save", {
    id: dialog.editing ?? "",
    title: dialog.title,
    text: dialog.text,
    submit: dialog.submit,
    projectId: dialog.scoped ? state.projectId : null,
  });
  if (!saved) return;
  await loadSessions();
  Object.assign(state.dialog, { title: "", text: "", submit: false, scoped: true, editing: null });
  render();
}

/// Reads the feed; re-renders only when something new arrived, since this
/// runs every few seconds for the bell's badge.
async function loadActivity() {
  const events = (await attempt("activity_read")).value ?? state.activity ?? [];
  const changed = events.length !== (state.activity?.length ?? -1) || events[0]?.id !== state.activity?.[0]?.id;
  state.activity = events;
  noteSleep(events);
  if (changed) renderAside();
}

// The last event seen in the feed, kept per machine like the macOS badge.
try {
  state.activitySeen = localStorage.getItem("convoy.activitySeen") ?? null;
} catch {
  state.activitySeen = null;
}

function markActivitySeen() {
  state.activitySeen = state.activity?.[0]?.at ?? state.activitySeen;
  try {
    if (state.activitySeen) localStorage.setItem("convoy.activitySeen", state.activitySeen);
  } catch {
    /* private storage unavailable: the badge simply resets next launch */
  }
}

/// The approvals inbox. The keyboard goes into it, so Tab reaches its rows.
function openApprovals() {
  state.dialog = null;
  state.menu = { kind: "approvals" };
  render();
  document.querySelector(".inbox")?.focus();
}

async function openActivity() {
  state.dialog = null;
  state.menu = { kind: "activity" };
  render();
  await loadActivity();
  markActivitySeen();
  render();
}

// ------------------------------------------------------------------ docs ---

async function loadDocs() {
  const id = state.projectId;
  if (!id) return;
  const list = (await call("docs_list", { projectId: id })) ?? [];
  const files = list.map((file) => file.path);
  const taskDocs = (await call("task_docs_list", { projectId: id })) ?? [];
  const previous = state.docs?.projectId === id ? state.docs : null;
  state.docs = {
    projectId: id,
    files,
    times: new Map(list.map((file) => [file.path, file.at])),
    taskDocs,
    selected: previous?.selected && files.includes(previous.selected) ? previous.selected : null,
    text: "",
    editing: false,
    dirty: false,
  };
  if (state.docs.selected) await openDoc(state.docs.selected);
  else render();
}

/// A task document: Markdown rendered as the other docs are, a PDF in the
/// web view's own viewer.
let pdfUrl = null;
async function openTaskDoc(path) {
  if (pdfUrl) URL.revokeObjectURL(pdfUrl);
  pdfUrl = null;
  state.docs = { ...state.docs, selected: null, taskDoc: path, text: "", pdf: null, editing: false, dirty: false, loading: true };
  render();
  const content = await call("task_doc_read", { projectId: state.docs.projectId, path });
  if (content?.kind === "pdf") {
    const bytes = Uint8Array.from(atob(content.base64), (char) => char.charCodeAt(0));
    pdfUrl = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  }
  state.docs = { ...state.docs, text: content?.kind === "markdown" ? content.text : "", pdf: pdfUrl, loading: false };
  render();
}

async function openDoc(path) {
  // As on macOS, opening another file leaves unsaved edits behind.
  state.docs = { ...state.docs, selected: path, taskDoc: null, pdf: null, text: "", editing: false, dirty: false, loading: true };
  render();
  const text = await call("doc_read", { projectId: state.docs.projectId, path });
  state.docs = { ...state.docs, text: text ?? "", loading: false };
  render();
}

async function saveDoc() {
  const docs = state.docs;
  if (!(await done("doc_write", { projectId: docs.projectId, path: docs.selected, text: docs.text }))) return;
  state.docs = { ...docs, editing: false, dirty: false };
  render();
  toast(t("Saved"));
}

/// Starts Claude with one of the Docs prompts, as the macOS app does.
async function startDocSession(title, prompt) {
  const id = await call("session_create", {
    projectId: state.projectId,
    agent: "claude",
    title,
    prompt,
    model: "",
  });
  if (!id) return;
  await loadSessions();
  await startSession(id);
}

const docTitle = () => {
  const heading = (state.docs?.text ?? "").split("\n").find((line) => line.startsWith("# "));
  return heading ? heading.slice(2).trim() : state.docs?.selected ?? "";
};

Object.assign(ACTIONS, {
  activity: () => (state.menu?.kind === "activity" ? closeDialog() : openActivity()),
  approvals: () => (state.menu?.kind === "approvals" ? closeDialog() : openApprovals()),
  "activity-clear": async () => {
    if (await done("activity_clear")) {
      state.activity = [];
      markActivitySeen();
      render();
    }
  },
  "doc-reload": () => {
    state.menu = null;
    return loadDocs();
  },
  "doc-back": () => {
    state.docs = { ...state.docs, selected: null, taskDoc: null, editing: false, dirty: false };
    render();
  },
  "doc-menu": () => openMenu("doc"),
  "doc-edit": () => {
    state.docs.editing = true;
    state.docs.focusEditor = true;
    render();
  },
  "doc-done": () => {
    state.docs.editing = false;
    render();
  },
  "doc-save": () => saveDoc(),
  "doc-copy-path": async () => {
    state.menu = null;
    render();
    await navigator.clipboard.writeText(`${project()?.path ?? ""}/${state.docs.selected}`);
    toast(t("Path copied"));
  },
  "doc-new-spec": () => openModal({ kind: "doc-spec", title: "" }),
  // An older specification, kept in the workspace, becomes a spec file in
  // the repository; the record stays, so tasks linked to it keep their link.
  "spec-to-file": async () => {
    const spec = state.dialog;
    if (!spec?.id) return;
    const text = await call("spec_markdown", { id: spec.id });
    if (text === undefined) return;
    const path = await call("spec_create", { projectId: state.projectId, title: spec.title || t("Specification") });
    if (!path) return;
    if (!(await done("doc_write", { projectId: state.projectId, path, text }))) return;
    closeDialog();
    await showTab("docs");
    await openDoc(path);
    toast(t("Saved as {path}", { path }));
  },
  "doc-create-spec": async () => {
    captureDraft();
    const title = state.dialog.title?.trim();
    if (!title) return toast(t("Give the spec a title."));
    const path = await call("spec_create", { projectId: state.projectId, title });
    if (!path) return;
    closeDialog();
    await loadDocs();
    await openDoc(path);
    state.docs.editing = true;
    state.docs.focusEditor = true;
    render();
  },
  "doc-write-project": async () => {
    const prompts = await call("doc_prompts", { path: PROJECT_DOC, title: "" });
    if (prompts) await startDocSession(t("Write project doc"), prompts.project_doc);
  },
  "doc-draft-spec": async () => {
    const title = docTitle();
    const prompts = await call("doc_prompts", { path: state.docs.selected, title });
    if (prompts) await startDocSession(t("Spec: {title}", { title }), prompts.spec);
  },
  "doc-task": async () => {
    const path = state.docs.selected;
    const title = docTitle();
    await showTab("tasks");
    openModal({
      kind: "task",
      title,
      details: `Implement the specification in ${path}. Read it first and treat its acceptance criteria as the definition of done.`,
      findings: "",
      ...newTask(),
      spec_id: "",
    });
  },
});

/// What a new task's form starts with: the project's defaults, then this
/// machine's last model and account for its agent.
function newTask() {
  return newTaskDefaults(project(), state.settings);
}

// ------------------------------------------------------------- planning ---

function openSpec(id) {
  const spec = state.planning?.specs.find((item) => item.id === id);
  if (!spec) return;
  openModal({ kind: "spec", ...spec });
}

async function saveSpec() {
  captureDraft();
  const dialog = state.dialog;
  const saved = await done("spec_save", {
    input: {
      id: dialog.id ?? null,
      project_id: state.projectId,
      title: dialog.title,
      problem: dialog.problem,
      requirements: dialog.requirements,
      acceptance: dialog.acceptance,
      constraints: dialog.constraints,
      plan: dialog.plan,
    },
  });
  if (!saved) return;
  closeDialog();
  await loadPlanning();
}

async function approveSpec() {
  const dialog = state.dialog;
  if (!(await done("spec_approve", { id: dialog.id, revision: dialog.revision }))) return;
  closeDialog();
  await loadPlanning();
}

async function exportSpec(id) {
  const text = await call("spec_markdown", { id });
  if (text === undefined) return;
  const path = await saveDialogNative({
    defaultPath: "specification.md",
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (!path) {
    return openModal({ kind: "markdown", title: t("Specification"), text });
  }
  const { writeTextFile } = await import("@tauri-apps/plugin-fs");
  try {
    await writeTextFile(path, text);
    toast(t("Exported to {path}", { path }));
  } catch (error) {
    toast(error, "error");
  }
}

/// A click on a task opens its page: where it stands and each step, with
/// the sessions that ran them. Its form is Edit… there.
async function openTask(id) {
  const task = findTask(id);
  if (!task) return;
  if (task.project_id !== state.projectId) await showProject(task.project_id);
  await showTab("tasks");
  state.taskId = id;
  render();
}

/// The open task's form.
const editTask = (task) => {
  if (!task) return;
  const { text, criteria } = splitDetails(task.details);
  openModal({ kind: "task", ...task, details: text, criteria: criteria.join("\n"), skills: task.skills ?? [], skillsTouched: true });
};

/// The task a step's button acts on: the open form's, or the page's.
const panelTaskId = () => (state.dialog?.kind === "task" ? state.dialog.id : null) ?? state.taskId;

/// Saves the form; with `run`, starts the task straight away, as the macOS
/// sheet's "Run now" does.
async function saveTask(run = false) {
  captureDraft();
  const dialog = state.dialog;
  // A spec file is named in the details, as Task from spec does; only an
  // older specification is linked by id.
  if (String(dialog.spec_id ?? "").startsWith("file:")) {
    const path = dialog.spec_id.slice(5);
    if (!(dialog.details ?? "").includes(path)) {
      const line = `Implement the specification in ${path}. Read it first and treat its acceptance criteria as the definition of done.`;
      dialog.details = dialog.details ? `${line}\n\n${dialog.details}` : line;
    }
    dialog.spec_id = "";
  }
  const id = await call("task_save", {
    input: {
      id: dialog.id ?? null,
      project_id: dialog.project_id ?? state.projectId,
      spec_id: dialog.spec_id || null,
      title: dialog.title,
      details: joinDetails(dialog.details, dialog.criteria, t("Done when")),
      findings: dialog.findings,
      agent: dialog.agent,
      mode: dialog.mode,
      auto_review: dialog.auto_review,
      skills: Array.isArray(dialog.skills) ? dialog.skills : null,
    },
  });
  if (!id) return;
  if (run === false && !dialog.id) toast(t("Added to the queue"));
  const wanted = dialog.depends_on ?? [];
  const had = findTask(id)?.depends_on ?? [];
  if (wanted.length !== had.length || wanted.some((other) => !had.includes(other))) {
    if (!(await done("task_dependencies", { id, dependsOn: wanted }))) return;
  }
  const related = dialog.related ?? [];
  const linked = findTask(id)?.related ?? [];
  if (related.length !== linked.length || related.some((other) => !linked.includes(other))) {
    if (!(await done("task_related", { id, related }))) return;
    // The other side of each link changed too.
    if (state.allTasks) await loadAllTasks();
  }
  const before = findTask(id);
  const repositories = dialog.extra_projects ?? [];
  const hadRepositories = before?.extra_projects ?? [];
  if (repositories.length !== hadRepositories.length || repositories.some((other) => !hadRepositories.includes(other))) {
    if (!(await done("task_repositories", { id, projects: repositories }))) return;
  }
  const planFirst = !!dialog.plan_first;
  const planAuto = dialog.plan_auto_approve ?? null;
  if (planFirst !== !!before?.plan_first || planAuto !== (before?.plan_auto_approve ?? null)) {
    if (!(await done("task_plan", { id, planFirst, autoApprove: planAuto }))) return;
  }
  closeDialog();
  await reloadTasks();
  if (run) await runTask(id);
}

const findTask = (id) =>
  state.planning?.tasks.find((item) => item.id === id) ?? state.allTasks?.find((item) => item.id === id);

async function loadAllTasks() {
  state.allTasks = (await call("tasks_all")) ?? [];
}

/// Reloads whichever task lists are on screen.
async function reloadTasks() {
  await quietly(loadPlanning);
  // Every project's tasks fold their sessions in the sidebar, so the list
  // stays current once loaded.
  if (state.taskScope === "all" || state.allTasks) await loadAllTasks();
  render();
}

/// Why a task's agent stopped, as part of a sentence.
function failureText(error) {
  const text = String(error ?? "").trim();
  const code = text.match(/^Agent exited with code (-?\d+)\.?$/)?.[1];
  if (code != null) return t("the agent exited with code {code}", { code });
  if (/^Session stopped by user\.?$/.test(text)) return t("it was stopped");
  return text.replace(/\.$/, "") || t("its agent stopped");
}

/// The queue of `projectId` paused because of `taskId`: kept for the Tasks
/// page and the running menu to say.
function pauseFor(projectId, taskId, reason, title = "") {
  const task = taskId ? findTask(taskId) : null;
  state.queuePaused.set(projectId, { taskId: taskId ?? null, title: task?.title ?? title, reason });
}

/// A task run again after it failed: in its own conversation, told what went
/// wrong, or in a new session. Then it starts as any task.
async function retryTask(id, { fresh = false, background = false } = {}) {
  const task = findTask(id);
  if (!(await done("task_retry", { id, fresh }))) return;
  if (task) state.queuePaused.delete(task.project_id);
  await runTask(id, { by: null, background });
}

/// Prepares the task's session and starts it, as Run does on macOS.
/// `background` starts it without taking the window: an automatic retry
/// must not pull you away from what you are doing.
async function runTask(id, { by = "you", background = false } = {}) {
  const sessionId = await call("task_prepare", { id, profileId: null, by });
  if (!sessionId) return;
  await loadWorkspace();
  await reloadTasks();
  if (background) {
    await loadSessions();
    await knowSession(sessionId);
    await startSession(sessionId, { background: true });
    emitLocal("session:changed", "");
  } else {
    await openAnywhere(sessionId);
    await startSession(sessionId);
  }
  await reloadTasks();
}

/// A task dropped on a phase, or moved from its menu: onto Working it runs,
/// onto To do, Ready or Done it takes that phase's status, and "changes"
/// sends it back to its builder. Nothing moves a task something works on.
async function moveTask(id, target) {
  const task = findTask(id);
  if (!task) return;
  const now = phaseOf(task);
  if (now.phase === target) return;
  if (!movable(now)) return toast(t("Something is working on this task. Stop it first."));
  if (target === "working") return runnable(task) ? runTask(id) : toast(t("Only a task waiting to start, sent back or stopped can run."));
  if (target === "needs_you") return toast(t("A task lands here by itself when it needs you."));
  const status = target === "changes" ? "changes" : dropStatus(task, target);
  if (!status || status === task.status) return;
  if (await done("task_status", { id, status })) {
    await reloadTasks();
    // A finished task may be what others in the queue waited for.
    if (status === "done" && state.queues.has(task.project_id)) await advanceQueue(task.project_id);
  }
}

// --------------------------------------------------------------------- QA --

/// Tests a task: the project's checks, then the review when it is due and
/// the QA agent. The run shows itself on the task as it goes; what follows
/// the checks is the pipeline's to say.
async function startQa(id) {
  const title = findTask(id)?.title ?? "";
  toast(t("Testing “{task}”…", { task: title }));
  const actions = await call("qa_start", { taskId: id });
  await reloadTasks();
  if (actions) await applyPipeline(actions);
  refreshTaskDialog(id);
  render();
}

// --------------------------------------------------------------- pipeline --

/// What the pipeline tells the person, by event.
function pipelineNotice(action) {
  const task = findTask(action.task)?.title ?? "";
  switch (action.event) {
    case "ready":
      return toast(t("“{task}” passed everything that runs by itself. It is ready for you to mark done.", { task }));
    case "fixing":
      return toast(t("{stage} found problems with “{task}”. They went back to its builder.", { stage: t(action.detail), task }));
    case "attention":
      return toast(t("“{task}” needs your attention: {reason}", { task, reason: action.detail.split("\n")[0] }), "bad");
    case "plan_ready":
      return toast(t("The plan for “{task}” is ready for your approval.", { task }));
    case "plan_approved":
      return toast(t("The plan for “{task}” approved itself. Building it now.", { task }));
    case "docs_written":
      return toast(t("The document for “{task}” is written.", { task }));
    case "qa_queued":
      return toast(t("“{task}” waits for its QA environment: another task is testing in it.", { task }));
    case "published":
      return toast(action.detail ? t("“{task}” is published: {url}", { task, url: action.detail }) : t("“{task}” is pushed.", { task }));
    case "pr_fixing":
      return toast(t("The pull request “{title}” needs work. It went to its session.", { title: action.detail }));
    case "pr_merged":
      return toast(task ? t("The pull request of “{task}” is merged. Mark the task done when you are ready.", { task }) : t("The pull request “{title}” is merged.", { title: action.detail.split("\n")[0] }));
    case "pr_stopped":
      return toast(t("Stopped watching “{title}”: {reason}", { title: action.detail.split("\n")[0], reason: action.detail.split("\n")[1] ?? "" }));
  }
}

/// Does what the pipeline asks, in order: start or resume a session, send
/// one a message, test or run a task, put a finished stage to sleep, carry
/// a queue on, tell the person.
async function applyPipeline(actions) {
  if (!actions?.length) return;
  let loaded = false;
  for (const action of actions) {
    switch (action.kind) {
      case "start":
        if (!loaded) {
          await loadSessions();
          loaded = true;
        }
        await knowSession(action.session);
        await startSession(action.session, { background: true });
        break;
      case "send":
        if (viewOf(anySession(action.session)) === "chat") await sendText(action.session, action.text);
        else await terminal.paste(action.session, action.text, true);
        break;
      case "test":
        // Not awaited: the checks can take minutes.
        startQa(action.task);
        break;
      case "run":
        await runTask(action.task);
        break;
      case "hibernate":
        await terminal.hibernate(action.session);
        break;
      case "publish":
        // Not awaited: pushing and opening the request take a while.
        publishTask(action.task);
        break;
      case "built":
        if (state.projects.find((item) => item.id === action.project)?.auto_run_tasks) state.queues.add(action.project);
        if (state.queues.has(action.project)) await advanceQueue(action.project);
        break;
      case "notice":
        pipelineNotice(action);
        break;
    }
  }
  await reloadTasks();
  for (const task of new Set(actions.map((action) => action.task).filter(Boolean))) refreshTaskDialog(task);
  render();
}

/// Every two seconds: stages that reported by file are moved on.
let pipelineBusy = false;
async function pipelineTick() {
  if (pipelineBusy) return;
  pipelineBusy = true;
  try {
    const actions = await attempt("pipeline_tick");
    if (actions.ok && actions.value?.length) await applyPipeline(actions.value);
  } finally {
    pipelineBusy = false;
  }
}

/// Changes the project's scheduled import; a change searches again at once.
function saveIntake(patch) {
  const link = state.projectDraft?.link;
  if (!link) return;
  const intake = { ...(link.intake ?? {}), ...patch, last_run: null };
  return saveProjectLink({ ...link, intake });
}

/// Every minute: linked projects whose scheduled search is due are searched,
/// and what is new is imported — and run, where the project asks.
let intakeBusy = false;
async function intakeTick() {
  if (intakeBusy) return;
  intakeBusy = true;
  try {
    const results = await attempt("intake_tick");
    if (!results.ok || !results.value?.length) return;
    let changed = false;
    for (const result of results.value) {
      const name = state.projects.find((item) => item.id === result.project_id)?.title ?? "";
      if (!result.created.length) continue;
      changed = true;
      toast(t("Imported {tasks} into {project}.", { tasks: plural(result.created.length, "task"), project: name }));
      if (result.run) state.queues.add(result.project_id);
    }
    if (!changed) return;
    await reloadTasks();
    for (const result of results.value) if (result.run && result.created.length) await advanceQueue(result.project_id);
  } finally {
    intakeBusy = false;
  }
}

/// Pushes a task's branch and opens its request.
async function publishTask(id) {
  toast(t("Publishing “{task}”…", { task: findTask(id)?.title ?? "" }));
  const actions = await call("task_publish", { taskId: id });
  if (actions) await applyPipeline(actions);
  else await reloadTasks();
}

/// Approves a plan and builds the task with it.
async function approvePlan(id) {
  if (!id || !(await done("plan_approve", { taskId: id }))) return;
  closeDialog();
  await reloadTasks();
  await runTask(id);
}

/// Writes the task's document now.
async function writeTaskDoc(id) {
  if (!id) return;
  const actions = await call("task_docs_start", { taskId: id });
  if (actions) await applyPipeline(actions);
}

/// A task form left open follows its task's QA run.
function refreshTaskDialog(id) {
  const task = findTask(id);
  if (state.dialog?.kind === "task" && state.dialog.id === id && task) {
    Object.assign(state.dialog, {
      qa: task.qa,
      status: task.status,
      findings: task.findings,
      sync: task.sync,
      review: task.review,
      review_session_id: task.review_session_id,
      round: task.round,
      build_summary: task.build_summary,
      plan: task.plan,
      docs: task.docs,
      docs_run: task.docs_run,
      publish_run: task.publish_run,
      pr_title: task.pr_title,
      pr_body: task.pr_body,
      pr_url: task.pr_url,
      extra_pr_urls: task.extra_pr_urls,
      extra_checkouts: task.extra_checkouts,
      attachments: task.attachments,
      last_error: task.last_error,
    });
  }
}

async function runTaskMenu(act, id) {
  const task = findTask(id);
  if (!task) return render();
  if (act.startsWith("task-status:")) return moveTask(id, act.slice("task-status:".length));
  switch (act) {
    case "task-run":
      return runTask(id);
    case "task-retry":
      return retryTask(id);
    case "task-retry-fresh":
      return retryTask(id, { fresh: true });
    case "task-session":
      return openAnywhere(task.session_id);
    case "task-reviewer":
      return openAnywhere(task.review?.session_id ?? task.review_session_id);
    case "task-pr":
      render();
      return done("task_pr_open", { id });
    case "task-pr-checks":
      render();
      return pullRequests.onClick({ dataset: { action: "pr-open", prOwner: "task", prId: id } });
    case "task-issue":
      render();
      return done("issue_open", { id });
    case "task-qa":
      render();
      return startQa(id);
    case "task-plan":
      return openTask(id);
    case "task-planner":
      return openAnywhere(task.plan?.session_id);
    case "task-review-now": {
      render();
      const actions = await call("review_now", { taskId: id });
      if (actions) toast(t("The other agent is reviewing “{task}”.", { task: task.title }));
      return actions && applyPipeline(actions);
    }
    case "task-skip-review": {
      render();
      const actions = await call("review_skip", { taskId: id });
      return actions && applyPipeline(actions);
    }
    case "task-publish": {
      render();
      const actions = await call("task_publish_start", { taskId: id });
      return actions && applyPipeline(actions);
    }
    case "task-docs":
      render();
      return writeTaskDoc(id);
    case "task-sync-retry":
      render();
      if (await done("task_sync_retry", { id })) await reloadTasks();
      return render();
    case "task-edit":
      return editTask(task);
    case "task-delete":
      return openModal({
        kind: "confirm",
        title: t('Delete "{name}"?', { name: task.title }),
        body: t("The task goes; its session and anything the agent changed stay."),
        confirmLabel: t("Delete"),
        danger: true,
        run: async () => {
          if (await done("task_delete", { id })) await reloadTasks();
        },
      });
  }
  return render();
}

async function prepareTask(id) {
  const sessionId = await call("task_prepare", { id, profileId: null });
  if (!sessionId) return;
  await loadSessions();
  await loadPlanning();
  openSession(sessionId);
}

async function startQueue() {
  const summary = await call("queue_summary", { projectId: state.projectId });
  if (!summary?.length) return toast(t("No queued tasks."));
  openModal({ kind: "queue", summary });
}

/// The queue runs in the host's window. A window on another host asks that
/// one to start and stop it, and hears back through `queue:changed`.
async function runQueue(projectId) {
  if (isRemote) return done("remote_queue_start", { projectId });
  state.queuePaused.delete(projectId);
  state.queues.add(projectId);
  await advanceQueue(projectId);
}

async function pauseQueue(projectId) {
  if (isRemote) return done("remote_queue_stop", { projectId });
  state.queues.delete(projectId);
  render();
}

/// Starts the next queued task. The rules are the core's; this supplies the
/// clock and the starting.
/// Starts what the queue may start now: the core picks queued tasks that
/// wait for nothing unfinished, as many as the project's free slots. With
/// nothing left queued the queue stops; with tasks only waiting, it waits.
async function advanceQueue(projectId) {
  if (!state.queues.has(projectId)) return;
  // A task finished here that the host's queue waits for: the host looks again.
  if (isRemote) return runQueue(projectId);
  const next = (await call("queue_next", { projectId })) ?? [];
  if (!next.length) {
    // This project's tasks, not those of the project the window shows.
    const planning = await call("planning_read", { projectId });
    if (projectId === state.projectId) {
      state.planning = planning;
      changed();
    }
    const tasks = planning?.tasks ?? [];
    const waiting = tasks.some((task) => task.status === "queued");
    const busy = tasks.some((task) => ["building", "planning"].includes(task.status));
    if (!waiting || !busy) state.queues.delete(projectId);
    return render();
  }
  for (const id of next) {
    const prepared = await attempt("task_prepare", { id, profileId: null, by: "queue" });
    const sessionId = prepared.ok ? prepared.value : null;
    if (!sessionId) {
      if (!prepared.ok) toast(prepared.error, "error");
      pauseFor(projectId, id, prepared.ok ? t("it could not be prepared") : String(prepared.error ?? ""));
      state.queues.delete(projectId);
      await reloadTasks();
      return render();
    }
    await loadSessions();
    await knowSession(sessionId);
    await startSession(sessionId, { background: next.length > 1 });
    // The devices hear of the agent the queue started; the window knows already.
    emitLocal("session:changed", "");
  }
  await reloadTasks();
}

// ---------------------------------------------------------------- files ---

async function fileAct(reveal) {
  const path = selectedPath();
  if (!path) return toast(t("Select a file first."));
  await done("files_open", { id: state.files.id, path, reveal });
}

async function openFiles(view = "changes") {
  const id = state.sessionId ?? state.projectId;
  if (!id) return;
  state.files = {
    id,
    // With a session on screen this is its panel's (tool-panel.js).
    beside: state.sessionId,
    view,
    snapshot: null,
    selection: null,
    preview: null,
    hash: "",
    sideBySide: false,
    message: "",
    branch: null,
  };
  render();
  await loadFiles();
}

async function loadFiles() {
  const files = state.files;
  if (!files) return;
  const snapshot = await call("files_snapshot", { id: files.id });
  if (!snapshot || state.files !== files) return;
  if (files.selection?.path && !snapshot.files.includes(files.selection.path) && !snapshot.changes.some((change) => change.path === files.selection.path)) Object.assign(files, { selection: null, preview: null });
  files.snapshot = snapshot;
  render();
  if (state.files.selection) await readSelection();
}

/// Comments on lines of Files & Changes: picking lines, writing the
/// comment, and sending the draft to the agent in one message.
async function lineComment(target, event) {
  const files = state.files;
  if (!files) return false;
  const data = target.dataset;
  const drafts = (state.lineComments ??= {});
  const keepText = () => {
    const box = document.querySelector("#line-comment-text");
    if (box) files.pickText = box.value;
  };
  switch (data.action) {
    case "line-pick": {
      const index = Number(data.lineIndex);
      keepText();
      files.pick = event.shiftKey && files.pick ? { from: files.pick.from, to: index } : { from: index, to: index };
      render();
      document.querySelector("#line-comment-text")?.focus();
      return true;
    }
    case "line-cancel":
      files.pick = null;
      files.pickText = "";
      render();
      return true;
    case "line-add": {
      const text = document.querySelector("#line-comment-text")?.value ?? "";
      const comment = files.lines && files.pick ? commentFrom(files.lines, files.pick.from, files.pick.to, text) : null;
      if (!comment) {
        toast(t("Write the comment first."));
        return true;
      }
      (drafts[files.id] ??= []).push(comment);
      files.pick = null;
      files.pickText = "";
      render();
      return true;
    }
    case "line-remove":
      drafts[files.id]?.splice(Number(data.commentIndex), 1);
      render();
      return true;
    case "line-clear":
      drafts[files.id] = [];
      render();
      return true;
    case "line-send": {
      const id = commentTarget(files);
      const comments = drafts[files.id] ?? [];
      if (!id || !comments.length) return true;
      const item = anySession(id);
      const text = commentsMessage(comments);
      if (viewOf(item) === "chat") await sendText(id, text);
      else if (isRunning(id)) await terminal.paste(id, text, true);
      else {
        toast(t("Start the session first, then send the comments."), "bad");
        return true;
      }
      drafts[files.id] = [];
      toast(t("Sent {count} comments to “{title}”.", { count: comments.length, title: item?.title ?? "" }));
      render();
      return true;
    }
    default:
      return false;
  }
}

/// A generation counter makes a slow read harmless: if the selection has moved
/// on by the time it returns, the result is dropped.
let generation = 0;
async function readSelection() {
  const files = state.files;
  if (files) {
    files.pick = null;
    files.pickText = "";
  }
  if (!files?.selection) return render();
  generation += 1;
  const mine = generation;
  render();
  const preview = await call("files_read", {
    id: files.id,
    selection: files.selection,
    sideBySide: files.sideBySide,
  });
  if (mine !== generation || !state.files) return;
  state.files.preview = preview ?? null;
  state.files.hash = preview?.hash ?? "";
  render();
}

const selectedPath = () => state.files?.selection?.path ?? "";
const selectedCommit = () => state.files?.selection?.commit ?? "";
const selectedOriginal = () =>
  state.files?.snapshot?.changes.find((change) => change.path === selectedPath())?.original ?? null;

function confirmThen(title, body, run) {
  openModal({ kind: "confirm", title, body, confirmLabel: t("Continue"), danger: true, run });
}

async function mutate(mutation) {
  if (!state.files) return;
  if (mutation.path === "" && "path" in mutation) return toast(t("Select a file first."));
  if (mutation.commit === "" && "commit" in mutation) return toast(t("Select a commit first."));
  state.menu = null;
  const output = await call("files_mutate", { id: state.files.id, mutation });
  if (output === undefined) return false;
  if (output.trim()) toast(output.trim().slice(0, 160));
  await loadFiles();
  return true;
}

async function trashFile() {
  const path = selectedPath();
  if (!path) return toast(t("Select a file first."));
  confirmThen(t("Move untracked file to Trash?"), path, async () => {
    if (await done("files_trash", { id: state.files.id, path })) await loadFiles();
  });
}

async function openHunkChoice() {
  const path = selectedPath();
  if (!path || state.files.selection.kind !== "unstaged") {
    return toast(t("Hunks can only be discarded from unstaged changes."));
  }
  const hunks = await call("files_hunks", { id: state.files.id, path });
  if (!hunks?.length) return toast(t("This hunk cannot be discarded separately."));
  openModal({ kind: "hunk", path, hunks, hunk: 0 });
}

async function confirmHunk() {
  const dialog = state.dialog;
  const hunk = Number(dialog.hunk ?? 0);
  const path = dialog.path;
  const hash = state.files.hash;
  closeDialog();
  await mutate({ action: "discardHunk", path, hunk, hash });
}

/// Commits what is staged. The message is kept when the commit fails, so it
/// is not lost to a hook or an empty index.
async function commit(amend) {
  const files = state.files;
  const message = document.querySelector("#commit-message")?.value ?? files.message;
  files.message = message;
  // Beside a session nothing chosen means everything.
  const changes = state.files.snapshot?.changes ?? [];
  if (state.files.beside && !amend && changes.length && !changes.some((change) => change.staged) && !(await mutate({ action: "stageAll" }))) return false;
  const made = await mutate({ action: "commit", message, amend });
  if (made) Object.assign(files, { message: "", committing: false });
  render();
  return made;
}

async function generateMessage() {
  const existing = document.querySelector("#commit-message")?.value ?? "";
  const run = async () => {
    toast(t("Asking Claude for a commit message…"));
    const files = state.files;
    const message = await call("commit_generate", { id: files.id });
    if (message === undefined || state.files !== files) return;
    // What was typed while Claude wrote stays under its message.
    const typed = document.querySelector("#commit-message")?.value ?? existing;
    files.message = typed === existing ? message : `${message}\n\n${typed}`;
    render();
  };
  if (existing.trim()) {
    return confirmThen(
      t("Replace the message you have written?"),
      t("Generating asks Claude for a new message for the staged diff."),
      run,
    );
  }
  await run();
}

async function createPullRequest() {
  state.menu = null;
  const url = await call("pr_create", { id: state.files.id });
  if (url) toast(url);
}

// ------------------------------------------------------------------ find --

/// Whether a session's terminal is what the window shows.
const terminalShown = () =>
  !!state.sessionId && !filesPage() && !windowed() && !state.dialog &&
  viewOf(session()) === "terminal";

function openFind() {
  if (!state.find) state.find = { term: "", caseSensitive: false, index: -1, count: 0 };
  render();
  const field = document.querySelector("#find-term");
  field?.focus();
  field?.select();
}

function closeFind() {
  const id = state.sessionId;
  state.find = null;
  if (id) terminal.endFind(id);
  render();
}

function findStep({ previous = false, incremental = false } = {}) {
  const find = state.find;
  if (!find || !state.sessionId) return;
  terminal.find(state.sessionId, find.term, { previous, incremental, caseSensitive: find.caseSensitive });
}

terminal.onFindResults((id, index, count) => {
  if (!state.find || id !== state.sessionId) return;
  if (state.find.index === index && state.find.count === count) return;
  state.find.index = index;
  state.find.count = count;
  render();
});

// -------------------------------------------------------------- palette ---

/// Everything the palette can reach: every project's sessions, the projects,
/// and the macOS app's list of actions, each with its shortcut.
/// Where a command stands in the palette, as its caption says.
const PALETTE_GROUPS = {
  "This session": "resume stop sleep closeTab search edit pin review feedback quick files",
  "Create": "newSession newTask newSpec importIssues openFolder",
  "Go to": "home dashboard usage searchAll limits limitsRefresh sessionsTab reviewsTab tasksTab docsTab automationsTab nextTab previousTab back forward activity approvals reopenTab switcher projects reveal copyPath",
  "Window": "layout1 layout2 layout4 sidebar wake",
  "Settings": "settings",
};
const groupOf = (action) => Object.keys(PALETTE_GROUPS).find((name) => PALETTE_GROUPS[name].split(" ").includes(action)) ?? "Settings";

function paletteEntries() {
  const entries = [];
  for (const item of state.allSessions) {
    const owner = state.projects.find((entry) => entry.id === item.project_id);
    const now = sessionState(item);
    entries.push({
      kind: "Session",
      group: now === "needs_you" ? "Waiting for an answer" : "Sessions",
      note: [
        now === "needs_you" || owner?.id !== state.projectId ? owner?.title : "",
        ["needs_you", "not_started"].includes(now) ? "" : t(sessionLabel(now)),
      ].filter(Boolean).join(", "),
      title: item.title,
      subtitle: [
        owner?.title,
        agentName(item.agent),
        item.branch ? `⎇ ${item.branch}` : "",
        item.review_of ? t("review") : "",
        now === "not_started" ? "" : t(sessionLabel(now)),
      ]
        .filter(Boolean)
        .join(" · "),
      running: isRunning(item.id),
      needsYou: now === "needs_you",
      run: () => openAnywhere(item.id),
    });
  }
  for (const item of state.projects) {
    entries.push({ kind: "Project", group: "Projects", title: item.title, subtitle: item.path, run: () => showProject(item.id) });
  }
  for (const item of [...(state.planning?.tasks ?? []), ...(state.allTasks ?? []).filter((task) => task.project_id !== state.projectId)]) {
    entries.push({ kind: "Task", group: "Tasks", title: item.title, note: item.source?.key || phaseLine(phaseOf(item)), run: () => openTask(item.id) });
  }
  const bound = (action) => label(binding(action));
  const inFiles = (then) => async () => {
    if (session()) tools.open("diff");
    if (!state.files) await openFiles();
    await then();
  };
  const actions = [
    ["Home", state.allProjects ? "Every project at once" : "What waits, works and comes next in the project", "home"],
    ["Agent Dashboard", "Every session by what its agent is doing", "dashboard"],
    ["Usage", "Tokens and estimated cost by day, model and project", "usage"],
    ["Search conversations", "What you and the agents said, in every session", "searchAll"],
    ["New session", "Starts an agent session", "newSession"],
    ["Open folder…", "Add a repository or a folder of projects", "openFolder"],
    ["Resume current session", "Reconnect to the selected agent", "resume"],
    ["Stop current session", "Interrupts the running agent", "stop"],
    ["Sleep current session", "Stops it; opening it resumes the conversation", "sleep"],
    ["Close tab", "Closes the selected terminal tab", "closeTab"],
    ["Reopen closed tab", "", "reopenTab"],
    ["Switch terminal", "Open terminals, most recent first", "switcher"],
    ["Switch project", "Only the projects, each with its icon and colour", "projects"],
    ["Find in terminal", "", "search"],
    ["Toggle sidebar", "Show or hide the project and its sessions", "sidebar"],
    ["Back", "", "back"],
    ["Forward", "", "forward"],
    ["Edit session name & notes", "", "edit"],
    ["Pin or unpin session", "", "pin"],
    ["Start review of current session", "Hands the work to the other agent", "review"],
    ["Send feedback to builder", "From a review session", "feedback"],
    ["Quick commands", "Send a saved command to this terminal", "quick"],
    ["One session", "", "layout1"],
    ["Two side by side", "", "layout2"],
    ["Four sessions", "", "layout4"],
    ["Usage limits", "Account usage for Codex and Claude", "limits"],
    ["Refresh usage limits", "Reads the current usage from your login", "limitsRefresh"],
    ["Go to Sessions", "", "sessionsTab"],
    ["Go to Reviews", "", "reviewsTab"],
    ["Go to Tasks", "", "tasksTab"],
    ["Go to Docs & specs", "", "docsTab"],
    ["Go to Automations", "", "automationsTab"],
    ["Next section", "", "nextTab"],
    ["Previous section", "", "previousTab"],
    ["New spec…", "A Markdown spec in the repository, in Docs", "newSpec"],
    ["New task", "Queue work for an agent in the current project", "newTask"],
    ["Import tasks", "From an integration into the current project", "importIssues"],
    ["Show project folder", "", "reveal"],
    ["Copy project path", "", "copyPath"],
    ["Toggle keep awake", "", "wake"],
    ["Activity", "What the agents did, newest first", "activity"],
    ["Needs you…", "What the agents are waiting on you for, in every project", "approvals"],
    ["Settings…", "Appearance, terminal, agents, git, notifications", "settings"],
    ["Files & Changes", "Browse files, stage, commit, push, log", "files"],
  ].map(([title, subtitle, action]) => ({ kind: "Action", group: action === "files" && !state.sessionId ? "Go to" : groupOf(action), title: t(title), subtitle: t(subtitle), shortcut: bound(action), run: () => SHORTCUT_ACTIONS[action]() }))
    .filter((item) => state.sessionId || item.group !== "This session");
  const more = [
    ["Theme: System", "Follow the system appearance", () => savePref({ theme: "system" })],
    ["Theme: Light", "", () => savePref({ theme: "light" })],
    ["Theme: Dark", "", () => savePref({ theme: "dark" })],
    ...SECTIONS.map(([name, words]) => [t("Settings: {section}", { section: t(name) }), words.join(" "), () => openSettings(name)]),
    ["Setup check", "Find missing CLIs and configuration problems", () => openSettings("Get started")],
    ["Accounts", "Sign-ins for Claude Code and Codex", openAccounts],
    ...(isRemote
      ? []
      : [
          ["Open server…", "Work on a server's agents from this window", () => openSettings("Remote access")],
          ...otherHosts().filter((host) => host.online).map((host) => [t("Open server: {name}", { name: host.name }), "", () => remote.openHost(host.id)]),
        ]),
    ["Project settings", "", openProjectSettings],
    ["Words Convoy uses", "", ACTIONS.glossary],
    ...(isRemote ? [] : [["Connect Convoy to another agent", "Claude Code, Codex or any MCP client", () => mcp.open()]]),
    ["Import provider history", "Conversations the agent already has for this folder", openTranscripts],
    ["Import all history…", "Every Claude Code and Codex conversation on this computer", openHistorySweep],
    ["Skills…", "Instructions you attach to sessions, tasks and automations", () => openSettings("Skills")],
    ["New skill…", "Write instructions once and attach them to sessions", () => skills.open(null)],
    ["New automation…", "Run a prompt on a schedule in the current project", () => withProject(() => automations.open(null))],
    ["Automations", "The current project's scheduled prompts", () => withProject(() => automations.openTab())],
    ["Remove all projects…", "Clear the project list; nothing on disk is touched", ACTIONS["remove-all-projects"]],
    ["Git: Commit…", "The commit composer in Files & Changes", inFiles(() => showFilesView("changes"))],
    ["Git: Push", "", inFiles(() => ACTIONS.push())],
    ["Git: Pull (fast-forward)", "", inFiles(() => ACTIONS.pull())],
    ["Git: Fetch", "", inFiles(() => ACTIONS.fetch())],
    ["Git: Log", "Recent commits with revert and reset", inFiles(() => showFilesView("log"))],
    ["Git: Files", "Browse the project tree", inFiles(() => showFilesView("files"))],
    ["Git: Branches", "", inFiles(() => showFilesView("branches"))],
  ].map(([title, subtitle, run]) => ({ kind: "Action", group: /^(New|Import)/.test(title) ? "Create" : /^Git/.test(title) ? "Go to" : "Settings", title: t(title), subtitle: t(subtitle), run }));
  return [...entries, ...actions, ...more];
}

function showFilesView(view) {
  if (!state.files) return;
  if (state.files.view !== view) Object.assign(state.files, { selection: null, preview: null });
  state.files.view = view;
  render();
}

/// The macOS app's ranking: prefix, then a word's start, then anywhere in the
/// title, then the subtitle, then the letters in order.
function paletteScore(query, title, subtitle = "") {
  const q = query.toLowerCase();
  const t = title.toLowerCase();
  if (t.startsWith(q)) return 100;
  if (t.split(" ").some((word) => word.startsWith(q))) return 80;
  if (t.includes(q)) return 60;
  if (subtitle.toLowerCase().includes(q)) return 30;
  let at = 0;
  for (const letter of q) {
    at = t.indexOf(letter, at) + 1;
    if (!at) return 0;
  }
  return 15;
}

function terminalEntries() {
  const open = state.tabs.filter((id) => anySession(id));
  const current = state.sessionId;
  const ordered = [
    ...recent.filter((id) => open.includes(id) && id !== current),
    ...open.filter((id) => !recent.includes(id) && id !== current),
    ...(current && open.includes(current) ? [current] : []),
  ];
  return ordered.map((id) => {
    const item = anySession(id);
    const owner = state.projects.find((entry) => entry.id === item.project_id);
    const index = state.tabs.indexOf(id);
    return {
      kind: "Session",
      title: item.title,
      subtitle: [owner?.title, t(sessionLabel(sessionState(item))), id === current ? t("current") : ""]
        .filter(Boolean)
        .join(" · "),
      shortcut: index < 9 ? label(`mod+${index + 1}`) : "",
      run: () => openAnywhere(id),
    };
  });
}

/// ⌘P: the projects alone, in the sidebar's order, each with what tells it
/// apart.
function projectEntries() {
  const items = [...state.projects];
  if (state.settings.sort_projects) items.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
  return items.map((item) => {
    const waiting = state.allSessions.filter((entry) => entry.project_id === item.id && sessionState(entry) === "needs_you").length;
    return {
      kind: "Project",
      project: item,
      current: !state.allProjects && item.id === state.projectId,
      title: item.title,
      subtitle: item.path,
      note: waiting ? plural(waiting, "waiting") : item.running ? t("{count} running", { count: item.running }) : "",
      run: () => switchProject(item.id),
    };
  });
}

/// ⌘/: this project's and the global quick commands, sent to the open session.
function quickEntries() {
  const id = state.sessionId;
  if (!id) return [];
  return state.quickCommands.map((command) => ({
    kind: "Action",
    title: command.title,
    subtitle: command.text.slice(0, 90).replace(/\n/g, " "),
    shortcut: command.submit ? t("↩ sends") : command.project_id ? "" : t("global"),
    run: () => (viewOf(anySession(id)) === "chat" ? quickInChat(id, command.id) : done("quick_command_send", { sessionId: id, commandId: command.id })),
  }));
}

function paletteResults(query, mode = "all") {
  const needle = query.trim();
  if (mode === "quick" || mode === "search" || mode === "projects") {
    const items = mode === "projects" ? projectEntries() : mode === "quick" ? quickEntries() : paletteEntries().filter((item) => item.kind !== "Action");
    if (!needle) return mode === "projects" ? items : items.slice(0, 40);
    return items
      .map((item) => [item, paletteScore(needle, item.title, item.subtitle)])
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([item]) => item);
  }
  if (mode === "terminals") {
    const items = terminalEntries();
    return needle ? items.filter((item) => paletteScore(needle, item.title, item.subtitle) > 0) : items;
  }
  const items = paletteEntries();
  const order = ["Waiting for an answer", "This session", "Create", "Projects", "Go to", "Sessions", "Tasks", "Window", "Settings"];
  const grouped = (list) => order.flatMap((group) => list.filter((item) => item.group === group));
  if (!needle) {
    // Who waits, what this session can do, and the way elsewhere: a few each.
    const few = { "Waiting for an answer": 5, "This session": 5, Create: 3, Projects: 5, "Go to": 4, Sessions: 6, Window: 2 };
    const taken = {};
    return grouped(items).filter((item) => (taken[item.group] = (taken[item.group] ?? 0) + 1) <= (few[item.group] ?? 0));
  }
  const best = items
    .map((item) => {
      const score = paletteScore(needle, item.title, item.subtitle);
      return [item, score && score + (item.needsYou ? 10 : 0) + (item.running ? 5 : 0) + (item.kind === "Session" ? 2 : 0)];
    })
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([item]) => item);
  // The best match stays first; the rest stand under its caption, then theirs.
  return [...new Set(best.map((item) => item.group))].flatMap((group) => best.filter((item) => item.group === group));
}

/// What each session's conversation spent, for its row and its bar.
async function loadSpend() {
  const spent = await attempt("usage_sessions");
  if (!spent.ok) return;
  state.sessionSpend = spent.value ?? {};
  renderAside();
}

/// Search also looks inside conversations: what you and the agents said, in
/// every session. It waits for typing to pause, since it reads transcripts,
/// and its matches join the list below the title matches.
let conversationSearch = { timer: 0, seq: 0 };
function searchConversations(query) {
  clearTimeout(conversationSearch.timer);
  const seq = ++conversationSearch.seq;
  const words = query.trim();
  state.dialog.searching = words.length >= 2;
  if (!state.dialog.searching) return;
  conversationSearch.timer = setTimeout(async () => {
    const hits = (await call("sessions_search", { query: words, projectId: null })) ?? [];
    const dialog = state.dialog;
    if (seq !== conversationSearch.seq || dialog?.kind !== "palette" || dialog.mode !== "search") return;
    dialog.searching = false;
    dialog.results = [
      ...dialog.results.filter((entry) => entry.kind !== "In conversation"),
      ...hits.map((hit) => {
        const item = anySession(hit.session_id);
        const owner = state.projects.find((entry) => entry.id === item?.project_id);
        return {
          kind: "In conversation",
          title: item?.title ?? t("Session"),
          subtitle: hit.snippet,
          mark: [hit.start, hit.end],
          detail: [owner?.title, hit.said_by === "you" ? t("you said") : t("the agent said"), hit.messages > 1 ? t("{count} messages", { count: hit.messages }) : ""]
            .filter(Boolean)
            .join(" · "),
          run: () => openAnywhere(hit.session_id),
        };
      }),
    ];
    render();
  }, 300);
}

/// "all" is the command palette; "terminals" is the ⌘E switcher: open tabs,
/// most recently used first and the one on screen last, as on macOS;
/// "projects" is ⌘P, the projects alone.
function openPalette(mode = "all") {
  if (state.dialog?.kind === "palette" && state.dialog.mode === mode && ["terminals", "projects"].includes(mode)) {
    // ⌘E or ⌘P again moves down the list, like ⌘Tab.
    const count = state.dialog.results.length || 1;
    state.dialog.index = (state.dialog.index + 1) % count;
    return render();
  }
  openModal({ kind: "palette", mode, query: "", results: paletteResults("", mode), index: 0 });
  document.querySelector("#palette-input")?.focus();
}

function runPalette(index) {
  const entry = state.dialog?.results?.[index];
  closeDialog();
  entry?.run();
}

// ------------------------------------------------------------ starting ---

/// Every start goes through here: a session shown as a chat starts its agent
/// in chat mode, any other in a terminal.
/// A session made in a project the window does not show — by a queue or a
/// pipeline step — is read by itself, so it starts in the mode it is set to
/// and not in the default.
async function knowSession(id) {
  if (anySession(id)) return;
  const detail = await call("session_detail", { id });
  if (detail) state.allSessions = [...state.allSessions.filter((item) => item.id !== id), detail];
}

async function startSession(id, { background = false } = {}) {
  if (viewOf(anySession(id)) !== "chat") return terminal.start(id, { background });
  if (!background) {
    state.sessionId = id;
    render();
  }
  if (!(await ensureWorktree(id))) return false;
  const started = await done("chat_start", { id });
  await loadWorkspace();
  return started;
}

/// Waits for a stopped agent's process to be gone, so the other mode can
/// start it again.
async function waitStopped(id) {
  await loadWorkspace();
  for (let tries = 0; tries < 40 && isRunning(id); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await loadWorkspace();
  }
  return !isRunning(id);
}

/// Chat ⇄ Terminal. A running agent is stopped and resumed in the other one.
async function switchView(id, view, restart) {
  if (restart) {
    if (!(await done("session_stop", { id }))) return;
    if (!(await waitStopped(id))) return toast(t("The agent did not stop. Try again in a moment."), "error");
  }
  if (!(await done("session_view", { id, view }))) return;
  for (const list of [state.sessions, state.allSessions]) {
    const item = list.find((entry) => entry.id === id);
    if (item) item.view = view;
  }
  render();
  if (restart) await startSession(id, { background: state.sessionId !== id });
  else await loadSessions();
}

/// A quick command in a chat: sent when it submits, typed in otherwise.
function quickInChat(id, commandId) {
  const command = state.quickCommands.find((item) => item.id === commandId);
  if (!command) return;
  if (command.submit) return sendText(id, command.text);
  insertDraft(id, command.text);
}

/// A chat event feeds the conversation and, for the tabs, badge and
/// notifications, the agent's state — as the hook monitor does for terminals.
function onChatEvent(payload) {
  const chat = chatEvent(payload);
  const { id, event } = payload;
  if (event.type === "text" && id === state.sessionId) busyAt = performance.now();
  // In a window on another host the state arrives as its own event.
  if (isRemote) {
    if (event.type === "session") loadSessions();
    return render();
  }
  const before = state.agentState.get(id);
  let next = before;
  if (event.type === "turn_started") next = waitingFor(id) ? "waiting" : "working";
  else if (event.type === "approval") next = "waiting";
  else if (event.type === "approval_resolved") next = waitingFor(id) ? "waiting" : chat.turn ? "working" : before;
  else if (event.type === "turn_ended") next = "done";
  if (event.type === "turn_ended") chatSnapshot(id);
  if (event.type === "session") loadSessions();
  // A new approval asks even when the state already says waiting.
  const asks = event.type === "approval" || next !== before;
  if (!asks || !next) {
    // An answer or a turn's end changes the inbox even when the state
    // stays — another approval of the same session still waits.
    if (["approval_resolved", "turn_ended"].includes(event.type)) render();
    return;
  }
  setAgentState(id, next);
  if (next === "done") sleepClosed();
  if (next === "waiting" || next === "done") notify({ id, state: next, title: anySession(id)?.title ?? "" });
  id === state.sessionId ? render() : renderAside();
  updateBadge();
}

/// The link to the host is back after a break: everything this window shows of
/// it is read again, and the terminals it watches get what the host kept.
async function rereadHost() {
  await loadWorkspace();
  await loadSessions();
  await reloadTasks();
  await adoptWaiting();
  reloadHistories();
  await Promise.all(terminal.shownIds().filter((id) => state.running.includes(id)).map((id) => terminal.reload(id)));
}

async function adoptWaiting() {
  const since = Date.now();
  const listed = await attempt("chat_approvals");
  if (!listed.ok) return;
  for (const id of syncApprovals(listed.value, since)) setAgentState(id, "waiting");
  render();
  updateBadge();
}

// -------------------------------------------------------------- monitor ---

/// The two-second check of what each running agent reports through its hooks.
/// Terminal text is never used to guess whether an agent has finished.
async function monitorTick() {
  if (!state.running.length) return;
  const report = await call("monitor_tick");
  if (!report) return;
  let touched = false;
  for (const entry of report.states) {
    // A chat session's state comes from its own events.
    if (viewOf(anySession(entry.id)) === "chat") continue;
    if (state.agentState.get(entry.id) !== entry.state) {
      setAgentState(entry.id, entry.state);
      if (entry.state === "waiting") state.waitingSince.set(entry.id, Date.now());
      else state.waitingSince.delete(entry.id);
      touched = true;
      if (entry.notable) notify(entry);
    }
  }
  for (const id of report.hibernate) {
    await terminal.hibernate(id);
  }
  await sleepClosed();
  if (report.changed) await quietly(loadSessions);
  if (report.changed || touched) renderAside();
  updateBadge();
}

/// A desktop notification, when the system lets one through.
async function showDesktop({ title, body }) {
  const prefs = state.settings;
  const { isPermissionGranted, requestPermission, sendNotification } = await import(
    "@tauri-apps/plugin-notification"
  );
  let granted = await isPermissionGranted();
  if (!granted) granted = (await requestPermission()) === "granted";
  if (!granted) return false;
  sendNotification({
    title,
    body,
    ...(prefs.notification_sound === "none" ? {} : { sound: prefs.notification_sound || "default" }),
  });
  return true;
}

async function notify(entry) {
  const prefs = state.settings;
  // A supervisor finishes a round every few minutes; it says what matters itself.
  if (entry.state === "done" && anySession(entry.id)?.supervisor) return;
  const title = entry.state === "done" ? t("Agent finished a turn") : t("Agent needs your attention");
  // Devices paired with this app are told whatever this window does.
  tellDevices(entry.state, { sessionId: entry.id, projectId: anySession(entry.id)?.project_id, title, body: entry.title });
  if (isRemote || !prefs.notifications) return;
  if (entry.state === "done" ? prefs.notify_done === false : prefs.notify_waiting === false) return;
  // The session you are looking at never interrupts you; the rest only
  // while Convoy is in the background, unless asked otherwise.
  if (document.hasFocus() && (!prefs.notify_when_focused || state.sessionId === entry.id)) return;
  if (await showDesktop({ title, body: entry.title })) notified = { id: entry.id, state: entry.state };
}

/// Another host's agent waits or finishes (relayed by the backend): a desktop
/// notification as the settings allow, but never one that opens a session here.
async function notifyFromHost(payload) {
  const prefs = state.settings;
  if (!prefs.notifications) return;
  if (payload.kind === "waiting" ? prefs.notify_waiting === false : prefs.notify_done === false) return;
  if (document.hasFocus() && !prefs.notify_when_focused) return;
  const host = state.relay.hosts.find((item) => item.id === payload.host)?.name;
  await showDesktop({ title: host ? `${payload.title} · ${host}` : payload.title, body: payload.body });
}

/// An automation's run ended. In front of the window it is a toast; behind
/// it, a desktop notification when notifications are on.
async function notifyAutomation(run) {
  const finished = run?.status === "done";
  const title = finished
    ? t("Automation finished: {title}", { title: run.title })
    : run?.retry
      ? t("Automation failed: {title}. Trying again in a minute ({attempt} of {max}).", { title: run.title, attempt: run.retry, max: run.retries })
      : t("Automation failed: {title}", { title: run.title });
  const prefs = state.settings;
  const project = state.projects.find((item) => item.id === run.project_id)?.title ?? "";
  const body = [project, run.note ? t(run.note) : ""].filter(Boolean).join(" · ");
  tellDevices(finished ? "automation" : "failed", { sessionId: run.session_id, projectId: run.project_id, title, body });
  if (isRemote) return;
  if (document.hasFocus() && !prefs.notify_when_focused) {
    toast(title, finished ? "info" : "error");
    return;
  }
  if (!prefs.notifications || prefs.notify_done === false) return;
  if ((await showDesktop({ title, body })) && run.session_id) notified = { id: run.session_id, state: "done" };
}

/// The session the last notification was about. Desktop notifications give
/// no click callback, but clicking one brings the window forward: coming back
/// while that session still waits opens it, as clicking does on macOS.
let notified = null;
addEventListener("focus", () => {
  const last = notified;
  notified = null;
  if (!last) return;
  // Several things waiting: the inbox, where all of them are. One: its session.
  if (last.state === "waiting" && inboxItems().length > 1) {
    if (state.menu?.kind !== "approvals") openApprovals();
    return;
  }
  if (isRunning(last.id) && state.agentState.get(last.id) === last.state && state.sessionId !== last.id) {
    openAnywhere(last.id);
  }
});

/// The Dock badge counts the sessions waiting for you. Windows has no badge;
/// there the call fails and nothing is shown.
let badge = 0;
async function updateBadge() {
  const waiting = state.running.filter((id) => state.agentState.get(id) === "waiting").length;
  if (waiting === badge) return;
  badge = waiting;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setBadgeCount(waiting || undefined);
  } catch {
    /* unsupported here */
  }
}

// ------------------------------------------------------------ git polling --

let gitTimer = null;

/// Refreshes Git at the interval Settings asks for: the open session's branch
/// line, and every project's branch and count when sidebar rows show them.
function scheduleGitPolling() {
  clearInterval(gitTimer);
  gitTimer = null;
  const seconds = Number(state.settings.git_poll_seconds ?? 10);
  if (state.settings.git_status === false) {
    state.projectGit = new Map();
    return;
  }
  pollProjects();
  if (seconds > 0) {
    gitTimer = setInterval(() => {
      refreshGitStatus();
      pollProjects();
    }, seconds * 1000);
  }
}

async function pollProjects() {
  if (state.settings.compact_sidebar !== false || state.settings.git_status === false) return;
  const read = await Promise.all(state.projects.slice(0, 40).map(async ({ id }) => [id, (await attempt("project_git", { id })).value]));
  const next = read.filter(([, value]) => value);
  if (JSON.stringify(next) === JSON.stringify([...state.projectGit])) return;
  state.projectGit = new Map(next);
  renderAside();
}

// ------------------------------------------------------------- AI limits --

/// Reads the limits. Codex starts its CLI to answer, so it is asked only when
/// wanted; Claude's reading is a file its status line left behind.
async function refreshLimits(codex = false) {
  if (codex) {
    state.limits = { ...(state.limits ?? {}), loading: true };
    render();
  }
  const reading = await attempt("limits_read", { codex });
  const previous = state.limits ?? {};
  state.limits = reading.ok
    ? {
        claude: reading.value.claude,
        codex: reading.value.codex ?? previous.codex ?? null,
        codexAt: reading.value.codex ? Date.now() : previous.codexAt,
        loading: false,
      }
    : { ...previous, loading: false, error: reading.error };
  codex ? render() : renderAside();
}

function openLimits() {
  state.dialog = null;
  state.menu = { kind: "limits" };
  render();
  // A Codex reading older than five minutes is refreshed on opening.
  if (!state.limits?.codexAt || Date.now() - state.limits.codexAt > 5 * 60 * 1000) refreshLimits(true);
}

/// Asks for the machine to stay awake when the setting wants it, and keeps
/// what the system answered: the limits show it on only when it is.
async function applyKeepAwake() {
  if (isRemote) return;
  const wanted =
    state.settings.keep_awake === "always" ||
    (state.settings.keep_awake === "sessions" && state.running.length > 0);
  const held = await call("keep_awake", { wanted });
  if (held === undefined) return;
  const failed = wanted && !held;
  if (failed && !state.awakeFailed) toast(t("Could not keep the computer awake."));
  state.awakeFailed = failed;
  if (state.awake !== held) {
    state.awake = held;
    render();
  }
}

terminal.onExit(async (exit) => {
  chatExited(exit.id, exit);
  // The exit was drawn before this ran; a sleep changes the session's word.
  if (exit.cause === "hibernated") {
    state.asleep.add(exit.id);
    render();
  } else state.asleep.delete(exit.id);
  // The conversation now shown in its place has more in it than was read.
  if (terminal.ranInTerminal(exit.id)) {
    historyChanged(exit.id);
    render();
  }
  state.waitingSince.delete(exit.id);
  updateBadge();
  if (state.menu?.kind === "approvals") render();
  if (exit.id.startsWith("shell:")) return tools.shellEnded(exit.id);
  if (exit.id.startsWith("login:")) {
    if (state.dialog?.id === exit.id) {
      state.dialog.finished = true;
      render();
    }
    return;
  }
  // Whatever moves the queue and the pipeline on is the host's own window's
  // to do; a window on another host only shows the end.
  if (isRemote) return;
  await applyKeepAwake();
  // A stage ending — a reviewer, a QA agent, a planner, a documentation
  // writer — cleanly or not: what it reported decides the task, and one
  // that reported nothing needs attention.
  const after = await attempt("pipeline_after_exit", { id: exit.id });
  if (after.ok && after.value?.length) await applyPipeline(after.value);
  const ended = anySession(exit.id);
  if (ended?.qa_of || ended?.review_of) return render();
  const projectId = ended?.project_id ?? state.projectId;
  // "Auto-run task queue": the queue carries on by itself in this project.
  if (state.projects.find((item) => item.id === projectId)?.auto_run_tasks) state.queues.add(projectId);
  const queued = state.queues.has(projectId);

  // A failure or a stop pauses the queue, and nothing resumes it but the user
  // asking again — including a restart. Hibernation is neither: the agent was
  // idle, and the queue carries on when its own task next finishes.
  if (!exit.clean) {
    if (exit.cause === "hibernated") return;
    // The project may retry a crashed task by itself, in the same
    // conversation, before anything pauses. A stop a person made is final.
    const retried = await attempt("task_auto_retry", { sessionId: exit.id, stopped: exit.cause === "stopped" });
    if (retried.ok && retried.value) {
      await reloadTasks();
      const task = findTask(retried.value);
      toast(t("“{task}” stopped unexpectedly. Retrying by itself ({attempt} of {max}).", { task: task?.title ?? "", attempt: task?.attempts ?? 1, max: task?.retries ?? 1 }));
      await runTask(retried.value, { by: null, background: true });
      return;
    }
    if (queued) {
      const task = (await call("planning_read", { projectId }))?.tasks?.find((item) => item.session_id === exit.id);
      state.queues.delete(projectId);
      pauseFor(projectId, task?.id, failureText(task?.last_error), task?.title);
      toast(t("The queue paused: “{task}” did not finish. See Tasks.", { task: task?.title ?? anySession(exit.id)?.title ?? "" }), "bad");
      await reloadTasks();
      render();
    }
    return;
  }

  // What a clean exit means is decided in the core, and it is asked on every
  // exit: a single task with automatic review set is handed on whether or not
  // a queue is running.
  const step = await call("queue_after_exit", { id: exit.id, clean: true });
  if (!step) return;
  if (step.kind === "superseded") {
    state.queues.delete(projectId);
    toast(t("The specification changed while the task ran. It is back in changes."), "bad");
    await loadPlanning();
    return render();
  }
  // The round is done: its "built" action carries a running queue on.
  if (step.kind === "advance") await applyPipeline(step.actions);
});

// ------------------------------------------------------------- file drop --

/// A path as a shell reads it back: bare when it is plainly safe, quoted
/// otherwise — single quotes on macOS and Linux, double quotes on Windows.
function shellQuote(path) {
  if (/^[\w@%+=:,./-]+$/.test(path)) return path;
  if (/Win/.test(navigator.platform)) return `"${path.replaceAll('"', '""')}"`;
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/// The session whose terminal is under a point of the window, if any.
function terminalAt(x, y) {
  const spot = document.elementFromPoint(x, y);
  const pane = spot?.closest("[data-pane]");
  if (pane) return state.panes[Number(pane.dataset.pane)] ?? null;
  return spot?.closest("#terminal-host") ? state.sessionId : null;
}

/// Files dropped onto a terminal are typed into it as quoted paths, as the
/// macOS app does, without pressing Enter.
const typed = (list) => `${list.map(shellQuote).join(" ")} `;

function dropPaths(paths, x, y) {
  // Onto a chat: images are attached, other paths go into its message box.
  const under = document.elementFromPoint(x, y);
  if (under?.closest(".start") && paths?.length) {
    composer.attachPaths("new", paths, typed).then(render);
    return true;
  }
  const chat = under?.closest("[data-chat]");
  if (chat && paths?.length) {
    dropFiles(chat.dataset.chat, paths, typed);
    return true;
  }
  const id = terminalAt(x, y);
  if (!id || !paths?.length) return false;
  if (!isRunning(id)) {
    toast(t("Start the session to drop files into it."));
    return false;
  }
  terminal.insert(id, typed(paths));
  return true;
}
window.convoyDrop = dropPaths;

/// A picture and words from the browser, into the message being written to the
/// session on screen. Nothing is sent: the user adds to it and sends it. Answers
/// why it could not, or null.
async function shareFromBrowser({ text, image }) {
  const id = state.sessionId;
  const item = id && anySession(id);
  if (item && viewOf(item) === "chat") {
    if (image) addImage(id, image);
    if (text) insertDraft(id, text);
    return null;
  }
  if (!item || !isRunning(id)) return "Start the session first, then add to its message.";
  if (image) {
    // An agent in a terminal takes a picture as the path to its file, and only
    // when that is pasted by itself.
    const saved = await attempt("attachment_save", { id, name: image.name, data: image.data });
    if (!saved.ok) return saved.error;
    terminal.insert(id, `${shellQuote(saved.value)} `);
  }
  if (text) terminal.insert(id, text);
  return null;
}

/// The same from a page in a window of its own, which has no session.
listenLocal("browser:share", async ({ payload }) => {
  const refused = await shareFromBrowser(payload.what);
  emitTo(payload.from, "browser:shared", { id: payload.id, refused }).catch(() => {});
});

async function wireFileDrop() {
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWebview().onDragDropEvent(async ({ payload }) => {
      if (payload.type !== "drop") return;
      // The position is in the screen's pixels; the page's are larger by the
      // window's zoom as well. The monitor's scale is asked of the window, not
      // read from devicePixelRatio, which WebView2 multiplies by the zoom and
      // WebKit does not.
      const screen = await getCurrentWindow().scaleFactor().catch(() => window.devicePixelRatio || 1);
      const scale = screen * uiZoom();
      dropPaths(payload.paths, payload.position.x / scale, payload.position.y / scale);
    });
  } catch {
    /* no native window, as under the UI tests */
  }
}

// ------------------------------------------------------------- bootstrap --

// The window asks before it takes the agents with it.
await listen("window:closing", ({ payload }) =>
  openModal({ kind: "quit", running: Number(payload) || 1 }),
);
// A newer version, downloaded in the background and waiting for a restart.
await listen("update:ready", ({ payload }) => {
  state.update = payload;
  render();
});

try {
  await terminal.wire();
  fleet.wire(app, { toast });
  applyZoom();
  if (!isRemote) wireFileDrop();
  if (isRemote) document.title = `Convoy — ${remoteName || t("Server")}`;
  await loadSettings();
  applyTheme();
  // A shipped font is drawn once loaded; terminals opened before then are
  // measured again with it.
  applyMonoFont().then(() => terminal.applySettings());
  await loadWorkspace({ required: true });
  await remote.start();
  // The sidebar folds each task's sessions into one row.
  await loadAllTasks();
  // The accounts under the limits need them.
  await loadProfiles();
  // Agents reached through ACP, for the pickers; probing them is slow, so
  // the window does not wait.
  // The registry brings their icons; read after, then the list again.
  loadAcpAgents()
    .then(() => loadAcpRegistry())
    .then(() => loadAcpAgents(true))
    .then(renderAside, () => {});
  // For Settings, and an update that arrived before the window listened.
  getVersion().then((version) => {
    state.version = version;
    renderAside();
  }, () => {});
  if (!isRemote) {
    attempt("update_status").then((result) => {
      if (result.ok && result.value) {
        state.update = result.value;
        renderAside();
      }
    });
  }
  // The window opens on Home, and with no project chosen on the start page.
  // A first run shows what is still to set up.
  if (state.projects.length) state.allProjects ? openStart(null) : openHome();
  else loadSetup().then(render);
  // The drivers — the agents' hooks, the pipeline, the task import, keeping
  // the machine awake — are the host's own window's. A window on another host
  // would run them a second time.
  if (!isRemote) {
    await applyKeepAwake();
    setInterval(monitorTick, 2000);
    setInterval(pipelineTick, 2000);
    setInterval(intakeTick, 60000);
    setTimeout(intakeTick, 10000);
    // Watched pull requests: each is read every two minutes at most.
    setInterval(pullRequests.tick, 30000);
    setTimeout(pullRequests.tick, 15000);
    setInterval(applyKeepAwake, 10000);
  }
  refreshLimits(false);
  if (!isRemote) setInterval(() => refreshLimits(false), 60000);
  scheduleGitPolling();
  pullRequests.loadSummaries().then(renderAside);
  loadActivity();
  setInterval(loadActivity, 5000);
  setInterval(tickTimes, 1000);
  // What each running terminal shows is kept every few seconds.
  setInterval(() => {
    terminal.snapshotRunning();
    for (const id of state.running) if (viewOf(anySession(id)) === "chat") chatSnapshot(id);
  }, 4000);
  await listen("chat:event", ({ payload }) => onChatEvent(payload));
  // Approvals asked before this window listened — a reload, or a session it
  // never opened — are still waiting in the backend.
  await adoptWaiting();
  // How long each has waited, kept current while the inbox is open.
  setInterval(() => state.menu?.kind === "approvals" && render(), 30000);
  // The backend found a Codex id or a pull request in an agent's output.
  // A manager started a helper from its shell: a new session, already running.
  await listen("session:spawned", () => loadWorkspace());
  // An agent outside Convoy called it over MCP for the first time.
  await listen("mcp:ask", ({ payload }) => mcp.ask(payload));
  // A preview printed its address, or stopped.
  await listen("preview:changed", ({ payload }) => (isRemote ? preview.changed(payload) : browser.appChanged()));
  // A spending limit is near, or reached: a task stopped, or a queue paused.
  await listen("budget:alarm", async ({ payload }) => {
    toast(payload.reason, payload.over ? "error" : undefined);
    if (payload.over) await loadWorkspace();
  });
  // Worktrees nobody needs any more went, to free the space.
  await listen("worktrees:cleaned", async ({ payload }) => {
    const text = cleanedLabel(payload);
    if (!isRemote && !document.hasFocus() && state.settings.notifications) await showDesktop({ title: t("Clean up worktrees"), body: text });
    toast(text);
    await loadWorkspace();
  });
  await listen("sessions:archived", async ({ payload }) => {
    toast(t("Moved to the archive: {sessions} not used for a while", { sessions: plural(payload, "session") }));
    await loadWorkspace();
    await loadSessions();
  });
  // An automation ran, was skipped or finished: its list is redrawn, and a
  // finished run is told as a notification.
  await automations.load();
  await listen("automation:changed", () => automations.reload());
  await skills.load();
  await listen("skills:changed", () => skills.reload());
  // Fresher usage numbers, after a scan or a change of prices: the Usage
  // page, and what each session has spent.
  await listen("usage:updated", () => {
    loadSpend();
    if (state.page === "usage") usage.load();
  });
  await loadSpend();
  // A session at work spends as it goes; its figure is read again now and
  // then (the backend rescans at most once a minute).
  setInterval(() => state.running.length && loadSpend(), 120000);
  await listen("automation:finished", async ({ payload }) => {
    notifyAutomation(payload);
    await loadWorkspace();
    await automations.reload();
  });
  await listen("session:changed", async () => {
    // A device started or stopped an agent: what runs is read again.
    await quietly(async () => {
      await loadWorkspace();
      if (state.tab === "tasks") await loadPlanning();
      // A new reviewer or QA agent folds under its task.
      if (state.allTasks) await loadAllTasks();
    });
    renderAside();
  });
  // A QA run moved on: a check ended, or the run started or settled.
  for (const name of ["task:qa", "task:qa-check"]) {
    await listen(name, async ({ payload }) => {
      await reloadTasks();
      refreshTaskDialog(Array.isArray(payload) ? payload[0] : payload);
      render();
    });
  }
  // A push to a tracker finished: the task's sync chip changes.
  await listen("task:sync", async () => {
    if (state.tab === "tasks" || state.taskScope === "all") await reloadTasks();
    render();
  });
  // A task changed somewhere: here, on a device, in the queue or the pipeline.
  // Bursts are read once.
  let tasksTimer = null;
  await listen("tasks:changed", ({ payload }) => {
    const shown = state.taskScope === "all" || state.allTasks || payload?.projectIds?.includes(state.projectId);
    if (!shown) return;
    clearTimeout(tasksTimer);
    tasksTimer = setTimeout(reloadTasks, 150);
  });
  // The welcome screen links to the macOS app's workspace when there is one;
  // it is never offered unasked.
  if (!state.projects.length && !isRemote) checkMacImport().then(render);
  started = true;
} catch (error) {
  fatal(error?.stack ?? String(error));
}

// Projects are reordered by dragging one onto another, within its group.
let draggedProject = null;
app.addEventListener("dragstart", (event) => {
  const row = event.target.closest?.("[data-project-drag]");
  if (!row) return;
  draggedProject = row.dataset.projectDrag;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", draggedProject);
});
app.addEventListener("dragover", (event) => {
  const row = event.target.closest?.("[data-project-drag]");
  if (!row || !draggedProject) return;
  event.preventDefault();
  for (const other of app.querySelectorAll(".project-row--drop")) other.classList.remove("project-row--drop");
  if (row.dataset.projectDrag !== draggedProject) row.classList.add("project-row--drop");
});
app.addEventListener("drop", (event) => {
  const row = event.target.closest?.("[data-project-drag]");
  if (!row || !draggedProject) return;
  event.preventDefault();
  const id = draggedProject;
  draggedProject = null;
  if (row.dataset.projectDrag !== id) placeProject(id, row.dataset.projectDrag);
});
app.addEventListener("dragend", () => {
  draggedProject = null;
  for (const other of app.querySelectorAll(".project-row--drop")) other.classList.remove("project-row--drop");
});

// Tasks move between statuses by dragging a board card onto a column or a
// list row onto a group. Pointer events rather than HTML5 drag and drop:
// WebKit will not drag a <button>, and the webview's own file drop handler
// takes drops before the page sees them.
let taskDrag = null;
/// A card held at the board's edge scrolls it, to reach the columns past it.
function edgeScroll() {
  const board = taskDrag?.ghost && app.querySelector(".board--phases");
  if (!board) return;
  const { left, right } = board.getBoundingClientRect();
  const [x] = taskDrag.at;
  board.scrollLeft += x > right - 40 ? 10 : x < left + 40 ? -10 : 0;
  markTaskDrop();
  requestAnimationFrame(edgeScroll);
}
const taskDropAt = (x, y) => document.elementFromPoint(x, y)?.closest("[data-task-column]");
function clearTaskDrop() {
  for (const other of app.querySelectorAll(".board__column--drop")) other.classList.remove("board__column--drop");
}
function markTaskDrop() {
  clearTaskDrop();
  taskDropAt(...taskDrag.at)?.classList.add("board__column--drop");
}
function endTaskDrag() {
  if (!taskDrag) return;
  taskDrag.ghost?.remove();
  taskDrag.item.classList.remove("task-dragging");
  document.body.classList.remove("is-dragging-task");
  clearTaskDrop();
  taskDrag = null;
}
app.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const item = event.target.closest?.("[data-task-card]");
  if (!item || event.target.closest(".task-row__actions")) return;
  taskDrag = { id: item.dataset.taskCard, item, x: event.clientX, y: event.clientY, ghost: null };
});
window.addEventListener("pointermove", (event) => {
  if (!taskDrag) return;
  if (!taskDrag.ghost) {
    if (Math.hypot(event.clientX - taskDrag.x, event.clientY - taskDrag.y) < 5) return;
    const box = taskDrag.item.getBoundingClientRect();
    const ghost = taskDrag.item.cloneNode(true);
    ghost.classList.add("task-ghost");
    ghost.removeAttribute("data-task");
    ghost.removeAttribute("data-task-card");
    ghost.style.width = `${box.width}px`;
    document.body.append(ghost);
    Object.assign(taskDrag, { ghost, dx: taskDrag.x - box.left, dy: taskDrag.y - box.top });
    taskDrag.item.classList.add("task-dragging");
    document.body.classList.add("is-dragging-task");
    requestAnimationFrame(edgeScroll);
  }
  taskDrag.at = [event.clientX, event.clientY];
  taskDrag.ghost.style.transform = `translate(${event.clientX - taskDrag.dx}px, ${event.clientY - taskDrag.dy}px)`;
  markTaskDrop();
});
window.addEventListener("pointerup", (event) => {
  if (!taskDrag) return;
  const { id, ghost } = taskDrag;
  const column = ghost && taskDropAt(event.clientX, event.clientY);
  endTaskDrag();
  if (!ghost) return;
  justDropped = true;
  if (column) moveTask(id, column.dataset.taskColumn);
});
// The click that follows a drop must not open the task. Any later press
// clears this, so a drop that ends without a click swallows nothing; nor does
// it swallow Enter on a card, a click with no presses in `detail`.
let justDropped = false;
window.addEventListener("pointerdown", () => (justDropped = false), { capture: true });
window.addEventListener(
  "click",
  (event) => {
    if (!justDropped || !event.detail) return;
    justDropped = false;
    event.stopPropagation();
    event.preventDefault();
  },
  { capture: true },
);
window.addEventListener("pointercancel", endTaskDrag);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && taskDrag?.ghost) endTaskDrag();
});

// Tabs are reordered by dragging: the tab follows the pointer down the column
// and a marker shows where it lands. Pointer events rather than HTML5 drag
// and drop, for the reasons the task board gives, and because the column
// re-renders while an agent works — the drag keeps only ids and finds the
// tabs again on every move.
let tabDrag = null;
const TAB_LISTS = ".vtabs__list";
const tabEls = () => [...app.querySelectorAll(".vtabs__list [data-tab-open]")];
function clearTabDrop() {
  for (const other of app.querySelectorAll(".tab-item--drop, .tab-item--drop-after")) {
    other.classList.remove("tab-item--drop", "tab-item--drop-after");
  }
}
/// Where the dragged tab would land: its index among the other tabs.
/// `at` is the pointer's y.
function tabDropIndex(at) {
  const others = tabEls().filter((el) => el.dataset.tabOpen !== tabDrag.id);
  let index = others.findIndex((el) => {
    const box = el.getBoundingClientRect();
    return at < box.top + box.height / 2;
  });
  if (index < 0) index = others.length;
  return { index, others };
}
function endTabDrag() {
  if (!tabDrag) return;
  tabDrag.ghost?.remove();
  document.body.classList.remove("is-dragging-tab");
  for (const el of app.querySelectorAll(".tab-item--dragging")) el.classList.remove("tab-item--dragging");
  clearTabDrop();
  tabDrag = null;
}
app.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const tab = event.target.closest?.("[data-tab-open]");
  if (!tab?.closest(TAB_LISTS) || event.target.closest(".tab-item__close")) return;
  tabDrag = { id: tab.dataset.tabOpen, y: event.clientY, ghost: null };
});
window.addEventListener("pointermove", (event) => {
  if (!tabDrag) return;
  if (!tabDrag.ghost) {
    if (Math.abs(event.clientY - tabDrag.y) < 5) return;
    const tab = tabEls().find((el) => el.dataset.tabOpen === tabDrag.id);
    if (!tab) return endTabDrag();
    const box = tab.getBoundingClientRect();
    const ghost = tab.cloneNode(true);
    ghost.classList.add("tab-ghost");
    ghost.removeAttribute("data-tab-open");
    for (const el of ghost.querySelectorAll("[data-tab-close]")) el.removeAttribute("data-tab-close");
    ghost.style.width = `${box.width}px`;
    ghost.classList.add("tab-ghost--vertical");
    ghost.style.left = `${box.left}px`;
    ghost.style.top = "0px";
    document.body.append(ghost);
    Object.assign(tabDrag, { ghost, dy: tabDrag.y - box.top });
    document.body.classList.add("is-dragging-tab");
  }
  const list = app.querySelector(".vtabs__list")?.getBoundingClientRect();
  let top = event.clientY - tabDrag.dy;
  if (list) top = Math.max(list.top, Math.min(top, list.bottom - tabDrag.ghost.offsetHeight));
  tabDrag.ghost.style.transform = `translateY(${top}px)`;
  for (const el of tabEls()) el.classList.toggle("tab-item--dragging", el.dataset.tabOpen === tabDrag.id);
  const { index, others } = tabDropIndex(event.clientY);
  clearTabDrop();
  if (index < others.length) others[index].classList.add("tab-item--drop");
  else others.at(-1)?.classList.add("tab-item--drop-after");
});
window.addEventListener("pointerup", (event) => {
  if (!tabDrag) return;
  const { id, ghost } = tabDrag;
  // The index is among the tabs on screen; moveTab takes one among all the
  // others, which differ when a folded project hides some.
  const drop = ghost && tabDropIndex(event.clientY);
  let target = drop?.index;
  if (drop && drop.others.length) {
    const others = state.tabs.filter((tab) => tab !== id);
    target =
      drop.index < drop.others.length
        ? others.indexOf(drop.others[drop.index].dataset.tabOpen)
        : others.indexOf(drop.others.at(-1).dataset.tabOpen) + 1;
  }
  endTabDrag();
  if (!ghost) return;
  justDropped = true;
  if (target !== state.tabs.indexOf(id)) moveTab(id, target);
});

// A project's header drags its whole group to another place among the
// projects. A press that does not move is a click, which folds the group.
let groupDrag = null;
function groupDropTarget(at) {
  const others = [...app.querySelectorAll("[data-group-key]")].filter(
    (el) => el.dataset.groupKey !== groupDrag.key && el.dataset.groupKey !== PINNED && el.closest(TAB_LISTS),
  );
  const before = others.find((el) => {
    const box = el.getBoundingClientRect();
    return at < box.top + box.height / 2;
  });
  return { before, last: others.at(-1) };
}
function clearGroupDrop() {
  for (const el of app.querySelectorAll(".tab-drop-group, .tab-drop-group--after")) el.classList.remove("tab-drop-group", "tab-drop-group--after");
}
function endGroupDrag() {
  if (!groupDrag) return;
  clearGroupDrop();
  document.body.classList.remove("is-dragging-tab");
  for (const el of app.querySelectorAll(".tab-group--dragging")) el.classList.remove("tab-group--dragging");
  groupDrag = null;
}
app.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const header = event.target.closest?.("[data-tab-group]");
  if (!header?.closest(TAB_LISTS)) return;
  groupDrag = { key: header.dataset.tabGroup, y: event.clientY, moved: false };
});
window.addEventListener("pointermove", (event) => {
  if (!groupDrag) return;
  const at = event.clientY;
  if (!groupDrag.moved) {
    if (Math.abs(at - groupDrag.y) < 5) return;
    groupDrag.moved = true;
    document.body.classList.add("is-dragging-tab");
  }
  for (const el of app.querySelectorAll("[data-tab-group]")) el.classList.toggle("tab-group--dragging", el.dataset.tabGroup === groupDrag.key);
  const { before, last } = groupDropTarget(at);
  clearGroupDrop();
  if (before) before.classList.add("tab-drop-group");
  else last?.classList.add("tab-drop-group--after");
});
window.addEventListener("pointerup", (event) => {
  if (!groupDrag) return;
  const { key, moved } = groupDrag;
  const { before } = moved ? groupDropTarget(event.clientY) : {};
  endGroupDrag();
  if (!moved) return;
  justDropped = true;
  const order = moveGroup(state.tabs, tabKey, key, before ? before.dataset.groupKey : null);
  if (order === state.tabs) return;
  state.tabs = order;
  saveTabs();
  render();
});
window.addEventListener("pointercancel", endGroupDrag);

// The vertical tab column is as wide as it is dragged, kept per machine. The
// drag sets the width straight on the shell; only letting go saves it.
let columnDrag = null;
app.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !event.target.closest?.("[data-vtabs-resize]")) return;
  event.preventDefault();
  columnDrag = { x: event.clientX, width: state.tabColumnWidth, right: columnRight() };
  document.body.classList.add("is-resizing-column");
});
window.addEventListener("pointermove", (event) => {
  if (!columnDrag) return;
  const moved = event.clientX - columnDrag.x;
  state.tabColumnWidth = clampTabColumn(columnDrag.width + (columnDrag.right ? -moved : moved));
  app.querySelector(".shell")?.style.setProperty("--vtabs-width", `${state.tabColumnWidth}px`);
});
const endColumnDrag = () => {
  if (!columnDrag) return;
  columnDrag = null;
  document.body.classList.remove("is-resizing-column");
  saveTabColumn();
  justDropped = true;
};
window.addEventListener("pointerup", endColumnDrag);
window.addEventListener("pointercancel", endColumnDrag);
window.addEventListener("pointercancel", endTabDrag);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && tabDrag?.ghost) endTabDrag();
});

// Right-click on a project or a session in the sidebar opens its menu.
app.addEventListener("contextmenu", (event) => {
  const group = event.target.closest("[data-tab-group]");
  if (group) {
    event.preventDefault();
    state.menu = { kind: "tab-group", id: group.dataset.tabGroup, x: event.clientX, y: event.clientY };
    return render();
  }
  const tab = event.target.closest("[data-tab-open]");
  if (tab) {
    event.preventDefault();
    state.menu = { kind: "tab", id: tab.dataset.tabOpen, x: event.clientX, y: event.clientY };
    return render();
  }
  const task = event.target.closest("[data-task-menu]");
  if (task) {
    event.preventDefault();
    return openContextMenu("task", task.dataset.taskMenu, event.clientX, event.clientY);
  }
  const session = event.target.closest("[data-menu-session]");
  const owner = event.target.closest("[data-menu-project]");
  if (!session && !owner) return;
  event.preventDefault();
  if (session) return openContextMenu("session", session.dataset.menuSession, event.clientX, event.clientY);
  return openContextMenu("project", owner.dataset.menuProject, event.clientX, event.clientY);
});

// Clicking inside a pane focuses it — its session becomes the one the bars
// and tabs describe. Buttons in the pane do their own thing.
app.addEventListener("mousedown", (event) => {
  const pane = event.target.closest?.("[data-pane]");
  if (!pane || event.target.closest("button")) return;
  focusPane(Number(pane.dataset.pane));
});
