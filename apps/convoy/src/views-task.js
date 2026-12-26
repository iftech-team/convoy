// A task's own page: where it stands, then the road it takes — plan, build,
// review, test, publish, document — across the page with how far each step
// got, and under it one step: its session and what it found. Before, this was a form with five
// panels stacked above the fields, and the sessions were only in menus.

import { button, escape } from "./ui.js";
import { anySession, phaseOf, sessionState, state, stepsOf } from "./state.js";
import { agentIcon, icons } from "./icons.js";
import { agentName } from "./task-defaults.js";
import { markdown } from "./markdown.js";
import { t } from "./i18n.js";
import { PHASES, STEP_STATES, stepTime } from "./phase.js";
import { since } from "./running.js";
import { sessionLabel } from "./session-state.js";
import { phaseLine, runnable } from "./views-planning.js";
import { docsPanel, planPanel, publishPanel, qaPanel, reviewPanel, syncNotice } from "./dialogs.js";
import { SPECS } from "./views-docs.js";
import { prStrip } from "./pull-requests.js";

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

/// Whether a step has anything to open: it ran, or has a session.
const begun = (step) => step.state !== "pending" || !!step.session;

/// The step whose details show: the one clicked, else where the task stands,
/// else the last that passed.
function shownStep(steps, picked = null) {
  const open = steps.filter(begun);
  return open.find((step) => step.key === picked) ?? open.find((step) => step.current) ?? open.findLast((step) => step.state === "passed");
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
    <li class="step step--${step.state}${step.current ? " step--current" : ""}${begun(step) ? " step--begun" : ""}${step === shown ? " step--shown" : ""}${landed ? " step--changed" : ""}" data-step="${step.key}"${step.current ? ' aria-current="step"' : ""}
        style="--step:${index};${landed}">
      <span class="step__mark"${who ? ` role="img" aria-label="${escape(who)}" title="${escape(who)}"` : ' aria-hidden="true"'}>
        ${agent ? agentIcon(agent, 16) : icons.terminal}
        ${step.state === "passed" || step.state === "failed" ? `<span class="step__badge">${step.state === "passed" ? icons.check : icons.close}</span>` : ""}
      </span>
      ${index < steps.length - 1 ? `<span class="step__arrow step__arrow--${step.arrow}${moved ? " step__arrow--changed" : ""}" style="${moved}" aria-hidden="true"></span>` : ""}
      ${timeSpent(step, task)}
      ${
        begun(step)
          ? `<button class="step__label" aria-expanded="${step === shown}" aria-controls="step-detail-${step.key}">${escape(t(step.label))}</button>`
          : `<span class="step__label">${escape(t(step.label))}</span>`
      }
      <span class="step__state">${escape(t(STEP_STATES[step.state]))}</span>
    </li>`;
  });
  const age = now - opened.at;
  return `<ol class="steps${age < ONCE ? " steps--opening" : ""}" style="--clock:-${Math.round(now % LOOP)}ms;--opened:-${Math.round(Math.min(age, ONCE))}ms">${marks.join("")}</ol>`;
}

/// Under the road: a step's session and what it found. The steps not shown
/// are only hidden, so a comment typed on the plan outlives a look elsewhere.
function stepSection(step, task, shown) {
  if (!begun(step)) return "";
  const detail = stepDetail(step, task);
  const session = sessionButton(step.session);
  return `
    <section class="step-detail" id="step-detail-${step.key}" data-step-detail="${step.key}"${step === shown ? "" : " hidden"}>
      <div class="step-detail__head">
        <h3 class="task-page__heading">${escape(t(step.label))}</h3>
        <span class="section__spacer"></span>
        ${session}
      </div>
      ${detail || (session ? "" : `<p class="step-detail__empty">${escape(t(STEP_STATES[step.state]))}</p>`)}
    </section>`;
}

/// The one thing to do next, from where the task stands.
function primaryAction(task, phase) {
  if (phase.action === "retry") {
    return `${button({ label: t("Retry"), icon: "refresh", kind: "primary", data: { "task-retry": task.id }, title: t("Continues its conversation, told what went wrong") })}
      ${button({ label: t("Start over"), data: { "task-retry": task.id, fresh: "1" }, title: t("Starts again in a new session") })}`;
  }
  if (phase.action === "run" && runnable(task)) {
    return button({ label: task.plan_first && task.plan?.status !== "approved" ? t("Make a plan") : t("Run"), icon: "play", kind: "primary", data: { "task-run": task.id } });
  }
  if (phase.action === "mark-done") return button({ label: t("Mark done"), icon: "check", kind: "primary", action: "task-mark-done" });
  if (phase.action === "open-session" && phase.session) return button({ label: t("Open session"), icon: "terminal", kind: "primary", data: { open: phase.session } });
  return "";
}

export function taskPage() {
  const task = pageTask();
  if (!task) return "";
  const project = state.projects.find((item) => item.id === task.project_id);
  const phase = phaseOf(task);
  const [, phaseName] = PHASES.find(([key]) => key === phase.phase);
  const steps = stepsOf(task, project).filter((step) => step.on);
  if (opened.id !== task.id) {
    opened = { id: task.id, at: performance.now() };
    states = new Map();
  }
  const shown = shownStep(steps, opened.step);
  return `
    <div class="task-page" data-scroll="task-page" data-task-page="${escape(task.id)}">
      <div class="task-page__head">
        <button class="link-button task-page__back" data-action="task-back">${icons.chevronLeft ?? "‹"} ${escape(t("Tasks"))}</button>
        <div class="task-page__title-row">
          <h2 class="task-page__title">
            ${task.source?.key && !task.title.startsWith(task.source.key) ? `<code class="task-page__key">${escape(task.source.key)}</code>` : ""}
            ${escape(task.title)}
          </h2>
          <div class="task-page__actions">
            ${primaryAction(task, phase)}
            ${button({ label: t("Edit…"), icon: "edit", action: "task-page-edit" })}
            ${button({ icon: "more", kind: "quiet", title: t("Task actions"), data: { "task-more": task.id } })}
          </div>
        </div>
        <div class="task-page__phase task-page__phase--${phase.phase}">
          <span class="state__dot state__dot--${phase.tone}"></span>
          <strong>${escape(t(phaseName))}</strong>
          <span>${escape(phaseLine(phase))}</span>
        </div>
        ${prStrip(task)}
        ${syncNotice(task)}
      </div>
      ${road(steps, task, shown)}
      ${steps.map((step) => stepSection(step, task, shown)).join("")}
      ${
        task.details
          ? `<section class="task-page__section">
               <h3 class="task-page__heading">${escape(t("Details"))}</h3>
               ${specFiles(task.details)
                 .map((path) => button({ label: path.replace(SPECS, ""), icon: "doc", data: { "task-spec-open": path }, title: t("Open in Docs") }))
                 .join("")}
               <div class="task-page__text">${markdown(task.details)}</div>
             </section>`
          : ""
      }
    </div>`;
}
