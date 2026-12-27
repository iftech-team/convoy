// Every screen. Markup built from state; nothing here calls the backend.

import { docMenu } from "./views-docs.js";
import { conversationKey, historySection, lastActive, pickBox, shownConversations, when } from "./views-history.js";
import { compact, money, whole } from "./views-usage.js";
import { agentIcon, appMark, icons, projectIcon, projectTint } from "./icons.js";
import {
  button,
  menuItem,
  choice,
  empty,
  escape,
  group,
  plural,
  segmented,
  setting,
  toggle,
} from "./ui.js";
import { formatDate, language, t } from "./i18n.js";
import { agentName } from "./task-defaults.js";
import { activeAccount, anySession, chatOffered, currentTab, filesPage, isProjectTab, isRunning, phaseOf, PINNED, project, PROJECT_TAB, session, sessionState, state, tabsGrouped, tabsVertical } from "./state.js";
import { groupTabs, visibleTabs } from "./tab-groups.js";
import { sessionLabel, sessionTone, sleptBy } from "./session-state.js";
import { stageIndex } from "./stages.js";
import { agentLine, runnable, taskFiltersMenu } from "./views-planning.js";
import { stageMenu } from "./stage-picker.js";
import { composeMenu } from "./composer.js";
import { movable, STEPS } from "./phase.js";
import { pausedBox, shownAsTranscript, viewOf } from "./views-chat.js";
import { fileMenu, filesMenu } from "./views-files.js";
import { approvalsPanel, inboxItems } from "./views-inbox.js";
import { helperActivity } from "./views-helpers.js";
import { automationActivity } from "./views-automations.js";
import { gettingStarted } from "./views-home.js";
import { isRemote, remoteHost, remoteName } from "./transport.js";
import { runReason, since, startTimes } from "./running.js";
import { fleetEnabled } from "./views-fleet.js";
import { binding, label } from "./shortcuts.js";

// Home says what waits and works in the project. Tasks come next: they are
// what Convoy is for. Sessions are the agents'
// runs underneath, there to open when one needs a closer look.
const TABS = [
  ["home", "Home"],
  ["tasks", "Tasks"],
  ["sessions", "Sessions"],
  ["docs", "Docs"],
  ["automations", "Automations"],
];

/// The steps this project's tasks go through, from what the project list
/// carries: the Tasks filters say them beside the way to change them.
export const flowSteps = (project) =>
  [
    project?.plan_first_default && "Plan",
    "Build",
    project?.review_auto && "Review",
    project?.qa_auto && "Test",
    project?.task_mode === "pr" ? "Pull request" : project?.task_mode === "push" ? "Push" : null,
  ].filter(Boolean);

// ---------------------------------------------------------------- sidebar --

/// "Show in Finder" on a Mac, the file manager's own name elsewhere.
export const revealLabel = () =>
  /Mac/.test(navigator.platform)
    ? t("Show in Finder")
    : /Win/.test(navigator.platform)
      ? t("Show in Explorer")
      : t("Show in Files");

/// The dot beside a session, titled with its state.
function stateDot(item, running = item.running) {
  const now = sessionState(item, !!running);
  return `<span class="dot dot--${sessionTone(now)}" title="${escape(t(sessionLabel(now)))}"></span>`;
}

/// When each session was last touched, in ms: made, written to, or named by
/// the activity feed. 0 when nothing says.
function touchedAt() {
  const seen = new Map();
  for (const event of state.activity ?? []) {
    if (event.session_id && !seen.has(event.session_id)) seen.set(event.session_id, Date.parse(event.at) || 0);
  }
  return (item) => Math.max(Date.parse(item.created_at) || 0, seen.get(item.id) ?? 0, lastActive(item) ?? 0);
}

/// The time at the end of a sidebar row: how long ago today, the hour
/// yesterday, the date before that.
function shortTime(at, now = Date.now()) {
  if (!at) return "";
  const days = daysAgo(at, now);
  if (days === 1) return formatDate(at, { hour: "numeric", minute: "2-digit" });
  if (days > 1) return formatDate(at, { day: "numeric", month: "short" });
  const minutes = Math.max(0, Math.floor((now - at) / 60000));
  return minutes < 1 ? t("now") : minutes < 60 ? t("{count} min", { count: minutes }) : t("{hours} h", { hours: Math.floor(minutes / 60) });
}

/// A session in the sidebar: its state, its title, and how long ago it was
/// touched, or that it waits for you, or whose it is when that is another
/// project.
function sideSession(item, at, child = false, name = item.title, line = "") {
  const now = sessionState(item);
  const away = item.project_id !== state.projectId && item.pinned ? state.projects.find((other) => other.id === item.project_id)?.title : null;
  return `
    <div class="side-session${child ? " side-session--child" : ""}" data-menu-session="${escape(item.id)}">
      <button class="side-session__open" data-open="${escape(item.id)}" aria-current="${item.id === state.sessionId && !state.page}"
              title="${escape([item.title, away, t(sessionLabel(now)), item.notes].filter(Boolean).join(" · "))}">
        ${stateDot(item)}
        <span class="side-session__title">${escape(name)}</span>
        <span class="side-session__meta">${line ? "" : escape(now === "needs_you" ? t("waits") : away || shortTime(at))}</span>
        ${line}
      </button>
      <button class="side-session__more" data-session-more="${escape(item.id)}"
              title="${escape(t("Actions for {name}", { name: item.title }))}">${icons.more}</button>
    </div>`;
}

/// How many rows a list shows before the rest is behind a link: a project
/// alone, and each project when all of them are listed.
const SIDE_ROWS = 40;
const SIDE_ROWS_EACH = 6;

/// Sessions as the sidebar draws them, newest first, a helper under the
/// manager that started it, and a task's sessions together under its name,
/// where the newest of them would be. `tasks`: sessionId → { task, stage }.
function sideRows(items, touched, limit, tasks = new Map()) {
  const live = (item) => (isRunning(item.id) ? 1 : 0);
  const sorted = [...items].sort((a, b) => live(b) - live(a) || touched(b) - touched(a));
  const known = new Set(items.map((item) => item.id));
  const taskOf = (id) => tasks.get(id)?.task;
  const under = (item) => item.parent_id !== item.id && known.has(item.parent_id) && taskOf(item.id) === taskOf(item.parent_id);
  // Under its task a session goes by its step, unless it has a name of its own.
  const name = (item) => {
    const { task, stage } = tasks.get(item.id) ?? {};
    return stage && (item.title === task.title || item.title.endsWith(`: ${task.title}`)) ? t(STEPS.find(([key]) => key === stage)[1]) : item.title;
  };
  const row = (item, child, title, line) =>
    sideSession(item, touched(item), child, title, line) + sorted.filter((other) => other.parent_id === item.id && under(other)).map((other) => row(other, true, title && name(other))).join("");
  const units = new Map();
  for (const item of sorted) {
    if (under(item)) continue;
    const key = taskOf(item.id) ?? item;
    units.set(key, [...(units.get(key) ?? []), item]);
  }
  return [...units]
    .slice(0, limit)
    .map(([key, roots]) => {
      // One session named as its task says it all.
      if (key === roots[0] || (roots.length === 1 && key.title === roots[0].title)) return row(roots[0], false, undefined, key === roots[0] ? "" : sideLine(key));
      return sideTask(key, sorted.filter((item) => taskOf(item.id) === key), roots.map((item) => row(item, true, name(item))).join(""));
    })
    .join("");
}

/// Under a task's name while an agent works on it or asks: who does what.
function sideLine(task) {
  const phase = phaseOf(task);
  return phase.phase === "working" || (phase.phase === "needs_you" && phase.tone === "review") ? agentLine(task, phase) : "";
}

/// A task over its sessions: a press folds them away, and then it says how
/// many they are, and that one waits or runs unless its line does.
function sideTask(task, items, rows) {
  const key = `task:${task.id}`;
  const folded = state.collapsed.has(key);
  const line = sideLine(task);
  const waits = items.find((item) => sessionState(item) === "needs_you");
  const busy = waits ?? (line ? null : items.find((item) => isRunning(item.id)));
  const current = folded && !state.page && items.some((item) => item.id === state.sessionId);
  return `
    <button class="side-task${current ? " side-task--current" : ""}" data-expand="${escape(key)}" data-task-menu="${escape(task.id)}" aria-expanded="${!folded}" title="${escape(task.title)}">
      ${folded ? icons.chevronRight : icons.chevronDown}
      <span class="side-session__title">${escape(task.title)}</span>
      ${folded ? `${busy ? stateDot(busy) : ""}<span class="side-session__meta">${waits ? escape(t("waits")) : items.length}</span>` : ""}
      ${line}
    </button>
    ${folded ? "" : `<div class="side-task__rows">${rows}</div>`}`;
}

/// Each session's task and step. A helper with no task of its own is with
/// its manager's.
function sideTasks() {
  const tasks = knownTasks();
  const sessions = new Map([...state.allSessions, ...state.sessions].map((item) => [item.id, item]));
  const index = stageIndex([...tasks.values()], [...sessions.values()]);
  const found = new Map();
  for (const item of sessions.values()) {
    for (let at = item, depth = 0; at && depth < 12; at = sessions.get(at.parent_id), depth++) {
      const { taskId, stage } = index.get(at.id) ?? {};
      if (!tasks.has(taskId)) continue;
      found.set(item.id, { task: tasks.get(taskId), stage: at === item ? stage : null });
      break;
    }
  }
  return found;
}

/// The sidebar's list: one project's sessions by day, or every project's
/// under its name.
function sideList() {
  const touched = touchedAt();
  const tasks = sideTasks();
  const caption = (name) => `<div class="side-caption">${escape(name)}</div>`;
  // Pinned ones are at hand from every project, as they were pinned to be.
  const pinned = state.projects.flatMap((item) => sessionsOf(item.id)).filter((item) => item.pinned);
  const top = pinned.length ? `${caption(t("Pinned"))}${sideRows(pinned, touched, SIDE_ROWS)}` : "";
  const rest = (id) => sessionsOf(id).filter((item) => !item.pinned);
  if (state.allProjects) {
    return top + state.projects
      .map((item) => [item, rest(item.id)])
      .map(
        ([item, items]) => `
        <button class="side-caption side-caption--project" data-project="${escape(item.id)}" data-menu-project="${escape(item.id)}" aria-current="${onProjectPage(item.id) ? "page" : "false"}" title="${escape(item.path)}">
          ${projectIcon(item)}<span>${escape(item.title)}</span>${items.length > SIDE_ROWS_EACH ? `<span class="side-caption__count">${items.length}</span>` : ""}
        </button>
        ${sideRows(items, touched, SIDE_ROWS_EACH, tasks)}`,
      )
      .join("");
  }
  if (!project()) return top;
  const items = rest(state.projectId);
  const days = [["Today", []], ["Yesterday", []], ["Last 7 days", []], ["Earlier", []]];
  // A task's sessions are together on the day of the newest.
  const newest = new Map();
  const daysOf = (item) => (isRunning(item.id) ? 0 : touched(item) ? daysAgo(touched(item)) : Infinity);
  for (const item of items) {
    const task = tasks.get(item.id)?.task;
    if (task) newest.set(task, Math.min(newest.get(task) ?? Infinity, daysOf(item)));
  }
  for (const item of items) {
    const ago = newest.get(tasks.get(item.id)?.task) ?? daysOf(item);
    days[ago < 1 ? 0 : ago < 2 ? 1 : ago < 8 ? 2 : 3][1].push(item);
  }
  let left = SIDE_ROWS;
  return (
    top +
    days
      .filter(([, group]) => group.length && left > 0)
      .map(([name, group]) => {
        const rows = sideRows(group, touched, left, tasks);
        left -= group.length;
        return `${caption(t(name))}${rows}`;
      })
      .join("") +
    (left < 0 ? `<button class="side-all" data-tab="sessions">${escape(t("All sessions: {count}", { count: sessionsOf(state.projectId).length }))}</button>` : "")
  );
}

