// A request after it is opened: its checks with their logs, its review
// threads, sending what is wrong to the agent, and the watch that does that
// by itself. The rules are convoy-core's (pr, pipeline); this is the sheet,
// the strip on a task's page and the half-minute tick.

import { attempt, call, state, toast } from "./state.js";
import { invoke } from "./transport.js";
import { button, escape, modal } from "./ui.js";
import { when } from "./views-history.js";
import { t } from "./i18n.js";

/// Each summary's words and dot.
export const SUMMARIES = {
  merged: ["Merged", "done"],
  closed: ["Closed without merging", "idle"],
  checks_failed: ["Checks failed", "failed"],
  conflicts: ["Conflicts with the base branch", "failed"],
  changes_requested: ["Changes requested", "review"],
  comments: ["Unresolved comments", "review"],
  running: ["Checks running", "running"],
  ready: ["Ready to merge", "done"],
  open: ["Open", "open"],
};

const CHECK_TONES = { failed: "failed", passed: "done", pending: "running", skipped: "idle" };
const CHECK_WORDS = { failed: "Failed", passed: "Passed", pending: "Running", skipped: "Skipped" };

/// The line under a task's phase: where its request stands, and the sheet.
export function prStrip(task) {
  if (!task?.pr_url) return "";
  const summary = state.prSummaries?.[task.id];
  const [words, tone] = SUMMARIES[summary] ?? ["Pull request", "open"];
  return `<div class="pr-strip">
      <span class="state__dot state__dot--${tone}"></span>
      <span>${escape(t(words))}</span>
      ${button({ label: t("Checks and comments…"), kind: "quiet", action: "pr-open", data: { "pr-owner": "task", "pr-id": task.id } })}
    </div>`;
}

function checkRow(dialog, check) {
  const failed = check.state === "failed";
  const key = `check:${check.name}`;
  const log = dialog.logs?.[check.name];
  return `<li class="pr-check pr-check--${check.state}">
      <div class="pr-check__head">
        ${failed ? `<button class="pr-pick" data-action="pr-pick" data-key="${escape(key)}" aria-pressed="${dialog.picked.has(key)}" aria-label="${escape(t("Send to the agent"))}"></button>` : `<span class="pr-pick pr-pick--none"></span>`}
        <span class="state__dot state__dot--${CHECK_TONES[check.state] ?? "idle"}"></span>
        <span class="pr-check__name">${escape(check.name)}</span>
        <span class="pr-check__state">${escape(t(CHECK_WORDS[check.state] ?? check.state))}</span>
        ${failed && check.job ? button({ label: log === undefined ? t("Log") : t("Hide log"), kind: "quiet", action: "pr-log", data: { check: check.name } }) : ""}
        ${check.url ? button({ icon: "open", kind: "quiet", title: t("Open on the forge"), action: "pr-link", data: { url: check.url } }) : ""}
      </div>
      ${log !== undefined ? `<pre class="preview__text pr-check__log" data-scroll="pr-log">${escape(log ?? t("Reading…"))}</pre>` : ""}
    </li>`;
}

