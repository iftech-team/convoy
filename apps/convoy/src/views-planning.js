// Specifications, tasks and the queue.
//
// A specification is revised and approved; a task references the revision it
// was written against; a session is prepared from both. A finished task
// reaches review, never done — accepting work stays a decision a person makes.

import { button, empty, escape, hint } from "./ui.js";
import { phaseOf, state } from "./state.js";
import { LIST_ORDER, PHASES } from "./phase.js";
import { TASK_SORTS, sortTasks } from "./task-sort.js";
import { agentIcon, icons } from "./icons.js";
import { t } from "./i18n.js";
import { when } from "./views-history.js";
import { queueState } from "./running.js";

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

/// The phase as a dot and its line; the full status is in the tooltip.
export function phaseTag(task, phase = phaseOf(task)) {
  const line = phaseLine(phase);
  const title = task.last_error && phase.phase === "needs_you" ? `${line}\n${task.last_error}` : line;
  return `<span class="phase-tag phase-tag--${phase.tone}" title="${escape(title)}"><span class="state__dot state__dot--${phase.tone}"></span><span class="phase-tag__text">${escape(line)}</span></span>`;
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
  if (!planning) return `<div class="list__none">${escape(t("Reading…"))}</div>`;
  const running = state.queues.has(state.projectId);
  const tasks = sortTasks(shownTasks(), state.taskSort);
  // Which tasks show is one menu, so the header keeps to one line.
  const sorted = TASK_SORTS.slice(1).find(([key]) => key === state.taskSort);
  const filters = [state.taskScope === "all" ? t("All projects") : "", state.hideDone ? t("Hide done") : "", sorted ? t(sorted[1]) : ""].filter(Boolean);

  const head = `
    <div class="section">
      <h2 class="section__title">${escape(t("Tasks"))}
        <span class="section__count">${tasks.length}</span>
      </h2>
      <div class="segmented">
        <button data-task-view="list" aria-pressed="${state.taskView === "list"}">${escape(t("List"))}</button>
        <button data-task-view="board" aria-pressed="${state.taskView !== "list"}">${escape(t("Board"))}</button>
      </div>
      <button class="button${filters.length ? " button--on" : ""}" data-action="task-filters" aria-haspopup="menu"
              aria-expanded="${state.menu?.kind === "task-filters"}">
        ${icons.sliders}${escape(filters.join(" · ") || t("Filters"))}
      </button>
      <span class="section__spacer"></span>
      <span class="section__count">${escape(t("{count} waiting", { count: planning.queued }))} ${hint("waiting")}</span>
      ${button({
        label: running ? t("Pause") : t("Start them"),
        icon: running ? "stop" : "play",
        action: running ? "queue-stop" : "queue-start",
        kind: running ? "danger" : "",
        disabled: !running && planning.queued === 0,
      })}
      ${button({ label: t("Import tasks"), action: "import" })}
      ${button({ icon: "link", action: "integrations", title: t("Integrations") })}
      ${button({ label: t("New task"), icon: "plus", action: "new-task", kind: "primary" })}
    </div>`;

  if (!tasks.length) {
    return `${head}${empty("board", t("No tasks yet"), t("Add one to queue work for an agent."))}`;
  }
  return `${head}${queueStrip()}${state.taskView === "list" ? taskList(tasks) : board(tasks)}`;
}

const quoted = (task) => `“${task.title}”`;

