// Specifications, tasks and the queue.
//
// A specification is revised and approved; a task references the revision it
// was written against; a session is prepared from both. A finished task
// reaches review, never done — accepting work stays a decision a person makes.

import { button, escape, menuItem } from "./ui.js";
import { phaseOf, project, state } from "./state.js";
import { PHASES, stepTime } from "./phase.js";
import { since, startTimes } from "./running.js";
import { agentIcon, icons } from "./icons.js";
import { agentName } from "./task-defaults.js";
import { TASK_SORTS, priorityRank, sortTasks } from "./task-sort.js";
import { t } from "./i18n.js";
import { when } from "./views-history.js";

// ------------------------------------------------------------ tracker sync --

const TRACKERS = { linear: "Linear", jira: "Jira", peshbar: "Peshbar", notion: "Notion" };

/// Where a task stands with its tracker: sending, failed, sent, or null when
/// nothing was ever pushed.
export function syncState(task) {
  const sync = task.source ? task.sync : null;
  if (!sync) return null;
  if (sync.pending) return "pending";
  if (sync.failed) return "failed";
  return sync.last?.ok ? "ok" : null;
}

/// One line on it: "Peshbar MOB-4 · Set to In review, 14:02".
export function syncSummary(task) {
  const issue = `${TRACKERS[task.source?.tracker] ?? ""} ${task.source?.key ?? ""}`.trim();
  const last = task.sync?.last;
  switch (syncState(task)) {
    case "pending":
      return t("{issue} · sending to the tracker…", { issue });
    case "failed":
      return t("{issue} · not updated: {reason}", { issue, reason: last?.message ?? "" });
    case "ok":
      return t("{issue} · {what}, {when}", { issue, what: last.message, when: when(Date.parse(last.at)) });
    default:
      return "";
  }
}

// ----------------------------------------------------------------- phase --

/// Where a task stands, in words: who does what ("Codex is reviewing"), or
/// what it went through once it is ready ("PR #42 open · QA passed").
export function phaseLine(phase) {
  const parts = phase.parts ?? [[phase.label, phase.vars]];
  return parts.map(([label, vars]) => t(label, { ...vars, agent: agentName(phase.agent) })).join(" · ");
}

/// The agent's mark, with a dot for how it is: at work, asking, stopped. The
/// dot alone while no agent works.
export const agentMark = ({ agent, tone }) =>
  `<span class="agent-mark" aria-hidden="true">${agent ? agentIcon(agent, 14) : ""}<span class="state__dot state__dot--${tone}"></span></span>`;

/// How long the step at work has taken, counting on (`tickTimes`): by the
/// step's own clock, else since its session started. Nothing while it waits.
export function workTime(task, phase) {
  if (phase.phase !== "working") return "";
  const from = stepTime(task, phase.step)?.since ?? startTimes(state.activity).get(phase.session);
  const [label, vars] = since(from) || [];
  return label ? `<span class="work-time" data-counts-from="${from}">${escape(t(label, vars))}</span>` : "";
}

/// The one line on who does what on a task, the same on its card, in the
/// list, in the sidebar and on its page; Home sets its parts apart.
export const agentLine = (task, phase, { time = true } = {}) =>
  `<span class="agent-line agent-line--${phase.tone}">${agentMark(phase)}<span class="agent-line__text">${escape(phaseLine(phase))}</span>${time ? workTime(task, phase) : ""}</span>`;

/// The issue key, marked with how its last push went; `compact` drops the
/// key where the row already shows it.
export function syncChip(task, { compact = false } = {}) {
  const kind = syncState(task);
  if (!kind) return "";
  const mark = { pending: "…", failed: "!", ok: "✓" }[kind];
  const summary = escape(syncSummary(task));
  return `<span class="sync-chip sync-chip--${kind}${compact ? " sync-chip--compact" : ""}" title="${summary}" aria-label="${summary}">${compact ? "" : escape(task.source.key)}<span class="sync-chip__mark" aria-hidden="true">${mark}</span></span>`;
}

/// The tasks shown: this project's, or every project's.
export const shownTasks = () =>
  state.taskScope === "all" ? (state.allTasks ?? []) : (state.planning?.tasks ?? []);