/// A project's sessions, for its row's dot: the selected project's come
/// from its own, fresher list.
function sessionsOf(id) {
  const source = id === state.projectId ? state.sessions : state.allSessions;
  return source.filter((entry) => entry.project_id === id && !entry.archived);
}

/// The second line of a detailed project row: its branch and changes, or
/// how many sessions it has when it is not a repository.
function projectDetail(item) {
  const git = state.settings.git_status === false ? null : state.projectGit.get(item.id);
  if (git) return `⎇ ${git.branch} · ${git.changed_files ? t("{count} changed", { count: git.changed_files }) : t("clean")}`;
  return plural(item.sessions, "session");
}

/// Every task the window has loaded, this project's freshest.
function knownTasks() {
  const tasks = new Map();
  for (const task of [...(state.allTasks ?? []), ...(state.planning?.tasks ?? [])]) tasks.set(task.id, task);
  return tasks;
}

/// The task a session belongs to, if any.
export const taskOfSession = (id) => {
  const stage = stageIndex([...knownTasks().values()], [...state.allSessions, ...state.sessions]).get(id);
  return stage ? { ...stage, task: knownTasks().get(stage.taskId) } : null;
};


const daysAgo = (at, now = Date.now()) => Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 86400000);

/// Too narrow for a sidebar beside the page: it opens over it instead.
export const narrow = () => window.matchMedia("(max-width: 900px)").matches;
export const sidebarShown = () => (narrow() ? !!state.sidebarOver : !state.sidebarHidden);

/// A title with its shortcut, as the window's own buttons say it.
const titled = (name, action) => (binding(action) ? `${name}, ${label(binding(action))}` : name);

const needing = (name, count) => (count ? `${name} · ${plural(count, "needs you", "need you")}` : name);

/// The window's own buttons. They keep their place at the top left whether the
/// sidebar is there or not: the page's bar moves over for them (`shell--nosidebar`).
export function nav() {
  const tool = (icon, action, title, { on = false, off = false, dot = false } = {}) => `
    <button class="nav__button${dot ? " nav__button--dot" : ""}" data-action="${action}" title="${escape(title)}" aria-label="${escape(title)}"
            ${on ? 'aria-pressed="true"' : ""} ${off ? "disabled" : ""}>${icons[icon]}</button>`;
  const home = ["home", "dashboard"].includes(state.page);
  // What waits and is not in the list below, where its own row says so, nor on
  // the line at the bottom.
  const hidden = sidebarShown() || state.operator ? 0 : inboxItems().length;
  // A project has its Home among its sections: only all of them need a button.
  const all = state.allProjects || !project();
  return `
    <div class="nav">
      ${tool("sidebar", "toggle-sidebar", sidebarShown() ? titled(t("Hide sidebar"), "sidebar") : needing(titled(t("Show sidebar"), "sidebar"), all ? 0 : hidden), { dot: !all && hidden })}
      ${all ? tool("home", "home", needing(titled(t("Home"), "home"), hidden), { on: home, dot: hidden && !home }) : ""}
      ${tool("arrowLeft", "go-back", titled(t("Back"), "back"), { off: !state.trail.back.length })}
      ${tool("arrowRight", "go-forward", titled(t("Forward"), "forward"), { off: !state.trail.forward.length })}
    </div>`;
}

/// Every project as a row: folders, groups, their order and their menus. It
/// is the project switcher's list, and an operator's sidebar.
function projectTree() {
  const groups = new Map();
  const loose = [];
  // As on macOS, a project found inside a folder sits under that folder's
  // row.
  const known = new Set(state.projects.map((item) => item.id));
  const nested = (item) => item.parent_id && known.has(item.parent_id) && item.parent_id !== item.id;
  const children = new Map();
  for (const item of state.projects) {
    if (!nested(item)) continue;
    if (!children.has(item.parent_id)) children.set(item.parent_id, []);
    children.get(item.parent_id).push(item);
  }
  for (const item of state.projects) {
    if (nested(item)) continue;
    if (item.group) {
      if (!groups.has(item.group)) groups.set(item.group, []);
      groups.get(item.group).push(item);
    } else {
      loose.push(item);
    }
  }

  if (state.settings.sort_projects) {
    const byName = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
    loose.sort(byName);
    for (const items of groups.values()) items.sort(byName);
    for (const items of children.values()) items.sort(byName);
  }

  const waitingIn = (items) => items.flatMap((item) => sessionsOf(item.id)).filter((entry) => entry.running && state.agentState.get(entry.id) === "waiting").length;
  // Folded away, a project that waits is still said by what hides it.
  const family = (item, depth = 0) => [item, ...(depth < 12 ? (children.get(item.id) ?? []).flatMap((kid) => family(kid, depth + 1)) : [])];
  const waits = (count) => `<span class="project-row__count${state.operator ? " project-row__count--waits" : ""}">${escape(plural(count, "waiting"))}</span>`;

  const row = (item, depth = 0) => {
    const current = item.id === state.projectId && (state.operator ? !state.page || state.page === "project" : !state.allProjects);
    // A project is one row: its sessions are on its Sessions page, in the
    // tabs and on Home. A folder still folds away the projects inside it.
    const sessions = sessionsOf(item.id);
    const kids = depth < 12 ? (children.get(item.id) ?? []) : [];
    const foldable = kids.length > 0;
    const expanded = foldable && !state.collapsed.has(item.id);
    // A second line with no branch to show has the count already.
    const counted = state.settings.compact_sidebar === false && !state.projectGit.get(item.id);
    const waiting = waitingIn(state.operator && foldable && !expanded ? family(item) : [item]);
    return `
      <div class="project-row${current ? " project-row--current" : ""}"
           data-menu-project="${escape(item.id)}"
           ${state.settings.sort_projects ? "" : `draggable="true" data-project-drag="${escape(item.id)}"`}>
        <button class="project-row__chevron" data-expand="${escape(item.id)}"
                title="${escape(expanded ? t("Collapse") : t("Expand"))}"
                ${foldable ? "" : 'style="visibility:hidden"'}>
          ${expanded ? icons.chevronDown : icons.chevronRight}
        </button>
        <button class="project-row__main" data-project="${escape(item.id)}" title="${escape(item.path)}"${state.operator ? ` aria-current="${current ? "page" : "false"}"` : ""}>
          ${projectIcon(item)}
          <span class="project-row__text">
            <span class="project-row__title">${escape(item.title)}</span>
            ${state.settings.compact_sidebar === false ? `<span class="project-row__detail">${escape(projectDetail(item))}</span>` : ""}
          </span>
        </button>
        ${
          waiting
            ? waits(waiting)
            : item.running
              ? `<span class="dot dot--running" title="${escape(t("{count} running", { count: item.running }))}"></span>`
              : ""
        }
        ${state.operator ? `<span class="project-row__total" title="${escape(plural(sessions.length, "session"))}">${counted ? "" : sessions.length}</span>` : current ? `<span class="project-row__tick">${icons.check}</span>` : ""}
        <button class="project-row__more" data-project-more="${escape(item.id)}"
                title="${escape(t("Actions for {name}", { name: item.title }))}">${icons.more}</button>
      </div>
      ${
        expanded && kids.length
          ? `<div class="sidebar__children sidebar__children--nested">${kids.map((kid) => row(kid, depth + 1)).join("")}</div>`
          : ""
      }`;
  };

  return [
    // With the hierarchy on, a group is a row that folds its projects away,
    // as on macOS; off, its projects sit in the list like any other.
    ...(state.groupHierarchy === false
      ? [...groups.values()].flat().map((item) => row(item))
      : [...groups].map(([name, items]) => {
          const folded = state.collapsed.has(`group:${name}`);
          const waiting = state.operator && folded ? waitingIn(items.flatMap((item) => family(item))) : 0;
          return `
            <button class="sidebar__group sidebar__group--fold" data-group-toggle="${escape(name)}" aria-expanded="${!folded}">
              ${folded ? icons.chevronRight : icons.chevronDown}<span>${escape(name)}</span>
              ${waiting ? waits(waiting) : `<span class="project-row__count">${items.length}</span>`}
            </button>
            ${folded ? "" : `<div class="sidebar__children">${items.map((item) => row(item)).join("")}</div>`}`;
        })),
    ...loose.map((item) => row(item)),
  ].join("");
}