/// This project's queue in a sentence or two: what it builds and what comes
/// next while it runs; why it stopped, and Retry, once it paused. Nothing
/// when the queue is off and nothing went wrong: the header says that.
function queueStrip() {
  const tasks = state.planning?.tasks ?? [];
  const paused = state.queuePaused.get(state.projectId) ?? null;
  const queue = queueState(tasks, { on: state.queues.has(state.projectId), paused });
  const blocked = queue.blocked
    .slice(0, 2)
    .map(([task, waits]) => t("{task} waits for {others}", { task: quoted(task), others: waits.map(quoted).join(", ") }));
  if (queue.state === "running") {
    const doing = queue.building.length
      ? t("Building {tasks}", { tasks: queue.building.map(quoted).join(", ") })
      : t("Starting the next task");
    const next = queue.next ? t("next {task}", { task: quoted(queue.next) }) : t("nothing else is ready");
    return `
      <div class="queue-strip queue-strip--running" role="status">
        <span class="state__dot state__dot--running" aria-hidden="true"></span>
        <div class="queue-strip__text">
          <strong>${escape(t("The queue is running"))}</strong>
          <span>${escape([doing, next, ...blocked].join(" · "))}</span>
        </div>
      </div>`;
  }
  if (queue.state === "paused") {
    const task = paused.taskId ? tasks.find((item) => item.id === paused.taskId) : null;
    const what = paused.title ? t("{task} did not finish: {reason}.", { task: `“${paused.title}”`, reason: paused.reason }) : `${paused.reason}.`;
    return `
      <div class="queue-strip queue-strip--paused" role="status">
        <span class="queue-strip__mark" aria-hidden="true">${icons.warn}</span>
        <div class="queue-strip__text">
          <strong>${escape(t("The queue paused"))}</strong>
          <span>${escape([what, queue.queued.length ? t("{count} waiting", { count: queue.queued.length }) : ""].filter(Boolean).join(" · "))}</span>
        </div>
        ${task?.status === "failed" ? button({ label: t("Retry and resume"), icon: "refresh", kind: "primary", data: { "queue-retry": task.id } }) : ""}
        ${button({ icon: "close", kind: "quiet", title: t("Dismiss"), data: { "queue-dismiss": state.projectId } })}
      </div>`;
  }
  return "";
}

/// Tasks that can be started from here: waiting, or back after a failure or
/// a request for changes.
export const runnable = (task) => ["queued", "failed", "changes", "attention"].includes(task.status);

const projectName = (task) =>
  state.taskScope === "all" ? state.projects.find((item) => item.id === task.project_id)?.title : "";

/// One line per task, as in Linear: phase ring, key, title, where it stands,
/// then its tracker and project. Rows drag onto another group like cards.
function taskRow(task, phase) {
  const owner = projectName(task);
  const key = task.source?.key ?? "";
  // An imported title often starts with its key, which the row already shows.
  const title = key && task.title.startsWith(`${key}: `) ? task.title.slice(key.length + 2) : task.title;
  const tags = [syncChip(task, { compact: true }), owner ? `<span class="badge badge--muted">${escape(owner)}</span>` : ""].join("");
  return `
    <div class="task-row" data-task="${escape(task.id)}" data-task-menu="${escape(task.id)}" data-task-card="${escape(task.id)}" data-phase="${phase.phase}">
      <span class="task-row__ring task-row__ring--${phase.tone}"></span>
      <span class="task-row__key">${escape(key)}</span>
      <button type="button" class="task-row__title" title="${escape(task.title)}">${escape(title)}</button>
      ${phaseTag(task, phase)}
      <span class="task-row__tags">${tags}</span>
      <span class="task-row__agent" title="${escape(task.model || "")}">${task.agent ? agentIcon(task.agent, 14) : ""}</span>
      <span class="task-row__actions">
        ${task.pr_url ? button({ icon: "open", kind: "quiet", title: t("Pull request"), data: { "task-pr": task.id } }) : ""}
        ${task.source?.url ? button({ icon: "open", kind: "quiet", title: t("Open {name}", { name: task.source.key }), data: { "issue-source": task.id } }) : ""}
        ${
          task.status === "failed"
            ? button({ icon: "refresh", kind: "quiet", title: t("Retry"), data: { "task-retry": task.id } })
            : runnable(task)
              ? button({ icon: "play", kind: "quiet", title: t("Run"), data: { "task-run": task.id } })
              : ""
        }
        ${button({ icon: "more", kind: "quiet", title: t("Task actions"), data: { "task-more": task.id } })}
      </span>
    </div>`;
}

/// Each task with its phase, worked out once per draw.
const withPhases = (tasks) => tasks.map((task) => [task, phaseOf(task)]);
const phasesShown = (order) => order.filter((key) => !(state.hideDone && key === "done")).map((key) => PHASES.find(([id]) => id === key));