export function tasksView() {
  const planning = state.planning;
  if (!planning) return `<div class="page"><div class="list__none">${escape(t("Reading…"))}</div></div>`;
  const running = state.queues.has(state.projectId);
  const tasks = sortTasks(shownTasks(), state.taskSort);
  const head = `
    <div class="toolbar">
      <span class="toolbar__text">${escape(running ? t("The queue is running: the next task starts by itself.") : t("The queue is stopped. To run: {count}.", { count: planning.queued }))}</span>
      ${button({
        label: running ? t("Stop the queue") : t("Start the queue"),
        icon: running ? "pause" : "play",
        action: running ? "queue-stop" : "queue-start",
        disabled: !running && planning.queued === 0,
      })}
      ${button({ label: t("View"), icon: "sliders", action: "task-filters", kind: "quiet" })}
    </div>`;
  const body = !tasks.length
    ? `<div class="none none--big"><p>${escape(t("No tasks yet. Add the first one and an agent will take it through the stages."))}</p>${button({ label: t("New task"), icon: "plus", action: "new-task" })}</div>`
    : state.taskView === "list"
      ? taskList(tasks)
      : board(tasks);
  return `<div class="page" data-scroll="tasks">${head}${queuePaused()}${body}</div>`;
}

/// Why this project's queue paused by itself, with Retry.
function queuePaused() {
  const paused = state.queuePaused.get(state.projectId);
  if (!paused || state.queues.has(state.projectId)) return "";
  const task = paused.taskId ? (state.planning?.tasks ?? []).find((item) => item.id === paused.taskId) : null;
  const what = paused.title ? t("{task} did not finish: {reason}.", { task: `“${paused.title}”`, reason: paused.reason }) : `${paused.reason}.`;
  return `
    <div class="ask-box queue-strip--paused" role="status">
      <span class="ask-box__text"><strong>${escape(t("The queue paused"))}.</strong> ${escape(what)}</span>
      ${button({ icon: "close", kind: "quiet", title: t("Dismiss"), data: { "queue-dismiss": state.projectId } })}
      ${task?.status === "failed" ? button({ label: t("Retry and resume"), icon: "restart", data: { "queue-retry": task.id } }) : ""}
    </div>`;
}

/// Tasks that can be started from here: waiting, or back after a failure or
/// a request for changes.
export const runnable = (task) => ["queued", "failed", "changes", "attention"].includes(task.status);

const projectName = (task) =>
  state.taskScope === "all" ? state.projects.find((item) => item.id === task.project_id)?.title : "";

/// A task's title without the tracker key it was imported with: the list
/// shows the key beside it.
const bareTitle = (task) => {
  const key = task.source?.key ?? "";
  return key && task.title.startsWith(`${key}: `) ? task.title.slice(key.length + 2) : task.title;
};

/// Each phase's mark, by its key.
const PHASE_ICONS = { todo: "circle", working: "clock", needs_you: "question", ready: "review", done: "checkCircle" };
const phaseIcon = (key) => `<span class="phase-icon phase-icon--${key}" aria-hidden="true">${icons[PHASE_ICONS[key]]}</span>`;

/// The priority the tracker gave a task, as bars; the urgent one as a sign.
function priorityMark(task) {
  const rank = priorityRank(task.source?.priority);
  if (rank > 4) return "";
  const title = escape(t("Priority: {priority}", { priority: task.source.priority }));
  return `<span class="priority priority--${rank}" role="img" aria-label="${title}" title="${title}">${rank ? "<i></i><i></i><i></i>" : icons.warn}</span>`;
}

const taskData = (task, phase) =>
  `data-task="${escape(task.id)}" data-task-menu="${escape(task.id)}" data-task-card="${escape(task.id)}" data-phase="${phase.phase}"`;

/// One line per task: its phase, title, tracker key and project, and who does
/// what on it.
const taskRow = ([task, phase]) => `
  <button class="line-row" ${taskData(task, phase)}>
    ${phaseIcon(phase.phase)}
    <span class="line-row__title">${escape(bareTitle(task))}</span>
    ${projectName(task) ? `<span class="line-row__cell line-row__cell--extra">${escape(projectName(task))}</span>` : ""}
    <span class="line-row__cell line-row__cell--extra">${escape(task.source?.key ?? "")} ${syncChip(task, { compact: true })}</span>
    <span class="line-row__cell line-row__cell--wide line-row__cell--task">${agentLine(task, phase)}</span>
  </button>`;

