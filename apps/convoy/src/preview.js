// The app a session works on, running beside it to look at: started from
// `run` in convoy.json with a port of its own (convoy-core preview). The
// sheet shows the page, the app's output, and the buttons to run it.

import { attempt, call, state, toast } from "./state.js";
import { invoke } from "./transport.js";
import { button, escape, modal } from "./ui.js";
import { t } from "./i18n.js";

export function previewDialog(dialog) {
  const view = dialog.view;
  let body;
  if (!view) body = `<p class="modal__hint">${escape(t("Reading…"))}</p>`;
  else if (!view.command)
    body = `<p class="modal__hint">${escape(t("This repository has no run command yet. Add one to convoy.json, with $CONVOY_PORT for the port Convoy gives this folder:"))}</p>
      <pre class="preview__log">{ "run": "npm run dev -- --port $CONVOY_PORT" }</pre>`;
  else {
    const state_ = view.running ? t("Running on {url}", { url: view.url }) : view.exited != null ? t("Stopped (exit code {code})", { code: view.exited }) : t("Not running");
    body = `
      <div class="preview__head">
        <span class="state__dot state__dot--${view.running ? "running" : view.exited ? "failed" : "idle"}"></span>
        <span>${escape(state_)}</span>
        <code class="preview__command">${escape(view.command)}</code>
      </div>
      ${view.running && view.url ? `<iframe class="preview__frame" src="${escape(view.url)}" title="${escape(t("Preview"))}" data-preview-frame></iframe>` : ""}
      <pre class="preview__log" data-scroll="preview-log">${escape(view.log || t("No output yet."))}</pre>`;
  }
  return modal({
    title: t("Preview"),
    hint: dialog.title,
    wide: true,
    body,
    foot: `${button({ label: t("Close"), data: { dismiss: "1" } })}
      ${view?.running ? button({ label: t("Open in browser"), icon: "open", action: "preview-open" }) : ""}
      ${view?.running ? button({ label: t("Reload"), icon: "refresh", action: "preview-reload" }) : ""}
      ${view?.running ? button({ label: t("Stop"), action: "preview-stop" }) : ""}
      ${view?.command ? button({ label: view.running ? t("Restart") : t("Run"), kind: "primary", action: "preview-start", disabled: dialog.busy }) : ""}`,
  });
}

export function installPreview({ render, openModal }) {
  async function load(dialog) {
    const result = await attempt("preview_status", { id: dialog.id });
    if (state.dialog !== dialog) return;
    if (result.ok) dialog.view = result.value;
    else toast(result.error, "error");
    render();
  }

  function open(session) {
    const dialog = { kind: "preview", id: session.id, title: session.title, view: null };
    openModal(dialog);
    load(dialog);
  }

  /// The app printed something: its output and address are read again.
  function changed(id) {
    if (state.dialog?.kind === "preview" && state.dialog.id === id) load(state.dialog);
  }

  async function onClick(target) {
    const dialog = state.dialog;
    const action = target.dataset?.action;
    if (dialog?.kind !== "preview" || !action?.startsWith("preview-")) return false;
    if (action === "preview-start") {
      dialog.busy = true;
      render();
      const view = await call("preview_start", { id: dialog.id });
      dialog.busy = false;
      if (view) dialog.view = view;
      render();
      // A dev server takes a moment before it prints where it listens.
      setTimeout(() => state.dialog === dialog && load(dialog), 1500);
    } else if (action === "preview-stop") {
      await call("preview_stop", { id: dialog.id });
      await load(dialog);
    } else if (action === "preview-reload") {
      const frame = document.querySelector("[data-preview-frame]");
      if (frame) frame.src = dialog.view.url;
      await load(dialog);
    } else if (action === "preview-open") {
      invoke("plugin:opener|open_url", { url: dialog.view.url }).catch(() => toast(t("Could not open the link")));
    }
    return true;
  }

  return { open, changed, onClick };
}
