// Home and the Agent Dashboard: views over every project at once, as the
// macOS app has them. Home is also a project's first section, about it alone.

import { agentIcon, icons, projectIcon } from "./icons.js";
import { button, escape, plural } from "./ui.js";
import { agentAt, anySession, isRunning, phaseOf, sessionState, state, stepsOf } from "./state.js";
import { sessionLabel, sessionTone } from "./session-state.js";
import { eventText, reasonText } from "./views.js";
import { ASKS, inboxItems } from "./views-inbox.js";
import { language, t } from "./i18n.js";
import { exact, relative } from "./views-automations.js";
import { checklist } from "./onboarding.js";
import { agentMark, phaseLine, workTime } from "./views-planning.js";
import { since, startTimes } from "./running.js";

const ownerOf = (item) => state.projects.find((entry) => entry.id === item.project_id);

/// The first-run checklist from what the window has read.
export const gettingStarted = () =>
  checklist({ diagnostics: state.diagnostics, setupChecks: state.setupChecks, projects: state.projects, tasks: state.allTasks });

/// The checklist as a card: each step, done or with the button that does
/// it. `dismissible` offers to put it away.
export function checklistCard({ dismissible = true } = {}) {
  const list = gettingStarted();
  const steps = list.items
    .map(
      (item) => `
      <li class="checklist__item${item.done ? " checklist__item--done" : ""}" data-check="${item.key}">
        <span class="checklist__mark" aria-label="${escape(item.done ? t("Done") : t("Not yet"))}">${item.done ? icons.check : ""}</span>
        <span class="checklist__text">
          <span class="checklist__label">${escape(t(item.label))}</span>
          <span class="checklist__detail">${escape(t(item.detail[0], item.detail[1]))}</span>
        </span>
        ${item.done ? "" : button({ label: item.button ? t(item.button[0], item.button[1]) : t(item.label), kind: "quiet", data: { "checklist-do": item.action, "checklist-agent": item.agent ?? "" } })}
      </li>`,
    )
    .join("");
  return `
    <section class="checklist" aria-label="${escape(t("Get started"))}">
      <div class="checklist__head">
        <h3 class="checklist__title">${escape(t("Get started"))}</h3>
        <span class="checklist__count">${escape(t("{done} of {total} done", { done: list.done, total: list.total }))}</span>
        <span class="section__spacer"></span>
        ${dismissible ? button({ icon: "close", kind: "quiet", title: t("Hide"), action: "checklist-dismiss" }) : ""}
      </div>
      <ol class="checklist__items">${steps}</ol>
    </section>`;
}

/// One session as a card: its state, project and agent, and the one action
/// that fits — open it, or resume it.
function sessionCard(item, work) {
  const owner = ownerOf(item);
  const now = sessionState(item);
  const label = t(sessionLabel(now));
  const tone = sessionTone(now);
  return `
    <div class="home-card" data-open="${escape(item.id)}" data-menu-session="${escape(item.id)}">
      <div class="home-card__head">
        <span class="dot dot--${tone}"></span>
        <span class="home-card__title">${escape(item.title)}</span>
        ${agentIcon(item.agent, 13)}
      </div>
      <div class="home-card__meta">${escape([owner?.title, label, item.branch ? `⎇ ${item.branch}` : ""].filter(Boolean).join(" · "))}</div>
      ${isRunning(item.id) ? `<div class="home-card__why">${work ? [escape(phaseLine(work[1])), workTime(...work)].filter(Boolean).join(" · ") : escape(reasonText(item))}</div>` : ""}
      ${
        isRunning(item.id)
          ? ""
          : `<div class="home-card__actions">${button({ label: item.started ? t("Resume") : t("Start"), icon: "play", data: { start: item.id } })}</div>`
      }
    </div>`;
}

/// One line: what it is and where, what it says, and what to do about it.
const row = (mark, open, title, where, text, actions = "") => `
  <li class="home-row">${mark}
    <button class="home-row__main" ${open}>
      <span class="home-row__title"><strong>${escape(title)}</strong><span>${escape(where ?? "")}</span></span>
      <span class="home-row__text">${text}</span>
    </button>${actions}
  </li>`;
const dot = (tone) => `<span class="state__dot state__dot--${tone}"></span>`;
const acts = (...buttons) => `<span class="home-row__acts">${buttons.join("")}</span>`;
const section = (title, rows, aside = "") => `
  <section class="home-part"><div class="home-part__head"><h2>${escape(title)}</h2>${aside}</div>${rows}</section>`;