/// The project the window works in, or all of them, with every other one
/// behind it.
export function projectsMenu() {
  const body = projectTree();
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored projects-menu" role="menu" aria-label="${escape(t("Projects"))}" style="${anchorStyle()}">
        ${state.projects.length ? menuItem("layers", t("All projects"), 'data-action="all-projects"', { on: !!state.allProjects }) : ""}
        <div class="projects-menu__list" data-scroll="projects">${body || `<div class="menu__empty">${escape(t("No projects yet."))}</div>`}</div>
        <div class="menu__divider"></div>
        ${project() && !state.allProjects ? menuItem("gear", t("Project settings…"), 'data-action="project-settings"') : ""}
        ${menuItem("folderPlus", t("Add a project…"), 'data-action="open-folder"', { end: keys("openFolder") })}
        ${menuItem("sliders", t("List options"), 'data-action="workspace-menu"')}
      </div>
    </div>`;
}

/// Whether a project's own page, with its sections, is what the window shows.
const onProjectPage = (id) => id === state.projectId && !state.page && !state.sessionId && !state.taskId && !filesPage();

/// The project whose Home is on screen, if one is.
const homeProject = () => (state.tab === "home" && onProjectPage(state.projectId) ? state.projectId : null);

/// The project's name opens its page; the arrow by it lists the others. All
/// projects have no page of their own, so there the whole of it is the list.
function switcher(current, name) {
  const list = `data-action="projects-menu" aria-haspopup="menu" aria-expanded="${state.menu?.kind === "projects"}"`;
  const label = `${appMark(20)}<span class="switcher__name">${escape(name)}</span>`;
  if (!current) return `<div class="switcher"><button class="switcher__open" ${list} title="${escape(name)}">${label}${icons.chevronDown}</button></div>`;
  // What waits in another project, which the list below does not show.
  const away = inboxItems().filter((item) => anySession(item.id)?.project_id !== current.id).length;
  const others = escape(needing(t("Projects"), away));
  return `
    <div class="switcher" data-menu-project="${escape(current.id)}">
      <button class="switcher__open" data-project="${escape(current.id)}" aria-current="${onProjectPage(current.id) ? "page" : "false"}" title="${escape(current.path)}">${label}</button>
      <button class="switcher__list${away ? " nav__button--dot" : ""}" ${list} title="${others}" aria-label="${others}">${icons.chevronDown}</button>
    </div>`;
}

export function sidebar() {
  if (state.operator) return projectsSidebar();
  const current = state.allProjects ? null : project();
  const name = current?.title ?? (state.projects.length ? t("All projects") : t("No projects yet."));
  const ready = gettingStarted().complete;
  const gear = ready ? titled(t("Settings"), "settings") : t("Settings · setup is not finished");
  return `
    <aside class="sidebar${narrow() ? " sidebar--over" : ""}" aria-label="${escape(t("Project and sessions"))}">
      <div class="sidebar__top">
        <button class="nav__button" data-action="palette" title="${escape(titled(t("Find or do anything"), "palette"))}" aria-label="${escape(t("Find or do anything"))}">${icons.search}</button>
      </div>
      <div class="sidebar__project">
        ${switcher(current, name)}
        ${
          state.projects.length
            ? `<button class="nav__button" data-action="new-session" title="${escape(titled(t("New session"), "newSession"))}" aria-label="${escape(t("New session"))}">${icons.plus}</button>`
            : `<button class="nav__button" data-action="open-folder" title="${escape(titled(t("Open folder"), "openFolder"))}" aria-label="${escape(t("Open folder"))}">${icons.plus}</button>`
        }
      </div>
      <nav class="sidebar__list" data-scroll="sidebar" aria-label="${escape(t("Sessions"))}">
        ${sideList() || (state.projects.length ? `<p class="sidebar__none">${escape(t("Sessions of the project show here. Start one with the plus."))}</p>` : "")}
      </nav>
      <div class="sidebar__footer">
        ${hostChip()}
        ${updateButton()}
        <div class="sidebar__foot">
          ${limitsButton()}
          <button class="nav__button${ready ? "" : " nav__button--dot"}" data-action="settings" title="${escape(gear)}" aria-label="${escape(gear)}">${icons.gear}</button>
        </div>
      </div>
    </aside>`;
}

/// An operator's sidebar: the projects and nothing under them. Their open
/// sessions have the column, their limits the line at the bottom.
function projectsSidebar() {
  const ready = gettingStarted().complete;
  const gear = ready ? titled(t("Settings"), "settings") : t("Settings · setup is not finished");
  const add = titled(t("Add a project…"), "openFolder");
  return `
    <aside class="sidebar${narrow() ? " sidebar--over" : ""}" aria-label="${escape(t("Projects"))}">
      <div class="sidebar__top">
        <button class="nav__button" data-action="palette" title="${escape(titled(t("Find or do anything"), "palette"))}" aria-label="${escape(t("Find or do anything"))}">${icons.search}</button>
      </div>
      <div class="sidebar__project">
        <div class="switcher"><button class="switcher__open" data-action="workspace-menu" aria-haspopup="menu" aria-expanded="${state.menu?.kind === "workspace"}" title="${escape(t("List options"))}">${appMark(20)}<span class="switcher__name">${escape(t("Projects"))}</span>${icons.chevronDown}</button></div>
        <button class="nav__button" data-action="open-folder" title="${escape(add)}" aria-label="${escape(add)}">${icons.plus}</button>
      </div>
      <nav class="sidebar__list" data-scroll="sidebar" aria-label="${escape(t("Projects"))}">
        ${projectTree() || `<p class="sidebar__none">${escape(t("No projects yet."))}</p>`}
      </nav>
      <div class="sidebar__footer">
        <button class="sidebar__limits" data-action="settings" title="${escape(gear)}">${icons.gear}<span>${escape(t("Settings"))}</span>${ready ? "" : '<span class="dot dot--waiting" aria-hidden="true"></span>'}</button>
      </div>
    </aside>`;
}

/// Right-click and "…" menus for a project or a sidebar session, opened at
/// the pointer. Entries mirror the macOS app's.
export function contextMenu(menu) {
  if (menu.kind === "projects") return projectsMenu();
  if (menu.kind === "workspace") return workspaceMenu();
  if (menu.kind === "new-task") return newTaskMenu();
  if (menu.kind === "doc") return docMenu(anchorStyle());
  if (menu.kind === "panes") return panesMenu();
  if (menu.kind === "files") return filesMenu();
  if (menu.kind === "file") return fileMenu();
  if (menu.kind === "account") return accountMenu(menu.agent);
  if (menu.kind === "limits") return limitsPanel();
  if (menu.kind === "awake") return awakeMenu();
  if (menu.kind === "running") return runningMenu();
  if (menu.kind === "tab") return tabMenu(menu);
  if (menu.kind === "tab-group") return tabGroupMenu(menu);
  if (menu.kind === "activity") return activityPanel();
  if (menu.kind === "approvals") return approvalsPanel(statusStyle());
  if (menu.kind === "task-filters") return taskFiltersMenu(anchorStyle());
  if (menu.kind === "stage") return stageMenu(menu, anchorStyle());
  if (menu.kind === "compose") return composeMenu(menu, anchorStyle());
  const item = (label, act, { icon = "", danger = false, enabled = true, hint = "" } = {}) =>
    menuItem(icon, label, `data-menu-act="${act}"${enabled ? "" : " disabled"}`, { danger, note: hint ? t(hint) : "" });
  const divider = '<div class="menu__divider"></div>';
  let entries = "";

  if (menu.kind === "project") {
    const group = state.projects.find((entry) => entry.id === menu.id)?.is_group;
    const tabbed = tabsVertical() && columnTabs().some((id) => tabProject(id) === menu.id);
    entries = (
      menu.more
        ? [
            item(t("Import provider history…"), "import-history", { icon: "download" }),
            item(group ? t("Refresh projects") : t("Import projects from this folder"), "refresh", { icon: "refresh" }),
            item(t("Reconnect folder…"), "reconnect", { icon: "link" }),
            tabbed ? item(state.collapsedTabs.has(menu.id) ? t("Show tabs") : t("Hide tabs"), "tabs-fold", { icon: "list" }) : "",
            tabbed ? item(t("Close tabs"), "tabs-close", { icon: "close" }) : "",
            state.settings.sort_projects ? "" : item(t("Move up"), "move-up"),
            state.settings.sort_projects ? "" : item(t("Move down"), "move-down"),
          ]
        : [
            item(t("New session"), "new-session", { icon: "newSession" }),
            item(t("Project settings…"), "project-settings", { icon: "gear" }),
            divider,
            item(revealLabel(), "reveal", { icon: "folder" }),
            item(t("Copy folder path"), "copy-path", { icon: "copy" }),
            item(t("More actions"), "more", { icon: "more" }),
            divider,
            item(t("Remove from Convoy…"), "remove", { icon: "trash", danger: true }),
          ]
    ).join("");
  } else if (menu.kind === "task") {
    const task = [...(state.planning?.tasks ?? []), ...(state.allTasks ?? [])].find((entry) => entry.id === menu.id);
    if (!task) return "";
    const phase = phaseOf(task);
    const building = !movable(phase);
    const move = (label, target, icon = "") => (phase.phase === target ? "" : item(t(label), `task-status:${target}`, icon ? { icon } : {}));
    const tested = ["testing", "review", "pr", "done", "attention"].includes(task.status);
    entries = (
      menu.more
        ? [
            task.status === "plan_review" ? item(t("Review the plan…"), "task-plan", { icon: "check" }) : "",
            task.plan?.session_id ? item(t("Open planner"), "task-planner", { icon: "terminal" }) : "",
            task.review?.session_id ?? task.review_session_id ? item(t("Open reviewer"), "task-reviewer", { icon: "review" }) : "",
            ["review", "pr", "testing", "changes", "attention", "failed"].includes(task.status) && task.session_id
              ? item(task.review?.status === "reviewing" ? t("Restart the review") : t("Review now"), "task-review-now", { icon: "review" })
              : "",
            ["reviewing", "no_verdict", "failed"].includes(task.review?.status) ? item(t("Skip review"), "task-skip-review", { icon: "chevronRight" }) : "",
            state.projects.find((entry) => entry.id === task.project_id)?.qa
              ? item(t("Test now"), "task-qa", { icon: "checkCircle", enabled: !building && !["checking", "testing"].includes(task.qa?.status) })
              : "",
            // The first publish: after it, the Publish step on the task's page has it.
            task.mode !== "none" && !task.publish_run && !task.pr_url && ["review", "testing", "attention"].includes(task.status)
              ? item(t("Publish now"), "task-publish", { icon: "open", enabled: !building })
              : "",
            tested && task.docs_run?.status !== "writing" ? item(task.docs?.length ? t("Write the document again") : t("Write the document"), "task-docs", { icon: "doc" }) : "",
            task.pr_url ? item(t("Checks and comments…"), "task-pr-checks", { icon: "review" }) : "",
            task.pr_url ? item(t("Open pull request"), "task-pr", { icon: "pull" }) : "",
            task.sync?.failed ? item(t("Retry tracker sync"), "task-sync-retry", { icon: "refresh" }) : "",
            divider,
            ...(building
              ? [item(t("Move…"), "task-status:none", { enabled: false, hint: "stop it first" })]
              : [
                  move("Move to To do", "todo"),
                  move("Mark ready", "ready"),
                  move("Mark done", "done", "check"),
                  task.status === "changes" ? "" : item(t("Send back for changes"), "task-status:changes"),
                ]),
          ]
        : [
            task.source?.url ? item(t("Open {key}", { key: task.source.key }), "task-issue", { icon: "link" }) : "",
            item(t("Edit…"), "task-edit", { icon: "edit" }),
            task.session_id ? item(t("Open session"), "task-session", { icon: "chat" }) : "",
            divider,
            ...(task.status === "failed"
              ? [
                  item(t("Retry"), "task-retry", { icon: "refresh", hint: "continues its conversation" }),
                  item(t("Start over"), "task-retry-fresh", { icon: "restart", hint: "in a new session" }),
                ]
              : runnable(task)
                ? [item(task.plan_first && task.plan?.status !== "approved" ? t("Make a plan") : t("Run"), "task-run", { icon: "play" })]
                : []),
            item(t("More actions"), "more", { icon: "more" }),
            divider,
            item(t("Delete…"), "task-delete", { icon: "trash", danger: true, enabled: !building, hint: building ? "stop it first" : "" }),
          ]
    ).join("");
  } else {
    const target = anySession(menu.id);
    if (!target) return "";
    entries = sessionEntries(target, menu.more);
  }

  // Under the session's name in its header.
  if (menu.kind === "session" && menu.x === undefined) {
    return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--session menu--anchored" role="menu" data-scroll="session-menu" style="${anchorStyle()}">${entries}</div>
    </div>`;
  }
  // Opened where it was asked for; render() keeps it inside the window by
  // its real size.
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--context" role="menu" style="left:${Math.max(8, menu.x)}px;top:${Math.max(8, menu.y)}px">
        ${entries}
      </div>
    </div>`;
}

// ----------------------------------------------------------------- header --

export function header() {
  const current = project();
  if (!current) return "";
  return `
    <header class="header">
      <h1 class="header__name" data-menu-project="${escape(current.id)}" title="${escape(current.path)}">${escape(current.title)}</h1>
      <nav class="tabs" data-scroll="tabs" aria-label="${escape(t("Project"))}">
        ${[...TABS, ...(fleetEnabled() ? [["fleet", "Fleet"]] : [])]
          .map(
            ([key, label]) =>
              `<button class="tab" data-tab="${key}"
                     aria-selected="${state.tab === key}">${escape(t(label))}${key === "fleet" ? `<span class="tab__beta">${escape(t("beta"))}</span>` : ""}</button>`,
          )
          .join("")}
      </nav>
      ${headerAction()}
    </header>`;
}

/// The one action the open section is for.
function headerAction() {
  const act = (name, icon, attributes, kind = "primary") => `
    <button class="button button--${kind} header__act" ${attributes} title="${escape(name)}" aria-label="${escape(name)}">${icons[icon]}<span>${escape(name)}</span></button>`;
  switch (state.tab) {
    case "tasks":
      return `
        <span class="split-button">
          ${act(t("New task"), "plus", 'data-action="new-task"')}
          <button class="button button--primary" data-action="new-task-menu" aria-haspopup="menu" aria-expanded="${state.menu?.kind === "new-task"}"
                  title="${escape(t("Other ways to add tasks"))}" aria-label="${escape(t("Other ways to add tasks"))}">${icons.chevronDown}</button>
        </span>`;
    case "docs":
      return act(t("New document"), "plus", 'data-action="doc-new-spec"');
    case "home":
      return "";
    case "automations":
      return act(t("New automation"), "plus", 'data-auto="new"');
    case "fleet":
      return "";
    default:
      return act(t("Import conversations"), "download", 'data-action="import-all-history"', "");
  }
}

function newTaskMenu() {
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchorStyle()}">
        ${menuItem("download", t("Import from Linear, Jira, Notion…"), 'data-action="import"')}
        ${menuItem("doc", t("From a specification…"), 'data-tab="docs"')}
        <div class="menu__divider"></div>
        ${menuItem("plug", t("Integrations"), 'data-action="integrations"')}
      </div>
    </div>`;
}

