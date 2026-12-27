// A task's own page: where it stands, then the road it takes — plan, build,
// review, test, publish, document — across the page with how far each step
// got, and under it one step: its session and what it found. Before, this was a form with five
// panels stacked above the fields, and the sessions were only in menus.

import { button, escape } from "./ui.js";
import { anySession, phaseOf, sessionState, state, stepsOf } from "./state.js";
import { agentIcon, icons } from "./icons.js";
import { agentName, splitDetails } from "./task-defaults.js";
import { markdown } from "./markdown.js";
import { t } from "./i18n.js";
import { STEP_STATES, prNumber, stepTime } from "./phase.js";
import { since } from "./running.js";
import { sessionLabel } from "./session-state.js";
import { phaseLine, runnable } from "./views-planning.js";
import { docsPanel, planPanel, publishPanel, qaPanel, reviewPanel, syncNotice } from "./dialogs.js";
import { SPECS } from "./views-docs.js";
import { prStrip } from "./pull-requests.js";
import { STEP_ROLES, stageButtons, stageLine } from "./stage-picker.js";

/// The spec files a task's details name, as Task from spec writes them.
const specFiles = (details) => [...new Set(details.match(/\.specdesk\/specs\/[^\s`'"]+?\.md/g) ?? [])];

/// The task the page shows, from whichever list holds it.
export const pageTask = () =>
  state.taskId ? (state.planning?.tasks.find((item) => item.id === state.taskId) ?? state.allTasks?.find((item) => item.id === state.taskId) ?? null) : null;

/// What a step found, under its line: the panels the form used to stack.
function stepDetail(step, task) {
  switch (step.key) {
    case "plan":
      return planPanel(task);
    case "build": {
      const parts = [];
      if (task.status === "failed" && task.last_error) parts.push(`<div class="qa-panel__findings qa-panel__findings--raw">${escape(task.last_error)}</div>`);
      if (task.status === "changes" && task.findings) parts.push(`<details open><summary>${escape(t("Findings sent back"))}</summary><div class="qa-panel__findings">${markdown(task.findings)}</div></details>`);
      if (task.build_summary) parts.push(`<details><summary>${escape(t("What the builder reports"))}</summary><div class="qa-panel__findings">${markdown(task.build_summary)}</div></details>`);
      return parts.join("");
    }
    case "review":
      return task.review || task.round ? reviewPanel(task) : "";
    case "test":
      return qaPanel(task);
    case "publish":
      return publishPanel(task);
    case "document":
      return docsPanel(task);
    default:
      return "";
  }
}

/// A step's session, as a button that opens it, with its state.
function sessionButton(id) {
  const item = id ? anySession(id) : null;
  if (!item) return "";
  return `<button class="button button--quiet step__session" data-open="${escape(id)}" title="${escape(item.title)}">
      ${icons.terminal}<span>${escape(t("Open session"))}</span><span class="step__session-state">${escape(t(sessionLabel(sessionState(item))))}</span>
    </button>`;
}

// Every render rebuilds the page, which would start each animation over. So
// an animation is placed on the clock instead: its delay says how long ago it
// began. The loops share one clock; the rest count from when the page opened
// or the step changed.
const LOOP = 2400;
const ONCE = 900;
let opened = { id: null, at: 0 }; // `step`: the one clicked, if any
let states = new Map();

/// The page was left, so the next one opens anew.
export const leaveTaskPage = () => {
  opened = { id: null, at: 0 };
};

/// Shows a step's details; null goes back to following the current step.
export const showStep = (key) => {
  opened.step = key;
};

/// Whether a step has begun: it ran, or has a session. One that has not says
/// who will do it, and lets another be chosen.
const begun = (step) => step.state !== "pending" || !!step.session;

/// The step whose details show: the one clicked, else where the task stands,
/// else the last that passed.
function shownStep(steps, picked = null) {
  return steps.find((step) => step.key === picked) ?? steps.find((step) => step.current) ?? steps.findLast((step) => step.state === "passed") ?? steps[0];
}

/// Beside a step's mark: how long it has worked, counting while it does.
function timeSpent(step, task) {
  const time = stepTime(task, step.key);
  if (!time) return "";
  // A step that stopped or failed no longer counts, even before its run ends.
  const runs = time.since != null && step.state !== "failed";
  const text = t(...since(Date.now() - time.ms));
  return `<span class="step__time"${runs ? ` data-counts-from="${time.since}"` : ""} title="${escape(t(runs ? "Time at work so far" : "Time at work"))}">${escape(text)}</span>`;
}

/// Every second, the counting times move on in place, with no render.
export function tickTimes() {
  for (const node of document.querySelectorAll("[data-counts-from]")) {
    const text = t(...since(Number(node.dataset.countsFrom)));
    if (node.textContent !== text) node.textContent = text;
  }
}

/// The road across the page: each step's mark with its agent, joined by arrows.
function road(steps, task, shown) {
  const now = performance.now();
  const marks = steps.map((step, index) => {
    // How long ago a part of the step changed, while its animation lasts.
    const changed = (part, value) => {
      const key = `${step.key}:${part}`;
      const before = states.get(key);
      const at = !before ? -Infinity : before.value === value ? before.at : now;
      states.set(key, { value, at });
      return now - at < ONCE ? `--since:${Math.round(at - now)}ms` : "";
    };
    const landed = changed("state", step.state);
    const moved = changed("arrow", step.arrow);
    const agent = anySession(step.session)?.agent ?? step.agent;
    const who = agent ? agentName(agent) : "";
    return `
    <li class="step step--${step.state}${step.current ? " step--current" : ""} step--begun${step === shown ? " step--shown" : ""}${landed ? " step--changed" : ""}" data-step="${step.key}"${step.current ? ' aria-current="step"' : ""}
        style="--step:${index};${landed}">
      <span class="step__mark"${who ? ` role="img" aria-label="${escape(who)}" title="${escape(who)}"` : ' aria-hidden="true"'}>
        ${agent ? agentIcon(agent, 16) : icons.terminal}
        ${step.state === "passed" || step.state === "failed" ? `<span class="step__badge">${step.state === "passed" ? icons.check : icons.close}</span>` : ""}
      </span>
      ${index < steps.length - 1 ? `<span class="step__arrow step__arrow--${step.arrow}${moved ? " step__arrow--changed" : ""}" style="${moved}" aria-hidden="true"></span>` : ""}
      ${timeSpent(step, task)}
      <button class="step__label" aria-expanded="${step === shown}" aria-controls="step-detail-${step.key}">${escape(t(step.label))}</button>
      <span class="step__state">${escape(t(STEP_STATES[step.state]))}</span>
    </li>`;
  });
  const age = now - opened.at;
  return `<ol class="steps${age < ONCE ? " steps--opening" : ""}" style="--clock:-${Math.round(now % LOOP)}ms;--opened:-${Math.round(Math.min(age, ONCE))}ms">${marks.join("")}</ol>`;
}

/// Under the road: who does the step, and what it found. The steps not shown
/// are only hidden, so a comment typed on the plan outlives a look elsewhere.
function stepSection(step, task, steps, shown) {
  const role = STEP_ROLES[step.key];
  const who = task.stages?.[role];
  const before = steps[steps.indexOf(step) - 1];
  const waits = task.status === "queued" && !steps.some(begun) ? t("It starts once the task is run.") : t("It starts by itself when the stage “{stage}” ends.", { stage: t(before?.label ?? "Build") });
  // Checks that only run commands, and a plain push, have no agent to pick.
  const agentless = !step.agent && ["test", "publish"].includes(step.key);
  const by = !begun(step)
    ? agentless
      ? ""
      : `<span class="step-by__label">${escape(t("Done by"))}</span>${stageButtons("task", task.id, role, who, t(step.label))}${
          task.own_stages?.includes(role) ? button({ label: t("As in the project"), icon: "undo", kind: "quiet", data: { "stage-reset": `task~${task.id}~${role}` } }) : ""
        }`
    : who && step.agent
      ? stageLine(sessionStage(step) ?? who)
      : "";
  return `
    <section class="step-detail" id="step-detail-${step.key}" data-step-detail="${step.key}"${step === shown ? "" : " hidden"}>
      <div class="step-detail__head"><h2>${escape(t(step.label))}</h2>${step.session === phaseSession(task) ? "" : sessionButton(step.session)}</div>
      ${by ? `<div class="step-by">${by}</div>` : ""}
      ${begun(step) ? stepDetail(step, task) || `<p>${escape(t(STEP_STATES[step.state]))}</p>` : `<p>${escape(waits)}</p>${stepDetail(step, task)}`}
    </section>`;
}

/// Whom a begun step really ran on, which a later choice does not change.
function sessionStage(step) {
  const item = step.session ? anySession(step.session) : null;
  return item && { agent: item.agent, model: item.model, effort: item.effort };
}

/// The session the head's own button opens.
const phaseSession = (task) => {
  const id = phaseOf(task).session ?? task.session_id;
  return id && anySession(id) ? id : null;
};

/// What stands beside the step: the task's words, when it is done, and where
/// it lives.
function facts(task) {
  const { text, criteria } = splitDetails(task.details);
  const done = task.status === "done";
  const session = task.session_id ? anySession(task.session_id) : null;
  const rows = [
    task.source?.key && [task.source.tracker ? task.source.tracker[0].toUpperCase() + task.source.tracker.slice(1) : t("Issue"), task.source.url ? `<button class="link-button" data-issue-source="${escape(task.id)}">${escape(task.source.key)}</button>` : escape(task.source.key)],
    session?.branch && [t("Branch"), `<code>${escape(session.branch)}</code>`],
    task.pr_url && [t("Pull request"), `<button class="link-button" data-task-pr="${escape(task.id)}">${escape(prNumber(task.pr_url) ? `#${prNumber(task.pr_url)}` : t("Open"))}</button>`],
    task.blocked_by?.length && [t("Waits for"), escape(task.blocked_by.join(", "))],
  ].filter(Boolean);
  return `
    <aside class="task-page__aside">
      <section>
        <h3>${escape(t("Description"))}</h3>
        ${specFiles(text)
          .map((path) => button({ label: path.replace(SPECS, ""), icon: "doc", data: { "task-spec-open": path }, title: t("Open in Docs") }))
          .join("")}
        <div class="task-page__text">${text.trim() ? markdown(text) : escape(t("No description"))}</div>
      </section>
      ${criteria.length ? `<section><h3>${escape(t("Done when"))}</h3><ul class="criteria">${criteria.map((line) => `<li${done ? ' class="criteria--met"' : ""}>${done ? icons.checkCircle : icons.circle}<span>${escape(line)}</span></li>`).join("")}</ul></section>` : ""}
      ${rows.length ? `<dl class="facts">${rows.map(([name, value]) => `<dt>${escape(name)}</dt><dd>${value}</dd>`).join("")}</dl>` : ""}
    </aside>`;
}

/// The one thing to do next, from where the task stands.
function primaryAction(task, phase) {
  if (phase.action === "retry") {
    return `${button({ label: t("Start over"), data: { "task-retry": task.id, fresh: "1" }, title: t("Starts again in a new session") })}
      ${button({ label: t("Retry"), icon: "restart", kind: "primary", data: { "task-retry": task.id }, title: t("Continues its conversation, told what went wrong") })}`;
  }
  if (phase.action === "run" && runnable(task)) {
    return button({ label: task.plan_first && task.plan?.status !== "approved" ? t("Make a plan") : t("Run"), icon: "play", kind: "primary", data: { "task-run": task.id } });
  }
  if (phase.action === "mark-done") return button({ label: t("Accept"), icon: "check", kind: "primary", action: "task-mark-done" });
  return "";
}

export function taskPage() {
  const task = pageTask();
  if (!task) return "";
  const project = state.projects.find((item) => item.id === task.project_id);
  const phase = phaseOf(task);
  const steps = stepsOf(task, project).filter((step) => step.on);
  if (opened.id !== task.id) {
    opened = { id: task.id, at: performance.now() };
    states = new Map();
  }
  const shown = shownStep(steps, opened.step);
  const session = phaseSession(task);
  const primary = primaryAction(task, phase);
  return `
    <div class="task-bar"><button class="task-page__back" data-action="task-back">${icons.chevronLeft}${escape(t("{project}, tasks", { project: project?.title ?? "" }))}</button></div>
    <div class="task-page" data-scroll="task-page" data-task-page="${escape(task.id)}">
      <div class="task-page__title-row">
        <h1 class="task-page__title">${escape(task.title)}</h1>
        ${session ? button({ label: t("Open session"), icon: "chat", kind: primary ? "" : "primary", data: { open: session } }) : ""}
        ${primary}
        ${button({ icon: "more", kind: "quiet", title: t("Task actions"), data: { "task-more": task.id } })}
      </div>
      <div class="task-page__phase"><span class="state__dot state__dot--${phase.tone}"></span><span>${escape(phaseLine(phase))}</span></div>
      ${prStrip(task)}
      ${syncNotice(task)}
      ${road(steps, task, shown)}
      <div class="task-page__two">
        <div>${steps.map((step) => stepSection(step, task, steps, shown)).join("")}</div>
        ${facts(task)}
      </div>
    </div>`;
}
