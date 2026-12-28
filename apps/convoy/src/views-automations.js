// The Automations tab and its editor: a prompt a project's agent runs on its
// own, daily, on chosen weekdays or every few hours. When one is due, what it
// does and how a run went are the backend's rules (convoy-core); this draws
// them.

import { button, choice, escape, field, modal, plural, setting, textArea, textInput, toggle } from "./ui.js";
import { icons } from "./icons.js";
import { language, t } from "./i18n.js";
import { chatOffered, state } from "./state.js";
import { agentOptions, isAcp, isProviderAccount, pickedAgent } from "./agents.js";
import { accountOptions, effortSelect, modelSelect } from "./dialogs.js";
import { skillPicker } from "./views-skills.js";

export const DAYS = [
  ["mon", "Mon"],
  ["tue", "Tue"],
  ["wed", "Wed"],
  ["thu", "Thu"],
  ["fri", "Fri"],
  ["sat", "Sat"],
  ["sun", "Sun"],
];
const WORKDAYS = ["mon", "tue", "wed", "thu", "fri"];
const HOURS = [1, 2, 3, 4, 6, 8, 12, 24];

const STATUS = {
  started: ["Running", "running"],
  done: ["Done", "done"],
  failed: ["Failed", "failed"],
  skipped: ["Skipped", "idle"],
};

/// A time as the user's locale writes it, from `HH:MM`.
function clock(hhmm) {
  const [hours, minutes] = String(hhmm ?? "").split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return hhmm ?? "";
  const date = new Date(2026, 0, 5, hours, minutes);
  return date.toLocaleTimeString(language(), { hour: "2-digit", minute: "2-digit" });
}

/// "Weekdays at 09:00", "Every 4 hours from 09:00".
export function scheduleText(schedule) {
  if (!schedule) return "";
  if (schedule.kind === "daily") return t("Daily at {time}", { time: clock(schedule.at) });
  if (schedule.kind === "weekdays") {
    const days = schedule.days ?? [];
    const sorted = DAYS.map(([key]) => key).filter((key) => days.includes(key));
    const time = clock(schedule.at);
    if (sorted.length === 7) return t("Daily at {time}", { time });
    if (sorted.length === 5 && WORKDAYS.every((day) => sorted.includes(day))) return t("Weekdays at {time}", { time });
    if (sorted.length === 2 && sorted.includes("sat") && sorted.includes("sun")) return t("Weekends at {time}", { time });
    const names = sorted.map((key) => t(DAYS.find(([day]) => day === key)[1])).join(", ");
    return t("{days} at {time}", { days: names, time });
  }
  const hours = Number(schedule.hours) || 1;
  const every = hours === 1 ? t("Every hour") : t("Every {count} hours", { count: hours });
  return schedule.from && schedule.from !== "00:00" ? t("{every} from {time}", { every, time: clock(schedule.from) }) : every;
}

/// "in 5 min", "in 3 h", "in 2 days"; "now" when it is owed.
export function relative(seconds, now = Date.now()) {
  const minutes = Math.round((seconds * 1000 - now) / 60000);
  if (minutes <= 0) return t("now");
  if (minutes < 60) return t("in {count} min", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 36) return t("in {count} h", { count: hours });
  return t("in {count} days", { count: Math.round(hours / 24) });
}