// --------------------------------------------------------------- sessions --


/// Every row the Sessions list shows that can be deleted: its sessions that
/// are not running, then its saved conversations.
export const pickableKeys = () => [
  ...shownSessions().filter((item) => !item.running).map((item) => `s:${item.id}`),
  ...shownConversations().map(conversationKey),
];

/// What a session's conversation has spent, short: its estimated cost, or
/// its tokens when no model of it has a price. Nothing before it has any.
export function spendLabel(id) {
  const spent = state.sessionSpend?.[id];
  if (!spent?.total) return "";
  return spent.cost > 0 ? `${spent.partial ? "≥ " : ""}${money(spent.cost)}` : t("{tokens} tokens", { tokens: compact(spent.total) });
}

/// The same, in full, for a tooltip.
export function spendDetail(id) {
  const spent = state.sessionSpend?.[id];
  if (!spent?.total) return "";
  const { tokens } = spent;
  return [
    t("{tokens} tokens in this conversation", { tokens: whole(spent.total) }),
    t("{input} in · {output} out · {cache} cache", { input: compact(tokens.input), output: compact(tokens.output), cache: compact(tokens.cache_read + tokens.cache_write) }),
    spent.cost > 0 ? t("About {cost} at API list prices", { cost: money(spent.cost) }) : t("No price for its model"),
  ].join("\n");
}

/// One session: where it stands, its title, agent, branch and when it was
/// last used. The provider ID and what it spent are in the tooltip.
function sessionRow(item, at, picking) {
  const now = sessionState(item, !!item.running);
  const key = `s:${item.id}`;
  const cells = `
    ${picking ? pickBox(key, item.title, item.running) : stateDot(item)}
    <span class="line-row__title">${escape(item.title)}</span>
    <span class="line-row__cell line-row__cell--extra line-row__cell--agent">${agentIcon(item.agent, 14)}${agentName(item.agent)}</span>
    <span class="line-row__cell line-row__cell--extra line-row__cell--code">${escape(item.branch ?? "")}</span>
    <span class="line-row__cell line-row__cell--state">${escape(t(sessionLabel(now)))}</span>
    <span class="line-row__cell line-row__cell--extra line-row__cell--time">${escape(shortTime(at))}</span>`;
  if (picking)
    return `<div class="line-row"${item.running ? "" : ` data-pick-row="${escape(key)}"`} title="${escape(item.running ? t("Stop it to delete it") : item.title)}">${cells}</div>`;
  return `
    <div class="line-item" data-menu-session="${escape(item.id)}">
      <button class="line-row" data-open="${escape(item.id)}" title="${escape([item.provider_id, spendDetail(item.id)].filter(Boolean).join("\n"))}">${cells}</button>
      ${button({ icon: "more", kind: "quiet", title: t("Actions for {name}", { name: item.title }), data: { "session-more": item.id } })}
    </div>`;
}

/// The bar that replaces the list's buttons while rows are picked to delete.
function pickBar() {
  const keys = pickableKeys();
  const count = state.picked.size;
  return `
      <span class="pick__count">${escape(t("{count} selected", { count }))}</span>
      ${button({ label: t("Select all"), kind: "quiet", action: "pick-all", disabled: !keys.length || keys.every((key) => state.picked.has(key)) })}
      ${button({ label: t("Deselect all"), kind: "quiet", action: "pick-none", disabled: !count })}
      ${button({ label: t("Remove from Convoy…"), kind: "quiet", action: "pick-remove", title: t("Keeps the conversations; only Convoy forgets the sessions"), disabled: ![...state.picked].some((key) => key.startsWith("s:")) })}
      ${button({ label: t("Delete…"), icon: "trash", kind: "danger", action: "pick-delete", disabled: !count })}
      ${button({ label: t("Done"), action: "pick-done" })}`;
}

/// The list's filters. Reviews shows once there is one.
const SHOWS = [
  ["all", "All", () => true],
  ["run", "Working now", (item) => sessionState(item) === "working"],
  ["ask", "Waiting for an answer", (item) => sessionState(item) === "needs_you"],
  ["review", "Reviews", (item) => !!item.review_of],
  ["archive", "Archived", () => true],
];

/// The sessions the chosen filter shows. The archive is a list of its own.
const shownSessions = () => {
  const [, , keep] = SHOWS.find(([key]) => key === state.sessionsShow) ?? SHOWS[0];
  return state.sessions.filter((item) => !!item.archived === (state.sessionsShow === "archive") && keep(item));
};

export function sessionsView() {
  const touched = touchedAt();
  const picking = !!state.picked;
  // Running ones first: they are what someone comes back to.
  const rows = shownSessions()
    .map((item) => [item, touched(item)])
    .sort(([a, at], [b, bt]) => !!b.running - !!a.running || bt - at);
  const all = state.sessionsShow === "all";
  const saved = all ? historySection() : "";
  return `
    <div class="page" data-scroll="sessions">
      <div class="toolbar">
        ${SHOWS.filter(([key]) => key !== "review" || state.sessionsShow === key || state.sessions.some((item) => item.review_of))
          .map(([key, name]) => `<button class="button button--quiet${state.sessionsShow === key ? " button--on" : ""}" data-sessions-show="${key}" aria-pressed="${state.sessionsShow === key}">${escape(t(name))}</button>`)
          .join("")}
        <span class="section__spacer"></span>
        ${picking ? "" : rows.length || saved ? button({ label: t("Select"), action: "pick-start", kind: "quiet", title: t("Select sessions to delete") }) : ""}
      </div>
      ${picking ? `<div class="toolbar">${pickBar()}</div>` : ""}
      ${
        rows.map(([item, at]) => sessionRow(item, at, picking)).join("") ||
        (all
          ? `<div class="none none--big"><p>${escape(t("No sessions yet. Start one to run an agent in this folder."))}</p>${button({ label: t("New session"), icon: "plus", action: "new-session" })}</div>`
          : `<div class="none">${escape(t("Nothing here."))}</div>`)
      }
      ${saved}
    </div>`;
}

// -------------------------------------------------------------- workbench --

/// `beside` is the panel of the session's tools, when it is open.
export function workbench(beside = "") {
  const current = session();
  if (!current) return "";
  const view = viewOf(current);
  return `
    <div class="workbench">
      <div class="workbench__bar">
        <button class="crumb crumb__muted" data-project="${escape(current.project_id ?? state.projectId)}" title="${escape(t("Open the project"))}">${escape(project()?.title ?? "")}</button>
        <span class="crumb__sep">/</span>
        ${
          state.layout > 1
            ? `<span class="crumb crumb--session"><span>${escape(plural(state.layout, "pane"))}</span></span>`
            : `<button class="crumb crumb--menu crumb--session" data-action="session-menu" aria-haspopup="menu" aria-expanded="${state.menu?.kind === "session" && state.menu.x === undefined}" title="${escape(t("Session actions"))}">
          ${view === "chat" ? "" : agentIcon(current.agent, 14)}<span>${escape(current.title)}</span> ${icons.chevronDown}
        </button>`
        }
        <span class="section__spacer"></span>
        ${button({ icon: PANES.find(([count]) => count === state.layout)?.[1] ?? "paneOne", action: "panes-menu", kind: "quiet", title: t("Panes") })}
        ${button({ icon: "sidebarRight", kind: state.tools ? "quiet button--on" : "quiet", title: t("Session tools"), data: { tool: "toggle" } })}
      </div>
      ${state.find ? findBar() : ""}
      <div class="workbench__body">${
        state.layout > 1
          ? panesView()
          : view === "chat"
            ? '<div class="chat-slot" id="chat-host"></div>'
            : shownAsTranscript(current)
              ? '<div class="chat-slot chat-slot--readonly" id="chat-host"></div>'
              : `<div class="term-slot"><div class="term" id="terminal-host"></div>${pausedBox(current)}</div>`
      }${beside}</div>
    </div>`;
}

/// Chat | Terminal: two ways to show the same conversation.
const PANES = [
  [1, "paneOne", "One session", "layout1"],
  [2, "split", "Two side by side", "split"],
  [4, "paneFour", "Four sessions", "layout4"],
];

const keys = (action) => (binding(action) ? label(binding(action)) : "");

