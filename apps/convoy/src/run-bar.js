// The app the session works on, run from the browser panel: `run` in
// convoy.json, started in the session's folder with a port of its own
// (src-tauri preview.rs). A row in the panel says how it does, holds its
// output, and opens it in a tab once it answers.

import { attempt, call } from "./state.js";
import { button, escape } from "./ui.js";
import { t } from "./i18n.js";

const POLL = 500;
/// How long an app may take to answer before its tab is not opened by itself.
const PATIENCE = 120_000;

/// `open` shows an address in the panel.
export function installRunBar(node, open) {
  let id = null;
  let view = null;
  let busy = false;
  let output = false;
  /// Asked for by name, so a repository without a run command is told how to
  /// add one. Otherwise the row stays away there.
  let asked = false;
  /// The start being waited for, a new object each time.
  let start = null;

  async function load() {
    const of = id;
    const result = of && (await attempt("preview_status", { id: of }));
    if (of !== id) return null;
    view = result?.ok ? result.value : null;
    draw();
    return view;
  }

  function draw() {
    node.hidden = !view || !(view.command || asked);
    if (node.hidden) return void (node.innerHTML = "");
    const act = (action, label, kind = "quiet", more = {}) => button({ label, kind, data: { run: action }, ...more });
    let html;
    if (!view.command) {
      html = `<p>${escape(t("This repository has no run command yet. Add one to convoy.json, with $CONVOY_PORT for the port Convoy gives this folder:"))}</p>
        <pre class="run-bar__log">{ "run": "npm run dev -- --port $CONVOY_PORT" }</pre>
        <div class="run-bar__row"><span></span>${act("dismiss", t("Close"))}${act("again", t("Try again"))}</div>`;
    } else {
      const { running, exited } = view;
      const says = running ? (view.ready ? t("Running on {url}", { url: view.url }) : t("Starting…")) : exited != null ? t("Stopped (exit code {code})", { code: exited }) : t("Not running");
      html = `<div class="run-bar__row">
          <span class="state__dot state__dot--${running ? "running" : exited ? "failed" : "idle"}"></span>
          <span title="${escape(view.command)}">${escape(says)}</span>
          ${running || view.log ? act("output", output ? t("Hide output") : t("Show output")) : ""}
          ${running && view.ready ? act("open", t("Open")) : ""}
          ${running ? act("stop", t("Stop")) : ""}
          ${act("start", running ? t("Restart") : t("Run"), running ? "quiet" : "primary", { disabled: busy })}
        </div>
        ${output ? `<pre class="run-bar__log">${escape(view.log || t("No output yet."))}</pre>` : ""}`;
    }
    // Drawn only when it changes, so a button is not replaced under a click.
    if (node.dataset.drawn === html && node.innerHTML) return;
    node.dataset.drawn = html;
    const before = node.querySelector(".run-bar__log");
    const place = before && before.scrollTop + before.clientHeight < before.scrollHeight - 8 ? before.scrollTop : null;
    node.innerHTML = html;
    const log = node.querySelector(".run-bar__log");
    if (log) log.scrollTop = place ?? log.scrollHeight;
  }

  async function run() {
    const mine = (start = {});
    const of = id;
    busy = true;
    draw();
    const started = await call("preview_start", { id: of });
    busy = false;
    if (of !== id) return;
    if (started) view = started;
    draw();
    // The page would only say that nothing answers, so it waits for the app.
    for (const until = Date.now() + PATIENCE; started && Date.now() < until; ) {
      await new Promise((resolve) => setTimeout(resolve, POLL));
      if (start !== mine || of !== id) return;
      const now = await load();
      if (start !== mine || !now) return;
      if (!now.running) {
        // What went wrong is in its output.
        output = true;
        return draw();
      }
      if (now.ready) return open(now.url);
    }
  }

  const actions = {
    start: run,
    open: () => open(view.url),
    output: () => ((output = !output), draw()),
    again: load,
    dismiss: () => ((asked = false), draw()),
    stop: async () => {
      start = null;
      await call("preview_stop", { id });
      load();
    },
  };
  node.addEventListener("click", (event) => actions[event.target.closest("[data-run]")?.dataset.run]?.());

  // Its output grows, and it may stop by itself.
  setInterval(() => node.isConnected && view?.running && load(), 2000);

  /// The panel is beside this session now.
  function follow(session) {
    const next = session && !session.worktree_removed ? session.id : null;
    if (next === id) return;
    id = next;
    view = null;
    start = null;
    asked = output = busy = false;
    draw();
    load();
  }

  /// "Run the app" was chosen: it starts, or is shown when it runs already.
  async function ask() {
    asked = true;
    const now = await load();
    if (!now?.command || busy) return;
    if (!now.running) run();
    else if (now.ready) open(now.url);
  }

  return { follow, ask, changed: load };
}