/// The exact time, for a tooltip or the editor's preview.
export const exact = (seconds) =>
  new Date(seconds * 1000).toLocaleString(language(), { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// ------------------------------------------------------------------ list --

function lastResult(item) {
  const run = item.last_run;
  if (!run) return escape(t("Never run"));
  let [label, tone] = STATUS[run.status] ?? [run.status, "idle"];
  // A retry says which one it is; a failure waiting for one says when.
  let vars = {};
  if (run.status === "started" && run.attempt) [label, vars] = ["Retrying · {attempt} of {max}", { attempt: run.attempt, max: item.retries || run.attempt }];
  if (run.status === "failed" && item.retry_at) {
    label = "Failed · retrying {when}";
    vars = { when: relative(item.retry_at) };
  }
  const when = new Date(run.at * 1000).toLocaleString(language(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const text = `<span class="${tone === "failed" ? "auto-last--failed" : ""}">${escape(t(label, vars))}</span>, ${escape(when)}`;
  const tip = [run.note ? t(run.note) : "", run.manual ? t("Run now") : ""].filter(Boolean).join(" · ");
  return run.session_id && state.allSessions.some((session) => session.id === run.session_id)
    ? `<button class="auto-last" data-open="${escape(run.session_id)}" title="${escape([t("Open its session"), tip].filter(Boolean).join(" · "))}">${text}</button>`
    : `<span title="${escape(tip)}">${text}</span>`;
}

/// One automation: its name, when it runs and what its last run did.
function automationRow(item) {
  const next = !item.enabled ? t("paused") : item.next_run ? t("next {when}", { when: relative(item.next_run) }) : t("not scheduled");
  const retry = item.last_run?.status === "failed" && !item.running;
  return `
    <div class="setting auto-row${item.enabled ? "" : " auto-row--off"}" data-automation="${escape(item.id)}">
      <div class="setting__text" title="${escape(item.prompt)}">
        <div class="setting__title">${escape(item.title)}</div>
        <div class="setting__hint">${escape(scheduleText(item.schedule))}, <span${item.next_run ? ` title="${escape(exact(item.next_run))}"` : ""}>${escape(next)}</span>. ${lastResult(item)}</div>
      </div>
      ${button({ label: item.running ? t("Running…") : retry ? t("Retry") : t("Run now"), kind: "quiet", data: { auto: "run", "auto-id": item.id }, disabled: item.running })}
      ${button({ icon: "edit", kind: "quiet", title: t("Edit"), data: { auto: "edit", "auto-id": item.id } })}
      ${button({ icon: "trash", kind: "quiet", title: t("Delete"), data: { auto: "delete", "auto-id": item.id } })}
      ${toggle(`auto-enabled:${item.id}`, item.enabled, item.enabled ? t("Pause automation") : t("Turn automation on"))}
    </div>`;
}

export function automationsView() {
  const list = (state.allAutomations ?? []).filter((item) => item.project_id === state.projectId);
  const none = state.automationsLoaded ? t("No automations yet. They run an agent on a schedule while Convoy is open, each run in a new session.") : t("Reading…");
  return `<div class="page" data-scroll="automations">${list.map(automationRow).join("") || `<div class="none">${escape(none)}</div>`}</div>`;
}

// ---------------------------------------------------------------- editor --

/// The schedule the editor's fields describe, as the backend reads it.
export function draftSchedule(dialog) {
  if (dialog.schedule_kind === "weekdays") return { kind: "weekdays", at: dialog.at, days: DAYS.map(([key]) => key).filter((key) => dialog.days.includes(key)) };
  if (dialog.schedule_kind === "every") {
    const from = dialog.from && dialog.from !== "00:00" ? { from: dialog.from } : {};
    return { kind: "every", hours: Number(dialog.hours) || 0, ...from };
  }
  return { kind: "daily", at: dialog.at };
}

export function previewBlock(dialog) {
  const body = dialog.previewError
    ? `<span class="auto-preview__error">${escape(t(dialog.previewError))}</span>`
    : dialog.preview?.length
      ? `<ol>${dialog.preview.map((at) => `<li><span>${escape(exact(at))}</span><span class="auto-preview__in">${escape(relative(at))}</span></li>`).join("")}</ol>`
      : `<span class="auto-preview__none">${escape(t("Working it out…"))}</span>`;
  return `<div class="auto-preview" aria-live="polite"><div class="auto-preview__label">${escape(t("Next runs"))}</div>${body}</div>`;
}

export function automationEditor(dialog) {
  const target = state.projects.find((item) => item.id === dialog.project_id);
  const picked = pickedAgent(dialog.agent, dialog.account);
  const agents = agentOptions({ chosen: picked, providers: true });
  const acp = isAcp(dialog.agent);
  const kind = dialog.schedule_kind;
  const timeInput = (id, value) => `<input id="${id}" type="time" value="${escape(value ?? "")}" required />`;
  const scheduleFields =
    kind === "every"
      ? `<div class="field-row">
           ${field(t("Every"), `<select id="auto-hours" class="field__select">${HOURS.map((hours) => `<option value="${hours}"${Number(dialog.hours) === hours ? " selected" : ""}>${escape(hours === 1 ? t("hour") : t("{count} hours", { count: hours }))}</option>`).join("")}</select>`)}
           ${field(t("Starting at"), timeInput("auto-from", dialog.from), t("The count starts again each day."))}
         </div>`
      : `${field(t("At"), timeInput("auto-at", dialog.at))}
         ${
           kind === "weekdays"
             ? `<div class="field"><span class="field__label">${escape(t("On"))}</span>
                 <div class="auto-days" role="group" aria-label="${escape(t("Days"))}">${DAYS.map(
                   ([key, name]) => `<button type="button" class="auto-day" data-auto-day="${key}" aria-pressed="${dialog.days.includes(key)}">${escape(t(name))}</button>`,
                 ).join("")}</div></div>`
             : ""
         }`;
  return modal({
    title: dialog.id ? t("Edit automation") : t("New automation"),
    hint: target ? target.title : "",
    wide: true,
    body: `
      ${field(t("Title"), textInput("auto-title", dialog.title, t("Morning triage")))}
      ${field(t("Prompt"), textArea("auto-prompt", dialog.prompt, t("What the agent does each run. It starts fresh every time, so say everything it needs."), 5))}
      <div class="field-row field-row--agent">
        ${field(t("Agent"), choice("auto-agent", agents, picked))}
        ${field(
          t("Open in"),
          // A terminal run ends on Claude's or Codex's hook; an ACP agent runs as a chat.
          acp ? choice("auto-view", [["chat", t("Chat")]], "chat") : choice("auto-view", [...(chatOffered() || dialog.view === "chat" ? [["chat", t("Chat")]] : []), ["terminal", t("Terminal")]], dialog.view),
        )}
      </div>
      ${
        acp
          ? `<p class="modal__hint">${escape(t("This agent signs in its own way and lists its models once its chat opens."))}</p>`
          : isProviderAccount(dialog.account)
            ? `<div class="field-row">${field(t("Model"), modelSelect("auto-model", dialog.agent, dialog.account ?? "", dialog.model ?? ""))}</div>`
            : `<div class="field-row field-row--three">
        ${field(t("Account"), `<select id="auto-account" class="field__select">${accountOptions(dialog.agent).map(([value, label]) => `<option value="${escape(value)}"${value === (dialog.account ?? "") ? " selected" : ""}>${escape(label)}</option>`).join("")}</select>`)}
        ${field(t("Model"), modelSelect("auto-model", dialog.agent, dialog.account ?? "", dialog.model ?? ""))}
        ${field(t("Effort"), effortSelect("auto-effort", dialog.agent, dialog.account ?? "", dialog.model ?? "", dialog.effort ?? ""))}
      </div>`
      }
      ${skillPicker(dialog.skills ?? [], dialog.agent, dialog.project_id)}
      <div class="sheet-box auto-schedule">
        <div class="auto-schedule__head">
          <span class="field__label">${escape(t("Schedule"))}</span>
          ${choice("auto-kind", [["daily", t("Daily")], ["weekdays", t("On days")], ["every", t("Every N hours")]], kind)}
        </div>
        <div class="auto-schedule__body">
          <div class="auto-schedule__fields">${scheduleFields}</div>
          ${previewBlock(dialog)}
        </div>
      </div>
      <div class="sheet-box">
        ${setting(t("Run in a fresh worktree"), t("Each run gets its own checkout and branch (automation/…), so it never touches your working copy. Shared files are copied; the setup command is not run."), toggle("auto-worktree", dialog.worktree, t("Run in a fresh worktree")))}
        ${setting(t("Run missed times when Convoy opens"), t("If Convoy was quit or the computer asleep at the time, run once when it is back — never more than once."), toggle("auto-catchup", dialog.catch_up, t("Run missed times when Convoy opens")))}
        ${setting(
          t("Retry a failed run"),
          t("A run that fails is tried again a minute later, this many times. A run you stop is never retried."),
          `<select id="auto-retries" class="field__select" aria-label="${escape(t("Retry a failed run"))}">${[0, 1, 2, 3].map((count) => `<option value="${count}"${Number(dialog.retries ?? 0) === count ? " selected" : ""}>${escape(count === 0 ? t("Never") : plural(count, "time"))}</option>`).join("")}</select>`,
        )}
      </div>`,
    note: escape(t("Runs use the agent's approval settings: without Yolo in Settings → Agents, a run waits for you when it asks.")),
    foot: `
      ${button({ label: t("Cancel"), kind: "quiet", data: { dismiss: "1" } })}
      ${button({ label: dialog.busy ? t("Saving…") : dialog.id ? t("Save") : t("Create automation"), action: "automation-save", kind: "primary", disabled: !!dialog.busy })}`,
  });
}

// --------------------------------------------------------------- activity --

const ACTIVITY = [
  [/^Automation run: (.*)$/s, "automation started"],
  [/^Automation finished: (.*)$/s, "automation finished"],
  [/^Automation failed: (.*)$/s, "automation failed"],
];

/// `[label, detail]` for an automation's activity row, or null.
export function automationActivity(detail) {
  for (const [pattern, label] of ACTIVITY) {
    const found = pattern.exec(String(detail ?? ""));
    if (found) return [label, found[1]];
  }
  return null;
}
