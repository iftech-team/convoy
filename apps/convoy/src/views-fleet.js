// The Fleet tab (beta): every agent of a project that is working or waiting,
// on one screen. Each card shows the agent's last lines, answers what it asks
// and takes a message, so a person running several tasks at once need not
// open each session to see where it is. A message can also go to several
// agents at once.
//
// Off unless turned on in Settings › General; the switch is kept per window,
// as the rest of this beta is.

import { isRunning, sessionState, state } from "./state.js";
import { escape } from "./ui.js";
import { t } from "./i18n.js";
import { icons } from "./icons.js";
import { sessionLabel, sessionTone } from "./session-state.js";
import { roleOf } from "./running.js";
import { agentName } from "./task-defaults.js";
import { chatText, sendText, viewOf, waitingApprovals } from "./views-chat.js";
import { buffer, paste } from "./terminal.js";

const KEY = "convoy.fleet";

let on = false;
try {
  on = localStorage.getItem(KEY) === "1";
} catch {}

export const fleetEnabled = () => on;

export function setFleetEnabled(value) {
  on = !!value;
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {}
}

/// Sessions left out of a message to all, by id. Every card starts picked.
const unpicked = new Set();

const ROLES = { build: "Build", review: "Review", test: "Test", plan: "Plan", document: "Docs", publish: "Publish" };
const ORDER = { needs_you: 0, working: 1, finished: 2, idle: 2 };

/// The project's agents worth watching: running ones, those waiting first.
export function fleetSessions() {
  const tasks = state.planning?.tasks ?? [];
  return state.sessions
    .filter((item) => !item.archived && isRunning(item.id))
    .map((item) => {
      const now = sessionState(item, true);
      const [role, task] = roleOf(item.id, tasks);
      return { item, now, role, task };
    })
    .sort((a, b) => (ORDER[a.now] ?? 3) - (ORDER[b.now] ?? 3));
}

// A terminal's last screen ends in the agent's input box and hints; the
// lines that say what it did are above them.
const FRAME = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝>❯⏵·•?]*$/u;
const CHROME = /^\s*(│|┃|╭|╰|⏵⏵|\? for shortcuts|esc to interrupt)/u;

/// The last few lines an agent printed, as plain text.
export function tailOf(item, count = 6) {
  const text = viewOf(item) === "chat" ? chatText(item.id, 4000) : buffer(item.id, 60);
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() && !FRAME.test(line) && !CHROME.test(line))
    .slice(-count)
    .join("\n");
}

function approvalRow(id, request, item, decision, label, kind = "") {
  return `<button class="button${kind ? ` button--${kind}` : ""}" data-inbox-answer="${decision}" data-inbox-session="${escape(id)}"
                  data-inbox-request="${escape(request)}" ${item.busy ? "disabled" : ""}>${escape(t(label))}</button>`;
}

function asks(id) {
  return waitingApprovals()
    .filter((row) => row.id === id)
    .map(({ item }) => {
      const what = String(item.title || item.detail || "").split("\n")[0];
      return `
        <div class="fleet-card__ask">
          <span class="fleet-card__ask-text">${escape(what || t("Use this tool?"))}</span>
          ${approvalRow(id, item.request, item, "allow", "Allow")}
          ${approvalRow(id, item.request, item, "deny", "Deny", "quiet")}
        </div>`;
    })
    .join("");
}

function card({ item, now, role, task }) {
  const id = escape(item.id);
  const tone = sessionTone(now);
  const title = task?.title || item.title || t("Untitled session");
  const model = item.model || task?.model || "";
  const meta = [agentName(item.agent), model, role && role !== "build" ? t(ROLES[role] ?? role) : ""].filter(Boolean).join(" · ");
  const waiting = now === "needs_you";
  const chat = viewOf(item) === "chat";
  return `
    <article class="fleet-card${waiting ? " fleet-card--waiting" : ""}" aria-label="${escape(title)}">
      <header class="fleet-card__head">
        <input type="checkbox" class="fleet-card__pick" data-fleet-pick="${id}" ${unpicked.has(item.id) ? "" : "checked"}
               aria-label="${escape(t("Include in a message to all"))}" />
        <span class="fleet-card__title" title="${escape(title)}">${escape(title)}</span>
        <span class="fleet-card__state fleet-card__state--${tone}"><span class="dot dot--${tone}"></span>${escape(t(sessionLabel(now)))}</span>
      </header>
      <div class="fleet-card__meta">${escape(meta)}</div>
      <pre class="fleet-card__tail" data-fleet-tail="${id}">${escape(tailOf(item)) || escape(t("Nothing printed yet."))}</pre>
      ${asks(item.id)}
      ${waiting && !chat ? `<div class="fleet-card__hint">${escape(t("It waits in its terminal: answer below, or open it."))}</div>` : ""}
      <div class="fleet-card__reply">
        <input type="text" class="fleet-card__input" data-fleet-input="${id}" spellcheck="false"
               placeholder="${escape(t("Message the agent…"))}" aria-label="${escape(t("Message {session}", { session: title }))}" />
        <button class="button" data-fleet-send="${id}">${escape(t("Send"))}</button>
        <button class="button button--quiet" data-open="${id}">${icons.open ?? ""}${escape(t("Open"))}</button>
      </div>
    </article>`;
}

