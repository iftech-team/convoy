// Specifications, tasks and the queue.
//
// A specification is revised and approved; a task references the revision it
// was written against; a session is prepared from both. A finished task
// reaches review, never done — accepting work stays a decision a person makes.

import { button, escape, menuItem } from "./ui.js";
import { phaseOf, project, state } from "./state.js";
import { PHASES } from "./phase.js";
import { TASK_SORTS, sortTasks } from "./task-sort.js";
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

/// The one line under a task's title: where it stands, with what it went
/// through once it is ready ("PR #42 open · QA passed").
export function phaseLine(phase) {
  const parts = phase.parts ?? [[phase.label, phase.vars]];
  return parts.map(([label, vars]) => t(label, vars)).join(" · ");
}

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

/// Where a task stands, in a word or two after its dot.
const standing = (phase) => `<span class="state__dot state__dot--${phase.tone}"></span><span class="task-line">${escape(phaseLine(phase))}</span>`;

const taskData = (task, phase) =>
  `data-task="${escape(task.id)}" data-task-menu="${escape(task.id)}" data-task-card="${escape(task.id)}" data-phase="${phase.phase}"`;

/// One line per task: where it stands, its title, tracker key and project.
const taskRow = ([task, phase]) => `
  <button class="line-row" ${taskData(task, phase)}>
    <span class="state__dot state__dot--${phase.tone}"></span>
    <span class="line-row__title">${escape(bareTitle(task))}</span>
    ${projectName(task) ? `<span class="line-row__cell line-row__cell--extra">${escape(projectName(task))}</span>` : ""}
    <span class="line-row__cell line-row__cell--extra">${escape(task.source?.key ?? "")} ${syncChip(task, { compact: true })}</span>
    <span class="line-row__cell line-row__cell--wide">${escape(phaseLine(phase))}</span>
  </button>`;

/// Each task with its phase, worked out once per draw.
const withPhases = (tasks) => tasks.map((task) => [task, phaseOf(task)]);

const taskList = (tasks) =>
  `<div class="line-list">${withPhases(tasks)
    .filter(([, phase]) => !(state.hideDone && phase.phase === "done"))
    .map(taskRow)
    .join("")}</div>`;

/// Five columns. Cards drag between them: onto Working runs the task, onto
/// To run puts it back, onto Accept or Done sets that; Waits for you is only
/// ever reached by itself.
function board(tasks) {
  const all = withPhases(tasks);
  return `
    <div class="board board--phases" data-scroll="board">
      ${PHASES.filter(([key]) => !(state.hideDone && key === "done"))
        .map(([key, label]) => {
          const cards = all.filter(([, phase]) => phase.phase === key);
          return `
          <section class="board__column" data-task-column="${key}">
            <h2 class="board__head">${escape(t(label))}<span class="board__count">${cards.length}</span></h2>
            ${
              cards
                .map(
                  ([task, phase]) => `
              <button class="card" ${taskData(task, phase)}>
                <strong class="card__title">${escape(task.title)}</strong>
                ${projectName(task) ? `<span class="card__project">${escape(projectName(task))}</span>` : ""}
                <span class="card__foot">${standing(phase)}${syncChip(task)}</span>
              </button>`,
                )
                .join("") || `<div class="none">${escape(t("Empty"))}</div>`
            }
          </section>`;
        })
        .join("")}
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