function threadRow(dialog, thread) {
  const key = `thread:${thread.id}`;
  const place = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""}` : t("General");
  return `<li class="pr-thread">
      <div class="pr-thread__head">
        <button class="pr-pick" data-action="pr-pick" data-key="${escape(key)}" aria-pressed="${dialog.picked.has(key)}" aria-label="${escape(t("Send to the agent"))}"></button>
        <code class="pr-thread__place">${escape(place)}</code>
        <span class="pr-thread__author">${escape(thread.author)}</span>
        <span class="section__spacer"></span>
        ${button({ label: t("Resolve"), kind: "quiet", action: "pr-resolve", data: { thread: thread.id } })}
      </div>
      <div class="pr-thread__body">${escape(thread.body)}</div>
      ${thread.replies?.length ? `<div class="pr-thread__replies">${thread.replies.map((reply) => `<div>${escape(reply)}</div>`).join("")}</div>` : ""}
    </li>`;
}

export function prBody(dialog) {
  const view = dialog.view;
  const pr = view?.pr;
  let body;
  if (dialog.loading && !view) {
    body = `<p class="modal__hint">${escape(t("Reading the pull request…"))}</p>`;
  } else if (!view?.url) {
    body = `<p class="modal__hint">${escape(t("No pull request is linked to this session yet."))}</p>
      <div class="tools__acts">
        ${dialog.owner === "session" ? button({ label: t("Open a pull request"), icon: "pull", action: "pr-create" }) : ""}
        ${button({ label: t("Find the pull request of this branch"), kind: "quiet", action: "pr-find" })}
      </div>`;
  } else {
    const [words, tone] = SUMMARIES[view.summary] ?? ["Not read yet", "idle"];
    const open = (pr?.threads ?? []).filter((thread) => !thread.resolved && !thread.outdated);
    const settled = (pr?.threads ?? []).length - open.length;
    body = `
      ${view.error ? `<div class="qa-panel__findings qa-panel__findings--raw">${escape(view.error)}</div>` : ""}
      <div class="pr-head">
        <span class="state__dot state__dot--${tone}"></span>
        <strong>${escape(t(words))}</strong>
        ${pr ? `<span class="pr-head__title">${escape(pr.title)}${pr.draft ? ` · ${escape(t("draft"))}` : ""}</span>` : ""}
        <span class="section__spacer"></span>
        ${button({ label: t("Open"), icon: "open", kind: "quiet", action: "pr-link", data: { url: view.url } })}
      </div>
      ${pr ? `<div class="pr-meta">${escape(pr.branch)} → ${escape(pr.base)}${view.checked ? ` · ${escape(t("checked {time}", { time: when(view.checked * 1000) }))}` : ""}</div>` : ""}
      <div class="pr-watch">
        <button class="switch" data-action="pr-watch" aria-pressed="${!!view.on}" aria-label="${escape(t("Watch"))}"></button>
        <div>
          <div>${escape(t("Wake the agent by itself"))}</div>
          <div class="setting__hint">${escape(
            view.stopped
              ? t("Stopped by itself: {reason}. Turn it on again to go on.", { reason: view.stopped })
              : t("Every two minutes. A failed check or a new review comment goes to the agent; for a task it is a fix round, and when they run out the task needs your attention. Convoy never merges."),
          )}</div>
        </div>
      </div>
      ${
        pr
          ? `<h4 class="pr-section">${escape(t("Checks"))}</h4>
             ${pr.checks.length ? `<ul class="pr-checks">${pr.checks.map((check) => checkRow(dialog, check)).join("")}</ul>` : `<p class="modal__hint">${escape(t("No checks ran."))}</p>`}
             ${pr.conflicts ? `<p class="qa-panel__findings">${escape(t("The branch conflicts with {base}. Sending this to the agent asks it to merge {base} in and resolve them.", { base: pr.base }))}</p>` : ""}
             <h4 class="pr-section">${escape(t("Review comments"))}</h4>
             ${open.length ? `<ul class="pr-threads">${open.map((thread) => threadRow(dialog, thread)).join("")}</ul>` : `<p class="modal__hint">${escape(t("No unresolved comments."))}</p>`}
             ${settled ? `<p class="modal__hint">${escape(t("{count} resolved or outdated", { count: settled }))}</p>` : ""}`
          : ""
      }`;
  }
  return body;
}

export function prFoot(dialog) {
  const count = dialog.picked.size;
  return `
      ${dialog.view?.url ? button({ label: dialog.loading ? t("Reading…") : t("Refresh"), icon: "refresh", kind: "quiet", action: "pr-refresh", disabled: dialog.loading }) : ""}
      ${dialog.view?.pr ? button({ label: count ? t("Send {count} to the agent", { count }) : t("Send to the agent"), kind: "primary", action: "pr-send", disabled: !count || dialog.busy }) : ""}`;
}

export const prDialog = (dialog) => modal({ title: t("Pull request"), hint: dialog.title, wide: true, body: prBody(dialog), foot: prFoot(dialog) });

export function installPullRequests({ render, openModal, applyPipeline }) {
  state.prSummaries = {};

  async function loadSummaries() {
    const result = await attempt("pr_summaries");
    if (!result.ok) return;
    state.prSummaries = Object.fromEntries(result.value);
  }

  /// Picks every failing check and every open thread, the usual thing to send.
  function pickAll(dialog) {
    dialog.picked = new Set();
    const pr = dialog.view?.pr;
    if (!pr) return;
    for (const check of pr.checks) if (check.state === "failed") dialog.picked.add(`check:${check.name}`);
    for (const thread of pr.threads) if (!thread.resolved && !thread.outdated) dialog.picked.add(`thread:${thread.id}`);
  }

  /// Whether a request being read is still on screen: a task's in a window, a
  /// session's in the panel beside it.
  const shown = (dialog) => state.dialog === dialog || state.beside?.pr === dialog;

  async function load(dialog, refresh) {
    dialog.loading = true;
    render();
    const result = await attempt("pr_show", { owner: dialog.owner, id: dialog.id, refresh });
    if (!shown(dialog)) return;
    dialog.loading = false;
    if (result.ok) {
      dialog.view = result.value;
      pickAll(dialog);
      dialog.logs = {};
      if (dialog.owner === "task" && result.value.summary) state.prSummaries[dialog.id] = result.value.summary;
    } else toast(result.error, "error");
    render();
  }

  const begin = (owner, id, title) => {
    const dialog = { kind: "pr", owner, id, title, loading: true, view: null, picked: new Set(), logs: {} };
    // Shown at once from what was last read, then read again.
    queueMicrotask(() => load(dialog, false).then(() => shown(dialog) && dialog.view?.url && load(dialog, true)));
    return dialog;
  };
  const open = (owner, id, title) => openModal(begin(owner, id, title));

  async function onClick(target) {
    const data = target.dataset ?? {};
    if (data.action === "pr-open") {
      const id = data.prId;
      const title = data.prOwner === "task"
        ? (state.planning?.tasks ?? state.allTasks ?? []).find((task) => task.id === id)?.title ?? ""
        : (state.sessions ?? []).find((item) => item.id === id)?.title ?? "";
      open(data.prOwner, id, title);
      return true;
    }
    const dialog = state.dialog?.kind === "pr" ? state.dialog : state.beside?.pr;
    if (!dialog || !data.action?.startsWith("pr-")) return false;
    switch (data.action) {
      case "pr-refresh":
        await load(dialog, true);
        return true;
      case "pr-link":
        invoke("plugin:opener|open_url", { url: data.url }).catch(() => toast(t("Could not open the link")));
        return true;
      case "pr-find": {
        dialog.loading = true;
        render();
        const view = await call("pr_find", { id: dialog.id });
        if (!shown(dialog)) return true;
        dialog.loading = false;
        if (view) {
          dialog.view = view;
          pickAll(dialog);
        }
        render();
        return true;
      }
      case "pr-create": {
        target.disabled = true;
        const url = await call("pr_create", { id: dialog.id });
        if (url) toast(url);
        await load(dialog, false);
        if (url && !dialog.view?.url) return onClick({ dataset: { action: "pr-find" } });
        return true;
      }
      case "pr-pick":
        if (!dialog.picked.delete(data.key)) dialog.picked.add(data.key);
        render();
        return true;
      case "pr-watch": {
        const on = !dialog.view?.on;
        if (await call("pr_watch", { owner: dialog.owner, id: dialog.id, on }) !== undefined) {
          dialog.view.on = on;
          if (on) dialog.view.stopped = null;
          toast(on ? t("Watching. The agent is woken when checks fail or reviewers comment.") : t("Not watching. Nothing is sent by itself."));
        }
        render();
        return true;
      }
      case "pr-log": {
        const name = data.check;
        if (dialog.logs[name] !== undefined) {
          delete dialog.logs[name];
          return render(), true;
        }
        dialog.logs[name] = null;
        render();
        const result = await attempt("pr_log", { owner: dialog.owner, id: dialog.id, check: name });
        if (!shown(dialog)) return true;
        dialog.logs[name] = result.ok ? result.value || t("The log is empty.") : result.error;
        render();
        return true;
      }
      case "pr-resolve": {
        target.disabled = true;
        if (await call("pr_resolve", { owner: dialog.owner, id: dialog.id, thread: data.thread }) !== undefined) {
          const thread = dialog.view?.pr?.threads.find((item) => item.id === data.thread);
          if (thread) thread.resolved = true;
          dialog.picked.delete(`thread:${data.thread}`);
          toast(t("Resolved."));
        }
        render();
        return true;
      }
      case "pr-send": {
        const checks = [...dialog.picked].filter((key) => key.startsWith("check:")).map((key) => key.slice(6));
        const threads = [...dialog.picked].filter((key) => key.startsWith("thread:")).map((key) => key.slice(7));
        dialog.busy = true;
        render();
        const actions = await call("pr_send", { owner: dialog.owner, id: dialog.id, checks, threads });
        dialog.busy = false;
        if (actions) {
          toast(t("Sent to the agent, with the logs of the failed checks."));
          state.dialog = null;
          await applyPipeline(actions);
        }
        render();
        return true;
      }
      default:
        return false;
    }
  }

  /// The watch's half-minute look; what it decided is done like the
  /// pipeline's own actions.
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const actions = await attempt("pr_tick");
      if (actions.ok && actions.value?.length) await applyPipeline(actions.value);
      await loadSummaries();
    } finally {
      busy = false;
    }
  }

  return { open, begin, onClick, tick, loadSummaries };
}