function panesMenu() {
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchorStyle()}">
        ${PANES.map(([count, icon, name, action]) => menuItem(icon, t(name), `data-layout="${count}"`, { on: count === state.layout, end: keys(action) })).join("")}
      </div>
    </div>`;
}

/// Find in the focused terminal: next and previous, match case, "n of m".
function findBar() {
  const find = state.find;
  const count = !find.term ? "" : find.count ? t("{index} of {count}", { index: find.index + 1, count: find.count }) : t("No matches");
  return `
    <div class="find-bar" role="search">
      ${icons.search}
      <input id="find-term" class="find-bar__input" type="search" placeholder="${escape(t("Find in terminal"))}"
             value="${escape(find.term)}" spellcheck="false" autocomplete="off" />
      <span class="find-bar__count">${escape(count)}</span>
      <button class="find-bar__button find-bar__case" data-action="find-case" aria-pressed="${find.caseSensitive}"
              title="${escape(t("Match case"))}">Aa</button>
      <button class="find-bar__button find-bar__up" data-action="find-previous" title="${escape(t("Previous match (⇧↩)"))}">${icons.chevronDown}</button>
      <button class="find-bar__button" data-action="find-next" title="${escape(t("Next match (↩)"))}">${icons.chevronDown}</button>
      <button class="find-bar__button" data-action="find-close" title="${escape(t("Close (Esc)"))}">${icons.close}</button>
    </div>`;
}

/// Two or four panes, as in the macOS app. Each shows its own session; the
/// focused one is the session the bars and tabs refer to.
/// What an empty pane offers: running sessions first, then recent ones, from
/// any project, minus those already on screen.
function paneSuggestions() {
  const shown = new Set(state.panes.filter(Boolean));
  const candidates = state.allSessions.filter((item) => !shown.has(item.id));
  return [
    ...candidates.filter((item) => isRunning(item.id)),
    ...[...candidates].reverse().filter((item) => !isRunning(item.id)),
  ].slice(0, 4);
}

function panesView() {
  const cells = Array.from({ length: state.layout }, (_, index) => {
    const id = state.panes[index];
    const info = id ? tabInfo(id) : null;
    const focused = index === state.focus;
    if (!info) {
      return `
        <div class="pane pane--empty${focused ? " pane--focused" : ""}" data-pane="${index}">
          <div class="pane__label"><span class="pane__title">${escape(t("Empty pane"))}</span><span class="section__spacer"></span>${button({ icon: "close", kind: "quiet", title: t("Close pane"), data: { "pane-close": index } })}</div>
          <div class="pane__empty">
            ${paneSuggestions()
              .map((item) => `
              <button class="pane__suggestion" data-split-into="${index}:${escape(item.id)}">
                ${agentIcon(item.agent, 12)}
                <span>${escape(item.title)}</span>
                <span class="pane__project">${escape(state.projects.find((entry) => entry.id === item.project_id)?.title ?? "")}</span>
              </button>`)
              .join("")}
            <div class="pane__empty-actions">
              ${button({ label: t("Choose a session…"), icon: "terminal", data: { "pane-pick": index } })}
              ${button({ label: t("New session"), icon: "plus", data: { "pane-new": index } })}
            </div>
          </div>
        </div>`;
    }
    const running = state.running.includes(id);
    const owner = state.projects.find((item) => item.id === info.project_id);
    return `
      <div class="pane${focused ? " pane--focused" : ""}" data-pane="${index}">
        <div class="pane__label">
          <span class="state__dot state__dot--${sessionTone(sessionState(anySession(id) ?? info, running))}"></span>
          ${viewOf(anySession(id) ?? info) === "chat" ? "" : agentIcon(info.agent, 14)}
          <span class="pane__title">${escape(info.title)}</span>
          ${owner && owner.id !== state.projectId ? `<span class="pane__project">${escape(owner.title)}</span>` : ""}
          <span class="section__spacer"></span>
          ${button({ icon: "more", kind: "quiet", title: t("Session actions"), data: { "session-more": id } })}
          ${button({ icon: "close", kind: "quiet", title: t("Close pane"), data: { "pane-close": index } })}
        </div>
        ${
          viewOf(anySession(id) ?? info) === "chat"
            ? `<div class="chat-slot" id="chat-host-${index}"></div>`
            : shownAsTranscript(anySession(id) ?? info)
              ? `<div class="chat-slot chat-slot--readonly" id="chat-host-${index}"></div>`
              : `<div class="term-slot"><div class="term" id="terminal-host-${index}"></div>${pausedBox(anySession(id))}</div>`
        }
      </div>`;
  }).join("");
  return `<div class="workbench__panes workbench__panes--${state.layout}">${cells}</div>`;
}

/// Whether a session's conversation can be copied into a new one: Claude's
/// and Codex's, once the agent has saved it.
const forkable = (item) =>
  (item.agent === "claude" || item.agent === "codex") && item.started && !!item.provider_id && !item.worktree_removed;

/// A session's menu, the same under its name, in the sidebar and on a pane.
/// What is seldom needed is behind "More".
function sessionEntries(target, more) {
  const { running } = target;
  const act = (name) => `data-menu-act="${name}"`;
  const task = taskOfSession(target.id)?.task;
  const kept = !target.worktree_removed;
  const line = '<div class="menu__divider"></div>';
  const chat = viewOf(target) === "chat";
  const spent = spendLabel(target.id);
  const rows = more
    ? [
        running ? menuItem("stop", t("Stop session…"), act("stop")) : "",
        kept && !running ? menuItem("newSession", t("Start a new session from this one"), act("recover")) : "",
        target.review_of ? menuItem("chat", t("Send feedback to builder…"), act("feedback")) : "",
        menuItem("terminal", t("Saved output…"), act("output")),
        menuItem("bolt", t("Quick commands"), act("quick"), { end: keys("quick") }),
        line,
        target.working_directory && kept ? menuItem("folder", t("{reveal} (worktree)", { reveal: revealLabel() }), act("reveal-worktree")) : "",
        target.working_directory && kept ? menuItem("copy", t("Copy worktree path"), act("copy-worktree")) : "",
        menuItem("refresh", t("Refresh Git status"), act("git")),
        line,
        menuItem("limits", t("Usage limits…"), act("usage")),
        spent ? menuItem("chart", t("Spent"), `${act("spend")} title="${escape(spendDetail(target.id))}"`, { end: spent }) : "",
        line,
        running ? "" : menuItem("close", t("Remove from Convoy…"), act("remove"), { note: t("The conversation stays on disk") }),
      ]
    : [
        menuItem("edit", t("Name and notes…"), act("edit")),
        menuItem("pin", target.pinned ? t("Unpin") : t("Pin"), act("pin")),
        running
          ? menuItem("pause", t("Pause"), act("sleep"), { note: t("The conversation is kept") })
          : target.archived
            ? ""
            : menuItem("play", target.started ? t("Resume") : t("Start"), act("start")),
        line,
        kept ? menuItem("review", t("Start a review"), act("review")) : "",
        kept && !target.review_of && !target.qa_of ? menuItem("transfer", t("Hand over to another agent…"), act("handoff")) : "",
        forkable(target) ? menuItem("copy", t("Continue in a new session"), act("fork")) : "",
        task ? menuItem("checklist", t("Open task"), act("open-task")) : "",
        !running && !target.started && !target.working_directory && !target.review_of && !target.archived ? menuItem("folderGit", t("Create worktree…"), act("create-worktree")) : "",
        !running && target.owns_worktree && kept ? menuItem("folderGit", t("Remove worktree…"), act("remove-worktree")) : "",
        kept ? menuItem("preview", isRemote ? t("Preview…") : t("Run the app"), act("app")) : "",
        chatOffered() || chat ? menuItem("terminal", chat ? t("Show in the terminal") : t("Show as a chat"), act("view")) : "",
        state.layout > 1 && state.panes.includes(target.id) ? menuItem("expand", t("Show only this session"), act("maximize")) : "",
        menuItem("more", t("More actions"), act("more")),
        line,
        running ? "" : menuItem("archive", target.archived ? t("Restore") : t("Archive"), act("archive")),
        menuItem("trash", t("Delete…"), `${act("delete")}${running ? " disabled" : ""}`, { danger: true, note: running ? t("stop it first") : "" }),
      ];
  return rows.join("");
}

export function quickMenu() {
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" data-scroll="quick-menu" style="${anchorStyle()}">
        <div class="menu__caption">${escape(t("Quick commands"))}</div>
        ${
          state.quickCommands
            .map((command) => menuItem("bolt", command.title, `data-quick="${escape(command.id)}"`, { end: command.submit ? t("sends Enter") : "" }))
            .join("") || `<div class="menu__empty">${escape(t("No quick commands yet."))}</div>`
        }
        <div class="menu__divider"></div>
        ${menuItem("sliders", t("Manage quick commands…"), 'data-action="manage-commands"')}
      </div>
    </div>`;
}

// ----------------------------------------------------------------- status --

/// An operator's line along the bottom: the limits, whose accounts new
/// sessions use, who waits, what runs, and whether the computer may sleep.
export function statusBar() {
  const item = (action, title, body, { menu = "menu", kind = "", data = "" } = {}) => `
      <button class="status__item" data-action="${action}" ${data} aria-haspopup="${menu}" aria-expanded="${state.menu?.kind === kind}" title="${escape(title)}">${body}</button>`;
  const limits = [["Claude", state.limits?.claude], ["Codex", state.limits?.codex]]
    .map(([name, reading]) => [name, peak(reading)])
    .filter(([, percent]) => percent !== null)
    .map(([name, percent]) => `<span class="status__limit${percent >= 90 ? " status__limit--high" : ""}">${name} ${Math.round(percent)}%</span>`)
    .join("");
  const account = (agent) => {
    if (!(state.profiles ?? []).some((profile) => profile.agent === agent)) return "";
    const name = state.profiles.find((profile) => profile.id === activeAccount(agent))?.label ?? t("System login");
    return item("account-menu", t("{agent} account", { agent: agentName(agent) }), `${agentIcon(agent, 12)}<span>${escape(name)}</span>`, { data: `data-agent="${agent}"`, kind: "account" });
  };
  // Sessions, not questions: one that asks twice is still one to go to.
  const waiting = [...new Set(inboxItems().map((entry) => entry.id))];
  const target = waiting.length === 1 ? `data-open="${escape(waiting[0])}"` : 'data-action="approvals" aria-haspopup="dialog"';
  return `
    <footer class="status" aria-label="${escape(t("Status"))}">
      ${hostChip()}
      ${item("limits", titled(t("Usage limits"), "limits"), `${icons.limits}${limits || `<span>${escape(t("Limits"))}</span>`}`, { menu: "dialog", kind: "limits" })}
      ${account("claude")}${account("codex")}
      <span class="status__spacer"></span>
      ${updateButton()}
      ${waiting.length ? `<button class="status__item status__item--waits" ${target} title="${escape(waiting.map((id) => anySession(id)?.title).filter(Boolean).join(", "))}">${icons.warn}<span>${escape(plural(waiting.length, "needs you", "need you"))}</span></button>` : ""}
      ${item("running-menu", t("What is running, and why"), `${icons.terminal}<span>${escape(t("{count} running", { count: state.running.length }))}</span>`, { kind: "running" })}
      ${isRemote ? "" : item("awake-menu", titled(t("Keep the computer awake"), "wake"), `${icons.cup}<span>${escape(awakeActive() ? t("Awake") : t("Keep awake"))}</span>`, { kind: "awake" })}
    </footer>`;
}