/// What only you can decide, each with its answer beside it: a question an
/// agent asks, a plan, a task that stopped, work ready to accept. `where`
/// names the project of each.
function decisions(tasks, waiting, where) {
  const asks = waiting.map(({ type, id, item }) => {
    const about = state.allSessions.find((entry) => entry.id === id);
    const open = `data-open="${escape(id)}"`;
    const mark = agentMark({ agent: agentAt({ session: id }), tone: "review" });
    // A task's agent asks in the words its card uses.
    const asking = tasks.map(phaseOf).find((phase) => phase.session === id && phase.phase === "needs_you");
    if (type !== "chat") return row(mark, open, about?.title ?? t("Session"), where(about), escape(asking ? phaseLine(asking) : t("Waiting in the terminal")), acts(button({ label: t("Answer"), data: { open: id } })));
    const answer = (label, decision, kind = "") => button({ label, kind, disabled: !!item.busy, data: { "inbox-answer": decision, "inbox-session": id, "inbox-request": item.request } });
    return row(mark, open, about?.title ?? t("Session"), where(about), `${escape(t(ASKS[item.approval] ?? ASKS.tool))} <code>${escape(String(item.detail || item.title || "").split("\n")[0].slice(0, 90))}</code>`, acts(answer(t("Deny"), "deny", "quiet"), answer(t("Allow"), "allow")));
  });
  const listed = new Set(waiting.map(({ id }) => id));
  const about = tasks
    .map((task) => [task, phaseOf(task)])
    .filter(([, phase]) => ["needs_you", "ready"].includes(phase.phase) && !(phase.session && listed.has(phase.session)))
    .map(([task, phase]) => {
      const open = `data-task="${escape(task.id)}"`;
      const action =
        task.status === "plan_review"
          ? acts(button({ label: t("Look"), kind: "quiet", data: { task: task.id } }), button({ label: t("Approve plan"), data: { "plan-approve": task.id } }))
          : phase.phase === "ready"
            ? acts(button({ label: t("Accept"), data: { "task-done": task.id } }))
            : phase.action === "retry"
              ? acts(button({ label: t("Retry"), data: { "task-retry": task.id } }))
              : phase.session
                ? acts(button({ label: t("Open session"), data: { open: phase.session } }))
                : "";
      return row(agentMark(phase), open, task.title, where(task), escape(phaseLine(phase)), action);
    });
  return [...asks, ...about];
}

/// How far along the road a task is, one mark a step.
const progress = (task) =>
  `<span class="home-steps" aria-hidden="true">${stepsOf(task).filter((step) => step.state !== "off").map((step) => `<i class="home-steps__${step.state}"></i>`).join("")}</span>`;