export function fleetView() {
  const rows = fleetSessions();
  const waiting = rows.filter((row) => row.now === "needs_you").length;
  const picked = rows.filter((row) => !unpicked.has(row.item.id)).length;
  return `
    <section class="fleet">
      <div class="fleet__bar">
        <h2 class="fleet__title">${escape(t("Fleet"))} <span class="fleet__count">${rows.length}</span></h2>
        ${waiting ? `<span class="fleet__waiting"><span class="dot dot--waiting"></span>${escape(t("Waiting for you: {count}", { count: waiting }))}</span>` : ""}
        <span class="section__spacer"></span>
        ${
          rows.length
            ? `<input type="text" class="fleet__all" data-fleet-all spellcheck="false"
                      placeholder="${escape(t("Message every picked agent…"))}" aria-label="${escape(t("Message every picked agent"))}" />
               <button class="button" data-fleet-broadcast ${picked ? "" : "disabled"}>${escape(t("Send ({count})", { count: picked }))}</button>`
            : ""
        }
      </div>
      ${
        rows.length
          ? `<div class="fleet__grid">${rows.map(card).join("")}</div>`
          : `<div class="empty">
               <h2 class="empty__title">${escape(t("No agents running"))}</h2>
               <p class="empty__text">${escape(t("Start tasks or sessions in this project, and each shows here while it runs."))}</p>
             </div>`
      }
    </section>`;
}

// ----------------------------------------------------------------- acting --

/// Sends text to one running agent as if typed into it, and says if it went.
async function sendTo(id, text) {
  const item = state.sessions.find((entry) => entry.id === id);
  if (!item || !isRunning(id) || !text.trim()) return false;
  if (viewOf(item) === "chat") {
    await sendText(id, text);
    return true;
  }
  return !!(await paste(id, text, true));
}

async function sendOne(id, root) {
  const input = root.querySelector(`[data-fleet-input="${CSS.escape(id)}"]`);
  const text = input?.value ?? "";
  if (!text.trim()) return;
  if (await sendTo(id, text)) input.value = "";
}

async function sendAll(root, toast) {
  const input = root.querySelector("[data-fleet-all]");
  const text = input?.value ?? "";
  if (!text.trim()) return;
  const ids = fleetSessions()
    .map((row) => row.item.id)
    .filter((id) => !unpicked.has(id));
  let sent = 0;
  for (const id of ids) if (await sendTo(id, text)) sent += 1;
  if (sent) input.value = "";
  toast(t("Sent: {count}", { count: sent }));
}

/// A click on one of the tab's own controls; true when it was one.
export async function onClick(target, { root, render, toast }) {
  const data = target.dataset;
  if (data.fleetPick) {
    if (target.checked) unpicked.delete(data.fleetPick);
    else unpicked.add(data.fleetPick);
    render();
    return true;
  }
  if (data.fleetSend) {
    await sendOne(data.fleetSend, root);
    return true;
  }
  if (data.fleetBroadcast != null) {
    await sendAll(root, toast);
    return true;
  }
  return false;
}

/// Enter in a card's field sends it; in the field over the cards, to all.
export function wire(root, { toast }) {
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const field = event.target;
    if (field.dataset?.fleetInput) {
      event.preventDefault();
      sendOne(field.dataset.fleetInput, root);
    } else if (field.dataset?.fleetAll != null) {
      event.preventDefault();
      sendAll(root, toast);
    }
  });
  // What an agent prints does not redraw the window; the cards' last lines
  // follow it on their own while the tab is shown.
  setInterval(() => {
    for (const node of root.querySelectorAll("[data-fleet-tail]")) {
      const item = state.sessions.find((entry) => entry.id === node.dataset.fleetTail);
      if (!item) continue;
      const text = tailOf(item);
      if (text && node.textContent !== text) node.textContent = text;
    }
  }, 1500);
}