/// In a window on another host, whose it is and whether it answers.
function hostChip() {
  if (!isRemote) return "";
  const online = state.relay.status?.state === "online" && !!state.relay.hosts.find((host) => host.id === remoteHost)?.online;
  return `
      <span class="sidebar__note status__host" title="${escape(online ? t("Online") : t("Offline, trying again"))}">
        <span class="relay-dot${online ? " relay-dot--on" : ""}" aria-hidden="true"></span>
        ${escape(t("Server: {name}", { name: remoteName }))}
      </span>`;
}

function limitsButton() {
  const read = [state.limits?.claude, state.limits?.codex].map(peak).filter((percent) => percent !== null);
  const most = read.length ? Math.round(Math.max(...read)) : null;
  return `
    <button class="sidebar__limits" data-action="limits" aria-haspopup="dialog" aria-expanded="${state.menu?.kind === "limits"}" title="${escape(titled(t("Usage limits"), "limits"))}">
      ${icons.limits}<span>${escape(t("Limits"))}</span>
      ${most === null ? "" : `<span class="status__limit${most >= 90 ? " status__limit--high" : ""}">${most}%</span>`}
    </button>`;
}


/// A newer version, downloaded and waiting; restarting installs it.
const updateButton = () =>
  state.update
    ? `<button class="sidebar__note" data-action="update-restart"
               title="${escape(t("Restart Convoy to install version {version}", { version: state.update.version }))}">
         ${icons.refresh} ${escape(state.updating ? t("Updating…") : t("Restart to update"))}
       </button>`
    : "";

export { escape, empty, group, setting, segmented, choice, toggle, button };

// -------------------------------------------------------------- AI limits --

/// The most used window, which is the one that stops you first.
const peak = (reading) =>
  reading?.windows?.length ? Math.max(...reading.windows.map((window) => window.percent)) : null;

const windowName = (window) => {
  if (window.minutes) {
    if (window.minutes % 1440 === 0) return t("{count}-day window", { count: window.minutes / 1440 });
    if (window.minutes % 60 === 0) return t("{count}-hour window", { count: window.minutes / 60 });
  }
  return window.name.replace(/_/g, " ");
};

const resetText = (window) => {
  if (!window.resets_at) return "";
  const date = new Date(window.resets_at * 1000);
  const soon = date - Date.now() < 24 * 3600 * 1000;
  return t("resets {when}", { when: soon ? date.toLocaleTimeString(language(), { hour: "numeric", minute: "2-digit" }) : date.toLocaleDateString(language(), { weekday: "short", hour: "numeric", minute: "2-digit" }) });
};

export function limitsBlock(name, icon, reading, loading) {
  const rows = reading?.windows?.length
    ? reading.windows
        .map(
          (window) => `
      <div class="limit">
        <div class="limit__head">
          <span>${escape(windowName(window))}</span>
          <strong>${Math.round(window.percent)}%</strong>
        </div>
        <div class="limit__bar"><span class="${window.percent >= 90 ? "limit__fill--high" : window.percent >= 70 ? "limit__fill--mid" : ""}" style="width:${Math.min(100, Math.max(2, window.percent))}%"></span></div>
        ${resetText(window) ? `<div class="limit__note">${escape(resetText(window))}</div>` : ""}
      </div>`,
        )
        .join("")
    : `<div class="limit__empty">${escape(loading ? t("Reading…") : reading?.note ?? t("Not read yet."))}</div>`;
  const updated = reading?.updated_at
    ? new Date(reading.updated_at * 1000).toLocaleTimeString(language(), { hour: "numeric", minute: "2-digit" })
    : "";
  return `
    <section class="limits__provider">
      <div class="limits__title">${agentIcon(icon, 14)}<span>${name}</span>${updated ? `<span class="limits__updated">${escape(updated)}</span>` : ""}</div>
      ${rows}
    </section>`;
}

export function limitsPanel() {
  const limits = state.limits ?? {};
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu limits" style="${statusStyle()}" role="dialog" aria-label="${escape(t("Usage limits"))}">
        <div class="limits__header">
          <strong>${escape(t("Usage limits"))}</strong>
          <span class="section__spacer"></span>
          ${button({ icon: "refresh", action: "limits-refresh", kind: "quiet", title: t("Refresh"), disabled: !!limits.loading })}
        </div>
        ${limitsBlock("Claude", "claude", limits.claude, false)}
        ${limitsBlock("Codex", "codex", limits.codex, limits.loading && !limits.codex?.windows?.length)}
        <div class="limits__rows">
          ${accountRow("claude")}${accountRow("codex")}
          ${isRemote ? "" : menuItem(awakeActive() ? "cupFilled" : "cup", t("Keep the computer awake"), 'data-action="awake-menu"', { end: state.settings.keep_awake === "off" || !state.settings.keep_awake ? t("Off") : t("On") })}
          ${menuItem("limits", t("Usage by day and project"), 'data-action="usage-page"', { end: keys("usage") })}
        </div>
        <div class="limits__foot">
          <span>${escape(t("Read from your own logins. No tokens are copied and no model request is sent."))}</span>
          <button class="sidebar__link" data-action="limits-settings">${escape(t("Settings…"))}</button>
        </div>
      </div>
    </div>`;
}

// --------------------------------------------------------------- activity --

const ACTIVITY = {
  waiting: ["needs you", "warn", "activity--waiting"],
  done: ["finished", "check", "activity--done"],
  started: ["started", "play", ""],
  resumed: ["resumed", "refresh", ""],
  hibernated: ["asleep", "moon", ""],
  exited: ["stopped", "stop", ""],
  worktree: ["worktree", "branch", "activity--worktree"],
};

/// What an event was, its mark and colour, and its detail in plain words.
function eventKind(event) {
  const helper = helperActivity(event.detail);
  const automation = helper ? null : automationActivity(event.detail);
  const tone = event.kind === "done" ? "activity--done" : "";
  if (helper) return [helper[0], "helpers", tone, helper[1]];
  if (automation) return [automation[0], "clock", tone, automation[1]];
  return [...(ACTIVITY[sleptBy(event) ? "hibernated" : event.kind] ?? [event.kind, "clock", ""]), event.detail];
}

export const eventText = (event) => `${event.title}: ${t(eventKind(event)[0])}`;

function activityPanel() {
  const needle = (state.activityFilter ?? "").trim().toLowerCase();
  const only = homeProject();
  const events = (state.activity ?? []).filter(
    (event) =>
      (!only || event.project_id === only) &&
      (!needle || `${event.title} ${event.project ?? ""} ${event.detail}`.toLowerCase().includes(needle)),
  );
  const days = new Map();
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 86400000).toDateString();
  for (const event of events) {
    const date = new Date(event.at);
    const key = date.toDateString();
    const name = key === today ? t("Today") : key === yesterday ? t("Yesterday") : date.toLocaleDateString(language(), { day: "numeric", month: "short", year: "numeric" });
    if (!days.has(name)) days.set(name, []);
    days.get(name).push(event);
  }
  const row = (event) => {
    const [label, glyph, tone, detail] = eventKind(event);
    event = { ...event, detail };
    const time = new Date(event.at).toLocaleTimeString(language(), { hour: "numeric", minute: "2-digit" });
    return `
      <button class="activity ${tone}" data-activity-open="${escape(event.session_id)}"
              data-activity-project="${escape(event.project_id ?? "")}">
        <span class="activity__icon">${icons[glyph] ?? ""}</span>
        <span class="activity__body">
          <span class="activity__title">${escape(event.title)} <em>${escape(t(label))}</em></span>
          <span class="activity__meta">${escape([event.project, event.detail].filter(Boolean).join(" · "))}</span>
        </span>
        <span class="activity__time">${escape(time)}</span>
      </button>`;
  };
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu activity-feed" role="dialog" aria-label="${escape(t("Activity"))}">
        <div class="activity-feed__head">
          <strong>${escape(t("Activity"))}</strong>
          <span class="section__spacer"></span>
          <button class="sidebar__link" data-action="activity-clear">${escape(t("Clear"))}</button>
        </div>
        <div class="sidebar__search activity-feed__search">
          ${icons.search}
          <input id="activity-filter" type="search" placeholder="${escape(t("Filter by session or project"))}"
                 value="${escape(state.activityFilter ?? "")}" spellcheck="false" />
        </div>
        <div class="activity-feed__list" data-scroll="activity">
          ${
            events.length
              ? [...days].map(([day, items]) => `<div class="activity-feed__day">${escape(day)}</div>${items.map(row).join("")}`).join("")
              : `<p class="activity-feed__none">${escape(needle ? t("Nothing matches.") : t("Nothing yet. Completions, questions and worktree events show here."))}</p>`
          }
        </div>
      </div>
    </div>`;
}

// -------------------------------------------------------------------- tabs --

/// What a tab shows for a session, from the loaded list when its project is
/// the open one, else from what was remembered when it was opened.
export const tabInfo = (id) =>
  state.sessions.find((item) => item.id === id) ?? state.tabInfo?.[id] ?? state.allSessions.find((item) => item.id === id);

/// A tab's state, drawn as macOS draws it: a check once the agent finished
/// its turn, a warning when it needs you, a dot while it works.
function tabGlyph(id, running, info) {
  const item = { ...info, id, started: info.started ?? running };
  const now = sessionState(item, running);
  if (now === "finished") return `<span class="tab-glyph tab-glyph--done" title="${escape(t(sessionLabel(now)))}">${icons.checkCircle}</span>`;
  if (now === "needs_you") return `<span class="tab-glyph tab-glyph--waiting" title="${escape(t(sessionLabel(now)))}">${icons.warn}</span>`;
  return stateDot(item, running);
}

const PROJECT_VIEWS = {
  home: "Home",
  sessions: "Sessions",
  reviews: "Reviews",
  specs: "Specs",
  tasks: "Tasks",
  docs: "Docs",
  automations: "Automations",
  fleet: "Fleet",
};

/// The project a tab belongs to: a project page's own, a session's owner.
export function tabProject(id) {
  if (isProjectTab(id)) return id.slice(PROJECT_TAB.length);
  return tabInfo(id)?.project_id ?? anySession(id)?.project_id ?? null;
}

/// The group a tab is drawn in: pinned tabs together ahead of the rest, the
/// others by project when grouped, or all in one run when not.
export const tabKey = (id) => (state.pinnedTabs.has(id) ? PINNED : tabsGrouped() ? tabProject(id) : null);

/// The open tabs the column has: with a project chosen its own, and the
/// pinned ones of every project, as in the sidebar.
export const columnTabs = () =>
  state.allProjects || !state.projectId
    ? state.tabs
    : state.tabs.filter((id) => state.pinnedTabs.has(id) || tabProject(id) === state.projectId);