/// Each task with its phase, worked out once per draw.
const withPhases = (tasks) => tasks.map((task) => [task, phaseOf(task)]);

const taskList = (tasks) =>
  `<div class="line-list">${withPhases(tasks)
    .filter(([, phase]) => !(state.hideDone && phase.phase === "done"))
    .map(taskRow)
    .join("")}</div>`;

/// A task's card: its key, project and priority where it has them, its title,
/// and who does what. A task that only waits its turn, or is done, says no
/// more than its column does, so its agent stands beside the title instead.
function taskCard([task, phase]) {
  const quiet = ["Waiting to start", "Done"].includes(phase.label);
  const head = [
    task.source?.key ? `<span class="card__key">${escape(task.source.key)}</span>${syncChip(task, { compact: true })}` : "",
    projectName(task) ? `<span class="card__project">${escape(projectName(task))}</span>` : "",
    priorityMark(task),
  ].join("");
  const who = escape(agentName(phase.agent));
  return `
    <button class="card" ${taskData(task, phase)}>
      ${head ? `<span class="card__head">${head}</span>` : ""}
      <span class="card__top">
        <strong class="card__title">${escape(bareTitle(task))}</strong>
        ${quiet ? `<span class="card__agent" role="img" aria-label="${who}" title="${who}">${agentIcon(phase.agent, 14)}</span>` : ""}
      </span>
      ${quiet ? "" : `<span class="card__foot">${agentLine(task, phase)}</span>`}
    </button>`;
}

/// Five columns, each with a scroll of its own. Cards drag between them: onto
/// In progress runs the task, onto To do puts it back, onto Ready or Done sets
/// that; Needs you is only ever reached by itself. Hidden, Done is a narrow
/// column that still takes a drop, and a press opens it again.
function board(tasks) {
  const all = withPhases(tasks);
  return `
    <div class="board board--phases${state.hideDone ? " board--done-hidden" : ""}" data-scroll="board">
      ${PHASES.map(([key, label]) => {
        const cards = all.filter(([, phase]) => phase.phase === key);
        const head = `${phaseIcon(key)}<span class="board__name">${escape(t(label))}</span><span class="board__count">${cards.length}</span>`;
        if (state.hideDone && key === "done") {
          return `
          <section class="board__column board__column--hidden" data-task-column="done">
            <button class="board__head" data-action="hide-done" title="${escape(t("Show done"))}">${head}</button>
          </section>`;
        }
        return `
          <section class="board__column" data-task-column="${key}">
            <h2 class="board__head">${head}</h2>
            <div class="board__cards" data-scroll="board-${key}">${cards.map(taskCard).join("")}</div>
          </section>`;
      }).join("")}
    </div>`;
}

/// The View menu: board or list, whose tasks, in which order, whether done
/// ones show, and the way to this project's stages.
export function taskFiltersMenu(anchor) {
  const current = TASK_SORTS.some(([key]) => key === state.taskSort) ? state.taskSort : "queue";
  const all = state.taskScope === "all";
  const list = state.taskView === "list";
  const done = shownTasks().filter((task) => phaseOf(task).phase === "done").length;
  const divider = '<div class="menu__divider"></div>';
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchor}">
        ${menuItem("board", t("As a board"), 'data-task-view="board"', { on: !list })}
        ${menuItem("list", t("As a list"), 'data-task-view="list"', { on: list })}
        ${divider}
        ${menuItem("", t("Hide done"), 'data-action="hide-done"', { on: !!state.hideDone, end: done })}
        <div class="menu__caption">${escape(t("Order"))}</div>
        ${TASK_SORTS.map(([key, label]) => menuItem("", t(label), `data-task-sort="${key}"`, { on: key === current })).join("")}
        <div class="menu__caption">${escape(t("Tasks from"))}</div>
        ${menuItem("", t("This project"), 'data-task-scope="project"', { on: !all })}
        ${menuItem("", t("All projects"), 'data-task-scope="all"', { on: all })}
        ${divider}
        ${menuItem("route", t("Stages and agents…"), 'data-action="project-pipeline"')}
      </div>
    </div>`;
}