/// What waits, works and comes next: in every project, or in `projectId`.
export function homeView(projectId = null) {
  const here = (item) => !projectId || item?.project_id === projectId;
  const where = (item) => (projectId ? "" : ownerOf(item ?? {})?.title);
  const tasks = (state.allTasks ?? []).filter(here);
  const waits = decisions(tasks, inboxItems().filter(({ id }) => here(anySession(id))), where);
  const working = tasks.map((task) => [task, phaseOf(task)]).filter(([, phase]) => phase.phase === "working");
  const mine = new Set(working.flatMap(([task, phase]) => [task.session_id, phase.session]));
  const started = startTimes(state.activity);
  const passed = (id) => {
    const [label, vars] = since(started.get(id)) || [];
    return label ? t(label, vars) : "";
  };
  const alone = state.allSessions.filter((item) => here(item) && sessionState(item) === "working" && !mine.has(item.id));
  const work = [
    ...working.map(([task, phase]) =>
      row(agentMark(phase), `data-task="${escape(task.id)}"`, task.title, where(task), escape(phaseLine(phase)), `<span class="home-row__when">${progress(task)}${workTime(task, phase)}</span>`),
    ),
    ...alone.map((item) => row(agentMark({ agent: agentAt({ session: item.id }), tone: "running" }), `data-open="${escape(item.id)}"`, item.title, where(item), escape(reasonText(item)), `<span class="home-row__when"><span>${escape(passed(item.id))}</span></span>`)),
  ];
  const lines = state.projects.map((item) => [item, tasks.filter((task) => task.project_id === item.id && task.status === "queued")]).filter(([, queued]) => queued.length);
  // Tools not found, and every other check that is not fine. A missing gh is
  // counted once, not again as a missing gh login.
  const noGh = (state.diagnostics ?? []).some((check) => check.name === "gh" && !check.found);
  const missing =
    (state.diagnostics ?? []).filter((check) => !check.found).length +
    (state.setupChecks ?? []).filter((check) => check.status !== "ok" && !(noGh && check.id === "gh")).length;
  // Until the first run is done, its checklist stands in for the problems.
  // Neither is a project's own.
  const showChecklist = !projectId && !state.checklistDismissed && !gettingStarted().complete;
  if (missing && !projectId && !showChecklist) {
    waits.push(row(dot("review"), 'data-settings-open="Get started"', plural(missing, "setup problem"), "", escape(t("Something Convoy needs is missing or out of date.")), acts(button({ label: t("Look"), data: { "settings-open": "Get started" } }))));
  }
  const events = (state.activity ?? []).filter(here).slice(0, 7);
  const planned = (state.allAutomations ?? []).filter((item) => here(item) && item.enabled && item.next_run).sort((a, b) => a.next_run - b.next_run).slice(0, 5);
  const today = new Date().toDateString();
  const clock = (at) => {
    const date = new Date(at);
    return date.toDateString() === today ? date.toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString(language(), { day: "numeric", month: "short" });
  };
  const agents = state.running.filter((id) => here(anySession(id))).length;
  const title = projectId ? "h2" : "h1";
  return `
    <div class="page home" data-scroll="home">
      <header class="home__head">
        <${title}>${escape(waits.length ? plural(waits.length, "decision waits for you", "decisions wait for you") : t("No decision waits for you"))}</${title}>
        <p>${agents ? `<button class="link-button home__running" data-action="running-menu" aria-haspopup="menu" title="${escape(t("What is running, and why"))}">${escape(plural(agents, "agent is running", "agents are running"))}</button>` : escape(t("No agent is running."))}</p>
      </header>
      ${showChecklist ? checklistCard() : ""}
      <div class="home__columns">
        <div>
          ${waits.length ? section(t("Needs you"), `<ul>${waits.join("")}</ul>`) : ""}
          ${section(t("In progress"), work.length ? `<ul>${work.join("")}</ul>` : `<p>${escape(t("The tasks and sessions agents work on will show here."))}</p>`)}
          ${
            lines.length
              ? section(
                  t("Queue"),
                  `<ul>${lines
                    .map(([item, queued]) => {
                      const on = state.queues.has(item.id);
                      return row(projectIcon(item), `data-queue-open="${escape(item.id)}"`, projectId ? plural(queued.length, "task") : item.title, projectId ? "" : plural(queued.length, "task"), escape(on ? t("Next: {task}", { task: queued[0].title }) : t("First: {task}", { task: queued[0].title })), acts(button({ label: on ? t("Stop") : t("Start"), icon: on ? "pause" : "play", data: { "queue-toggle": item.id } })));
                    })
                    .join("")}</ul>`,
                )
              : ""
          }
        </div>
        <aside>
          ${section(
            t("What happened"),
            events.length
              ? `<ul class="home-events">${events.map((event) => `<li><button data-activity-open="${escape(event.session_id)}" data-activity-project="${escape(event.project_id ?? "")}"><time>${escape(clock(event.at))}</time><span>${escape(eventText(event))}</span></button></li>`).join("")}</ul>`
              : `<p>${escape(t("Nothing yet."))}</p>`,
            events.length ? button({ label: t("All"), kind: "quiet", action: "activity" }) : "",
          )}
          ${section(
            t("On schedule"),
            planned.length
              ? `<ul class="home-events">${planned.map((item) => `<li><button data-auto="tab" data-auto-project="${escape(item.project_id)}" title="${escape(exact(item.next_run))}"><span>${escape(item.title)}<small>${escape([relative(item.next_run), where(item)].filter(Boolean).join(", "))}</small></span></button></li>`).join("")}</ul>`
              : `<p>${escape(t("Nothing is planned."))}</p>`,
          )}
        </aside>
      </div>
    </div>`;
}

/// Every session by what its agent is doing, as the macOS Agent Dashboard.
export function dashboardView() {
  const needle = (state.dashboardFilter ?? "").toLowerCase();
  const sessions = state.allSessions.filter(
    (item) => !needle || `${item.title} ${ownerOf(item)?.title ?? ""}`.toLowerCase().includes(needle),
  );
  // What each does for its task, in the words the task's own card uses.
  const work = new Map((state.allTasks ?? []).map((task) => [task, phaseOf(task)]).filter(([, phase]) => phase.session).map((pair) => [pair[1].session, pair]));
  const columns = [
    ["Needs you", "waiting", sessions.filter((item) => sessionState(item) === "needs_you")],
    ["Working", "running", sessions.filter((item) => sessionState(item) === "working")],
    ["Idle", "done", sessions.filter((item) => ["finished", "idle"].includes(sessionState(item)))],
    ["Not running", "stopped", sessions.filter((item) => !isRunning(item.id))],
  ];
  return `
    <div class="page home" data-scroll="dashboard">
      <div class="page__head">
        <h1>${escape(t("Agent Dashboard"))}</h1>
        <span class="section__spacer"></span>
        <input id="dashboard-filter" class="home__filter" type="search" placeholder="${escape(t("Filter sessions and projects"))}"
               value="${escape(state.dashboardFilter ?? "")}" spellcheck="false" />
      </div>
      <div class="board board--dashboard" data-scroll="dashboard-board">
        ${columns
          .map(
            ([title, tone, items]) => `
          <div class="board__column">
            <div class="board__head">
              <span class="dot dot--${tone}"></span>
              <span class="board__title">${escape(t(title))}</span>
              <span class="board__count">${items.length}</span>
            </div>
            <div class="board__cards">${items.map((item) => sessionCard(item, work.get(item.id))).join("")}</div>
          </div>`,
          )
          .join("")}
      </div>
    </div>`;
}