const pinnedTabs = () => state.tabs.filter((id) => state.pinnedTabs.has(id));
const unpinnedTabs = () => columnTabs().filter((id) => !state.pinnedTabs.has(id));
export const tabGroups = () => groupTabs(unpinnedTabs(), tabProject);

/// The tabs on screen, in the order shown: pinned ones first, then the rest,
/// a folded project's left out but never the one being looked at. ⌘1–9 and
/// Ctrl+Tab go by these.
export const shownTabs = () => [
  ...pinnedTabs(),
  ...(tabsGrouped() ? visibleTabs(tabGroups(), state.collapsedTabs, currentTab()) : unpinnedTabs()),
];

/// What the agents behind some tabs are doing, for a folded project's
/// header: how many need you and how many finished their turn.
export function tabsNeed(ids) {
  let needs = 0;
  let done = 0;
  for (const id of ids) {
    if (isProjectTab(id)) continue;
    const info = tabInfo(id);
    if (!info) continue;
    const running = state.running.includes(id);
    const now = sessionState({ ...info, id, started: info.started ?? running }, running);
    if (now === "needs_you") needs++;
    else if (now === "finished") done++;
  }
  return { needs, done };
}

const mac = () => /mac/i.test(navigator.platform);
const numberHint = (number) =>
  number >= 0 && number < 9 ? `<span class="tab-item__number">${mac() ? "⌘" : "Ctrl+"}${number + 1}</span>` : "";

/// A project's page as a tab: its icon and name, and the part of the page
/// it was left on.
/// Each part of a project's page, as its tab shows it under the project's
/// header, where the project's own name and icon would only repeat it.
const PROJECT_VIEW_ICONS = {
  home: "home",
  sessions: "terminal",
  reviews: "review",
  specs: "doc",
  tasks: "board",
  docs: "book",
  automations: "bolt",
  fleet: "paneFour",
};

function projectTabItem(id, number, grouped = false) {
  const info = tabInfo(id);
  const owner = state.projects.find((item) => item.id === info?.project_id);
  if (!owner) return "";
  const selected =
    !state.files && !state.sessionId && state.projectId === owner.id && (!state.page || state.page === "project");
  const view = PROJECT_VIEWS[info.view] ?? PROJECT_VIEWS.sessions;
  const glyph = icons[PROJECT_VIEW_ICONS[info.view] ?? "terminal"] ?? "";
  return `
    <div class="tab-item tab-item--project${selected ? " tab-item--selected" : ""}" data-tab-open="${escape(id)}"
         role="button" tabindex="${selected ? 0 : -1}" aria-current="${selected ? "page" : "false"}"
         title="${escape(`${owner.title} · ${t(view)}`)}">
      ${
        grouped
          ? `<span class="tab-item__view">${glyph}</span>
      <span class="tab-item__text"><span class="tab-item__title">${escape(t(view))}</span></span>`
          : `<span class="tab-item__bar" style="background:${projectTint(owner)}"></span>
      ${projectIcon(owner, 13)}
      <span class="tab-item__text">
        <span class="tab-item__title">${escape(owner.title)}</span>
        <span class="tab-item__project">${escape(t(view))}</span>
      </span>`
      }
      ${selected ? "" : numberHint(number)}
      <button class="tab-item__close" data-tab-close="${escape(id)}" title="${escape(t("Close tab"))}">${icons.close}</button>
    </div>`;
}

/// One tab. `number` is its place among the tabs on screen, for the ⌘N hint;
/// `grouped` drops the project's name when a header above already says it.
function tabItem(id, number, grouped = false) {
  if (isProjectTab(id)) return projectTabItem(id, number, grouped);
  const info = tabInfo(id);
  if (!info) return "";
  const owner = state.projects.find((item) => item.id === info.project_id);
  const running = state.running.includes(id);
  const selected = state.sessionId === id && !state.files && state.page !== "project";
  const pane = state.panes.indexOf(id);
  const inPane = state.layout > 1 && pane >= 0 && pane < state.layout;
  return `
    <div class="tab-item${selected ? " tab-item--selected" : ""}" data-tab-open="${escape(id)}"
         role="button" tabindex="${selected ? 0 : -1}" aria-current="${selected ? "page" : "false"}"
         title="${escape(`${info.title} · ${owner?.title ?? ""} · ${agentName(info.agent)}${running ? "" : ` · ${t(sessionLabel(sessionState({ ...info, id }, false)))}`}`)}">
      ${grouped ? "" : `<span class="tab-item__bar" style="background:${owner ? projectTint(owner) : "var(--border-strong)"}"></span>`}
      ${tabGlyph(id, running, info)}
      ${agentIcon(info.agent, 12)}
      <span class="tab-item__text">
        <span class="tab-item__title">${escape(info.title)}</span>
        ${grouped ? "" : `<span class="tab-item__project">${escape(owner?.title ?? "")}</span>`}
      </span>
      ${
        inPane
          ? `<span class="tab-item__pane" style="background:${owner ? projectTint(owner) : "var(--text-faint)"}" title="${escape(t("In pane {number}", { number: pane + 1 }))}">${pane + 1}</span>`
          : ""
      }
      ${state.operator && running && state.agentState.get(id) === "waiting" ? `<span class="tab-item__waits">${escape(t("waits"))}</span>` : selected || (state.layout > 1 && state.panes.includes(id)) ? "" : numberHint(number)}
      <button class="tab-item__close" data-tab-close="${escape(id)}" tabindex="-1"
              title="${escape(running ? t("Hide tab — the agent keeps running") : t("Close tab"))}">${icons.close}</button>
    </div>`;
}

/// The groups as drawn: each with its project, whether it is folded, and the
/// tabs that still show under it.
function drawnGroups() {
  const current = currentTab();
  return tabGroups().map((group) => {
    const owner = state.projects.find((item) => item.id === group.projectId) ?? null;
    const folded = !!owner && state.collapsedTabs.has(owner.id);
    const shown = folded ? group.tabs.filter((id) => id === current) : group.tabs;
    return {
      ...group,
      owner,
      folded,
      shown,
      holdsCurrent: group.tabs.includes(current),
      hidden: folded ? tabsNeed(group.tabs.filter((id) => !shown.includes(id))) : { needs: 0, done: 0 },
    };
  });
}

/// A project's header in the tab strip or column. The arrow folds its tabs
/// away; the name opens the project's page. Folded, it says how many tabs it
/// holds and whether any of their agents need you.
function groupHeader(group) {
  const { owner, folded, tabs } = group;
  const fold = folded
    ? t("Show {project}'s tabs", { project: owner.title })
    : t("Hide {project}'s tabs", { project: owner.title });
  return `
    <div class="tab-group tab-group--row${folded ? " tab-group--folded" : ""}${folded && group.holdsCurrent ? " tab-group--current" : ""}"
         data-tab-group="${escape(owner.id)}" style="--group-tint:${projectTint(owner)}">
      <button class="tab-group__chevron" data-tab-group-toggle="${escape(owner.id)}"
              aria-expanded="${!folded}" title="${escape(fold)}" aria-label="${escape(fold)}">${folded ? icons.chevronRight : icons.chevronDown}</button>
      <button class="tab-group__open" data-project="${escape(owner.id)}" title="${escape(t("Open {project}", { project: owner.title }))}">
        ${projectIcon(owner, 13)}
        <span class="tab-group__title">${escape(owner.title)}</span>
        ${
          group.hidden.needs
            ? `<span class="tab-group__state tab-group__state--needs" title="${escape(t("{count} need you", { count: group.hidden.needs }))}">${icons.warn}${group.hidden.needs}</span>`
            : group.hidden.done
              ? `<span class="tab-group__state tab-group__state--done" title="${escape(t("{count} finished", { count: group.hidden.done }))}">${icons.checkCircle}</span>`
              : ""
        }
        <span class="tab-group__count">${tabs.length}</span>
      </button>
    </div>`;
}

/// A pinned tab: a tile with its icon, ahead of every project. Its name and
/// project show on hover; it closes from its menu.
function pinnedTile(id, number) {
  const info = tabInfo(id);
  if (!info) return "";
  const projectId = tabProject(id);
  const owner = state.projects.find((item) => item.id === projectId);
  if (isProjectTab(id) && !owner) return "";
  const selected = currentTab() === id;
  const running = state.running.includes(id);
  const name = isProjectTab(id) ? owner.title : info.title;
  const hint = number < 9 ? ` · ${mac() ? "⌘" : "Ctrl+"}${number + 1}` : "";
  return `
    <div class="tab-pin${selected ? " tab-pin--selected" : ""}" data-tab-open="${escape(id)}"
         title="${escape(`${name}${owner && !isProjectTab(id) ? ` · ${owner.title}` : ""}${hint}`)}"
         style="--group-tint:${owner ? projectTint(owner) : "var(--border-strong)"}">
      ${isProjectTab(id) ? projectIcon(owner, 14) : `${agentIcon(info.agent, 14)}${tabGlyph(id, running, info)}`}
    </div>`;
}

/// Tabs matching the column's filter, by their name or their project's.
function filteredTabs() {
  const words = state.tabFilter.trim().toLowerCase();
  return columnTabs().filter((id) => {
    const projectId = tabProject(id);
    const owner = state.projects.find((item) => item.id === projectId);
    const name = isProjectTab(id) ? owner?.title : tabInfo(id)?.title;
    return `${name ?? ""} ${owner?.title ?? ""}`.toLowerCase().includes(words);
  });
}

/// The tabs, grouped or not, for the bar or the column: pinned tiles first,
/// then each project's header and tabs.
function tabList() {
  if (state.tabFilter.trim()) {
    const found = filteredTabs();
    return found.length
      ? `<div class="vtabs__group">${found.map((id) => tabItem(id, -1)).join("")}</div>`
      : `<span class="vtabs__none">${escape(t("No tabs match"))}</span>`;
  }
  const pinned = pinnedTabs();
  let number = 0;
  const tiles = pinned.map((id) => pinnedTile(id, number++)).join("");
  const pins = tiles ? `<div class="vtabs__pins" data-group-key="${escape(PINNED)}">${tiles}</div>` : "";
  if (!tabsGrouped()) return pins + unpinnedTabs().map((id) => tabItem(id, number++)).join("");
  return (
    pins +
    drawnGroups()
      .map((group) => {
        const items = group.shown.map((id) => tabItem(id, number++, !!group.owner)).join("");
        if (!group.owner) return `<div class="vtabs__group">${items}</div>`;
        return `<div class="vtabs__group" data-group-key="${escape(group.owner.id)}">${groupHeader(group)}${items}</div>`;
      })
      .join("")
  );
}