/// Grouped by phase, what needs you first: a bar per group that folds shut,
/// empty groups left out. A group takes rows dropped on it.
function taskList(tasks) {
  const all = withPhases(tasks);
  return `<div class="task-list" data-scroll="task-list">${phasesShown(LIST_ORDER)
    .map(([key, label, tone]) => {
      const group = all.filter(([, phase]) => phase.phase === key);
      if (!group.length) return "";
      const folded = state.foldedStatuses?.has(key);
      return `
        <section class="task-list__group" data-task-column="${key}">
          <button class="task-group" data-task-group="${key}" aria-expanded="${!folded}">
            <span class="task-group__chevron">${folded ? icons.chevronRight : icons.chevronDown}</span>
            <span class="state__dot state__dot--${tone}"></span>
            <span class="task-group__title">${escape(t(label))}</span>
            <span class="board__count">${group.length}</span>
          </button>
          ${folded ? "" : group.map(([task, phase]) => taskRow(task, phase)).join("")}
        </section>`;
    })
    .join("")}</div>`;
}

/// Five columns. Cards drag between them: onto Working runs the task, onto
/// To do puts it back, onto Ready or Done sets that; Needs you is only ever
/// reached by itself.
function board(tasks) {
  const all = withPhases(tasks);
  return `
    <div class="board board--phases" data-scroll="board">
      ${phasesShown(PHASES.map(([key]) => key)).map(([key, label, tone]) => {
        const cards = all.filter(([, phase]) => phase.phase === key);
        return `
          <div class="board__column" data-task-column="${key}">
            <div class="board__head">
              <span class="state__dot state__dot--${tone}"></span>
              <span class="board__title">${escape(t(label))}</span>
              <span class="board__count">${cards.length}</span>
            </div>
            <div class="board__cards" data-scroll="board-${key}">
              ${
                cards.length
                  ? cards
                      .map(
                        ([task, phase]) => `
                <button class="card" data-task="${escape(task.id)}" data-task-menu="${escape(task.id)}"
                        data-task-card="${escape(task.id)}" data-phase="${phase.phase}">
                  <div class="card__title">${escape(task.title)}</div>
                  ${projectName(task) ? `<div class="card__project">${escape(projectName(task))}</div>` : ""}
                  <div class="card__foot">
                    ${phaseTag(task, phase)}
                    ${syncChip(task)}
                  </div>
                </button>`,
                      )
                      .join("")
                  : `<div class="board__empty">${escape(t("No tasks"))}</div>`
              }
            </div>
          </div>`;
      }).join("")}
    </div>`;
}

/// The Tasks header's Filters menu: whose tasks, in which order, and whether
/// done ones show.
export function taskFiltersMenu(anchor) {
  const scope = (value, label) => `
    <button class="menu__item" role="menuitemradio" aria-checked="${(state.taskScope === "all") === (value === "all")}" data-task-scope="${value}">
      <span class="menu__icon">${(state.taskScope === "all") === (value === "all") ? icons.check : ""}</span><span>${escape(t(label))}</span>
    </button>`;
  const current = TASK_SORTS.some(([key]) => key === state.taskSort) ? state.taskSort : "queue";
  const sort = ([key, label]) => `
    <button class="menu__item" role="menuitemradio" aria-checked="${key === current}" data-task-sort="${key}">
      <span class="menu__icon">${key === current ? icons.check : ""}</span><span>${escape(t(label))}</span>
    </button>`;
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchor}">
        <div class="helpers-menu__label">${escape(t("Show tasks from"))}</div>
        ${scope("project", "This project")}
        ${scope("all", "All projects")}
        <div class="menu__divider"></div>
        <div class="helpers-menu__label">${escape(t("Sort by"))}</div>
        ${TASK_SORTS.map(sort).join("")}
        <div class="menu__divider"></div>
        <label class="menu__item menu__check"><input type="checkbox" data-toggle-state="hideDone" ${state.hideDone ? "checked" : ""} /> <span>${escape(t("Hide done"))}</span></label>
      </div>
    </div>`;
}