/// The open tabs as a column beside the content, one header per project.
/// Slim, it shows icons only and widens while the pointer is over it.
export function verticalTabs() {
  const tabs = tabList();
  const slim = state.tabColumnSlim;
  return `
    <aside class="vtabs${slim ? " vtabs--slim" : ""}" aria-label="${escape(t("Open tabs"))}">
      <label class="vtabs__filter">
        ${icons.search}
        <input id="vtabs-filter" data-tab-filter="1" value="${escape(state.tabFilter)}" placeholder="${escape(t("Filter tabs"))}" spellcheck="false" autocomplete="off" />
      </label>
      <div class="vtabs__list" data-scroll="vtabs">
        ${tabs || `<span class="vtabs__none">${escape(t("No open terminals"))}</span>`}
      </div>
      <div class="vtabs__foot">
        ${
          state.projects.length
            ? `<button class="vtabs__new" data-action="new-session" title="${escape(t("New session"))}">${icons.plus}<span>${escape(t("New session"))}</span></button>`
            : ""
        }
        <button class="vtabs__tool" data-action="tabs-clean" title="${escape(t("Close tabs that aren't running"))}">${icons.archive}</button>
        <button class="vtabs__tool" data-action="tabs-slim" aria-pressed="${slim}"
                title="${escape(slim ? t("Show names in the tab column") : t("Narrow the tab column to icons"))}">${slim ? icons.chevronRight : icons.back}</button>
      </div>
      <div class="vtabs__resize" data-vtabs-resize="1" title="${escape(t("Drag to resize"))}"></div>
    </aside>`;
}

/// Right-click on a project's header in the tabs.
function tabGroupMenu(menu) {
  const owner = state.projects.find((item) => item.id === menu.id);
  const folded = state.collapsedTabs.has(menu.id);
  const others = tabGroups().filter((group) => group.projectId && group.projectId !== menu.id);
  const item = (label, act, enabled = true) =>
    `<button class="menu__item" data-tab-group-act="${act}" ${enabled ? "" : "disabled"}><span>${escape(label)}</span></button>`;
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--context" role="menu" style="left:${Math.max(8, Math.min(menu.x, window.innerWidth - 240))}px;top:${menu.y}px">
        ${item(folded ? t("Show tabs") : t("Hide tabs"), "toggle")}
        ${item(t("Hide other projects' tabs"), "others", others.some((group) => !state.collapsedTabs.has(group.projectId)))}
        ${item(t("Show all tabs"), "all", state.collapsedTabs.size > 0)}
        <div class="menu__divider"></div>
        ${item(t("Close tabs that aren't running"), "clean")}
        ${item(t("Close {project}'s tabs", { project: owner?.title ?? "" }), "close")}
      </div>
    </div>`;
}

function tabMenu(menu) {
  const tabs = columnTabs();
  const at = tabs.indexOf(menu.id);
  const item = (label, act, enabled = true) =>
    `<button class="menu__item" data-tab-act="${act}" ${enabled ? "" : "disabled"}><span>${escape(t(label))}</span></button>`;
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--context" role="menu" style="left:${Math.max(8, Math.min(menu.x, window.innerWidth - 240))}px;top:${menu.y}px">
        ${
          state.layout > 1 && !isProjectTab(menu.id)
            ? Array.from({ length: state.layout }, (_, index) => item(t("Open in pane {number}", { number: index + 1 }), `pane-${index}`)).join("") +
              '<div class="menu__divider"></div>'
            : ""
        }
        ${item(tabsVertical() ? "Move up" : "Move left", "left", at > 0)}
        ${item(tabsVertical() ? "Move down" : "Move right", "right", at < tabs.length - 1)}
        <div class="menu__divider"></div>
        ${item(state.running.includes(menu.id) ? "Hide tab" : "Close tab", "close")}
        ${state.running.includes(menu.id) ? item("Stop and close", "stop") : ""}
        ${item("Close other tabs", "others", tabs.length > 1)}
        <div class="menu__divider"></div>
        ${item(state.pinnedTabs.has(menu.id) ? "Unpin tab" : "Pin tab", "pin")}
      </div>
    </div>`;
}

/// Whether the computer is being kept awake right now, as the system
/// answered, not just what the setting asks for.
export const awakeActive = () => state.awake === true;

/// "Awake ⌄", as on macOS: the three modes, then Settings.
/// The sidebar's own options, as the macOS sidebar menu has them.
function workspaceMenu() {
  const item = (on, act, name) => menuItem("", t(name), `data-workspace-option="${act}"`, { on });
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchorStyle()}">
        <div class="menu__caption">${escape(t("Projects"))}</div>
        ${item(state.groupHierarchy !== false, "hierarchy", "Show group hierarchy")}
        ${item(!!state.settings.sort_projects, "sort", "Sort projects by name")}
        ${item(state.settings.compact_sidebar !== false, "compact", "Compact rows")}
        <div class="menu__divider"></div>
        ${menuItem("book", t("Words Convoy uses"), 'data-action="glossary"')}
        ${
          state.projects.length
            ? `<div class="menu__divider"></div>
               ${menuItem("trash", t("Remove all projects…"), 'data-action="remove-all-projects"', { danger: true })}`
            : ""
        }
      </div>
    </div>`;
}

/// Which account new sessions of one agent start with, from the limits.
function accountMenu(agent) {
  const active = activeAccount(agent);
  const item = (id, name) => `
    <button class="menu__item" data-account-pick="${agent}:${escape(id)}">
      <span class="menu__icon">${active === id ? icons.check : ""}</span><span>${escape(name)}</span>
    </button>`;
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--status" role="menu" style="${statusStyle()}">
        <div class="menu__heading">${escape(t("{agent} account", { agent: agentName(agent) }))}</div>
        ${item("", t("System login"))}
        ${(state.profiles ?? []).filter((profile) => profile.agent === agent).map((profile) => item(profile.id, profile.label)).join("")}
        <div class="menu__divider"></div>
        <button class="menu__item" data-settings-open="Accounts"><span class="menu__icon">${icons.person}</span><span>${escape(t("Manage accounts…"))}</span></button>
      </div>
    </div>`;
}

/// The account chip for an agent, shown once there is an account to pick.
function accountRow(agent) {
  if (!(state.profiles ?? []).some((profile) => profile.agent === agent)) return "";
  const id = activeAccount(agent);
  const name = id ? state.profiles.find((profile) => profile.id === id)?.label : null;
  return menuItem("person", t("{agent} account", { agent: agentName(agent) }), `data-action="account-menu" data-agent="${agent}"`, { end: name ?? t("System") });
}

/// Why a session's agent runs, in words.
export function reasonText(item) {
  const [label, vars] = runReason(item, { tasks: [...knownTasks().values()], automations: state.allAutomations ?? [], sessions: state.allSessions });
  return t(label, vars);
}

/// Home's "N running": each agent, why it runs, what it does and
/// for how long, and each project's queue. A row opens its session; Sleep
/// stops it and keeps the conversation.
function runningMenu() {
  const started = startTimes(state.activity);
  // Opened from a project's Home, it is about that project.
  const only = state.anchor?.status ? null : homeProject();
  const rows = state.running
    .map((id) => anySession(id))
    .filter((item) => item && (!only || item.project_id === only))
    .map((item) => {
      const now = sessionState(item, true);
      const owner = state.projects.find((entry) => entry.id === item.project_id);
      const [label, vars] = since(started.get(item.id)) || [];
      const meta = [owner?.title, t(sessionLabel(now)), label ? t("for {time}", { time: t(label, vars) }) : ""].filter(Boolean).join(" · ");
      return `
        <div class="running-row" role="none">
          <button class="running-row__main" role="menuitem" data-open="${escape(item.id)}">
            <span class="dot dot--${sessionTone(now)}" aria-hidden="true"></span>
            <span class="running-row__text">
              <span class="running-row__title">${escape(item.title)}</span>
              <span class="running-row__why">${escape(reasonText(item))}</span>
              <span class="running-row__meta">${escape(meta)}</span>
            </span>
          </button>
          ${isRemote ? "" : button({ icon: "moon", kind: "quiet", title: t("Sleep: stop it and keep the conversation"), data: { "running-sleep": item.id } })}
        </div>`;
    })
    .join("");
  const queues = [...new Set([...state.queues, ...(state.queuePaused?.keys() ?? [])])]
    .filter((id) => !only || id === only)
    .map((id) => {
      const owner = state.projects.find((entry) => entry.id === id);
      const paused = !state.queues.has(id) && state.queuePaused?.get(id);
      const text = paused ? t("Queue paused: {reason}", { reason: paused.reason }) : t("Queue running");
      return `<button class="menu__item running-queue${paused ? " running-queue--paused" : ""}" role="menuitem" data-queue-open="${escape(id)}">
          <span class="menu__icon">${paused ? icons.warn : icons.list}</span><span><strong>${escape(owner?.title ?? "")}</strong> · ${escape(text)}</span>
        </button>`;
    })
    .join("");
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--running" role="menu" data-scroll="running" style="${anchorStyle()}" aria-label="${escape(t("Running"))}">
        <div class="menu__heading">${escape(t("Running"))}</div>
        ${rows || `<div class="menu__empty">${escape(t("Nothing is running."))}</div>`}
        ${queues ? `<div class="menu__divider"></div>${queues}` : ""}
        <div class="menu__divider"></div>
        <button class="menu__item" role="menuitem" data-action="dashboard">
          <span class="menu__icon">${icons.board}</span><span>${escape(t("Agent Dashboard"))}</span>
        </button>
      </div>
    </div>`;
}

function awakeMenu() {
  const mode = state.settings.keep_awake;
  const item = (value, name) => `
    <button class="menu__item" data-awake="${value}">
      <span class="menu__icon">${mode === value ? icons.check : ""}</span><span>${escape(t(name))}</span>
    </button>`;
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--awake" role="menu" style="${statusStyle()}">
        <div class="menu__heading">${escape(t("Keep awake"))}</div>
        ${item("always", "Always while Convoy is open")}
        ${item("sessions", "While a session is running")}
        ${item("off", "Off — normal system sleep")}
        <div class="menu__divider"></div>
        <button class="menu__item" data-action="awake-settings">
          <span class="menu__icon">${icons.gear}</span><span>${escape(t("Settings…"))}</span>
        </button>
      </div>
    </div>`;
}

/// Places what the status bar opened above its button; anywhere else the
/// stylesheet has its place.
export const statusStyle = () => (state.operator && state.anchor?.status ? anchorStyle() : "");

/// Places a menu under the control that opened it, kept on screen.
export const anchorStyle = () => {
  const at = state.anchor;
  if (!at) return "";
  // A control at the bottom of the window (a chat's composer) opens upwards,
  // as far as the window's top: a longer menu scrolls.
  if (at.bottom != null) return `bottom:${at.bottom}px;left:${Math.max(8, at.left)}px;top:auto;--room:calc(100vh - ${at.bottom + 8}px)`;
  const top = Math.min(at.top, Math.max(8, window.innerHeight - 420));
  // A control in the left half (the sidebar) opens its menu rightwards, so
  // a wide menu never runs past the window's left edge.
  if (at.left < window.innerWidth / 2) return `top:${top}px;left:${Math.max(8, at.left)}px`;
  return `top:${top}px;right:${at.right}px`;
};
