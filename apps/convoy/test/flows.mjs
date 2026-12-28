import { chromium, webkit } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { browserPanel } from "./browser-panel.mjs";
import { frameFlow } from "./frame-flow.mjs";
import { operatorFlow } from "./operator-flow.mjs";
import { shellFlow } from "./shell-flow.mjs";

// Real DOM, mocked IPC: native PTY and persistence are tested by cargo test.
const server = await createServer({ server: { host: "127.0.0.1", port: 1421, strictPort: true } });
await server.listen();
let browser;
try {
  // CONVOY_TEST_ENGINE=webkit runs it in WebKit, which is what the macOS
  // app draws with; Chromium is the default.
  browser =
    process.env.CONVOY_TEST_ENGINE === "webkit"
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ executablePath: process.env.CONVOY_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  // Headless WebKit lets the page write the clipboard but not the test read
  // it back, so those checks run in Chromium only.
  const readClipboard = () => (process.env.CONVOY_TEST_ENGINE === "webkit" ? Promise.resolve(null) : page.evaluate(() => navigator.clipboard.readText()));
  if (process.env.CONVOY_TEST_ENGINE !== "webkit") await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:1421" });
  const errors = [];
  // The window drawn light or dark as the app does it: a theme sets its colours
  // on the root, so the attribute alone would leave the last one's.
  const paint = (theme) =>
    page.evaluate(async (value) => {
      document.documentElement.setAttribute("data-theme", value);
      (await import("/src/themes.js")).applyThemeColors();
    }, theme);
  // Every project sits behind the sidebar's switcher.
  const openSwitcher = async () => {
    // One that was just closed still fades, outside the app.
    if (!(await page.locator("#app .projects-menu").count())) await page.locator('.sidebar [data-action="projects-menu"]').click();
    await page.locator("#app .projects-menu").waitFor();
  };
  const pickRow = async (id) => {
    await openSwitcher();
    await page.locator(`.projects-menu [data-project="${id}"]`).click();
    await page.locator(".projects-menu").waitFor({ state: "detached" });
  };
  // Home, of the project or of them all: whichever the window is on.
  const goHome = async () => {
    await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+Shift+h`);
    await page.locator(".home .home__head").waitFor();
  };
  const workspaceMenu = async () => {
    await openSwitcher();
    await page.locator('.projects-menu [data-action="workspace-menu"]').click();
  };
  const command = async (name) => {
    await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+k`);
    await page.locator("#palette-input").fill(name);
    await page.locator(".palette__row", { hasText: name }).first().click();
  };
  // A session's menu, under its name in the bar; `more` holds what is seldom needed.
  const sessionAct = async (act, more = false) => {
    await page.locator('.workbench__bar [data-action="session-menu"]').first().click();
    if (more) await page.locator('.menu [data-menu-act="more"]').click();
    await page.locator(`.menu [data-menu-act="${act}"]`).click();
  };
  // A tool of the session, in the panel beside it.
  const openTool = async (kind) => {
    if (!(await page.locator(".tools").count())) await page.locator('.workbench__bar [data-tool="toggle"]').click();
    if (!(await page.locator(".tools__launcher").count())) await page.locator('.tools [data-tool="list"]').click();
    await page.locator(`.tools__launcher [data-key="${kind}"]`).click();
  };
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const projects = [], tasks = [];
    const sessions = [{ id: "builder", project_id: "project", title: "Fix login", agent: "claude", provider_id: "id", started: true, running: true, review_of: null }];
    const calls = [];
    window.checkCalls = calls;
    window.mockSessions = sessions;
    window.mockTasks = tasks;
    window.mockProjects = projects;
    // Every click re-renders, and only a scroller marked data-scroll gets
    // its place back: one that overflows without the mark would jump to
    // the top. Terminals and the chat log keep their own place.
    window.unkeptScrollers = new Set();
    setInterval(() => {
      for (const node of document.querySelectorAll("#app *")) {
        if (node.scrollHeight <= node.clientHeight + 1 && node.scrollWidth <= node.clientWidth + 1) continue;
        if (node.dataset.scroll || node.closest(".xterm, .chat__log") || ["TEXTAREA", "INPUT", "SELECT"].includes(node.tagName)) continue;
        const style = getComputedStyle(node);
        if (![style.overflowX, style.overflowY].some((value) => value === "auto" || value === "scroll")) continue;
        window.unkeptScrollers.add(`${node.tagName.toLowerCase()}.${[...node.classList].join(".")}`);
      }
    }, 150);
    // Events the backend would send, delivered to what the page listens for.
    const callbacks = new Map();
    const listeners = {};
    window.emitTauri = (event, payload) => (listeners[event] ?? []).forEach((handler) => callbacks.get(handler)?.({ event, id: 0, payload }));
    // A pinned session in a second project, for the sidebar's Pinned list.
    const elsewhere = [{ id: "notes", project_id: "other", title: "Release notes", agent: "codex", provider_id: "", started: false, running: false, pinned: true, review_of: null }];
    window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } }, transformCallback: (callback) => { const id = callbacks.size + 1; callbacks.set(id, callback); return id; }, invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      window.savedSettings ??= { theme: "light", default_view: "terminal", default_agent: "claude", font_size: 13, scrollback: 10000, claude_usage: false, notifications: false, keep_awake: "off", tab_layout: "vertical", hibernate_minutes: 0, worktree_idle_days: 14, shortcuts: {} };
      if (cmd.startsWith("browser_")) return window.browserHost(cmd, args);
      if (cmd === "settings_read") return { ...window.savedSettings, storage: "/fixture" };
      if (cmd === "settings_save") { window.savedSettings = { ...args.input }; return null; }
      // Sessions with a view of their own (the chat flow's) run and stop for real.
      if (cmd === "workspace_read") return { projects, sessions, running: ["builder", ...sessions.filter((item) => item.view && item.running).map((item) => item.id)], storage: "/fixture/workspace.json" };
      if (cmd === "session_detail") return { notes: "", provider_id: "", ...sessions.find((item) => item.id === args.id) };
      if (cmd === "sessions_for") return sessions.filter((item) => item.project_id === args.projectId);
      if (cmd === "planning_read") return {
        tasks, queued: tasks.length,
        specs: [{ id: "spec1", title: "Checkout retries", problem: "Payments time out", requirements: "Retry twice", acceptance: "", constraints: "", plan: "", revision: 1, approved: true }],
      };
      if (cmd === "tasks_for") return tasks;
      if (cmd === "quick_commands_read") return [{ id: "q1", title: "Run tests", text: "npm test", submit: true, project_id: "project" }];
      if (["quick_command_send", "quick_command_save"].includes(cmd)) return null;
      if (cmd === "activity_read") return window.activity ??= [
        { id: "e2", at: new Date().toISOString(), kind: "waiting", session_id: "builder", title: "Fix login", detail: "Permission to run tests", project_id: "project", project: "Example" },
        { id: "e1", at: new Date(Date.now() - 60000).toISOString(), kind: "started", session_id: "builder", title: "Fix login", detail: "Agent process launched", project_id: "project", project: "Example" },
      ];
      if (cmd === "activity_clear") { window.activity = []; return null; }
      window.docs ??= { "README.md": "# Example\n\nHello **docs**." };
      if (cmd === "docs_list") return Object.keys(window.docs).sort((a, b) => (a.startsWith(".specdesk") ? -1 : 1)).map((path) => ({ path, at: Date.now() - 86400000 }));
      if (cmd === "doc_read") return window.docs[args.path];
      if (cmd === "doc_write") { window.docs[args.path] = args.text; return null; }
      if (cmd === "spec_markdown") return "# Checkout retries\n\n## Problem\nPayments time out\n";
      if (cmd === "spec_create") { const path = ".specdesk/specs/checkout-retries.md"; window.docs[path] = "# Checkout retries\n\n## Problem\n"; return path; }
      if (cmd === "task_docs_list") return window.taskDocs ?? [];
      if (cmd === "doc_prompts") return { project_doc: "Write the project document", spec: "Draft the specification" };
      if (cmd === "monitor_tick") return { states: [{ id: "builder", state: "waiting", notable: false }], hibernate: [], changed: false };
      if (cmd === "plugin:dialog|open") return "/fixture/Example";
      if (cmd === "project_open") {
        projects.push({ id: "project", title: "Example", path: args.path, sessions: 1, running: 1 }, { id: "other", title: "Other", path: "/fixture/Other", sessions: 1, running: 0 }, { id: "alpha", title: "Alpha", path: "/fixture/clients/alpha", group: "clients", sessions: 0, running: 0 });
        sessions.push(...elsewhere);
        return 3;
      }
      if (cmd === "shell_open") { setTimeout(() => window.emitTauri("terminal:output", { id: `shell:${args.id}:${args.number}`, data: "" }), 50); return null; }
      if (cmd === "acp_registry_list" || cmd === "acp_agents_list") return [];
      if (cmd === "git_status") return { branch: "main", changed_files: 1 };
      if (cmd === "review_brief") return "Review the login changes. Tests pass.";
      if (cmd === "review_create") { sessions.push({ id: "review", project_id: "project", title: "Review: Fix login", agent: "codex", provider_id: "", started: false, running: false, review_of: "builder" }); return "review"; }
      if (cmd === "review_builder") return "builder";
      if (cmd === "integrations_list") return [{ id: "linear", kind: "linear", auth: "mcp", name: "Linear MCP", has_secret: false, levels: ["Team", "Project"] }, { id: "peshbar", kind: "peshbar", auth: "apiKey", name: "Peshbar", has_secret: true, levels: ["Workspace", "Project"] }, { id: "notion", kind: "notion", auth: "apiKey", name: "Notion", has_secret: true, levels: ["Database", null] }];
      if (cmd === "project_link_get") return window.links?.[args.projectId] ?? null;
      if (cmd === "tracker_statuses") return {
        statuses: [{ name: "To do", group: "todo" }, { name: "In progress", group: "started" }, { name: "In review", group: "started" }, { name: "QA", group: "started" }, { name: "Done", group: "done" }],
        suggested: { building: { name: "In progress" }, review: { name: "In review" }, pr: { name: "In review" }, testing: { name: "QA" }, changes: { name: "In progress" }, done: { name: "Done" } },
      };
      if (cmd === "task_sync_retry") { const task = tasks.find((item) => item.id === args.id); task.sync = { pending: task.sync.failed, last: task.sync.last }; return null; }
      if (cmd === "project_link_save") { (window.links ??= {})[args.projectId] = args.link; return null; }
      if (cmd === "integration_scopes") return args.parent ? [{ id: "3", name: "Amir cargo", key: "AMR" }] : [{ id: "9", name: "Tojiron" }, { id: "4", name: "Peshbar" }, { id: "5", name: "Logistics" }];
      if (cmd === "issues_search") return window.mockIssues ?? [{ key: "AMR-1", title: "Weigh parcels at intake", details: "", origin: "management-api.peshbar.com", status: "To do" }];
      if (cmd === "issues_parse_keys") return [{ key: "ENG-7", title: "Test imported task", details: "", origin: "linear:test" }];
      if (cmd === "issues_import") {
        tasks.push({ id: "task", project_id: "project", title: "ENG-7: Test imported task", details: "## Goal\nKeep **sessions** alive, see [the issue](https://linear.app/acme/issue/ENG-7).\n\n* Refresh the token\n  * before it expires\n* [x] Log `401` answers\n\n1. Write a test\n2. Fix it\n\n> Agreed with the team\n\n| Case | Result |\n| --- | ---: |\n| expired | refreshed |", findings: "", agent: args.options.agent, model: args.options.model, status: "queued", mode: "none", auto_review: false, source: { tracker: "linear", key: "ENG-7", origin: "linear:test" } });
        return { created: ["task"], skipped: 0 };
      }
      if (cmd === "task_agent") { tasks[0].model = args.model; tasks[0].agent = args.agent; return null; }
      if (cmd === "task_save") {
        const task = tasks.find((item) => item.id === args.input.id);
        if (task) { Object.assign(task, { title: args.input.title, mode: args.input.mode }); return task.id; }
        const id = `new${tasks.length}`;
        tasks.push({ id, project_id: args.input.project_id, title: args.input.title, details: args.input.details ?? "", findings: "", agent: args.input.agent, status: "queued", mode: args.input.mode, auto_review: args.input.auto_review, spec_id: args.input.spec_id, session_id: null, depends_on: [], blocked_by: [] });
        return id;
      }
      if (cmd === "task_dependencies") {
        const task = tasks.find((item) => item.id === args.id);
        task.depends_on = args.dependsOn;
        task.blocked_by = args.dependsOn.map((id) => tasks.find((item) => item.id === id).title);
        return null;
      }
      if (cmd === "task_related") {
        for (const task of tasks) {
          if (task.id === args.id) task.related = args.related;
          else if (args.related.includes(task.id)) task.related = [...new Set([...(task.related ?? []), args.id])];
          else task.related = (task.related ?? []).filter((other) => other !== args.id);
        }
        return null;
      }
      if (cmd === "task_link_session") { tasks.find((item) => item.id === args.id).session_id = args.sessionId; return null; }
      if (cmd === "task_status") { tasks.find((item) => item.id === args.id).status = args.status; return null; }
      if (cmd === "task_delete") { tasks.splice(tasks.findIndex((item) => item.id === args.id), 1); return null; }
      if (cmd === "tasks_all") return tasks;
      if (cmd === "project_move") { const [moved] = projects.splice(projects.findIndex((item) => item.id === args.id), 1); projects.splice(args.index, 0, moved); return null; }
      if (cmd === "project_refresh") return 0;
      if (cmd === "session_archive") { const item = sessions.find((entry) => entry.id === args.id); item.archived = args.archived; return null; }
      if (cmd === "files_snapshot") return {
        branch: "main", files: [], branches: ["main", "origin/main"], directory: "/fixture/Example",
        log: [{ id: "abc1234def5678", short: "abc1234", subject: "Fix the login race", author: "Test", date: "2026-09-25T10:00:00Z" }],
        upstream: { name: "origin/main", ahead: 2, behind: 1 },
        changes: [
          { status: "UU", staged: false, untracked: false, conflict: true, path: "src/app.js", original: null },
          { status: " M", staged: false, untracked: false, conflict: false, path: "README.md", original: null, added: 12, removed: 3 },
          { status: " M", staged: false, untracked: false, conflict: false, path: "src/auth.rs", original: null, added: 2, removed: 1 },
        ],
      };
      if (cmd === "files_read" && args.selection.path === "src/auth.rs") return { kind: "text", text: "diff --git a/src/auth.rs b/src/auth.rs\n--- a/src/auth.rs\n+++ b/src/auth.rs\n@@ -40,3 +40,4 @@\n fn refresh() {\n-    token.unwrap()\n+    let token = token?;\n+    retry(token)\n }", language: "diff", hash: "a" };
      if (cmd === "files_read") return args.selection.path === "README.md"
        ? { kind: "text", text: Array.from({ length: 3500 }, (_, i) => `+line ${i}`).join("\n"), language: "diff", hash: "r" }
        : { kind: "text", text: "<<<<<<< HEAD", language: "diff", hash: "h" };
      if (cmd === "models_list") return args.agent === "claude"
        ? [{ id: "opus", name: "Opus · most capable", efforts: ["low", "medium", "high", "xhigh", "max"] }, { id: "sonnet", name: "Sonnet · balanced", efforts: ["low", "high"] }]
        : [{ id: "gpt-6", name: "GPT-6", efforts: ["low", "medium", "high", "ultra"] }];
      if (cmd === "task_account") { tasks.find((item) => item.id === args.id).profile_id = args.profileId; return null; }
      if (["files_mutate", "files_open"].includes(cmd)) return cmd === "files_mutate" ? "" : null;
      if (cmd === "history_scan") return [{ agent: "claude", provider_id: "0199aaaa-0000-4000-8000-000000000001", title: "Fix flaky login", at: Date.now(), directory: "/fixture/worktrees/fix-login", profile_id: null, profile: null, session_id: null }];
      if (cmd === "transcripts_import") {
        sessions.push({ id: "imported", project_id: args.projectId, title: args.title, agent: args.agent, provider_id: args.providerId, started: true, running: false, pinned: false, review_of: null });
        return "imported";
      }
      if (cmd === "history_sweep_scan") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return [
          { agent: "claude", provider_id: "0199aaaa-0000-4000-8000-000000000011", title: "Refactor auth", at: Date.now(), place: "~/fixture/Example/api", project_id: "project", reason: "folder", votes: 0, suggestions: [] },
          { agent: "codex", provider_id: "0199aaaa-0000-4000-8000-000000000012", title: "Tidy release notes", at: Date.now() - 86400000, place: "~", project_id: "other", reason: "paths", votes: 4, suggestions: [] },
          { agent: "claude", provider_id: "0199aaaa-0000-4000-8000-000000000013", title: "Look around", at: Date.now() - 172800000, place: "~", project_id: null, reason: "none", votes: 0, suggestions: ["alpha"] },
        ];
      }
      if (cmd === "sessions_remove") return [args.ids.length, 0];
      if (cmd === "sessions_delete") return { deleted: args.items.length, running: 0, failed: 0 };
      if (cmd === "history_sweep_import") return { imported: args.choices.length, failed: 0 };
      if (cmd === "plugin:event|listen") { (listeners[args.event] ??= []).push(args.handler); return args.handler; }
      // The window tells its devices an agent started; nothing here listens.
      if (cmd === "plugin:event|emit") return null;
      if (cmd === "limits_read") {
        const now = Date.now() / 1000;
        return {
          claude: { windows: [{ name: "five_hour", percent: 42, resets_at: now + 3600, minutes: 300 }], note: null, updated_at: now },
          codex: args.codex ? { windows: [{ name: "codex", percent: 93, resets_at: now + 86400 * 3, minutes: 10080 }], note: null, updated_at: now } : null,
        };
      }
      if (cmd === "diagnostics_run") return [
        { name: "claude", found: true, path: "/usr/local/bin/claude", version: "2.1.0", purpose: "Runs Claude Code sessions.", install: "npm i -g" },
        { name: "codex", found: true, path: "/usr/local/bin/codex", version: "0.9.0", purpose: "Runs Codex sessions.", install: "npm i -g @openai/codex" },
        { name: "gh", found: false, path: null, version: null, purpose: "Opens pull requests.", install: "Install the GitHub CLI." },
      ];
      if (cmd === "worktrees_path") return "/fixture/worktrees";
      if (cmd === "worktrees_scan") {
        const tree = (name, reason, more = {}) => ({ directory: `/fixture/worktrees/${name}`, project_path: "/fixture", title: name, branch: `convoy/${name}`, sessions: [], changes: 0, last_used: Date.now() / 1000 - 86400 * 20, bytes: 1.5e9, reason, due: false, ...more });
        return [tree("merged", "finished", { due: true }), tree("dirty", "unsaved", { changes: 2 }), tree("open", "active"), tree("running", "busy")];
      }
      if (cmd === "worktrees_clean") return { removed: args.directories.length, bytes: args.directories.length * 1.5e9, failed: [] };
      if (cmd === "worktree_restore") { for (const item of sessions) if (item.id === args.id) item.worktree_removed = false; return null; }
      if (cmd === "setup_checks") return [
        { id: "gh", title: "GitHub CLI login", detail: "Not installed or not logged in.", status: "warning", fix: "Run gh auth login." },
        { id: "login.claude", title: "Claude login", detail: "Logged in", status: "ok", fix: null },
        { id: "support", title: "Convoy's data folder", detail: "/fixture", status: "ok", fix: null },
      ];
      const report = { projects: 3, projects_existing: 0, sessions: 5, tasks: 2, specs: 0, quick_commands: 0, activity: 4, settings: !!args?.settings, shortcuts: 0, connections: 0, warnings: [] };
      if (cmd === "macos_import_preview") return report;
      if (cmd === "macos_import_run") return { ...report, warnings: ["2 sessions run in a worktree the macOS app made."] };
      if (cmd === "project_detail") {
        const p = projects.find((item) => item.id === args.id);
        return { id: p.id, title: p.title, path: p.path, group: "", icon: p.icon ?? "", setup_command: "", shared_paths: "", review_template: "",
                 color: p.color ?? "", default_agent: p.default_agent ?? "", base_ref: "", branch_prefix: "", task_mode: "", auto_run_tasks: false, stages: p.stages ?? {},
                 test_commands: p.test_commands ?? "", qa_agent: p.qa_agent ?? "", qa_auto: !!p.qa_auto, qa_timeout: p.qa_timeout ?? 15,
                 ...Object.fromEntries(["task_mode", "review_auto", "review_agent", "qa_environment", "plan_first_default", "plan_auto_approve", "convoy_publishes", "task_worktrees", "auto_run_tasks", "max_parallel", "docs_auto"].filter((key) => key in p).map((key) => [key, p[key]])) };
      }
      if (cmd === "stage_agent_set") {
        const owner = args.projectId ? projects.find((item) => item.id === args.projectId) : tasks.find((item) => item.id === args.taskId);
        owner.stages = { ...owner.stages, [args.role]: args.who ?? undefined };
        return null;
      }
      if (cmd === "project_edit") {
        const p = projects.find((item) => item.id === args.id);
        Object.assign(p, args.input);
        p.qa = !!(p.test_commands || p.qa_agent);
        return null;
      }
      if (cmd === "qa_suggest_commands") return ["npm test", "npm run lint"];
      if (cmd === "qa_start") return window.qaStart(args.taskId);
      if (cmd === "pipeline_after_exit") return window.pipelineExit?.(args.id) ?? [];
      if (cmd === "pipeline_tick") return window.pipelineTick?.() ?? [];
      if (cmd === "queue_next") return window.queueNext?.() ?? [];
      if (cmd === "task_prepare") return window.prepared?.(args.id) ?? null;
      if (cmd === "task_auto_retry") return window.autoRetry?.(args.sessionId) ?? null;
      if (cmd === "task_retry") { Object.assign(tasks.find((item) => item.id === args.id), { status: "queued", attempts: 1, started_by: "retry" }); return null; }
      if (cmd === "queue_summary") return tasks.filter((item) => item.status === "queued").map((item) => item.title);
      if (cmd === "plan_approve") { const task = tasks.find((item) => item.id === args.taskId); task.plan.status = "approved"; task.status = "queued"; return null; }
      if (cmd === "plan_request_changes") { const task = tasks.find((item) => item.id === args.taskId); task.plan.status = "drafting"; task.status = "planning"; return [{ kind: "send", task: task.id, session: "builder", text: `Revise the plan: ${args.comment}` }]; }
      if (cmd === "task_plan") { Object.assign(tasks.find((item) => item.id === args.id), { plan_first: args.planFirst, plan_auto_approve: args.autoApprove }); return null; }
      if (cmd === "project_git") return { branch: "main", changed_files: 2 };
      if (cmd === "git_refs") return args.projectId === "project" ? ["main", "feature/x", "origin/main", "tag:v1.0"] : [];
      if (cmd === "profiles_read") return [{ id: "work", label: "Work", agent: "codex", sessions: 0 }];
      if (cmd === "session_create") {
        // A manager gets an id of its own, and keeps its view so it runs as one.
        const id = args.manager ? "lead" : sessions.some((item) => item.id === "fresh") ? `fresh${sessions.length}` : "fresh";
        sessions.push({ id, project_id: args.projectId, title: args.title, agent: args.agent, provider_id: "", started: false, running: false, pinned: false, review_of: null, manager: !!args.manager, skills: args.skills ?? [], ...(args.manager ? { view: args.view } : {}) });
        return id;
      }
      if (cmd === "worktree_create") return { branch: args.branch, shared_paths: [], setup_command: null, directory: "/fixture/worktrees/x" };
      if (cmd === "plugin:window|set_badge_count") { window.badge = args.value; return null; }
      if (cmd === "plugin:app|version") return "0.9.0";
      if (cmd === "update_status") return null;
      if (cmd === "update_check") return { version: "0.9.1", notes: "" };
      if (cmd === "update_install") return null;
      if (cmd === "session_output") return { review: "Found: a token refresh race", notes: "No conversation found with session ID 0199", busy: "● Pushed to main as 0fc2782.\n\nWhat changed\n- Sign-up with an emailed code\n- Password reset\n\n❯ " }[args.id] ?? "";
      if (cmd === "session_snapshot") { (window.snapshots ??= {})[args.id] = args.text; return null; }
      // What each session spent, what was said, and a fork of a conversation.
      if (cmd === "usage_sessions") {
        return { builder: { tokens: { input: 40000, output: 60000, cache_read: 2200000, cache_write: 100000, cache_write_1h: 0, reasoning: 0, requests: 30 }, total: 2400000, cost: 3.4, partial: false } };
      }
      if (cmd === "sessions_search") {
        return /token race/i.test(args.query)
          ? [{ session_id: "builder", said_by: "agent", snippet: "…I found a token race in the refresh path, and…", start: 11, end: 21, messages: 2 }]
          : [];
      }
      if (cmd === "session_hibernate") { const item = sessions.find((entry) => entry.id === args.id); if (item) item.running = false; return null; }
      if (cmd === "project_file_status") return window.projectFileWritten
        ? { state: "read", file: { setup: ["composer install", "php artisan key:generate"], test: "vendor/bin/phpunit", shared: [".env"], roles: { review: "Check indexes." }, pipeline: { plan: { first: true, ask: true }, review: { on: true, agent: "codex" } }, budget: { task: 10 } } }
        : { state: "missing" };
      if (cmd === "project_file_write") { window.projectFileWritten = true; return "/fixture/Example/convoy.json"; }
      if (cmd === "mcp_status") return { program: "/Applications/Convoy.app/Contents/MacOS/convoy", clients: window.mcpClients ?? { allowed: [], refused: [], waiting: ["codex-mcp-client"] } };
      if (cmd === "mcp_decide") { window.mcpClients = { allowed: args.allow ? [args.client] : [], refused: args.allow ? [] : [args.client], waiting: [] }; return null; }
      if (cmd === "mcp_forget") { window.mcpClients = { allowed: [], refused: [], waiting: [] }; return null; }
      if (cmd === "handoff_preview") return "You are taking over work another agent (Claude Code) did in this folder.";
      if (cmd === "session_handoff") {
        const from = sessions.find((item) => item.id === args.id);
        sessions.push({ ...from, id: "handed", agent: args.agent, running: true, archived: false });
        from.archived = true;
        return "handed";
      }
      if (cmd === "preview_status") return window.previewOn
        ? { command: "npm run dev -- --port $CONVOY_PORT", running: true, exited: null, port: 41234, url: window.previewUrl ?? "http://localhost:41234/", ready: true, log: "VITE ready" }
        : { command: window.previewNone ? null : "npm run dev -- --port $CONVOY_PORT", running: false, exited: window.previewExit ?? null, port: null, url: null, ready: false, log: window.previewExit ? "npm error Missing script" : "" };
      if (cmd === "preview_start") { window.previewOn = !window.previewExit; return { command: "npm run dev -- --port $CONVOY_PORT", running: true, exited: null, port: 41234, url: "http://localhost:41234/", ready: false, log: "" }; }
      if (cmd === "preview_stop") { window.previewOn = false; return null; }
      if (cmd === "pr_summaries") return [];
      if (cmd === "pr_tick") return [];
      if (cmd === "pr_show" || cmd === "pr_find") {
        if (cmd === "pr_show" && !window.prFound) return { url: null, on: false, stopped: null, error: null, checked: 0, summary: null, pr: null };
        window.prFound = true;
        return { url: "https://github.com/o/r/pull/7", on: false, stopped: null, error: null, checked: 1766300000, summary: "checks_failed", pr: {
          reference: { forge: "github", host: "github.com", repo: "o/r", number: 7, url: "https://github.com/o/r/pull/7" },
          title: "Fix login race", state: "open", draft: false, decision: null, conflicts: false, head: "abc", branch: "fix/login", base: "main",
          checks: [
            { name: "CI / test", state: "failed", url: "https://github.com/o/r/actions/runs/1/job/2", job: "2" },
            { name: "CI / lint", state: "passed", url: null, job: null },
          ],
          threads: [
            { id: "T1", path: "src/auth.rs", line: 12, author: "ana", body: "Why unwrap here?", replies: [], url: null, resolved: false, outdated: false },
            { id: "T2", path: null, line: null, author: "bob", body: "Add a test", replies: ["ana: +1"], url: null, resolved: false, outdated: false },
          ] } };
      }
      if (cmd === "pr_log") return "error[E0308]: mismatched types";
      if (cmd === "pr_resolve" || cmd === "pr_watch") return null;
      if (cmd === "pr_send") return [{ kind: "send", task: "", session: args.id, text: "brief" }];
      if (cmd === "turns_list") {
        window.turnsRestored ??= false;
        return { available: true, turns: [
          { number: 3, commit: "c3", at: 1766300000, label: "Turn finished", files: 2 },
          { number: 2, commit: "c2", at: 1766299000, label: "Before: fix the token race", files: 1 },
          { number: 1, commit: "c1", at: 1766298000, label: "Session start", files: 0 },
        ] };
      }
      if (cmd === "turn_diff") return args.to === null
        ? { files: [{ status: "M", path: "src/auth.rs" }, { status: "A", path: "src/race.rs" }], patch: "diff --git a/src/auth.rs b/src/auth.rs\n-old\n+new\n" }
        : { files: [{ status: "M", path: "src/auth.rs" }], patch: "diff --git a/src/auth.rs b/src/auth.rs\n@@ -1 +1 @@\n-old\n+new\n" };
      if (cmd === "turn_restore") return { number: 4, commit: "c4", at: 1766301000, label: "Before going back to checkpoint 2" };
      if (cmd === "session_fork") {
        const from = sessions.find((entry) => entry.id === args.id);
        sessions.push({ ...from, id: `${from.id}-fork`, title: `${from.title} · fork`, provider_id: "forked", running: false, started: true, view: "terminal" });
        return `${from.id}-fork`;
      }
      if (cmd === "session_recover") {
        sessions.push({ id: "notes-fresh", project_id: "other", title: "Release notes · recovery", agent: "codex", provider_id: "", started: false, running: false, pinned: false, review_of: null });
        return "notes-fresh";
      }
      if (cmd === "account_login") return `login:${args.profileId}`;
      if (cmd === "session_stop") { const item = sessions.find((entry) => entry.id === args.id); if (item?.view) item.running = false; return null; }
      if (cmd === "chat_history") return window.chatHistory?.[args.id] ?? [];
      if (cmd === "chat_start") { sessions.find((item) => item.id === args.id).running = true; return null; }
      if (["chat_send", "chat_answer", "chat_interrupt"].includes(cmd)) return null;
      if (cmd === "chat_models") return null;
      // One approval asked before this window listened, from a session it never opened.
      if (cmd === "chat_approvals") return [{ id: "chat-c", at: Date.now() - 5 * 60000 - 1000, event: { type: "approval", request: "r30", kind: "command", title: "Run `./deploy staging`", detail: "./deploy staging", always: false } }];
      if (cmd === "chat_set_model") { sessions.find((item) => item.id === args.id).model = args.model ?? ""; return null; }
      if (cmd === "chat_set_effort") { sessions.find((item) => item.id === args.id).effort = args.effort ?? ""; return null; }
      if (cmd === "session_edit") return null;
      if (cmd === "session_view") { sessions.find((item) => item.id === args.id).view = args.view; return null; }
      if (cmd === "session_start") { sessions.find((item) => item.id === args.id).running = true; return null; }
      if (cmd === "keep_awake") return args.wanted;
      if (["terminal_resize", "terminal_write", "terminal_paste"].includes(cmd)) return null;
      if (cmd === "clipboard_write") return true;
      if (cmd === "attachment_save") return `/data/attachments/${args.id}/${args.name}`;
      if (cmd === "image_read") return args.path.endsWith(".png") ? { media_type: "image/png", data: "iVBORw0KGgo=" } : null;
      // Automations: kept here as the backend keeps them; the times are an
      // hour, a day and two days on, whatever the schedule.
      window.automations ??= [];
      const soon = () => Math.floor(Date.now() / 1000) + 3600;
      if (cmd === "automations_list") return window.automations.filter((item) => !args.projectId || item.project_id === args.projectId).map((item) => ({ ...item, next_run: item.enabled ? soon() : null }));
      if (cmd === "automation_preview") {
        if (args.schedule.kind === "weekdays" && !args.schedule.days.length) throw "Pick at least one day.";
        return [soon(), soon() + 86400, soon() + 2 * 86400];
      }
      if (cmd === "automation_save") {
        const existing = window.automations.find((item) => item.id === args.input.id);
        if (existing) { Object.assign(existing, args.input, { profile_id: args.input.profile_id }); return existing.id; }
        const id = `auto${window.automations.length + 1}`;
        window.automations.push({ ...args.input, id, created: Date.now() / 1000, history: [], last_run: null, running: false });
        return id;
      }
      if (cmd === "automation_enable") { window.automations.find((item) => item.id === args.id).enabled = args.enabled; return null; }
      if (cmd === "automation_delete") { window.automations = window.automations.filter((item) => item.id !== args.id); return null; }
      if (cmd === "automation_run_now") {
        const item = window.automations.find((entry) => entry.id === args.id);
        item.last_run = { at: Math.floor(Date.now() / 1000), session_id: "builder", status: "started", manual: true };
        item.running = true;
        return "builder";
      }
      // Skills: kept here as the backend keeps them.
      window.skills ??= [];
      if (cmd === "skills_list") return window.skills.map((item) => ({ ...item }));
      if (cmd === "skill_save") {
        const input = args.input;
        if (!input.name.trim()) throw "Give the skill a name.";
        const existing = window.skills.find((item) => item.id === input.id);
        const record = { name: input.name.trim(), description: input.description.trim(), body: input.body.trim(), project_id: input.project_id || null, agents: input.agents, auto: !!input.auto };
        if (existing) { Object.assign(existing, record); return existing.id; }
        const id = `skill${window.skills.length + 1}`;
        window.skills.push({ id, ...record, created: 1, updated: 1 });
        return id;
      }
      if (cmd === "skills_discover") return [
        { name: "eskhata-qa", description: "Test an Eskhata task on the local stack.", path: "/home/me/.claude/skills/eskhata-qa/SKILL.md", project_id: null, source: "Claude Code", imported: false },
        { name: "api-style", description: "How the API is written.", path: "/fixture/Example/.claude/skills/api-style/SKILL.md", project_id: "project", source: "Agent Skills", imported: true },
        ...["better-ui", "better-colors", "better-layout", "careful", "freeze", "guard"].map((name) => ({ name, description: `The ${name} skill.`, path: `/home/me/.agents/skills/${name}/SKILL.md`, project_id: null, source: "Agent Skills", imported: false })),
      ];
      if (cmd === "skills_import") return args.paths.length;
      if (cmd === "skill_delete") {
        window.skills = window.skills.filter((item) => item.id !== args.id);
        for (const item of sessions) if (item.skills) item.skills = item.skills.filter((id) => id !== args.id);
        return null;
      }
      if (cmd === "session_skills") { sessions.find((item) => item.id === args.id).skills = args.skills; return null; }
      // Usage: a report shaped as the backend's, built from the arguments so
      // a range or filter change shows; prices kept here as the file would.
      if (cmd === "usage_stats") {
        const pad = (n) => String(n).padStart(2, "0");
        const iso = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        const today = new Date();
        const back = (n) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - n);
        const wave = (n, seed) => Math.max(0, Math.round((Math.sin(n * 1.7 + seed) + 1.1) * ((n + today.getDay()) % 7 === 0 || (n + today.getDay()) % 7 === 1 ? 0.2 : 1) * 9e6));
        const empty = !!window.usageEmpty;
        const wantClaude = !args.agent || args.agent === "claude", wantCodex = !args.agent || args.agent === "codex";
        const wantAcp = !args.agent || args.agent === "acp:antigravity";
        const share = args.projectId === "other" ? 0.2 : args.projectId ? 0.6 : 1;
        const days = Array.from({ length: args.days }, (_, i) => {
          const n = args.days - 1 - i;
          const claude = empty || !wantClaude ? 0 : Math.round(wave(n, 0) * share);
          const codex = empty || !wantCodex ? 0 : Math.round(wave(n, 2) * 0.35 * share);
          const acp = empty || !wantAcp ? 0 : Math.round(wave(n, 4) * 0.2 * share);
          return { day: iso(back(n)), claude, codex, acp, cost: (claude * 0.6) / 1e6 };
        });
        const heatmap = Array.from({ length: 84 }, (_, i) => ({ day: iso(back(83 - i)), total: empty ? 0 : (wantClaude ? wave(83 - i, 0) : 0) + (wantCodex ? Math.round(wave(83 - i, 2) * 0.35) : 0) }));
        const sum = (key) => days.reduce((total, day) => total + day[key], 0);
        const claude = sum("claude"), codex = sum("codex"), acp = sum("acp");
        const split = (total, cost, agent, model, acp_agent = null) => ({ agent, acp_agent, model, total, cost,
          tokens: { input: Math.round(total * 0.01), output: Math.round(total * 0.03), cache_read: Math.round(total * 0.9), cache_write: Math.round(total * 0.06), cache_write_1h: Math.round(total * 0.06), reasoning: Math.round(total * 0.01), requests: Math.round(total / 9e4) } });
        const models = [
          wantClaude && split(Math.round(claude * 0.8), (claude * 0.8 * 0.7) / 1e6, "claude", "claude-opus-5-5"),
          wantCodex && split(codex, null, "codex", "gpt-6-astra"),
          wantClaude && split(Math.round(claude * 0.2), (claude * 0.2 * 0.2) / 1e6, "claude", "claude-sonnet-5-5"),
          wantAcp && split(acp, null, "acp", "gemini-3-pro", "antigravity"),
        ].filter((row) => row && row.total > 0).sort((a, b) => b.total - a.total);
        const total = claude + codex + acp;
        const cost = models.reduce((value, row) => value + (row.cost ?? 0), 0);
        const projectRow = (project_id, part, partial) => ({ project_id, total: Math.round(total * part), claude: Math.round(claude * part), codex: Math.round(codex * part), acp: Math.round(acp * part), cost: cost * part, partial, tokens: models[0]?.tokens });
        const projects = total ? (args.projectId ? [projectRow(args.projectId, 1, wantCodex)] : [projectRow("project", 0.6, true), projectRow("other", 0.25, false), projectRow(null, 0.15, true)]) : [];
        const tokens = models.reduce((acc, row) => { for (const key in row.tokens) acc[key] += row.tokens[key]; return acc; }, { input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0, requests: 0 });
        return { days, heatmap, models, projects, tokens, total, cost, unpriced: models.filter((row) => row.cost === null).map((row) => row.model),
                 active_days: days.filter((day) => day.claude + day.codex + day.acp > 0).length, top_model: models[0]?.model ?? null, files: 550,
                 scanning: !!window.usageScanning, stale: empty, prices_error: null };
      }
      window.prices ??= [
        { model: "claude-opus-5-5", input: 4, output: 20, cache_read: 0.2, cache_write: 5, cache_write_1h: 8 },
        { model: "claude-sonnet-5-5", input: 2, output: 10, cache_read: 0.2, cache_write: 2.5, cache_write_1h: 4 },
      ];
      if (cmd === "usage_prices") return { prices: window.prices, defaults: [] };
      if (cmd === "usage_prices_save") { window.prices = args.prices.map((row) => ({ ...row, model: row.model.trim().toLowerCase() })); return window.prices; }
      if (cmd === "usage_prices_reset") { window.prices = [{ model: "claude-opus-5-5", input: 4, output: 20, cache_read: 0.2, cache_write: 5, cache_write_1h: 8 }]; return window.prices; }
      throw new Error(`Unmocked IPC: ${cmd}`);
    } };
  });
  await page.goto("http://127.0.0.1:1421");
  // A first run opens on the welcome screen: what Convoy does and how a task
  // moves through it.
  const welcome = page.locator(".welcome");
  await welcome.getByText("Convoy runs coding agents on your tasks").waitFor();
  assert.equal(await welcome.locator(".flow__step").count(), 3);
  if (process.env.CONVOY_TEST_SHOTS) {
    await welcome.locator(".checklist__count").waitFor();
    await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/welcome.png` });
  }
  // The macOS app's data is never offered unasked; the welcome screen links to it.
  const offer = page.locator(".modal", { hasText: "Import from the macOS app" });
  await page.waitForTimeout(100);
  assert.equal(await offer.count(), 0);
  await welcome.locator('[data-action="mac-import-offer"]').click();
  await offer.getByText("3 projects").waitFor();
  assert.equal(await offer.locator('[data-toggle="settings"]').getAttribute("aria-pressed"), "true");
  await offer.getByRole("button", { name: "Not now" }).click();
  await offer.waitFor({ state: "detached" });
  // Approvals asked before the window listened are read from the backend
  // and wait in the inbox like any other, with how long they have waited.
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_approvals"));
  const inbox = page.locator(".inbox");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Alt+a" : "Control+Alt+a");
  const adopted = inbox.locator(".inbox-row", { hasText: "deploy staging" });
  await adopted.waitFor();
  assert.equal(await adopted.locator(".inbox-row__time").textContent(), "5 min");
  await page.evaluate(() => window.emitTauri("chat:event", { id: "chat-c", event: { type: "approval_resolved", request: "r30" } }));
  await adopted.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await inbox.waitFor({ state: "detached" });
  // It lists what is left to set up, and its project step opens a folder.
  await welcome.locator(".checklist__count", { hasText: "2 of 4 done" }).waitFor();
  await welcome.locator('.checklist__item--done[data-check="agent"]').waitFor();
  await welcome.locator('[data-checklist-do="open-folder"]').click();
  await page.getByRole("heading", { name: "Example", exact: true }).waitFor();
  // The first project opened goes straight on to its first task.
  const firstTask = page.locator('.modal[aria-label^="New task"]');
  await firstTask.locator("#task-title").waitFor();
  await page.keyboard.press("Escape");
  await firstTask.waitFor({ state: "detached" });
  // A project opens on its tasks; their view menu leads to its stages.
  await page.locator('[data-tab="tasks"][aria-selected="true"]').waitFor();
  await page.locator('[data-action="task-filters"]').click();
  await page.locator('.menu [data-action="project-pipeline"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('[data-open="builder"]').first().click();
  await sessionAct("review");
  // The reviewer defaults to the other agent; Claude and a model can be picked instead.
  const reviewSheet = page.locator(".modal", { hasText: "Start review" });
  assert.equal(await reviewSheet.locator('[data-set="agent"][data-value="codex"]').getAttribute("aria-pressed"), "true");
  await reviewSheet.locator('[data-set="agent"][data-value="claude"]').click();
  await reviewSheet.locator('#draft-model option[value="sonnet"]').waitFor({ state: "attached" });
  await reviewSheet.locator("#draft-model").selectOption("sonnet");
  // Effort follows the model: Sonnet here takes only two levels.
  await reviewSheet.locator('#draft-effort option[value="xhigh"]').waitFor({ state: "detached" });
  await reviewSheet.locator("#draft-effort").selectOption("high");
  await page.locator('[data-action="create-review"]').click();
  const reviewCall = await page.evaluate(() => window.checkCalls.filter((call) => call.cmd === "review_create").at(-1).args);
  assert.equal(reviewCall.agent, "claude");
  assert.equal(reviewCall.model, "sonnet");
  assert.equal(reviewCall.effort, "high");
  await sessionAct("feedback", true);
  await page.locator("#draft-feedback").waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => document.activeElement.id), "draft-feedback", "terminal must not steal dialog focus");
  // Filled with the reviewer's output under a short ask, as on macOS.
  const prefilled = await page.locator("#draft-feedback").inputValue();
  assert.match(prefilled, /^Please address the review findings below/);
  assert.match(prefilled, /a token refresh race/, "the reviewer's saved output is in it");
  await page.locator("#draft-feedback").fill("Fix the error path before shipping.");
  // A redraw from elsewhere — here the backend reporting a change — keeps
  // what was typed. It used to put the field back, which is what failed on
  // the slower Windows runner.
  await page.evaluate(() => window.emitTauri("session:changed", "builder"));
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "sessions_for").length > 0);
  await page.waitForTimeout(100);
  assert.equal(await page.locator("#draft-feedback").inputValue(), "Fix the error path before shipping.");
  await page.locator('[data-action="insert-feedback"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "terminal_paste"));
  // A session has the whole height, with a tab in the column.
  assert.equal(await page.locator(".header").count(), 0, "the project header gives way to the session");
  await page.locator('.tab-item[data-tab-open="builder"]').waitFor();
  await page.locator('.tab-item[data-tab-open="review"]').waitFor();
  // The project's page, opened first, keeps a tab of its own.
  await page.locator('.tab-item--project[data-tab-open^="project:"]').first().waitFor();
  const primary = process.platform === "darwin" ? "Meta" : "Control";
  const builderAt = await page.evaluate(() =>
    [...document.querySelectorAll(".tab-item")].findIndex((tab) => tab.dataset.tabOpen === "builder"),
  );
  await page.keyboard.press(`${primary}+${builderAt + 1}`);
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  // Leaving the project's page for a session, its tab brings the page back.
  await page.locator('.tab-item--project[data-tab-open^="project:"]').first().click();
  await page.locator('.tab-item--project.tab-item--selected').waitFor();
  await page.locator(".header").waitFor();
  await page.locator('.tab-item[data-tab-open="builder"]').click();
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  // The keyboard: the column is one Tab stop, on the selected tab; the arrows
  // move along it and Enter opens the tab focused.
  assert.deepEqual(
    await page.evaluate(() => [...document.querySelectorAll(".vtabs__list .tab-item")].filter((tab) => tab.tabIndex === 0).map((tab) => tab.dataset.tabOpen)),
    ["builder"],
  );
  assert.equal(await page.locator('.tab-item--selected[data-tab-open="builder"]').getAttribute("aria-current"), "page");
  // The terminal takes the keyboard a frame after its tab opens, so the tab's
  // focus and the key are one step.
  await page.evaluate(() => {
    const tab = document.querySelector('.tab-item--selected[data-tab-open="builder"]');
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  // A render in between leaves the keyboard on the tab.
  await page.evaluate(() => window.emitTauri("session:changed", "builder"));
  await page.waitForTimeout(100);
  const firstTab = await page.evaluate(() => document.activeElement.dataset.tabOpen);
  assert.equal(firstTab, await page.locator(".vtabs__list .tab-item").first().getAttribute("data-tab-open"));
  await page.keyboard.press("Enter");
  await page.locator(`.tab-item--selected[data-tab-open="${firstTab}"]`).waitFor();
  await page.locator('.tab-item[data-tab-open="builder"]').click();
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/tabs.png` });
  // ⌘+ / ⌘0 zoom this terminal only, from the Settings size (13), once the
  // terminal has the keyboard — it takes it a frame after its tab opens.
  await page.locator(".xterm textarea:focus").waitFor({ state: "attached" });
  await page.keyboard.press(`${primary}+Equal`);
  await page.locator(".toast", { hasText: "Terminal text 14 pt" }).waitFor();
  await page.keyboard.press(`${primary}+Digit0`);
  await page.locator(".toast", { hasText: "Terminal text 13 pt" }).waitFor();
  // Anywhere else they zoom the whole window, and ⌘0 brings it back.
  // A render in between gives the terminal the keyboard back, so leaving it
  // and the key are one step.
  const zoomWindow = (code) =>
    page.evaluate(([code, meta]) => {
      document.activeElement?.blur();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { code, metaKey: meta, ctrlKey: !meta, bubbles: true, cancelable: true }));
    }, [code, primary === "Meta"]);
  await zoomWindow("Equal");
  await page.locator(".toast", { hasText: "Interface zoom 110%" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("convoy.zoom.ui")), "1.1");
  await zoomWindow("Digit0");
  await page.locator(".toast", { hasText: "Interface zoom 100%" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("convoy.zoom.ui")), null);
  // ⌘E lists open terminals most recent first, the one on screen last.
  await page.keyboard.press(`${primary}+e`);
  const switcher = page.locator(".modal--palette");
  await switcher.locator("#palette-input[placeholder^='Switch to an open terminal']").waitFor();
  assert.deepEqual(await switcher.locator(".palette__title").allTextContents(), ["Review: Fix login", "Fix login"]);
  await page.keyboard.press("Enter");
  await page.locator('.tab-item--selected[data-tab-open="review"]').waitFor();
  await page.keyboard.press(`${primary}+e`);
  await page.keyboard.press("Enter");
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  // A scrolled column stays put when its last tab is clicked.
  await page.addStyleTag({ content: ".vtabs__list { max-height: 60px !important; }" });
  const strip = page.locator(".vtabs__list");
  const shownTab = await page.locator(".tab-item--selected").first().getAttribute("data-tab-open");
  const scrolledTo = await strip.evaluate((node) => ((node.scrollTop = node.scrollHeight), node.scrollTop));
  assert(scrolledTo > 0, "the column did not scroll");
  await page.locator(".tab-item").last().click();
  await page.locator(".tab-item--selected").last().waitFor();
  const kept = await strip.evaluate((node) => node.scrollTop);
  assert(kept > scrolledTo / 2, `the column moved from ${scrolledTo} to ${kept}`);
  await page.evaluate(() => document.querySelectorAll("style").forEach((tag) => tag.textContent.includes(".vtabs__list { max-height") && tag.remove()));
  await page.locator(`.tab-item[data-tab-open="${shownTab}"]`).click();
  await page.locator(`.tab-item--selected[data-tab-open="${shownTab}"]`).waitFor();
  // ⌘K reaches every project's sessions and the actions, best match first.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("notes");
  const first = page.locator(".palette__row").first();
  assert.equal(await first.locator(".palette__title").textContent(), "Release notes");
  assert.equal(await first.locator(".palette__kind").textContent(), "Other");
  await page.locator("#palette-input").fill("git push");
  await page.locator(".palette__row", { hasText: "Git: Push" }).waitFor();
  await page.locator("#palette-input").fill("switch");
  assert.equal(await page.locator(".palette__row").first().locator(".palette__kind").textContent(), primary === "Meta" ? "⌘E" : "Ctrl+E");
  await page.keyboard.press("Escape");
  // An outside agent asks to use Convoy over MCP; the person allows it,
  // then finds it in the sheet that tells how to connect one.
  await page.evaluate(() => window.emitTauri("mcp:ask", "codex-mcp-client"));
  await page.locator(".modal", { hasText: "Allow codex-mcp-client to use Convoy?" }).waitFor();
  await page.locator('[data-action="mcp-answer"][data-allow="1"]').click();
  await page.locator(".toast", { hasText: "codex-mcp-client can use Convoy now." }).waitFor();
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("connect convoy");
  await page.locator(".palette__row", { hasText: "Connect Convoy to another agent" }).click();
  await page.locator(".mcp-snippet__text", { hasText: "claude mcp add --scope user convoy -- /Applications/Convoy.app/Contents/MacOS/convoy --mcp" }).waitFor();
  await page.locator(".mcp-clients__row", { hasText: "Allowed" }).waitFor();
  await page.locator('[data-action="mcp-forget"]').click();
  await page.getByText("No agent has connected yet.").waitFor();
  await page.keyboard.press("Escape");
  // Search finds sessions by what was said in them too, below the title
  // matches, the words marked in their context.
  await page.keyboard.press(`${primary}+Shift+p`);
  await page.locator("#palette-input").fill("token race");
  const said = page.locator(".palette__row", { has: page.locator("mark") });
  await said.waitFor();
  assert.equal(await said.locator(".palette__title").textContent(), "Fix login");
  assert.equal(await said.locator("mark").textContent(), "token race");
  assert.match(await said.textContent(), /the agent said · 2 messages/);
  await page.locator("#palette-input").fill("nothing said like this");
  await page.locator(".palette__list .menu__empty", { hasText: "Nothing matches." }).waitFor();
  await page.keyboard.press("Escape");
  // The magnifier in the sidebar opens the same palette.
  await page.locator('.sidebar [data-action="palette"]').click();
  await page.locator("#palette-input").waitFor();
  await page.keyboard.press("Escape");
  // The Dock badge counts the sessions waiting for you.
  await page.waitForFunction(() => window.badge === 1);
  // ⌘F finds in the terminal on screen; Escape closes the bar.
  await page.keyboard.press(`${primary}+f`);
  await page.waitForFunction(() => document.activeElement?.id === "find-term");
  await page.keyboard.type("nothing like this");
  await page.locator(".find-bar__count", { hasText: "No matches" }).waitFor();
  await page.locator('[data-action="find-case"]').click();
  await page.locator('[data-action="find-case"][aria-pressed="true"]').waitFor();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/find.png` });
  await page.locator("#find-term").press("Escape");
  await page.locator(".find-bar").waitFor({ state: "detached" });
  // Files dropped onto a running terminal are typed in as quoted paths.
  const host = await page.locator("#terminal-host").boundingBox();
  assert(await page.evaluate(([x, y]) => window.convoyDrop(["/tmp/a b.txt", "/work/notes.md"], x, y), [host.x + 40, host.y + 40]));
  const typed = process.platform === "win32" ? '"/tmp/a b.txt" /work/notes.md ' : "'/tmp/a b.txt' /work/notes.md ";
  await page.waitForFunction((text) => window.checkCalls.some((c) => c.cmd === "terminal_write" && c.args.id === "builder" && c.args.data.includes(text)), typed);
  // A phone may have sized the agent's terminal to itself: back in the window,
  // the terminal on screen says its own size again.
  const sizedFrom = await page.evaluate(() => window.checkCalls.length);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction((from) => window.checkCalls.slice(from).some((c) => c.cmd === "terminal_resize" && c.args.id === "builder" && c.args.cols > 64), sizedFrom);
  await page.locator('.tab-item[data-tab-open="review"]').click({ button: "right" });
  await page.locator('[data-tab-act="close"]').click();
  await page.locator('.tab-item[data-tab-open="review"]').waitFor({ state: "detached" });
  // ⇧⌘T brings the closed tab back.
  await page.keyboard.press(`${primary}+Shift+t`);
  await page.locator('.tab-item--selected[data-tab-open="review"]').waitFor();
  await page.locator('.tab-item[data-tab-open="review"]').click({ button: "right" });
  await page.locator('[data-tab-act="close"]').click();
  await page.locator('.tab-item[data-tab-open="review"]').waitFor({ state: "detached" });
  // As on macOS: no Stop in the session bar; it is in the session menu.
  assert.equal(await page.locator('.workbench__bar [data-stop]').count(), 0);
  await page.locator('.workbench__bar [data-action="session-menu"]').first().click();
  const opener = await page.locator('.workbench__bar [data-action="session-menu"]').first().boundingBox();
  const menu = await page.locator(".menu--anchored").boundingBox();
  assert(menu.y - (opener.y + opener.height) < 12, "the menu opens right under its button");
  await page.locator('.menu [data-menu-act="more"]').click();
  await page.locator('.menu [data-menu-act="stop"]').click();
  await page.locator(".modal", { hasText: "Stop this agent?" }).waitFor();
  await page.keyboard.press("Escape");
  // Four panes, as on macOS: empty ones offer a session, clicking focuses.
  await page.locator('[data-action="panes-menu"]').click();
  await page.locator('.menu [data-layout="4"]').click();
  assert.equal(await page.locator(".workbench__panes--4 .pane").count(), 4);
  await page.locator('[data-pane-pick="1"]').click();
  await page.locator('.modal [data-split="review"]').click();
  await page.locator('.pane[data-pane="1"] .pane__title', { hasText: "Review: Fix login" }).waitFor();
  await page.locator("#terminal-host-1 .xterm").waitFor();
  // An empty pane suggests sessions from any project; the picker lists them.
  await page.locator('.pane[data-pane="2"] .pane__suggestion', { hasText: "Release notes" }).waitFor();
  await page.locator('[data-pane-pick="2"]').click();
  await page.locator(".modal .menu__item", { hasText: "Release notes" }).getByText("Other ·").waitFor();
  await page.keyboard.press("Escape");
  await page.locator('.pane[data-pane="0"] .pane__label').click();
  await page.locator('.pane--focused[data-pane="0"]').waitFor();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/panes.png` });
  // Maximize puts the pane's session back in one pane.
  await page.locator('.pane[data-pane="0"] [data-session-more="builder"]').click();
  await page.locator('.menu [data-menu-act="maximize"]').click();
  assert.equal(await page.locator(".workbench__panes").count(), 0);
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  // ⌘/ is the palette over quick commands, sending to this terminal.
  await page.keyboard.press(`${primary}+Slash`);
  await page.locator("#palette-input[placeholder^='Send a quick command']").waitFor();
  await page.locator(".palette__row", { hasText: "Run tests" }).waitFor();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "quick_command_send" && c.args.commandId === "q1" && c.args.sessionId === "builder"));
  // Quick commands are edited in place, keeping their id.
  await sessionAct("quick", true);
  await page.locator('[data-action="manage-commands"]').click();
  await page.locator('[data-command-edit="q1"]').click();
  assert.equal(await page.locator("#draft-title").inputValue(), "Run tests");
  await page.locator("#draft-title").fill("Run all tests");
  await page.locator('[data-action="add-command"]', { hasText: "Save command" }).click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "quick_command_save" && c.args.id === "q1" && c.args.title === "Run all tests"));
  await page.keyboard.press("Escape");
  // ⇧⌘P searches sessions and projects only.
  await page.keyboard.press(`${primary}+Shift+p`);
  await page.locator("#palette-input").fill("git push");
  await page.locator(".modal--palette .menu__empty", { hasText: "Nothing matches" }).waitFor();
  await page.locator("#palette-input").fill("other");
  await page.locator(".palette__row", { hasText: "Other" }).first().waitFor();
  await page.keyboard.press("Escape");
  // ⇧⌘→ moves the tab right.
  const order = () => page.evaluate(() => [...document.querySelectorAll(".tab-item")].map((tab) => tab.dataset.tabOpen));
  const before = await order();
  await page.keyboard.press(`${primary}+Shift+ArrowRight`);
  await page.waitForFunction(
    (at) => [...document.querySelectorAll(".tab-item")].findIndex((tab) => tab.dataset.tabOpen === "builder") !== at,
    before.indexOf("builder"),
  );
  assert.equal((await order()).indexOf("builder"), before.indexOf("builder") + 1);
  // A session that waits says so in its row.
  await page.locator('.side-session[data-menu-session="builder"] .side-session__meta', { hasText: "waits" }).waitFor();
  await page.locator(".sidebar .status__limit", { hasText: "42%" }).waitFor();
  await page.locator('.sidebar [data-action="limits"]').click();
  await page.locator('.limits [data-action="awake-menu"]').click();
  await page.locator('.menu--awake [data-action="awake-settings"]').waitFor();
  await page.locator('[data-awake="sessions"]').click();
  await page.waitForFunction(() => window.savedSettings.keep_awake === "sessions");

  // The sidebar folds away, its buttons stay where they are on the bar, and
  // ⌘B brings it back.
  await page.locator('[data-action="toggle-sidebar"]').click();
  await page.locator(".sidebar").waitFor({ state: "detached" });
  await page.locator('.shell--nosidebar .nav [data-action="go-back"]').waitFor();
  await page.keyboard.press(`${primary}+b`);
  await page.locator(".sidebar").waitFor();
  await page.waitForFunction(() => !document.querySelector(".shell--sliding") && document.querySelector(".sidebar").getBoundingClientRect().width > 200);
  // A project's Home is its first section and about it alone; the button for
  // it is there only under "All projects".
  await pickRow("other");
  assert.equal(await page.locator('.nav [data-action="home"]').count(), 0);
  assert.equal(await page.locator(".header .tab").first().getAttribute("data-tab"), "home");
  await goHome();
  await page.locator('.header [data-tab="home"][aria-selected="true"]').waitFor();
  await page.locator(".home h2", { hasText: "No decision waits for you" }).first().waitFor();
  assert.equal(await page.locator('.home [data-open="builder"], .home .checklist').count(), 0, "another project's question is not here");
  await page.locator(".switcher__list.nav__button--dot").waitFor();
  await pickRow("project");
  await page.locator('.header [data-tab="home"][aria-selected="true"]').waitFor();
  await page.locator(".home h2", { hasText: "1 decision waits for you" }).waitFor();
  await page.locator('.home-row [data-open="builder"]').first().waitFor();
  await page.locator('.tab-item--selected[data-tab-open="project:project"]', { hasText: "Home" }).waitFor();
  assert.equal(await page.locator(".switcher__list.nav__button--dot").count(), 0);
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/project-home.png` });
  await page.locator('.header [data-tab="tasks"]').click();
  // The other project's page leaves no tab for what follows.
  await page.evaluate(async () => {
    const { state } = await import("/src/state.js");
    state.tabs = state.tabs.filter((id) => id !== "project:other");
  });
  // Home of all projects spans every one, as on macOS; the Dashboard sorts
  // every session by what its agent is doing.
  await openSwitcher();
  await page.locator('.projects-menu [data-action="all-projects"]').click();
  await page.locator('.nav [data-action="home"]').click();
  await page.locator(".home h1", { hasText: "1 decision waits for you" }).waitFor();
  await page.locator(".home-part", { hasText: "Needs you" }).locator('[data-open="builder"]').first().waitFor();
  // Until a first task exists, Home shows what is left of the first run,
  // in place of the setup problems.
  await page.locator(".home .checklist__count", { hasText: "3 of 4 done" }).waitFor();
  await page.locator('.home .checklist__item:not(.checklist__item--done)[data-check="task"] [data-checklist-do="first-task"]').waitFor();
  assert.equal(await page.locator('.home [data-settings-open="Get started"]').count(), 0);
  if (process.env.CONVOY_TEST_SHOTS) await page.locator(".home .checklist").screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/checklist.png` });
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/home.png` });
  await page.keyboard.press(`${primary}+Alt+d`);
  await page.locator(".home h1", { hasText: "Agent Dashboard" }).waitFor();
  await page.locator(".board__column", { hasText: "Needs you" }).locator('[data-open="builder"]').waitFor();
  await page.locator(".board__column", { hasText: "Not running" }).locator('[data-open="notes"]').waitFor();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/dashboard.png` });
  // Opening another project's session gives the session a tab, not the
  // project's page it passes through.
  await page.locator(".board__column", { hasText: "Not running" }).locator('[data-open="notes"]').click();
  await page.locator('.tab-item--selected[data-tab-open="notes"]').waitFor();
  assert.equal(await page.locator('.tab-item[data-tab-open="project:other"]').count(), 0, "no tab for a page not gone to");
  // Tabs reorder by dragging down the column, within their project's group.
  {
    const order = () => page.locator(".vtabs__list [data-tab-open]").evaluateAll((els) => els.map((el) => el.dataset.tabOpen));
    const drag = async (id, onto) => {
      await page.locator(`.vtabs__list [data-tab-open="${id}"]`).evaluate((el) => el.scrollIntoView({ block: "nearest" }));
      const from = await page.locator(`.vtabs__list [data-tab-open="${id}"]`).boundingBox();
      const to = await page.locator(`.vtabs__list [data-tab-open="${onto}"]`).boundingBox();
      await page.mouse.move(from.x + 40, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 40, from.y, { steps: 2 });
      await page.mouse.move(to.x + 40, to.y + 4, { steps: 8 });
      await page.mouse.up();
    };
    const before = await order();
    assert.deepEqual(before, ["project:project", "review", "builder", "notes"], "each project's tabs together");
    assert.deepEqual(await page.locator(".vtabs__list .tab-group__title").allTextContents(), ["Example", "Other"], "a header per project");
    await drag("builder", "project:project");
    assert.deepEqual(await order(), ["builder", "project:project", "review", "notes"], "a dragged tab lands where it is dropped");
    await drag("notes", "builder");
    assert.deepEqual(await order(), ["builder", "project:project", "review", "notes"], "a tab stays with its project's tabs");
  }
  // A project's header folds its tabs away, all but the one on screen, and
  // ⌘1–9 count only the tabs that show.
  {
    const shownTabs = () => page.locator(".vtabs__list [data-tab-open]").evaluateAll((els) => els.map((el) => el.dataset.tabOpen));
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/tabs-grouped.png` });
    await page.locator('.vtabs__list [data-tab-group-toggle="project"]').click();
    assert.deepEqual(await shownTabs(), ["notes"], "the folded project's tabs are hidden");
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/tabs-folded.png` });
    await page.locator('.vtabs__list [data-tab-group="project"] .tab-group__count', { hasText: "3" }).waitFor();
    // Folded, the header still says an agent there needs you.
    await page.locator('.vtabs__list [data-tab-group="project"] .tab-group__state--needs', { hasText: "1" }).waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("convoy.collapsedTabGroups"))), ["project"], "the fold is remembered");
    await page.locator('.vtabs__list [data-tab-group-toggle="project"]').click();
    assert.deepEqual(await shownTabs(), ["builder", "project:project", "review", "notes"], "unfolded, they come back");
    const folded = (id) => page.locator(`.vtabs__list [data-tab-group-toggle="${id}"]`).getAttribute("aria-expanded").then((value) => value === "false");
    // ⌘⌥[ folds the project on screen, ⌘⌥] every other project.
    await page.keyboard.press(`${primary}+Alt+BracketLeft`);
    assert.ok(await folded("other"), "the project on screen folds");
    await page.keyboard.press(`${primary}+Alt+BracketLeft`);
    assert.ok(!(await folded("other")), "and unfolds");
    await page.keyboard.press(`${primary}+Alt+BracketRight`);
    assert.ok((await folded("project")) && !(await folded("other")), "every other project folds");
    // The sidebar's project menu shows and closes a project's tabs too.
    await openSwitcher();
    await page.locator('.project-row[data-menu-project="project"]').click({ button: "right" });
    await page.locator('.menu--context [data-menu-act="more"]').click();
    await page.locator('.menu--context [data-menu-act="tabs-fold"]', { hasText: "Show tabs" }).click();
    assert.ok(!(await folded("project")), "shown from the sidebar");
    // A project's name in its header opens the project's page.
    await page.locator('.vtabs__list [data-tab-group="other"] [data-project="other"]').click();
    await page.locator('.tab-item--selected[data-tab-open="project:other"]').waitFor();
    await page.locator('[data-tab-close="project:other"]').click();
    await page.locator('.vtabs__list [data-tab-open="notes"]').click();
    await page.locator('.tab-item--selected[data-tab-open="notes"]').waitFor();
    // A project's header drags the whole project ahead of another.
    {
      await page.locator('.vtabs__list [data-tab-group="other"]').evaluate((el) => el.scrollIntoView({ inline: "nearest" }));
      const from = await page.locator('.vtabs__list [data-tab-group="other"]').boundingBox();
      const to = await page.locator('.vtabs__list [data-group-key="project"]').boundingBox();
      await page.mouse.move(from.x + 10, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 10, from.y, { steps: 2 });
      await page.mouse.move(to.x + 10, to.y + 4, { steps: 8 });
      await page.mouse.up();
      assert.deepEqual(await shownTabs(), ["notes", "builder", "project:project", "review"], "the project moved as a whole");
      assert.ok(!(await folded("other")), "dragging a header does not fold it");
    }
    // A pinned tab leads as a tile, ahead of every project.
    await page.locator('.vtabs__list [data-tab-open="review"]').click({ button: "right" });
    await page.locator('.menu--context [data-tab-act="pin"]', { hasText: "Pin tab" }).click();
    await page.locator('.vtabs__pins .tab-pin[data-tab-open="review"]').waitFor();
    assert.deepEqual(await shownTabs(), ["review", "notes", "builder", "project:project"], "pinned first");
    await page.locator('.vtabs__list [data-tab-group-toggle="project"]').click();
    await page.locator('.vtabs__pins .tab-pin[data-tab-open="review"]').waitFor();
    await page.locator('.vtabs__list [data-tab-group-toggle="project"]').click();
    await page.locator('.vtabs__pins [data-tab-open="review"]').click({ button: "right" });
    await page.locator('.menu--context [data-tab-act="pin"]', { hasText: "Unpin tab" }).click();
    await page.locator(".vtabs__pins").waitFor({ state: "detached" });
    // Closing the tabs that aren't running leaves the one on screen and
    // running agents: here only Release notes would go, and it is on screen.
    await page.locator('.vtabs__list [data-tab-open="builder"]').click();
    await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
    await page.locator('.vtabs__list [data-tab-group="other"]').click({ button: "right" });
    await page.locator('.menu--context [data-tab-group-act="clean"]').click();
    await page.locator('.tab-item[data-tab-open="notes"]').waitFor({ state: "detached" });
  }
  await pickRow("project");
  await page.locator(".header").waitFor();

  await page.locator('[data-tab="tasks"]').click();
  await page.locator('.header [data-action="new-task-menu"]').click();
  await page.locator('.menu [data-action="import"]').click();
  await page.locator("#imp-manual").fill("ENG-7 Test imported task");
  await page.locator("#imp-model").fill("sonnet");
  await page.locator('[data-action="import-run"]:not([disabled])').click();
  // The board is the default view.
  // Five columns, whatever the pipeline's statuses: a new task is To do.
  assert.deepEqual(await page.locator(".board--phases .board__name").allTextContents(), ["To do", "In progress", "Needs you", "Ready", "Done"]);
  // A card that only waits its turn says no more than its column does: its
  // agent stands beside the title.
  await page.locator('[data-task-column="todo"] [data-task-card="task"] .card__agent[title="Claude Code"]').waitFor();
  assert.equal(await page.locator('[data-task-card="task"] .card__foot').count(), 0);
  // However long one column grows, it scrolls by itself: at its last card,
  // the others are still there to drop on.
  {
    const layout = await page.evaluate(() => {
      const board = document.querySelector(".board--phases");
      const todo = board.querySelector('[data-task-column="todo"] .board__cards');
      const card = todo.querySelector("[data-task-card]");
      const clones = Array.from({ length: 40 }, () => todo.appendChild(card.cloneNode(true)));
      todo.scrollTop = todo.scrollHeight;
      const page = board.closest("[data-scroll='tasks']");
      const last = clones.at(-1).getBoundingClientRect();
      const ready = board.querySelector('[data-task-column="ready"]').getBoundingClientRect();
      const result = {
        lastVisible: last.bottom <= page.getBoundingClientRect().bottom + 1,
        readyBesideLast: ready.top <= last.top + 1 && ready.bottom >= last.bottom - 1,
        pageStill: page.scrollHeight <= page.clientHeight + 1,
      };
      clones.forEach((clone) => clone.remove());
      return result;
    });
    assert.deepEqual(layout, { lastVisible: true, readyBesideLast: true, pageStill: true });
  }
  await page.locator('[data-task-column="todo"] [data-task-card="task"]').click();
  // A click opens the task's page: where it stands, and its steps in order,
  // without the ones it does not use.
  await page.locator('.task-page[data-task-page="task"] .task-page__phase', { hasText: "Waiting to start" }).waitFor();
  assert.deepEqual(await page.locator(".task-page .step__label").allTextContents(), ["Build"]);
  await page.locator('.task-page .step--current[data-step="build"]').waitFor();
  // The step it uses shows its agent's logo.
  await page.locator('.task-page .step[data-step="build"] .step__mark[title="Claude Code"] .agent-icon').waitFor();
  // Who does the step is chosen on it, for this task alone.
  await page.locator('.task-page [data-stage-menu="task~task~build~agent"]').click();
  await page.locator('.menu [data-stage-set="agent~claude"]').click();
  await page.locator('.task-page [data-stage-menu="task~task~build~model"]').click();
  await page.locator('.menu [data-stage-set="model~opus"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "stage_agent_set" && c.args.taskId === "task" && c.args.role === "build" && c.args.who.model === "opus"));
  await page.evaluate(() => { delete window.mockTasks[0].stages; });
  // Its details are Markdown, and a link in them opens in the browser.
  await page.locator(".task-page__text h2", { hasText: "Goal" }).waitFor();
  assert.equal(await page.locator(".task-page__text ul ul li").count(), 1);
  const at = page.url();
  await page.locator(".task-page__text a").click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "plugin:opener|open_url" && c.args.url === "https://linear.app/acme/issue/ENG-7"));
  assert.equal(page.url(), at);
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/task-page.png` });
  // Its form is Edit…, in its menu: no way to accept or queue it there.
  await page.locator('.task-page [data-task-more="task"]').click();
  await page.locator('[data-menu-act="task-edit"]').click();
  assert.equal(await page.locator(".modal [data-status]").count(), 0);
  assert.equal(await page.locator(".modal #task-model").count(), 0, "who does it is chosen on the step");
  await page.locator('[data-action="save-task"]').click();
  await page.locator(".modal").waitFor({ state: "detached" });
  // Back goes to the board.
  await page.locator('[data-action="task-back"]').click();
  await page.locator('[data-task-card="task"]').waitFor();
  // A card dragged onto Ready says you will check it yourself, and the drop
  // does not open the task.
  await page.locator('[data-task-card="task"]').dragTo(page.locator('[data-task-column="ready"]'));
  await page.locator('[data-task-column="ready"] [data-task-card="task"] .card__foot', { hasText: "Built · check it" }).waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_status" && c.args.id === "task" && c.args.status === "review"));
  assert.equal(await page.locator("#app .modal").count(), 0);
  // Its menu moves it between phases, and deletes after asking. Sent back,
  // with no builder running, it needs you.
  await page.locator('[data-task-card="task"]').click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  assert.equal(await page.locator('[data-menu-act="task-status:ready"]').count(), 0, "no move to where it is");
  await page.locator('[data-menu-act="task-status:changes"]').click();
  await page.locator('[data-task-column="needs_you"] [data-task-card="task"] .card__foot', { hasText: "Sent back · run it again" }).waitFor();
  // Needs you is reached by itself, never by a drop.
  await page.locator('[data-task-card="task"]').dragTo(page.locator('[data-task-column="ready"]'));
  await page.locator('[data-task-column="ready"] [data-task-card="task"]').waitFor();
  await page.locator('[data-task-card="task"]').dragTo(page.locator('[data-task-column="needs_you"]'));
  await page.locator(".toast", { hasText: "A task lands here by itself when it needs you." }).waitFor();
  await page.locator('[data-task-card="task"]').click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="task-status:changes"]').click();
  await page.locator('[data-task-column="needs_you"] [data-task-card="task"]').waitFor();
  // Onto Working: it runs.
  await page.locator('[data-task-card="task"]').dragTo(page.locator('[data-task-column="working"]'));
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_prepare" && c.args.id === "task"));
  // Every project's tasks, each marked with its project.
  const viewTasks = async (choice) => {
    if (!(await page.locator(`.menu ${choice}`).count())) await page.locator('[data-action="task-filters"]').click();
    await page.locator(`.menu ${choice}`).click();
    await page.keyboard.press("Escape");
    await page.locator('.menu [data-task-scope="all"]').waitFor({ state: "detached" });
  };
  await viewTasks('[data-task-scope="all"]');
  await page.locator('[data-task-card="task"] .card__project', { hasText: "Example" }).waitFor();
  await viewTasks('[data-task-scope="project"]');
  // Their order within a phase, kept on this machine.
  await page.evaluate(() => window.mockTasks.push({ ...window.mockTasks[0], id: "urgent", title: "Urgent one", source: { tracker: "linear", key: "ENG-8", priority: "Urgent" } }));
  await viewTasks('[data-task-scope="all"]');
  await page.locator('[data-task-card="urgent"]').waitFor();
  const cardOrder = () => page.locator("[data-task-card]").evaluateAll((cards) => cards.map((card) => card.dataset.taskCard));
  assert.deepEqual(await cardOrder(), ["task", "urgent"]);
  await viewTasks('[data-task-sort="priority"]');
  assert.deepEqual(await cardOrder(), ["urgent", "task"]);
  assert.equal(await page.evaluate(() => localStorage.getItem("convoy.taskSort")), "priority");
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/tasks-sort.png` });
  await viewTasks('[data-task-sort="queue"]');
  await page.evaluate(() => window.mockTasks.pop());
  await viewTasks('[data-task-scope="all"]');
  await viewTasks('[data-task-scope="project"]');
  // The list has one line per task, with its issue key and where it stands;
  // it is remembered.
  await viewTasks('[data-task-view="list"]');
  await page.locator('.line-row[data-task="task"]', { hasText: "ENG-7" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("convoy.taskView")), "list");
  await viewTasks('[data-task-view="board"]');
  await page.locator('[data-task-card="task"]').dragTo(page.locator('[data-task-column="todo"]'));
  await viewTasks('[data-task-view="list"]');
  await page.locator('.line-row[data-task="task"][data-phase="todo"]').waitFor();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/tasks-list.png` });
  // Under the sessions, what the agents saved here and in worktrees that no
  // session holds yet; Resume records it as a session in its own folder and
  // starts it. There is no separate History tab.
  assert.equal(await page.locator('[data-tab="history"]').count(), 0);
  await page.locator('[data-tab="sessions"]').click();
  await page.getByRole("heading", { name: /Not in Convoy yet/ }).waitFor();
  const saved = page.locator(".saved .line-item", { hasText: "Fix flaky login" });
  await saved.getByText("fix-login").waitFor();
  await saved.locator("[data-history-resume]").click();
  await page.locator('.tab-item--selected[data-tab-open="imported"]').waitFor();
  const imported = await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "transcripts_import").args);
  assert.equal(imported.directory, "/fixture/worktrees/fix-login");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_start" && c.args.id === "imported"));
  await pickRow("project");
  // Import all history: a spinner while it scans, then the conversations
  // under their projects by name, unassigned last. Matched ones start
  // checked; picking a project for an unassigned one checks it too.
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('[data-action="import-all-history"]').first().click();
  await page.locator(".sweep__scanning .spinner").waitFor();
  await page.locator(".sweep__group", { hasText: "Unassigned" }).waitFor();
  assert.deepEqual(await page.locator(".sweep__group > span:first-child").allTextContents(), ["Example", "Other", "Unassigned"]);
  await page.locator(".sweep__row", { hasText: "~/fixture/Example/api · started in this project" }).waitFor();
  await page.locator(".sweep__row", { hasText: "4 file references" }).waitFor();
  await page.locator('[data-action="history-sweep-run"]', { hasText: "Import 2" }).waitFor();
  assert.equal(await page.locator('[data-sweep-check="0199aaaa-0000-4000-8000-000000000013"]').isDisabled(), true);
  assert.deepEqual(await page.locator('[data-sweep-pick="0199aaaa-0000-4000-8000-000000000013"] optgroup').first().locator("option").allTextContents(), ["Alpha"]);
  await page.locator('[data-sweep-pick="0199aaaa-0000-4000-8000-000000000013"]').selectOption("alpha");
  await page.locator('[data-sweep-check="0199aaaa-0000-4000-8000-000000000012"]').uncheck();
  await page.locator('[data-sweep-group="other"]', { hasText: "Select all" }).click();
  // The search narrows the list and keeps focus while typing. Checked rows
  // it hides are named, since they import too. Deselect all clears every
  // row, hidden ones included, so searching, deselecting and ticking one
  // imports that one; Select all picks only what the search shows.
  await page.locator("#sweep-filter").pressSequentially("release");
  assert.deepEqual(await page.locator(".sweep__row .import__title > div:first-child").allTextContents(), ["Tidy release notes"]);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sweep-filter");
  await page.locator(".sweep__hidden", { hasText: "2 selected outside this search" }).waitFor();
  await page.locator('[data-sweep-all="none"]').click();
  await page.locator('[data-action="history-sweep-run"]', { hasText: "Import 0" }).waitFor();
  await page.locator('[data-sweep-check="0199aaaa-0000-4000-8000-000000000012"]').check();
  await page.locator('[data-action="history-sweep-run"]', { hasText: "Import 1" }).waitFor();
  assert.equal(await page.locator(".sweep__hidden").count(), 0);
  await page.locator("#sweep-filter").fill("nothing like this");
  await page.locator(".sweep__empty").waitFor();
  await page.locator("#sweep-filter").fill("");
  await page.locator('[data-sweep-all="all"]').click();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/import-history.png` });
  await page.locator('[data-action="history-sweep-run"]', { hasText: "Import 3" }).click();
  await page.locator(".toast", { hasText: "Imported 3 conversations" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "history_sweep_import").args.choices), [
    { provider_id: "0199aaaa-0000-4000-8000-000000000011", project_id: "project" },
    { provider_id: "0199aaaa-0000-4000-8000-000000000012", project_id: "other" },
    { provider_id: "0199aaaa-0000-4000-8000-000000000013", project_id: "alpha" },
  ]);
  assert.equal(await page.locator("#app .scrim").count(), 0);
  // Deleting: Select shows a checkbox on every row, sessions and saved
  // conversations alike; a running session cannot be picked. Delete asks
  // first, then sends what was picked.
  await page.locator('[data-action="pick-start"]').click();
  await page.locator('[data-action="pick-all"]').click();
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/sessions-pick.png` });
  const picked = await page.locator("[data-pick]:checked").count();
  assert.ok(picked >= 2, `picked ${picked}`);
  for (const box of await page.locator("[data-pick]:disabled").all()) assert.equal(await box.isChecked(), false);
  await page.locator('[data-action="pick-none"]').click();
  assert.equal(await page.locator("[data-pick]:checked").count(), 0);
  await page.locator('[data-pick-row="c:claude:0199aaaa-0000-4000-8000-000000000001"] .line-row__title').click();
  await page.locator(".pick__count", { hasText: "1 selected" }).waitFor();
  await page.locator('[data-action="pick-delete"]').click();
  await page.locator(".modal", { hasText: "Fix flaky login" }).waitFor();
  await page.locator('.modal [data-action="confirm-generic"]').click();
  await page.locator(".toast", { hasText: "Deleted 1 conversation" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkCalls.findLast((c) => c.cmd === "sessions_delete").args.items), [
    { agent: "claude", provider_id: "0199aaaa-0000-4000-8000-000000000001" },
  ]);
  await page.locator('[data-action="pick-done"]').click();
  await page.locator('[data-history-delete="c:claude:0199aaaa-0000-4000-8000-000000000001"]').click();
  await page.locator('.modal [data-action="confirm-generic"]').click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "sessions_delete").length === 2);
  // Remove from Convoy takes only sessions and leaves their conversations.
  await page.locator('[data-action="pick-start"]').click();
  assert.equal(await page.locator('[data-action="pick-remove"]').isDisabled(), true);
  await page.locator('[data-pick-row="s:review"] .line-row__title').click();
  await page.locator('[data-action="pick-remove"]').click();
  await page.locator(".modal", { hasText: "Only Convoy forgets them" }).waitFor();
  await page.locator('.modal [data-action="confirm-generic"]').click();
  await page.locator(".toast", { hasText: "Removed 1 session from Convoy" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkCalls.findLast((c) => c.cmd === "sessions_remove").args.ids), ["review"]);
  await page.locator('[data-action="pick-done"]').click();
  await page.locator('[data-tab="tasks"]').click();
  // Files & Changes: ahead and behind its upstream, a conflict marked
  // resolved, everything unstaged, and Commit & Push in one go.
  await command("Files & Changes");
  await page.locator(".files__sync", { hasText: "↑2 ↓1" }).waitFor();
  await page.locator('[data-change="src/app.js"]').click();
  await page.locator('[data-action="resolve"]').click();
  await page.locator('[data-action="unstage-all"]').click();
  await page.locator('[data-action="file-open"]').click();
  await page.locator("#commit-message").fill("Resolve the merge");
  // Text fields read in either theme: the commit message is written in the
  // page's text colour, not the system's dark field text.
  for (const theme of ["dark", "light"]) {
    await paint(theme);
    const [field, text] = await page.evaluate(() => [
      getComputedStyle(document.querySelector("#commit-message")).color,
      getComputedStyle(document.body).color,
    ]);
    assert.equal(field, text, `commit message text in ${theme}`);
    if (process.env.CONVOY_TEST_SHOTS) await page.locator(".commit-bar").screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/commit-${theme}.png` });
  }
  await paint("light");
  await page.locator('[data-action="commit-push"]').click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "files_mutate").map((c) => c.args.mutation.action).join().startsWith("stage,unstageAll,commit,push"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "files_open").args), { id: "project", path: "src/app.js", reveal: false });
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/files.png` });
  // A long diff is drawn in part until asked; long lines can wrap.
  await page.locator('[data-change="README.md"]').click();
  await page.locator('[data-action="files-load-all"]', { hasText: "Load all 3,500 lines" }).click();
  await page.locator(".preview__text .diff-line", { hasText: "+line 3499" }).waitFor();
  await page.locator('[data-action="files-wrap"]').click();
  await page.locator(".preview__text--wrap").waitFor();
  // Comments on lines go to the agent in one message, with their places.
  await page.locator('[data-change="src/auth.rs"]').click();
  await page.locator('.diff-line--pickable', { hasText: "let token" }).click();
  await page.locator('.diff-line--pickable', { hasText: "retry(token)" }).click({ modifiers: ["Shift"] });
  await page.locator(".line-comment__where", { hasText: "src/auth.rs:41-42" }).waitFor();
  await page.locator("#line-comment-text").fill("Retry only on a timeout");
  await page.locator('[data-action="line-add"]').click();
  await page.locator(".line-comments", { hasText: "1 comments for the agent" }).waitFor();
  await page.locator(".diff-line--commented").first().waitFor();
  await page.locator('[data-action="line-send"]:not([disabled])').click();
  await page.locator(".toast", { hasText: "Sent 1 comments" }).waitFor();
  await page.locator(".line-comments").waitFor({ state: "detached" });
  // The log copies a commit's SHA or subject.
  await page.locator('[data-files-view="log"]').click();
  await page.locator('[data-commit="abc1234def5678"]').click();
  await page.locator('[data-action="copy-sha"]').click();
  if (await readClipboard() !== null) assert.equal(await readClipboard(), "abc1234def5678");
  await page.locator('[data-action="copy-subject"]').click();
  if (await readClipboard() !== null) assert.equal(await readClipboard(), "Fix the login race");
  // A new branch can start from any base.
  await page.locator('[data-files-view="branches"]').click();
  await page.locator('[data-action="new-branch"]').click();
  await page.locator("#draft-branch").fill("hotfix");
  await page.locator("#draft-base").fill("origin/main");
  await page.locator('[data-action="confirm-branch"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "files_mutate" && c.args.mutation.action === "branchFrom" && c.args.mutation.base === "origin/main" && c.args.mutation.branch === "hotfix"));
  // Escape leaves Files & Changes, as its Back button does.
  await page.keyboard.press("Escape");
  await page.locator('[data-action="files-close"]').waitFor({ state: "detached" });
  // Specs live in Docs. An older specification, kept in the workspace, is
  // listed there with its own work — a task made for it, a session linked as
  // its builder, and the review brief.
  assert.equal(await page.locator('[data-tab="specs"]').count(), 0, "no Specs tab");
  await page.locator('[data-tab="docs"]').click();
  await page.locator('[data-spec="spec1"]').click();
  await page.locator('.modal [data-action="spec-to-file"]').waitFor();
  await page.locator('[data-action="spec-new-task"]').click();
  assert.equal(await page.locator("#task-title").inputValue(), "Checkout retries");
  await page.locator('[data-action="save-task"]').click();
  await page.locator('[data-spec="spec1"]').click();
  const work = page.locator(".spec-work", { hasText: "Checkout retries" });
  await work.locator("select").selectOption("builder");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_link_session" && c.args.sessionId === "builder"));
  await work.locator("[data-spec-brief]").click();
  await page.locator(".toast", { hasText: "Review brief copied" }).waitFor();
  if (await readClipboard() !== null) assert.match(await readClipboard(), /Review the login changes/);
  await page.keyboard.press("Escape");
  // A task with a session opens its page, and the session is a button there.
  await page.locator('[data-tab="tasks"]').click();
  await page.locator(".line-row", { hasText: "Checkout retries" }).click();
  await page.locator('.task-page__title-row [data-open="builder"]').click();
  await page.locator('.tab-item--selected[data-tab-open="builder"]').waitFor();
  assert.equal(await page.locator("#app .modal").count(), 0);
  // Escape is always the page's, so the macOS window never takes it as
  // "leave full screen".
  assert.equal(
    await page.evaluate(() => !document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))),
    true,
  );
  await pickRow("project");
  await page.locator('[data-tab="tasks"]').click();
  // "Blocked by": the task waits for another, and says so.
  await page.locator('.line-row[data-task="task"]').click();
  await page.locator('.task-page [data-task-more="task"]').click();
  await page.locator('[data-menu-act="task-edit"]').click();
  await page.locator('.modal [data-depends-on]').first().check();
  // Related tasks: picked from a list, shown as chips, linked on save.
  await page.locator("#task-title").fill("ENG-7: Test imported task, edited");
  const relatedId = await page.locator('.modal [data-related-add] option[value]:not([value=""])').first().getAttribute("value");
  // A select with no id, low in a scrolled form: picking keeps the form
  // where it was rather than jumping back to the first field.
  const formBody = page.locator(".modal .modal__body");
  await page.locator(".modal [data-related-add]").scrollIntoViewIfNeeded();
  await page.locator(".modal [data-related-add]").focus();
  const formScrolled = await formBody.evaluate((node) => node.scrollTop);
  await page.locator(".modal [data-related-add]").selectOption(relatedId);
  await page.locator(`.modal .related-chip [data-related-remove="${relatedId}"]`).waitFor();
  assert.ok(Math.abs((await formBody.evaluate((node) => node.scrollTop)) - formScrolled) < 40, "the form stays where it was scrolled");
  // The only other task is now picked, so the select itself is gone; focus
  // must not fall back to the first field and pull the form up.
  assert.equal(await page.evaluate(() => document.activeElement?.id), "", "focus does not jump to the first field");
  assert.equal(await page.locator("#task-title").inputValue(), "ENG-7: Test imported task, edited", "picking keeps what was typed");
  if (process.env.CONVOY_TEST_SHOTS) await page.locator(".modal").screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/related-form.png` });
  await page.locator('[data-action="save-task"]').click();
  await page.waitForFunction(
    (other) => window.checkCalls.some((c) => c.cmd === "task_related" && c.args.id === "task" && c.args.related.includes(other)),
    relatedId,
  );
  await page.locator(".task-page__phase", { hasText: "Waits for Checkout retries" }).waitFor();
  await page.locator('[data-action="task-back"]').click();
  await page.locator('.line-row[data-task="task"]', { hasText: "Waits for Checkout retries" }).waitFor();
  // A new task asks what to do and when it is done. The project already says
  // who does it, so it asks for no project and no agent.
  await page.locator('.header [data-action="new-task"]').click();
  await page.locator(".modal #task-title").waitFor();
  assert.deepEqual(await page.locator(".modal .field__label").allTextContents(), ["Title", "What needs doing", "Done when (one condition per line)"]);
  if (process.env.CONVOY_TEST_SHOTS) await page.waitForTimeout(400), await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/task-form-new.png` });
  // New tasks publish nothing unless the project says otherwise.
  await page.locator('.modal [data-toggle="more"]').click();
  await page.locator('.modal .choice [data-value="none"][aria-pressed="true"]').waitFor();
  // A "?" explains a term on hover, in a tip outside the page.
  await page.locator(".modal .hint").first().hover();
  await page.locator(".hint-tip:not([hidden])", { hasText: "What happens to finished work" }).waitFor();
  await page.mouse.move(0, 0);
  await page.locator(".hint-tip[hidden]").waitFor({ state: "attached" });
  // Specs are a list to pick from, however many there are.
  assert.deepEqual(await page.locator("#task-spec option").allTextContents(), ["None", "Checkout retries"]);
  assert.equal(await page.locator('.modal [data-set="agent"], .modal #task-model, .modal #task-account').count(), 0, "no agent to choose");
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/task-form.png` });
  await page.keyboard.press("Escape");
  await page.locator('.line-row[data-task="task"]').click({ button: "right" });
  await page.locator('[data-menu-act="task-delete"]').click();
  // A destructive button keeps its colour under the pointer.
  await page.locator('.modal [data-action="confirm-generic"]').hover();
  assert.equal(
    await page.locator('.modal [data-action="confirm-generic"]').evaluate((node) => getComputedStyle(node).backgroundColor),
    "rgb(200, 32, 58)",
  );
  await page.locator('.modal [data-action="confirm-generic"]').click();
  await page.locator('.line-row[data-task="task"]').waitFor({ state: "detached" });

  // A project is one row with its icon in the switcher. Right-click on the
  // switcher offers the project's actions, and a session's in the list.
  const shots = process.env.CONVOY_TEST_SHOTS;
  await openSwitcher();
  await page.locator('.project-row .project-icon svg').first().waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[data-tab="sessions"]').click();
  assert(await page.locator('.line-item .agent-icon').count() >= 1, "sessions show the agent's mark");
  await page.locator('.switcher[data-menu-project="project"]').click({ button: "right" });
  await page.locator('[data-menu-act="project-settings"]').waitFor();
  if (shots) await page.waitForTimeout(250), await page.screenshot({ path: `${shots}/project-menu.png` });
  await page.keyboard.press("Escape");
  // Opened near the bottom of the window, a menu rises until all of it shows.
  await page.evaluate(() => {
    const row = document.querySelector('[data-menu-project="project"]');
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: window.innerHeight - 10 }));
  });
  await page.locator('.menu--context [data-menu-act="remove"]').waitFor();
  const menuFits = await page.evaluate(() => {
    const box = document.querySelector(".menu--context").getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight;
  });
  assert(menuFits, "the project menu runs off the bottom of the window");
  await page.keyboard.press("Escape");
  await page.locator('.line-item[data-menu-session="builder"]').click({ button: "right" });
  await page.locator('[data-menu-act="sleep"]').waitFor();
  await page.keyboard.press("Escape");
  // Rename: a double-click on a name opens a sheet with the name selected,
  // Enter saves, and Escape leaves it unchanged.
  await page.locator('.sidebar__list [data-open="builder"] .side-session__title').dblclick();
  assert.equal(await page.evaluate(() => { const box = document.querySelector("#rename-title"); return document.activeElement === box && box.selectionEnd - box.selectionStart === box.value.length; }), true, "the name is selected");
  await page.keyboard.type("Payments builder");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_edit" && c.args.id === "builder" && c.args.input.title === "Payments builder"));
  await page.locator("#rename-title").waitFor({ state: "detached" });
  await page.locator('.sidebar__list [data-open="notes"] .side-session__title').dblclick();
  await page.locator("#rename-title").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#rename-title").waitFor({ state: "detached" });
  await page.locator(".crumb--session").click();
  await page.locator('.menu [data-menu-act="edit"]').click();
  await page.locator(".modal #draft-title").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached" });

  // A new session starts on a page of its own: the project, the agent, its
  // model and effort, a branch and a worktree, and the first message.
  await pickRow("project");
  await page.locator('.sidebar [data-action="new-session"]').click();
  const start = page.locator(".start");
  const pickIn = async (menu, choice) => {
    await start.locator(`[data-compose="${menu}~new"]`).click();
    await page.locator(`.menu--compose [data-compose-set="${choice}"]`).click();
  };
  await start.locator('[data-compose="project~new"]', { hasText: "Example" }).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === "start-prompt");
  // A task taken on is put back with one click, without its long list.
  await start.locator('[data-compose="task~new"]').click();
  await page.locator('.menu--compose [data-compose-set^="task~"]').nth(1).click();
  await start.locator('.launch__row [data-compose-set="task~"]').click();
  await start.locator('[data-compose="task~new"]', { hasText: "Task: none" }).waitFor();
  assert.equal(await start.locator('.launch__row [data-compose-set="task~"]').count(), 0);
  await pickIn("agent", "agent~codex");
  assert(await start.locator('[data-compose="agent~new"] .agent-icon').count(), "the agent carries its mark");
  await pickIn("agent", "account~work");
  // The effort beside the model, from the levels Codex lists for it.
  await pickIn("effort", "effort~ultra");
  await start.locator('[data-compose-set="worktree~"]').click();
  await start.locator('[data-compose-set="worktree~"][aria-checked="true"]').waitFor();
  await pickIn("branch", "base~origin/main");
  // Name, notes and earlier conversations are asked for in a small window.
  // A click inside it re-renders it, and must not replay its entrance.
  await pickIn("attach", "more~");
  await page.locator(".modal #draft-title").fill("Fix flaky checkout");
  assert.equal(await page.locator("#draft-branch").inputValue(), "convoy/fix-flaky-checkout", "the branch follows the name");
  // Earlier conversations as background: a session of this project and a
  // saved one, picked from one menu; a chip takes one back out.
  await page.locator('#draft-knowledge option[value="c:claude:0199aaaa-0000-4000-8000-000000000001"]').waitFor({ state: "attached" });
  await page.locator("#draft-knowledge").selectOption("s:builder");
  await page.locator('[data-knowledge-remove="s:builder"]').waitFor();
  await page.locator(".scrim--settled .modal").waitFor();
  assert.equal(await page.evaluate(() => document.querySelector(".modal").getAnimations().length), 0, "no animation after a choice");
  await page.locator("#draft-knowledge").selectOption("c:claude:0199aaaa-0000-4000-8000-000000000001");
  await page.locator(".knowledge__chip", { hasText: "Fix flaky login" }).waitFor();
  assert.equal(await page.locator('#draft-knowledge option[value="s:builder"]').count(), 0, "a picked one leaves the menu");
  assert.equal(await page.locator("#draft-title").inputValue(), "Fix flaky checkout", "picking keeps what was typed");
  if (shots) {
    await page.locator("#draft-knowledge").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/new-session.png` });
  }
  await page.locator('[data-knowledge-remove="s:builder"]').click();
  await page.locator('#draft-knowledge option[value="s:builder"]').waitFor({ state: "attached" });
  await page.locator('[data-action="start-more-done"]').click();
  await page.locator(".modal").waitFor({ state: "detached" });
  await start.locator('[data-compose-set="view~terminal"][aria-pressed="true"]').waitFor();
  // A screenshot dropped here is shown, not typed as the path of a temporary
  // file; the terminal gets the path of a copy that stays.
  await start.locator("#start-prompt").fill("Why is this red?");
  const into = await start.locator(".composer").boundingBox();
  await page.evaluate(([x, y]) => window.convoyDrop(["/tmp/Screenshot 1.png"], x, y), [into.x + 40, into.y + 20]);
  await start.locator("[data-chat-unattach]").waitFor();
  assert.equal(await start.locator("#start-prompt").inputValue(), "Why is this red?");
  if (shots) await page.screenshot({ path: `${shots}/start-image.png` });
  await page.locator('[data-action="start-send"]').click();
  await page.locator('.tab-item--selected[data-tab-open="fresh"]').waitFor();
  const made = await page.evaluate(() => window.checkCalls.filter((c) => ["session_create", "worktree_create"].includes(c.cmd) || (c.cmd === "session_start" && c.args.id === "fresh")).map((c) => ({ cmd: c.cmd, ...c.args })));
  assert.deepEqual(made.map((c) => c.cmd), ["session_create", "worktree_create", "session_start"]);
  assert.equal(made[0].profileId, "work");
  assert.equal(made[0].agent, "codex");
  assert.equal(made[0].view, "terminal", "a new session opens in the terminal");
  assert.equal(made[0].prompt, "Why is this red? '/data/attachments/new/Screenshot 1.png'");
  assert.equal(made[0].effort, "ultra", "the effort chosen on the page");
  assert.deepEqual(made[0].knowledge, [{ agent: "claude", provider_id: "0199aaaa-0000-4000-8000-000000000001", title: "Fix flaky login" }]);
  assert.deepEqual([made[1].branch, made[1].base], ["convoy/fix-flaky-checkout", "origin/main"]);

  // Project settings: a window, saving each choice.
  await page.locator('[data-menu-project="project"]').click({ button: "right" });
  await page.locator('[data-menu-act="project-settings"]').click();
  await page.locator('.window[aria-label="Settings of Example"]').waitFor();
  // Four parts, the stages first.
  assert.deepEqual(await page.locator("[data-project-tab]").allTextContents(), ["Stages and agents", "General", "Integration", "Advanced"]);
  await page.locator('[data-project-tab="general"]').click();
  await page.locator('[data-proj-icon="🚀"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.icon === "🚀"));
  await page.locator('[data-proj-color="#4CAF83"]').click();
  await page.locator('.swatch[data-proj-color="#4CAF83"][aria-pressed="true"]').waitFor();
  await page.locator('[data-icon-tab="symbol"]').click();
  await page.locator('[data-proj-icon="sf:cpu"]').click();
  await page.locator('[data-proj-icon="sf:cpu"][aria-pressed="true"]').waitFor();
  await page.locator('[data-proj-select="default_agent"]').selectOption("codex");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.default_agent === "codex"));
  await page.locator('[data-project-tab="tracker"]').click();
  // Each project imports from its own workspace and project: the pickers
  // fill from the connection, each one narrowing the next.
  await page.locator("#link-connection").selectOption("peshbar");
  await page.locator('#link-workspace option[value="4"]').waitFor({ state: "attached" });
  assert.deepEqual(await page.locator(".pref-row__title").filter({ hasText: /^(Workspace|Project)$/ }).allTextContents(), ["Workspace"]);
  await page.locator("#link-workspace").selectOption("4");
  await page.locator('#link-project option[value="3"]').waitFor({ state: "attached" });
  await page.locator("#link-project").selectOption("3");
  await page.waitForFunction(() => window.links?.project?.project?.name === "Amir cargo");
  assert.deepEqual(await page.evaluate(() => window.links.project), {
    connection_id: "peshbar",
    workspace: { id: "4", name: "Peshbar" },
    project: { id: "3", name: "Amir cargo", key: "AMR" },
  });
  // Status sync: switched on, the mapping starts from the suggestion and
  // every change is saved with the link.
  await page.locator('[data-sync-toggle="enabled"]').click();
  await page.locator('[data-sync-status="testing"]').waitFor();
  await page.waitForFunction(() => window.links?.project?.sync?.map?.testing?.name === "QA");
  assert.equal(await page.locator('[data-sync-status="building"]').inputValue(), "In progress");
  assert.equal(await page.locator('[data-sync-status="failed"]').inputValue(), "");
  await page.locator('[data-sync-status="failed"]').selectOption("To do");
  await page.waitForFunction(() => window.links.project.sync.map.failed?.name === "To do");
  await page.locator('[data-sync-toggle="link_pr"]').click();
  await page.waitForFunction(() => window.links.project.sync.link_pr === false);
  await page.getByText("Statuses are matched by name").waitFor();
  if (shots) {
    await page.locator(".sync-map").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/project-link.png` });
  }
  // A convoy.json for the team, written from these settings, then shown.
  await page.locator('[data-project-tab="advanced"]').click();
  await page.locator('[data-action="project-file-write"]').click();
  await page.locator(".toast", { hasText: "convoy.json" }).waitFor();
  await page.locator(".project-file__value", { hasText: "composer install · php artisan key:generate" }).waitFor();
  await page.locator(".project-file__value", { hasText: "Reviewer" }).waitFor();
  await page.locator(".project-file__value", { hasText: "Plan · Review" }).waitFor();
  await page.locator(".project-file__value", { hasText: "$10 a task" }).waitFor();
  await page.locator('[data-action="close-project-settings"]').click();
  await pickRow("project");
  await page.locator(".header").waitFor();
  // Import tasks opens on the linked connection and searches only there.
  await page.locator('[data-tab="tasks"]').click();
  await page.locator('.header [data-action="new-task-menu"]').click();
  await page.locator('.menu [data-action="import"]').click();
  await page.locator(".field__note", { hasText: "Searching in Peshbar › Amir cargo." }).waitFor();
  assert.equal(await page.locator("#imp-connection").inputValue(), "peshbar");
  await page.locator(".import__row", { hasText: "Weigh parcels at intake" }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/import-linked.png` });
  assert.equal(await page.evaluate(() => window.checkCalls.findLast((c) => c.cmd === "issues_search").args.projectId), "project");
  // A long result list keeps its place when a task far down is unticked.
  await page.evaluate(() => { window.mockIssues = Array.from({ length: 40 }, (_, at) => ({ key: `AMR-${at + 1}`, title: `Issue ${at + 1}`, details: "", status: "To do" })); });
  await page.locator('[data-action="import-search"]').click();
  await page.locator('[data-issue="AMR-40"]').waitFor();
  await page.locator(".import__list").evaluate((node) => { node.scrollTop = node.scrollHeight; });
  const importScrolled = await page.locator(".import__list").evaluate((node) => node.scrollTop);
  assert(importScrolled > 0, "the import list overflows");
  await page.locator('[data-issue="AMR-40"]').click();
  await page.locator('[data-issue="AMR-40"]:not(:checked)').waitFor();
  assert.equal(await page.locator(".import__list").evaluate((node) => node.scrollTop), importScrolled, "the import list kept its place");
  await page.evaluate(() => { delete window.mockIssues; });
  // Notion searches page titles or a pasted link; it has no "assigned to me".
  await page.locator("#imp-connection").selectOption("notion");
  await page.locator('#imp-query[placeholder="Page title, or a page link"]').waitFor();
  assert.equal(await page.locator("#imp-mine").count(), 0);
  await page.locator(".field__note", { hasText: "Searching all of Notion." }).waitFor();
  await page.keyboard.press("Escape");
  // Integrations from the Tasks tab: the same catalog, and only Done below it.
  await page.locator('.header [data-action="new-task-menu"]').click();
  await page.locator('.menu [data-action="integrations"]').click();
  await page.locator(".modal--catalog .catalog__service").nth(3).waitFor();
  assert.equal(await page.locator(".modal--catalog .modal__foot .button").count(), 1);
  if (shots) {
    await page.waitForTimeout(300); // past the opening animation
    await page.screenshot({ path: `${shots}/integrations.png` });
  }
  await page.keyboard.press("Escape");
  await page.locator(".modal--catalog").waitFor({ state: "detached" });
  // Unlinked again, the import is back to the whole connection.
  await page.evaluate(() => { window.links = {}; });
  // A task whose push failed says so on its card, and Retry sends it again;
  // once it goes through, the chip turns to a tick.
  await page.evaluate(() => {
    window.mockTasks.push({
      id: "synced", project_id: "project", title: "ENG-8: Sync me", details: "", findings: "", agent: "claude", status: "pr", mode: "pr",
      auto_review: false, depends_on: [], blocked_by: [], source: { tracker: "linear", key: "ENG-8" },
      sync: { failed: { status: "pr" }, last: { ok: false, message: "Linear rejected the credentials (HTTP 401).", at: new Date().toISOString() } },
    });
  });
  await page.locator('[data-tab="tasks"]').click();
  const syncChip = page.locator('[data-task="synced"] .sync-chip--failed');
  await syncChip.waitFor();
  assert.match(await syncChip.getAttribute("aria-label"), /Linear ENG-8 · not updated: Linear rejected the credentials/);
  await page.locator('[data-task="synced"]').first().click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="task-sync-retry"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_sync_retry" && c.args.id === "synced"));
  await page.locator('[data-task="synced"] .sync-chip--pending').waitFor();
  await page.evaluate(() => {
    window.mockTasks.find((item) => item.id === "synced").sync = { last: { ok: true, message: "Set to In review", at: new Date().toISOString(), status: "In review" } };
    window.emitTauri("task:sync", "synced");
  });
  await page.locator('[data-task="synced"] .sync-chip--ok').waitFor();

  // ------------------------------------------------------------------ QA --
  // The project's QA: commands found in its files, an agent, automatic runs.
  // Reached from the projects menu.
  await openSwitcher();
  await page.locator('.projects-menu [data-action="project-settings"]').click();
  await page.locator('[data-project-tab="pipeline"]').click();
  // The steps in the order a task takes them.
  assert.deepEqual(await page.locator(".stage-row__text strong").allTextContents(), ["Plan", "Build", "Review", "Test", "Publish", "Document"]);
  await page.locator('[data-preset="simple"][aria-pressed="true"]').waitFor();
  await page.locator('[data-action="qa-detect"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.test_commands === "npm test\nnpm run lint"));
  // A stage is switched on, and then says who does it: agent, model, effort.
  await page.locator('[data-stage-switch="test"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.qa_auto === true));
  const stage = async (role, what, choice) => {
    await page.locator(`[data-stage-menu="project~project~${role}~${what}"]`).click();
    await page.locator(`.menu [data-stage-set="${choice}"]`).click();
  };
  await stage("qa", "agent", "agent~codex");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "stage_agent_set" && c.args.projectId === "project" && c.args.role === "qa" && c.args.who.agent === "codex"));
  await stage("build", "agent", "agent~claude");
  await stage("build", "model", "model~sonnet");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "stage_agent_set" && c.args.role === "build" && c.args.who.model === "sonnet"));
  await page.locator('[data-stage-menu="project~project~build~model"]', { hasText: "Sonnet" }).waitFor();
  // The rest about the stages is folded away.
  await page.locator('[data-action="stages-more"]').click();
  await page.locator('[data-proj-select="qa_timeout"]').focus();
  await page.locator('[data-proj-select="qa_timeout"]').selectOption("30");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.qa_timeout === 30));
  // A select without an id keeps the keyboard through the re-render.
  await page.waitForFunction(() => document.activeElement?.matches('[data-proj-select="qa_timeout"]'));
  // What is typed but not saved yet survives the re-renders that come every
  // few seconds; it is saved when the field is left.
  const environment = page.locator('[data-proj-text="qa_environment"]');
  await environment.click();
  await environment.pressSequentially("local-db");
  const rerender = async () => {
    const calls = await page.evaluate(() => window.checkCalls.length);
    await page.evaluate(() => window.emitTauri("session:changed", "builder"));
    await page.waitForFunction((count) => window.checkCalls.length > count, calls);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  await rerender();
  assert.equal(await environment.inputValue(), "local-db", "typed text kept across a re-render");
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.projText), "qa_environment", "still typing in it");
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "project_edit" && "qa_environment" in c.args.input))), "not saved before it is left");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.qa_environment === "local-db"));
  // A task's spending limit, and what is said when one is reached.
  await page.locator('[data-proj-text="budget_task"]').click();
  await page.locator('[data-proj-text="budget_task"]').pressSequentially("12.5");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_edit" && c.args.input.budget_task === 12.5));
  await page.evaluate(() => window.emitTauri("budget:alarm", { over: false, reason: "This task has spent $10.20 of its $12.50 budget.", taskId: "t1", projectId: "p" }));
  await page.locator(".toast", { hasText: "$10.20 of its $12.50" }).waitFor();
  if (shots) {
    await page.locator('[data-action="qa-detect"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/qa-settings.png` });
  }
  // Testing on by itself is no preset. A preset writes its settings in one
  // change; Autopilot asks first.
  assert.equal(await page.locator('[data-preset][aria-pressed="true"]').count(), 0);
  const editsBefore = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "project_edit").length);
  await page.locator('[data-preset="reviewed"]').click();
  await page.locator('[data-preset="reviewed"][aria-pressed="true"]').waitFor();
  const reviewed = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "project_edit"));
  assert.equal(reviewed.length, editsBefore + 1, "one change");
  assert.deepEqual(reviewed.at(-1).args.input, { plan_first_default: false, review_auto: true, qa_auto: true, task_mode: "pr", convoy_publishes: true, task_worktrees: true, auto_run_tasks: false });
  await page.locator('[data-preset="autopilot"]').click();
  await page.locator(".modal", { hasText: "Run this project's tasks on autopilot?" }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/presets.png` });
  await page.locator(".modal .button--primary").click();
  await page.locator('[data-preset="autopilot"][aria-pressed="true"]').waitFor();
  assert.equal((await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "project_edit").at(-1).args.input)).max_parallel, 2);
  // Back as it was for what follows: tested by itself, nothing else.
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke("project_edit", { id: "project", input: { plan_first_default: false, plan_auto_approve: false, review_auto: false, task_mode: "", convoy_publishes: false, task_worktrees: false, auto_run_tasks: false, max_parallel: 1 } }));
  // Escape leaves project settings too.
  await page.keyboard.press("Escape");
  await page.locator('[data-action="close-project-settings"]').waitFor({ state: "detached" });
  await page.locator('[data-tab="tasks"]').click();

  // A failing check sends the task back, and the findings go straight to
  // a builder that is running.
  await page.evaluate(() => {
    const task = window.mockTasks.find((item) => item.id === "synced");
    task.session_id = "builder";
    window.qaStart = (id) => {
      Object.assign(window.mockTasks.find((item) => item.id === id), {
        status: "changes",
        findings: "The check `npm run lint` failed with exit code 1.",
        qa: { id: "r1", status: "failed", started: new Date().toISOString(), findings: "The check `npm run lint` failed with exit code 1.",
              checks: [
                { command: "npm test", ok: true, code: 0, seconds: 41, output: "42 passed" },
                { command: "npm run lint", ok: false, code: 1, seconds: 3, output: "src/login.ts: unused variable" },
              ] },
      });
      return [
        { kind: "notice", task: id, event: "fixing", detail: "The checks" },
        { kind: "send", task: id, session: "builder", text: "QA found problems with this task." },
      ];
    };
  });
  await page.locator('[data-task="synced"]').first().click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="task-qa"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "terminal_paste" && c.args.id === "builder" && c.args.text === "QA found problems with this task." && c.args.submit === true));
  await page.locator(".toast", { hasText: "The checks found problems with" }).waitFor();
  // Its builder runs and waits on a question, so the task needs you there.
  await page.locator('.line-row[data-task="synced"][data-phase="needs_you"] .line-row__cell--wide', { hasText: "Claude Code is asking you about the code" }).waitFor();

  // The task's page shows each check under Test, the failed one's output open.
  await page.locator('.line-row[data-task="synced"]').click();
  await page.locator('.task-page .step--failed[data-step="test"]').waitFor();
  // The step where the task stands shows its details, the others on a click.
  const details = page.locator(".task-page .step-detail:visible");
  assert.deepEqual(await details.evaluateAll((all) => all.map((node) => node.dataset.stepDetail)), ["build"]);
  await page.locator('.task-page .step[data-step="test"] .step__mark').click();
  await page.locator('.task-page .step--shown[data-step="test"]').waitFor();
  assert.deepEqual(await details.evaluateAll((all) => all.map((node) => node.dataset.stepDetail)), ["test"]);
  // The steps run left to right on one line. By their centres, which stay
  // put while the opening animation scales them.
  const marks = await page.locator(".task-page .step__mark").evaluateAll((all) => all.map((mark) => mark.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) })));
  assert(marks.length > 1 && marks.every((mark, index) => !index || (mark.x > marks[index - 1].x && mark.y === marks[0].y)), "the steps are not in a row");
  await page.locator('.task-page [data-step-detail="test"] .qa-panel', { hasText: "QA failed" }).waitFor();
  if (shots) await page.screenshot({ path: `${shots}/task-page-qa.png` });
  assert.deepEqual(await page.locator(".qa-check__command").allTextContents(), ["npm test", "npm run lint"]);
  await page.locator(".qa-check--failed details[open] .qa-check__output", { hasText: "unused variable" }).waitFor();
  if (shots) {
    await page.waitForTimeout(300); // past the opening animation
    await page.screenshot({ path: `${shots}/qa-failed.png` });
  }

  // Run again, it passes: the task waits in testing to be marked done.
  await page.evaluate(() => {
    window.qaStart = (id) => {
      Object.assign(window.mockTasks.find((item) => item.id === id), {
        status: "testing",
        docs: [{ title: "LOYAL-545", kind: "pdf", path: "/fixture/docs/LOYAL-545.pdf" }],
        qa: { id: "r2", status: "passed", started: new Date().toISOString(), checks: [
          { command: "npm test", ok: true, code: 0, seconds: 40, output: "" },
          { command: "npm run lint", ok: true, code: 0, seconds: 3, output: "" },
        ] },
      });
      return [{ kind: "notice", task: id, event: "ready", detail: "" }];
    };
  });
  await page.locator('.task-page [data-action="task-qa-run"]').click();
  await page.locator(".task-page .qa-panel", { hasText: "QA passed" }).waitFor();
  // Its document under Document: the type tag apart from the name.
  await page.locator('.task-page .step[data-step="document"] .step__label').click();
  const docLine = page.locator('.task-page [data-step-detail="document"] .qa-check__line').first();
  const [kindRight, nameLeft] = await docLine.evaluate((line) => [line.querySelector(".doc-kind").getBoundingClientRect().right, line.querySelector(".qa-check__command").getBoundingClientRect().left]);
  assert(nameLeft - kindRight >= 6, `the PDF tag touches the name (${nameLeft - kindRight}px)`);
  if (shots) await page.locator('.task-page [data-step-detail="document"]').screenshot({ path: `${shots}/task-doc.png` });
  // Ready: Mark done is the page's next step.
  await page.locator(".task-page__phase", { hasText: "QA passed" }).waitFor();
  await page.locator('.task-page__title-row [data-action="task-mark-done"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_status" && c.args.id === "synced" && c.args.status === "done"));
  await page.locator(".task-page__phase", { hasText: "Done" }).waitFor();
  await page.locator('[data-action="task-back"]').click();

  // A QA agent's verdict, when its session ends: a failure with no running
  // builder waits for the builder's next resume.
  await page.evaluate(() => {
    window.mockSessions.push({ id: "qa1", project_id: "project", title: "QA: Sync me", agent: "codex", provider_id: "pq", started: true, running: false, pinned: false, review_of: null, qa_of: "synced" });
    window.pipelineExit = (id) => (id === "qa1" ? [{ kind: "notice", task: "synced", event: "fixing", detail: "QA" }] : []);
  });
  await goHome();
  await page.evaluate(() => window.emitTauri("terminal:exit", { id: "qa1", cause: "exited", code: 0 }));
  await page.locator(".toast", { hasText: "QA found problems with" }).waitFor();
  await pickRow("project");
  await page.locator(".header").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/sync-chips.png` });

  // Home tells what happened, and opens the whole feed.
  await goHome();
  await page.locator('.home [data-action="activity"]').click();
  await page.locator(".activity", { hasText: "needs you" }).waitFor();
  if (shots) await page.waitForTimeout(250), await page.screenshot({ path: `${shots}/activity.png` });
  await page.keyboard.press("Escape");
  await pickRow("project");

  // Docs: the repository's Markdown, rendered, and a spec from the template.
  await page.locator('[data-tab="docs"]').click();
  await page.locator('[data-doc="README.md"]').click();
  await page.locator(".docs__render h1", { hasText: "Example" }).waitFor();
  await page.locator('.header [data-action="doc-new-spec"]').click();
  await page.locator("#draft-title").fill("Checkout retries");
  await page.locator('[data-action="doc-create-spec"]').click();
  await page.locator("#doc-editor").waitFor();
  await page.locator("#doc-editor").pressSequentially("More.");
  await page.locator('[data-action="doc-save"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "doc_write" && c.args.text.endsWith("More.")));
  if (shots) await page.screenshot({ path: `${shots}/docs.png` });
  // An older specification becomes a spec file in the repository.
  await page.locator('[data-action="doc-back"]').click();
  await page.locator('[data-spec="spec1"]').click();
  await page.locator('.modal [data-action="spec-to-file"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "doc_write" && c.args.text.includes("Payments time out")));
  await page.locator(".docs__kind", { hasText: ".specdesk/specs/checkout-retries.md" }).waitFor();
  // A new task can name a spec file; its details then say to implement it.
  await page.locator('[data-tab="tasks"]').click();
  await page.locator('.header [data-action="new-task"]').click();
  await page.locator("#task-title").fill("Retry checkout");
  await page.locator('.modal [data-toggle="more"]').click();
  await page.locator('#task-spec option[value="file:.specdesk/specs/checkout-retries.md"]').waitFor({ state: "attached" });
  await page.locator("#task-spec").selectOption("file:.specdesk/specs/checkout-retries.md");
  await page.locator('.modal [data-action="save-task"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_save" && c.args.input.title === "Retry checkout" && c.args.input.spec_id === null && c.args.input.details.startsWith("Implement the specification in .specdesk/specs/checkout-retries.md")));
  // Its page links to the spec, which opens in Docs.
  await page.locator('[data-tab="tasks"]').click();
  await page.locator('[data-task-card]', { hasText: "Retry checkout" }).first().click();
  await page.locator('.task-page [data-task-spec-open=".specdesk/specs/checkout-retries.md"]').click();
  await page.locator(".docs__kind", { hasText: ".specdesk/specs/checkout-retries.md" }).waitFor();
  // Many task documents: the list scrolls, and each row keeps its height
  // rather than running into the next.
  await page.evaluate(() => {
    window.taskDocs = Array.from({ length: 40 }, (_, index) => ({
      path: `/fixture/docs/LOYAL-${500 + index}.pdf`, title: `LOYAL-${500 + index}`, kind: "pdf", created: "2026-10-15T10:00:00Z",
    }));
  });
  await page.locator('[data-action="doc-menu"]').click();
  await page.locator('.menu [data-action="doc-reload"]').click();
  await page.locator('[data-action="doc-back"]').click();
  await page.locator("[data-task-doc]").nth(39).waitFor({ state: "attached" });
  const overlaps = await page.evaluate(() => {
    const rows = [...document.querySelectorAll("[data-task-doc]")];
    return rows.slice(1).filter((row, index) => row.getBoundingClientRect().top < rows[index].getBoundingClientRect().bottom - 0.5).length;
  });
  assert.equal(overlaps, 0, "task document rows overlap");

  // Plan first: the plan waits for you to approve it; a comment goes back to
  // the planner, and approving it builds the task.
  await page.evaluate(() => {
    window.mockTasks.push({
      id: "planned", project_id: "project", title: "Refresh tokens", details: "", findings: "", agent: "claude", status: "plan_review",
      mode: "none", auto_review: true, plan_first: true, round: 0, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [],
      plan: { id: "p1", status: "waiting", text: "# Plan\n1. Read the token." + "\n\nOne more paragraph of a long plan.".repeat(60), comments: [], session_id: "builder" },
    });
  });
  await page.locator('[data-tab="tasks"]').click();
  await page.locator('[data-task="planned"]:has-text("Approve the plan")').first().waitFor();
  await page.locator('[data-task="planned"]').first().click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="task-plan"]').click();
  await page.locator('.task-page .step--you[data-step="plan"]').waitFor();
  await page.locator('.task-page [data-step-detail="plan"] .plan-text h1', { hasText: "Plan" }).waitFor();
  if (shots) await page.waitForTimeout(300), await page.screenshot({ path: `${shots}/plan-review.png` });
  // A long plan scrolls in its own box, never over the comment and buttons
  // below it, and stays where it was read to.
  const planText = page.locator('[data-step-detail="plan"] .plan-text');
  await planText.focus();
  await planText.press("End");
  await page.waitForFunction(() => document.querySelector(".plan-text").scrollTop > 100);
  await page.waitForTimeout(300);
  const readTo = await planText.evaluate((node) => node.scrollTop);
  await page.locator("#plan-comment").fill("Cover logout too.");
  // Another step can be looked at; the comment is kept, and the keyboard
  // opens a step too.
  await page.locator('.task-page .step[data-step="review"]').click();
  await page.locator('.task-page [data-step-detail="review"]').waitFor();
  await page.locator('.task-page .step[data-step="plan"] .step__label').press("Enter");
  await page.locator('.task-page [data-step-detail="plan"]').waitFor();
  assert.equal(await page.locator("#plan-comment").inputValue(), "Cover logout too.");
  await planText.evaluate((node, to) => (node.scrollTop = to), readTo);
  await page.evaluate(() => {
    document.querySelector(".plan-text").dataset.old = "yes";
    window.emitTauri("tasks:changed", { projectIds: ["project"] });
  });
  await page.locator('[data-step-detail="plan"] .plan-text:not([data-old])').waitFor();
  assert.equal(await planText.evaluate((node) => node.scrollTop), readTo);
  await page.locator('.task-page [data-action="plan-changes"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "plan_request_changes" && c.args.comment === "Cover logout too."));
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "terminal_paste" && c.args.text === "Revise the plan: Cover logout too."));
  await page.evaluate(() => Object.assign(window.mockTasks.find((item) => item.id === "planned"), { status: "plan_review", plan: { id: "p2", status: "waiting", text: "1. Read the token.\n2. Cover logout.", comments: [{ at: "", text: "Cover logout too." }], session_id: "builder" } }));
  await page.locator('[data-action="task-back"]').click();
  await page.locator('[data-task="planned"]').first().click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="task-plan"]').click();
  await page.locator('.task-page [data-action="plan-approve"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "plan_approve" && c.args.taskId === "planned"));
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_prepare" && c.args.id === "planned"));

  // The queue starts what the core picks: here two tasks side by side.
  await page.evaluate(() => {
    for (const id of ["side-a", "side-b"]) {
      window.mockTasks.push({ id, project_id: "project", title: `Side ${id}`, details: "", findings: "", agent: "claude", status: "queued", mode: "none", auto_review: false, round: 0, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [] });
    }
    let asked = 0;
    window.queueNext = () => (asked++ === 0 ? ["side-a", "side-b"] : []);
    window.prepared = (id) => {
      window.mockSessions.push({ id: `q-${id}`, project_id: "project", title: `Side ${id}`, agent: "claude", provider_id: "", started: false, running: false, pinned: false, review_of: null, task_id: id });
      return `q-${id}`;
    };
  });
  await page.locator('[data-action="task-back"]').click();
  await page.locator('[data-action="queue-start"]').click();
  await page.locator('.modal [data-action="confirm-queue"]').click();
  await page.waitForFunction(() => ["side-a", "side-b"].every((id) => window.checkCalls.some((c) => c.cmd === "task_prepare" && c.args.id === id)));
  assert(await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "task_prepare" && c.args.id.startsWith("side-")).every((c) => c.args.by === "queue")), "the queue says it started them");

  // The Tasks page says what the queue does while it runs.
  await page.evaluate(() => {
    for (const id of ["side-a", "side-b"]) Object.assign(window.mockTasks.find((item) => item.id === id), { status: "building", session_id: `q-${id}`, started_by: "queue" });
    window.emitTauri("tasks:changed", "");
  });
  // Starting them opened a session; the Tasks page is a click away.
  if (!(await page.locator('[data-tab="tasks"]').count())) await pickRow("project");
  await page.locator('[data-tab="tasks"]').click();
  await page.locator(".toolbar__text", { hasText: "The queue is running" }).waitFor();

  // A crash the project does not retry pauses the queue, and the Tasks page
  // says which task and why, with Retry.
  await page.evaluate(() => {
    Object.assign(window.mockTasks.find((item) => item.id === "side-a"), { status: "failed", last_error: "Agent exited with code 1." });
    window.emitTauri("terminal:exit", { id: "q-side-a", cause: "exited", code: 1, clean: false });
  });
  const paused = page.locator(".queue-strip--paused");
  await paused.waitFor();
  assert.match(await paused.textContent(), /The queue paused[\s\S]*“Side side-a” did not finish: the agent exited with code 1\./);
  assert.match(await page.locator('.line-row[data-task="side-a"] .line-row__cell--wide').textContent(), /Agent exited with code 1 · retry it/);
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_auto_retry" && c.args.sessionId === "q-side-a" && c.args.stopped === false));
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/queue-paused.png` });
  // Retry continues it and the queue carries on.
  await paused.locator('[data-queue-retry="side-a"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_retry" && c.args.id === "side-a" && c.args.fresh === false));
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "task_prepare" && c.args.id === "side-a").length >= 2);
  await page.locator(".queue-strip--paused").waitFor({ state: "detached" });

  // A project that retries by itself does so, and the queue keeps going.
  await page.evaluate(() => {
    Object.assign(window.mockTasks.find((item) => item.id === "side-b"), { status: "failed", last_error: "Agent exited with code 2.", attempts: 1, retries: 2 });
    window.autoRetry = (id) => (id === "q-side-b" ? "side-b" : null);
    window.emitTauri("terminal:exit", { id: "q-side-b", cause: "exited", code: 2, clean: false });
  });
  await page.locator(".toast", { hasText: "Retrying by itself (1 of 2)" }).waitFor();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "task_prepare" && c.args.id === "side-b").length >= 2);
  assert.equal(await page.locator(".queue-strip--paused").count(), 0, "an automatic retry does not pause the queue");
  await page.evaluate(() => { window.autoRetry = null; });

  // Home's running count opens what runs and why.
  await goHome();
  await page.locator('.home [data-action="running-menu"]').click();
  const running = page.locator(".menu--running");
  await running.waitFor();
  assert((await running.locator(".running-row__why").count()) > 0, "each running agent says why");
  if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/running-menu.png` });
  assert.match(await running.textContent(), /Example · Queue running/);
  await page.keyboard.press("Escape");
  // Retries from the queue start in the background: the page stays.
  await page.locator(".home__head").waitFor();
  await pickRow("project");

  // A card's key, project and line stay inside it, two lines of text at most.
  await page.evaluate(() => {
    window.mockTasks.push({
      id: "badges", project_id: "project", title: "LOYAL-544: Backend / API для показа остатка лимита в 5 букв за день", details: "*Я как Бэкенд-разработчик хочу*",
      findings: "", agent: "claude", status: "testing", mode: "pr", auto_review: true, round: 1, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [],
      qa: { id: "q", status: "testing", started: new Date().toISOString(), checks: [] }, review: { id: "r", status: "failed", round: 0, started: "" },
      extra_projects: ["other"],
    });
  });
  await page.locator('[data-tab="tasks"]').click();
  await viewTasks('[data-task-view="board"]');
  await page.evaluate(() => window.emitTauri?.("task:qa", "badges"));
  await page.locator('[data-tab="docs"]').click();
  await page.locator('[data-tab="tasks"]').click();
  const card = page.locator('.card[data-task-card="badges"]');
  await card.waitFor();
  const overflow = await card.evaluate((node) => {
    const foot = node.querySelector(".card__foot");
    const box = node.getBoundingClientRect();
    return [...foot.children].filter((badge) => {
      const r = badge.getBoundingClientRect();
      return r.right > box.right + 1 || r.height > 40;
    }).map((badge) => badge.textContent.trim());
  });
  assert.deepEqual(overflow, [], "the line stays inside the card");
  if (shots) await card.screenshot({ path: `${shots}/card-badges.png` });
  // Opening a card's menu keeps the board where it was scrolled.
  const boardLeft = await page.evaluate(() => {
    const board = document.querySelector(".board");
    board.scrollLeft = board.scrollWidth;
    return board.scrollLeft;
  });
  assert(boardLeft > 0, "the board scrolls sideways");
  await page.evaluate(() => {
    const card = document.querySelector('.card[data-task-card="badges"]');
    const box = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 10, clientY: box.top + 10 }));
  });
  await page.locator('[data-menu-act="task-edit"]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector(".board").scrollLeft), boardLeft, "the board stays scrolled");
  await page.keyboard.press("Escape");

  // Who does what on a task reads the same on its card, in the list, in the
  // sidebar and on Home: at work, in review, waiting for an answer.
  {
    const lines = { "line-build": "Claude Code is writing code", "line-review": "Codex is reviewing", "line-ask": "Claude Code is asking you about the code" };
    await page.evaluate(() => {
      window.keptTasks = [...window.mockTasks];
      const since = new Date(Date.now() - 12 * 60000).toISOString();
      const task = (id, title, extra) => ({ id, project_id: "project", title, details: "", findings: "", agent: "claude", status: "building", mode: "pr", auto_review: true, round: 0, max_rounds: 2, depends_on: [], related: [], skills: [], docs: [], ...extra });
      window.mockTasks.splice(0, window.mockTasks.length,
        task("line-build", "Line build", { session_id: "lb", times: { build: { spent: 0, since } } }),
        task("line-review", "Line review", { status: "review", review: { status: "reviewing", session_id: "lr", round: 0 }, times: { review: { spent: 0, since } } }),
        task("line-ask", "Line ask", { session_id: "builder" }),
        task("line-ready", "Line ready", { status: "pr", pr_url: "https://github.com/acme/web/pull/7" }),
        task("line-done", "Line done", { status: "done" }),
      );
      const session = (id, title, agent) => window.mockSessions.push({ id, project_id: "project", title, agent, provider_id: "", started: true, running: true, pinned: false, review_of: null, view: "terminal", created_at: new Date().toISOString() });
      session("lb", "Line build", "claude");
      session("lr", "Review: Line review", "codex");
      window.emitTauri("session:changed", "");
      window.emitTauri("tasks:changed", "");
    });
    const shows = async (where, timed = true) => {
      for (const [id, text] of Object.entries(lines)) {
        await page.locator(where(id), { hasText: text }).first().waitFor();
        if (timed) assert.equal(await page.locator(where(id)).locator("[data-counts-from]").count(), id === "line-ask" ? 0 : 1, `${id}: time counts only at work`);
      }
    };
    await shows((id) => `.card[data-task-card="${id}"] .agent-line`);
    await page.locator('[data-task-column="working"] [data-task-card="line-review"] .agent-line--running .agent-icon').waitFor();
    await page.locator('[data-task-column="needs_you"] [data-task-card="line-ask"] .agent-line--review').waitFor();
    // The arrows move between cards, down a column and across them.
    await page.locator('[data-task-card="line-build"]').focus();
    const focused = () => page.evaluate(() => document.activeElement.dataset.taskCard);
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), "line-review");
    await page.keyboard.press("ArrowRight");
    assert.equal(await focused(), "line-ask");
    assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "solid", "the focused card shows it");
    if (shots) await page.screenshot({ path: `${shots}/agent-lines.png` });
    // Hidden, Done is a narrow column that takes a drop and opens on a press.
    await viewTasks('[data-action="hide-done"]');
    await page.locator('.board__column--hidden[data-task-column="done"] .board__count', { hasText: "1" }).waitFor();
    await page.locator('[data-task-card="line-ready"]').dragTo(page.locator(".board__column--hidden"));
    await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "task_status" && c.args.id === "line-ready" && c.args.status === "done"));
    // Enter opens a card, right after a drop too.
    await page.locator('[data-task-card="line-build"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('.task-page[data-task-page="line-build"] .agent-line', { hasText: lines["line-build"] }).waitFor();
    await page.locator('[data-action="task-back"]').click();
    assert.equal(await page.locator('[data-task-card="line-done"]').count(), 0);
    await page.locator('.board__column--hidden [data-action="hide-done"]').click();
    await page.locator('[data-task-card="line-done"]').waitFor();
    await viewTasks('[data-task-view="list"]');
    await shows((id) => `.line-row[data-task="${id}"] .agent-line`);
    await viewTasks('[data-task-view="board"]');
    await shows(() => ".sidebar .agent-line", false);
    await goHome();
    await shows(() => ".home .home-row__text", false);
    await pickRow("project");
    await page.evaluate(() => {
      window.mockTasks.splice(0, window.mockTasks.length, ...window.keptTasks);
      for (const id of ["lb", "lr"]) window.mockSessions.splice(window.mockSessions.findIndex((item) => item.id === id), 1);
      window.emitTauri("session:changed", "");
      window.emitTauri("tasks:changed", "");
    });
    await page.locator('[data-tab="tasks"]').click();
    await page.locator('.card[data-task-card="badges"]').waitFor();
  }

  // AI Limits: the sidebar's foot shows the highest reading, and the panel
  // asks Codex on opening.
  await page.locator('.sidebar [data-action="limits"]').click();
  await page.locator(".limits .limit", { hasText: "7-day window" }).waitFor();
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "limits_read" && c.args.codex)));
  await page.locator(".status__limit--high", { hasText: "93%" }).waitFor();
  if (shots) await page.waitForTimeout(250), await page.screenshot({ path: `${shots}/limits.png` });
  await page.keyboard.press("Escape");

  // A shortcut with Option held: the key is read from the physical key, so
  // the character Option types does not stop it.
  // `mod` is ⌘ on macOS and Control elsewhere; Control is its own modifier.
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+Alt+2`);
  // Reviews are a view of Sessions now, not a tab of their own.
  await page.locator('[data-tab="sessions"][aria-selected="true"]').waitFor();
  await page.locator('[data-sessions-show="review"][aria-pressed="true"]').waitFor();
  await page.locator('[data-sessions-show="all"]').click();
  // ⌃Tab, the macOS binding for the next session, now that Ctrl-only
  // bindings exist.
  await page.keyboard.press("Control+Tab");
  await page.locator(".workbench").waitFor();

  await page.locator(".crumb--session").click();
  assert.equal(await page.locator('.menu [data-menu-act="view"]').count(), 0, "no chat to switch to while the chat is off");
  await page.keyboard.press("Escape");

  // Settings is a window, and a change is saved as soon as it is made.
  await page.locator('.sidebar [data-action="settings"]').click();
  await page.locator('[data-settings-section="General"][aria-current="true"]').waitFor();
  await page.locator('[data-settings-section="Appearance"]').click();
  await page.locator('[data-pref-set="theme"][data-value="dark"]').click();
  await page.waitForFunction(() => window.savedSettings.theme === "dark");
  // Agents: where new sessions open.
  await page.locator('[data-settings-section="Agents"]').click();
  // The chat is off until it is turned on, and only then is there a choice.
  await page.locator('[data-pref-toggle="chat_view"][aria-pressed="false"]').waitFor();
  assert.equal(await page.locator('[data-pref-set="default_view"]').count(), 0);
  await page.locator('[data-pref-toggle="chat_view"]').click();
  await page.waitForFunction(() => window.savedSettings.chat_view === true);
  await page.locator('[data-pref-set="default_view"][data-value="terminal"][aria-pressed="true"]').waitFor();
  await page.locator('[data-pref-set="default_view"][data-value="chat"]').click();
  await page.waitForFunction(() => window.savedSettings.default_view === "chat");
  await page.locator('[data-pref-set="default_view"][data-value="terminal"]').click();
  await page.waitForFunction(() => window.savedSettings.default_view === "terminal");
  await page.locator('[data-pref-toggle="agent_browser"]').click();
  await page.waitForFunction(() => window.savedSettings.agent_browser === true);
  await page.locator('[data-pref-toggle="agent_browser"]').click();
  await page.waitForFunction(() => window.savedSettings.agent_browser === false);
  // Old names still land: Setup is part of Get started now.
  await page.evaluate(() => document.querySelector('[data-settings-section="Agents"]').setAttribute("data-settings-section", "Setup"));
  await page.locator('[data-settings-section="Setup"]').click();
  await page.locator('[data-settings-section="Get started"][aria-current="true"]').waitFor();
  assert.equal(await page.locator(".window__item").count(), 11, "eleven sections");
  // Remote access: not connected to a server, it asks for the address and a code.
  await page.locator('[data-settings-section="Remote access"]').click();
  await page.locator('[data-settings-section="Remote access"][aria-current="true"]').waitFor();
  await page.locator("#relay-url").waitFor();
  await page.locator('[data-relay-how="secret"]').click();
  await page.locator(".pref-row__title", { hasText: "Server secret" }).first().waitFor();
  if (shots) await page.screenshot({ path: `${shots}/remote-access.png` });
  await page.locator('[data-settings-section="Get started"]').click();
  await page.locator('[data-settings-section="Get started"][aria-current="true"]').waitFor();
  await page.locator(".pref-row", { has: page.locator(".pref-row__title", { hasText: /^gh$/ }) }).locator(".pref-missing").waitFor();
  // Past the tools: logins and Convoy's own pieces, as on macOS.
  await page.locator(".pref-row", { hasText: "Claude login" }).locator(".pref-ok").waitFor();
  await page.locator(".pref-row", { hasText: "GitHub CLI login" }).getByText("Run gh auth login.").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/setup.png` });
  // Get started ends with the words Convoy uses.
  await page.locator("#glossary .pref-row", { hasText: "Worktree" }).getByText("its own git branch").waitFor();
  await page.locator('[data-action="macos-import"]').click();
  await page.locator('.modal [data-toggle="settings"][aria-pressed="false"]').waitFor();
  if (shots) await page.screenshot({ path: `${shots}/macos-import.png` });
  await page.locator('[data-action="macos-import-run"]').click();
  await page.locator(".modal", { hasText: "Imported, with notes" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "macos_import_run").args), { settings: false });
  await page.keyboard.press("Escape");
  await page.locator('[data-settings-section="Commands & shortcuts"]').click();
  await page.locator(".pref-group__title", { hasText: "Project" }).waitFor();
  assert(await page.locator(".shortcut").count() >= 30, "the macOS set of shortcuts is listed");
  // Backspace leaves a shortcut unbound; the row can go back to its default;
  // a key another action has is refused and named.
  await page.locator('[data-capture="palette"]').click();
  await page.keyboard.press("Backspace");
  await page.waitForFunction(() => window.savedSettings.shortcuts.palette === "");
  await page.locator('[data-capture="palette"]', { hasText: "None" }).waitFor();
  await page.locator('[data-shortcut-reset="palette"]').click();
  await page.waitForFunction(() => !("palette" in window.savedSettings.shortcuts));
  await page.locator('[data-capture="palette"]').click();
  await page.keyboard.press(`${primary}+b`);
  await page.locator(".toast", { hasText: "is already “Toggle sidebar”" }).waitFor();
  await page.keyboard.press("Escape");
  // Accounts, per agent as on macOS: which one new sessions use, and a login
  // terminal that ends when the dialog closes.
  await page.locator('[data-settings-section="Accounts"]').click();
  // Starting a session with Work made it the active account already.
  await page.locator(".pref-row", { hasText: "Work" }).locator(".pref-ok").waitFor();
  await page.locator('[data-use-account="codex:"]').click();
  await page.locator('[data-use-account="codex:work"]').click();
  await page.locator(".pref-row", { hasText: "Work" }).locator(".pref-ok").waitFor();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("convoy.activeAccount")).codex), "work");
  await page.locator('[data-login-account="work"]').click();
  await page.locator(".modal", { hasText: "Log in: Work" }).locator("#login-host .xterm").waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "account_login" && c.args.profileId === "work"));
  if (shots) await page.screenshot({ path: `${shots}/login.png` });
  // Escape belongs to the login in the terminal; Close ends it.
  await page.locator(".modal .button", { hasText: "Close" }).click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_stop" && c.args.id === "login:work"));
  // Each role's instructions: the reviewer's replaces the older template.
  await page.locator('[data-settings-section="Agents"]').click();
  await page.locator('[data-pref-role="review"]').fill("Check the migrations too.");
  await page.locator('[data-pref-role="review"]').blur();
  await page.waitForFunction(() => window.savedSettings.role_instructions?.review === "Check the migrations too." && window.savedSettings.review_template === "");
  // Worktrees nobody needs: how long idle ones stay, and the list to free
  // the space now. What holds unsaved work is asked about by name.
  await page.locator('[data-settings-section="Worktrees"]').click();
  await page.locator('[data-pref-select="worktree_idle_days"]').selectOption("30");
  await page.waitForFunction(() => window.savedSettings.worktree_idle_days === 30);
  await page.locator('[data-action="cleanup-open"]').click();
  const tree = (name) => page.locator(`[data-cleanup-check="/fixture/worktrees/${name}"]`);
  await tree("merged").waitFor();
  assert.deepEqual([await tree("merged").isChecked(), await tree("dirty").isChecked(), await tree("open").isChecked()], [true, false, false]);
  assert(await tree("running").isDisabled(), "a worktree in use cannot be picked");
  if (process.env.CONVOY_TEST_CLEANUP_SCREENSHOT) await page.screenshot({ path: process.env.CONVOY_TEST_CLEANUP_SCREENSHOT });
  await tree("dirty").check();
  await page.locator('[data-action="cleanup-run"]', { hasText: "3.0 GB" }).click();
  await page.locator(".modal", { hasText: "saved nowhere else" }).locator(".import__title", { hasText: "dirty" }).waitFor();
  assert(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "worktrees_clean"))), "nothing goes before the second question");
  await page.locator('[data-action="cleanup-run"]').click();
  await page.locator(".toast", { hasText: "Removed 2 worktrees, 3.0 GB freed" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "worktrees_clean").args), { directories: ["/fixture/worktrees/merged", "/fixture/worktrees/dirty"], discard: ["/fixture/worktrees/dirty"] });
  // Notifications are part of General.
  await page.locator('[data-settings-section="General"]').click();
  await page.locator('[data-pref-toggle="notifications"]').click();
  await page.waitForFunction(() => window.savedSettings.notifications === true);
  // Without the column the sidebar's list is the only one.
  await page.locator('[data-pref-set="tab_layout"][data-value="horizontal"]').click();
  await page.waitForFunction(() => window.savedSettings.tab_layout === "horizontal");
  await page.locator('[data-action="close-settings"]').click();
  await shellFlow(page, { goHome, primary, shots, pickRow, openSwitcher });
  await page.keyboard.press(`${primary}+Period`);
  await page.locator('[data-settings-section="General"]').click();
  // Tabs can be a column beside the content, on either side.
  assert.equal(await page.locator('[data-pref-set="tab_side"]').count(), 0, "the side only matters for the column");
  await page.locator('[data-pref-set="tab_layout"][data-value="vertical"]').click();
  await page.waitForFunction(() => window.savedSettings.tab_layout === "vertical");
  await page.locator('[data-pref-set="tab_side"][data-value="left"][aria-pressed="true"]').waitFor();
  await page.locator('[data-pref-toggle="tab_auto_fold"]').click();
  await page.waitForFunction(() => window.savedSettings.tab_auto_fold === true);
  await page.locator('[data-action="close-settings"]').click();
  await page.locator(".shell--vtabs-left .vtabs .vtabs__list [data-tab-open]").first().waitFor();
  {
    const order = (selector) => page.evaluate((selector) => [...document.querySelector(".shell").children].findIndex((el) => el.matches(selector)), selector);
    assert.ok((await order(".vtabs")) < (await order(".main")), "on the left, the column comes before the content");
    // A project's header folds its tabs in the column too.
    if (shots) await page.screenshot({ path: `${shots}/tabs-vertical.png` });
    const header = page.locator(".vtabs [data-tab-group-toggle]").first();
    const project = await header.getAttribute("data-tab-group-toggle");
    const inGroup = page.locator(`.vtabs__group:has([data-tab-group-toggle="${project}"]) [data-tab-open]`);
    const before = await inGroup.count();
    await header.click();
    assert.ok((await inGroup.count()) <= 1 && before >= 1, "folded, only the tab on screen stays");
    await page.locator(`.vtabs [data-tab-group-toggle="${project}"]`).click();
    assert.equal(await inGroup.count(), before, "unfolded, they come back");
    // The column's edge drags to a width that is kept.
    const edge = await page.locator(".vtabs__resize").boundingBox();
    await page.mouse.move(edge.x + 3, edge.y + 200);
    await page.mouse.down();
    await page.mouse.move(edge.x + 63, edge.y + 200, { steps: 4 });
    await page.mouse.up();
    const width = Number(await page.evaluate(() => localStorage.getItem("convoy.tabColumnWidth")));
    assert.ok(Math.abs(width - 300) <= 2, `the column is as wide as dragged (${width})`);
    // The filter narrows the column to matching tabs.
    await page.locator("#vtabs-filter").fill("login");
    const titles = await page.locator(".vtabs__list .tab-item__title").allTextContents();
    assert.ok(titles.length > 0 && titles.every((title) => /login/i.test(title)), `only matching tabs (${titles})`);
    await page.locator("#vtabs-filter").fill("no such tab");
    await page.locator(".vtabs__none", { hasText: "No tabs match" }).waitFor();
    await page.locator("#vtabs-filter").fill("");
    await page.locator(".vtabs__list .tab-group").first().waitFor();
    // Slim, the column is icons only, and widens while hovered.
    await page.locator('.vtabs [data-action="tabs-slim"]').click();
    await page.locator(".vtabs--slim").waitFor();
    await page.mouse.move(900, 400);
    await page.waitForFunction(() => document.querySelector(".vtabs").getBoundingClientRect().width < 60);
    if (shots) await page.screenshot({ path: `${shots}/tabs-slim.png`, clip: { x: 0, y: 0, width: 420, height: 400 } });
    await page.locator(".vtabs").hover();
    await page.waitForFunction(() => document.querySelector(".vtabs").getBoundingClientRect().width > 200);
    if (shots) await page.screenshot({ path: `${shots}/tabs-slim-hover.png` });
    // With the sidebar hidden, the content keeps the window's width and the
    // slim column stays at the edge, not squeezed beside an empty sidebar.
    await page.mouse.move(600, 400);
    await page.keyboard.press(`${primary}+b`);
    await page.locator(".sidebar").waitFor({ state: "detached" });
    await page.waitForFunction(() => !document.querySelector(".shell--sliding"));
    const hidden = await page.evaluate(() => ({ main: document.querySelector(".main").getBoundingClientRect(), tabs: document.querySelector(".vtabs").getBoundingClientRect() }));
    assert.ok(hidden.main.width > 1000, `the content fills the window (${hidden.main.width})`);
    assert.ok(Math.abs(hidden.tabs.width - 52) <= 1, `the slim column stays slim (${hidden.tabs.width})`);
    await page.keyboard.press(`${primary}+b`);
    await page.locator(".sidebar").waitFor();
    await page.locator('.vtabs [data-action="tabs-slim"]').click();
    await page.locator(".vtabs--slim").waitFor({ state: "detached" });
    // With a project chosen the column has its tabs alone, and closing others
    // leaves the rest of the projects' open.
    const columnIds = () => page.locator(".vtabs__list [data-tab-open]").evaluateAll((els) => els.map((el) => el.dataset.tabOpen));
    const openIds = () => page.evaluate(async () => [...(await import("/src/state.js")).state.tabs]);
    await page.locator('.sidebar__list [data-open="notes"]').click();
    await page.locator('.vtabs .tab-item--selected[data-tab-open="notes"]').waitFor();
    await pickRow("project");
    await page.locator('.vtabs [data-tab-open="notes"]').waitFor({ state: "detached" });
    assert.ok((await openIds()).includes("notes"), "hidden, not closed");
    assert.deepEqual(await page.locator(".vtabs__list [data-tab-group]").evaluateAll((els) => els.map((el) => el.dataset.tabGroup)), ["project"]);
    if (shots) await page.screenshot({ path: `${shots}/tabs-project.png` });
    const own = (await columnIds()).length;
    await page.locator('.vtabs [data-action="tabs-clean"]').click();
    await page.locator(".toast").first().waitFor();
    assert.ok((await columnIds()).length <= own && (await openIds()).includes("notes"), "another project's tab stays open");
    // Under "All projects" every project is there, folded as it was left.
    await openSwitcher();
    await page.locator('.projects-menu [data-action="all-projects"]').click();
    await page.locator('.vtabs [data-tab-group="other"]').waitFor();
    // Fold automatically: opening another project's tab folds the rest.
    await page.locator('.sidebar__list [data-open="notes"]').click();
    await page.locator('.vtabs .tab-item--selected[data-tab-open="notes"]').waitFor();
    await page.locator('.vtabs [data-tab-group-toggle="project"][aria-expanded="false"]').waitFor();
    if (shots) await page.screenshot({ path: `${shots}/tabs-autofold.png` });
    await page.locator('.vtabs [data-tab-group-toggle="project"]').click();
    await page.locator('.vtabs [data-tab-close="notes"]').click();
    await page.locator('.vtabs [data-tab-open="notes"]').waitFor({ state: "detached" });
    await pickRow("project");
  }
  await frameFlow(page, { primary, shots, paint, pickRow, openSwitcher, goHome });
  await operatorFlow(page, { primary, shots, paint, pickRow, goHome });
  await page.keyboard.press(`${primary}+Period`);
  await page.locator('[data-settings-section="General"]').click();
  await page.locator('[data-pref-set="tab_side"][data-value="right"]').click();
  await page.waitForFunction(() => window.savedSettings.tab_side === "right");
  await page.locator('[data-action="close-settings"]').click();
  await page.locator(".shell--vtabs-right .vtabs").waitFor();
  {
    const order = (selector) => page.evaluate((selector) => [...document.querySelector(".shell").children].findIndex((el) => el.matches(selector)), selector);
    assert.ok((await order(".vtabs")) < (await order(".main")), "the markup order stays; the grid places it");
    const column = await page.locator(".vtabs").boundingBox();
    const main = await page.locator(".main").boundingBox();
    assert.ok(column.x > main.x, "on the right, the column sits after the content");
  }
  await page.keyboard.press(`${primary}+Period`);
  await page.locator('[data-settings-section="General"]').click();
  await page.locator('[data-pref-toggle="tab_auto_fold"]').click();
  await page.waitForFunction(() => window.savedSettings.tab_auto_fold === false);
  // The version, and an update found by checking: restarting into it asks
  // first while agents run, then installs.
  await page.locator(".pref-row", { hasText: "Version" }).getByText("0.9.0").waitFor();
  assert.equal(await page.locator('[data-action="update-restart"]').count(), 0, "nothing to restart into before a check");
  await page.locator('[data-action="update-check"]').click();
  await page.locator(".pref-row", { hasText: "Version 0.9.1 is downloaded" }).waitFor();
  await page.locator('.pref-row [data-action="update-restart"]').click();
  await page.locator(".modal", { hasText: "Restart to update?" }).getByText("version 0.9.1").waitFor();
  await page.locator(".modal .button", { hasText: "Later" }).click();
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "update_install"))), "Later installs nothing");
  await page.locator('.pref-row [data-action="update-restart"]').click();
  await page.locator(".modal .button", { hasText: "Stop agents and restart" }).click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "update_install"));
  await page.locator(".pref-row", { hasText: "Updating…" }).waitFor();
  await page.locator('[data-settings-section="Integrations"]').click();
  // One card per service, its connections inside: connected ones first,
  // the rest offering Connect.
  await page.locator(".catalog__connection", { hasText: "Linear MCP" }).waitFor();
  assert.deepEqual(await page.locator(".catalog__name").allTextContents(), ["Linear", "Notion", "Peshbar", "Jira"]);
  await page.locator('.catalog__service', { hasText: "Jira" }).getByRole("button", { name: "Connect" }).waitFor();
  await page.locator('.catalog__service', { hasText: "Peshbar" }).getByRole("button", { name: "Add another" }).waitFor();
  await page.locator(".catalog__connection", { hasText: "Peshbar" }).getByText("Token").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/settings-integrations.png` });
  // Peshbar: a token connection, added with its API URL.
  await page.locator('[data-conn-add="peshbar"]').click();
  await page.locator('#conn-site[placeholder="https://management-api.peshbar.com"]').waitFor();
  assert.deepEqual(
    await page.locator("[data-conn-auth]").evaluateAll((items) => items.map((item) => item.dataset.connAuth)),
    ["apiKey", "mcp"],
    "Peshbar connects with a token or the agent's MCP server",
  );
  await page.getByText("Convoy also connects the peshbar MCP server").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#conn-site").waitFor({ state: "detached" });
  // Notion: an internal integration's secret, or the agent's own MCP server.
  await page.locator('[data-conn-add="notion"]').click();
  await page.locator(".field__label", { hasText: "Internal integration secret" }).waitFor();
  assert.deepEqual(
    await page.locator("[data-conn-auth]").evaluateAll((items) => items.map((item) => item.dataset.connAuth)),
    ["apiKey", "mcp"],
  );
  await page.getByText("share each database with it").waitFor();
  assert.equal(await page.locator("#conn-site").count(), 0, "Notion has no site to enter");
  await page.locator('[data-conn-auth="mcp"]').click();
  await page.getByText("https://mcp.notion.com/mcp").waitFor();
  await page.keyboard.press("Escape");
  await page.locator('[data-conn-auth]').first().waitFor({ state: "detached" });
  if (shots) await page.screenshot({ path: `${shots}/settings.png` });
  await page.keyboard.press("Escape");
  await page.locator(".sidebar").waitFor();

  // Projects move within their group, from the menu or by dragging.
  await openSwitcher();
  await page.locator('[data-menu-project="other"]').click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="move-up"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "project_move" && c.args.id === "other" && c.args.index === 0));
  await openSwitcher();
  await page.locator('[data-project-drag="project"]').dragTo(page.locator('[data-project-drag="other"]'));
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "project_move").length === 2);
  await page.locator('.projects-menu [data-menu-project="project"]').click({ button: "right" });
  await page.locator('[data-menu-act="more"]').click();
  await page.locator('[data-menu-act="refresh"]').click();
  await page.locator(".toast", { hasText: "No new projects in this folder" }).waitFor();
  // A group is a row that folds its projects; with the hierarchy off, they
  // sit in the list like any other.
  await openSwitcher();
  await page.locator('[data-group-toggle="clients"]').click();
  await page.locator('[data-project="alpha"]').waitFor({ state: "detached" });
  await page.locator('[data-group-toggle="clients"]').click();
  await page.locator('[data-project="alpha"]').waitFor();
  await workspaceMenu();
  await page.locator('[data-workspace-option="hierarchy"]').click();
  await openSwitcher();
  await page.locator('[data-group-toggle="clients"]').waitFor({ state: "detached" });
  await page.locator('[data-project="alpha"]').waitFor();
  await workspaceMenu();
  await page.locator('[data-workspace-option="hierarchy"]').click();
  await openSwitcher();
  await page.locator('[data-group-toggle="clients"]').waitFor();
  // The sidebar's own menu, as on macOS.
  await workspaceMenu();
  await page.locator('[data-workspace-option="sort"]').click();
  await page.waitForFunction(() => window.savedSettings.sort_projects === true);
  await workspaceMenu();
  await page.locator('[data-workspace-option="sort"]').click();
  await page.waitForFunction(() => window.savedSettings.sort_projects === false);
  // A project picked in the switcher opens.
  await pickRow("alpha");
  await page.locator(".header__name", { hasText: "Alpha" }).waitFor({ timeout: 5000 });
  await page.locator(".switcher", { hasText: "Alpha" }).waitFor();
  // So does one found in ⌘K: from Home it leaves Home, and from inside one
  // of its sessions it shows the project rather than staying put.
  const pickProject = async (path) => {
    await page.keyboard.press(`${primary}+k`);
    await page.locator("#palette-input").fill(path);
    await page.locator(".palette__row", { hasText: path.split("/").pop() }).first().click();
  };
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("Home");
  await page.locator(".palette__row", { hasText: "Home" }).first().click();
  await page.locator(".home__head").waitFor();
  await pickProject("/fixture/Other");
  await page.locator(".header__name", { hasText: "Other" }).waitFor({ timeout: 5000 });
  await page.locator('.sidebar__list [data-open="notes"]').first().click();
  await page.locator('.tab-item--selected[data-tab-open="notes"]').waitFor();
  await pickProject("/fixture/Other");
  await page.locator(".header__name", { hasText: "Other" }).waitFor({ timeout: 5000 });
  // A section of the settings is found by the words of what it holds.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("scrollback");
  await page.locator(".palette__row", { hasText: "Settings: Appearance" }).waitFor();
  await page.keyboard.press("Escape");
  // A task's builder, in its project's Sessions list: its menu opens the task.
  await pickRow("project");
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.line-item[data-menu-session="builder"]').click({ button: "right" });
  await page.locator('[data-menu-act="open-task"]').click();
  await page.locator(".task-page").waitFor();
  // The limits say which account new Codex sessions use, and change it.
  await page.locator('.sidebar [data-action="limits"]').click();
  await page.locator('.limits [data-action="account-menu"][data-agent="codex"]').click();
  await page.locator('[data-account-pick="codex:"]').click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("convoy.activeAccount")).codex), "");
  await page.locator('.sidebar [data-action="limits"]').click();
  await page.locator('.limits [data-action="account-menu"][data-agent="codex"]', { hasText: "System" }).waitFor();
  await page.keyboard.press("Escape");
  // Pinned sessions from every project lead the list; opening one selects
  // its project.
  await page.locator(".side-caption", { hasText: "Pinned" }).waitFor();
  const pinnedRow = page.locator('.sidebar__list [data-open="notes"]');
  await pinnedRow.getByText("Other").waitFor();
  await pinnedRow.click();
  await page.locator(".switcher", { hasText: "Other" }).waitFor();
  await page.locator('.tab-item--selected[data-tab-open="notes"]').waitFor();
  // A conversation the agent cannot find offers a fresh start, which runs.
  await page.locator(".ask-box", { hasText: "couldn't find this conversation" }).waitFor();
  await page.locator('[data-action="start-fresh"]').click();
  await page.locator('.tab-item--selected[data-tab-open="notes-fresh"]').waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_start" && c.args.id === "notes-fresh"));
  // What a running terminal shows is kept.
  await page.evaluate(() => window.emitTauri("terminal:data", { id: "builder", data: "All 42 tests pass\r\n" }));
  await page.waitForFunction(() => window.snapshots?.builder?.includes("All 42 tests pass"), null, { timeout: 10000 });
  // A program in the terminal copies with OSC 52, as Claude Code does over
  // ssh: the text reaches the clipboard; a read of it gets no answer.
  await page.evaluate(() => {
    const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
    window.emitTauri("terminal:data", { id: "builder", data: `\x1b]52;c;?\x07\x1b]52;c;${b64("Почта: a@b.tj")}\x07` });
  });
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "clipboard_write" && c.args.text === "Почта: a@b.tj"));
  assert.equal((await page.evaluate(() => window.checkCalls)).filter((c) => c.cmd === "clipboard_write").length, 1);

  const calls = await page.evaluate(() => window.checkCalls);
  assert(calls.some(c => c.cmd === "terminal_paste" && c.args.id === "builder" && c.args.text === "Fix the error path before shipping." && c.args.submit === false));
  assert(calls.some(c => c.cmd === "issues_import" && c.args.options.model === "sonnet"));
  assert.deepEqual(calls.filter((c) => c.cmd === "task_status").map((c) => c.args.status), ["review", "changes", "review", "changes", "queued", "done", "done"]);
  // Remove all projects is in the sidebar's ⋯ menu, and waits while an agent runs.
  await workspaceMenu();
  await page.locator('[data-action="remove-all-projects"]').click();
  const removeAll = page.locator(".modal", { hasText: "Remove all projects?" });
  await removeAll.getByText("Files, git repositories and the agents").waitFor();
  await removeAll.locator(".modal__hint--warn", { hasText: "Stop the running sessions first" }).waitFor();
  assert.equal(await removeAll.locator('[data-action="confirm-remove-all-projects"]').isDisabled(), true);
  await removeAll.getByRole("button", { name: "Cancel" }).click();
  await removeAll.waitFor({ state: "detached" });
  assert(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "projects_remove_all"))));

  // ------------------------------------------------------------- chat --
  // A session shown as a chat: history once, Resume starts chat mode, the
  // agent's events draw messages and cards, an approval is answered, the
  // composer sends, and switching to the terminal restarts it there.
  await page.evaluate(() => {
    window.chatHistory = { chatty: [
      { type: "user", id: "h1", text: "What does the login page do?" },
      { type: "text_done", id: "h2", text: "It signs you in with **email** and a one-time code." },
    ] };
    window.mockSessions.push({ id: "chatty", project_id: "project", title: "Tidy the login page", agent: "claude", provider_id: "p2", started: true, running: false, pinned: false, review_of: null, view: "chat", worktree_removed: true });
  });
  await pickRow("project");
  await page.locator('[data-open="chatty"]').first().click();
  const chat = page.locator('.chat[data-chat="chatty"]');
  await chat.locator(".msg--user", { hasText: "What does the login page do?" }).waitFor();
  await chat.locator(".msg--assistant strong", { hasText: "email" }).waitFor();
  assert.equal(await page.locator("#terminal-host").count(), 0, "a chat session has no terminal");
  await chat.locator('[data-start="chatty"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_start" && c.args.id === "chatty"));
  await chat.locator('[data-start="chatty"]').waitFor({ state: "detached" });
  // Its worktree went while it was idle: it is brought back before the agent starts.
  const resumed = await page.evaluate(() => window.checkCalls.filter((c) => c.args?.id === "chatty" && ["worktree_restore", "chat_start"].includes(c.cmd)).map((c) => c.cmd));
  assert.deepEqual(resumed, ["worktree_restore", "chat_start"]);
  assert(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "session_start" && c.args.id === "chatty"))), "a chat session starts in chat mode");
  const emitChat = (events) => page.evaluate((list) => list.forEach((event) => window.emitTauri("chat:event", { id: "chatty", event })), events);
  // Model and effort, in one menu: the account's list until the agent reports
  // its own, then the agent's; changing either is saved and sent at once.
  const modelButton = chat.locator('[data-compose="chat~chatty"]');
  const offered = async (key) => {
    await modelButton.click();
    const list = await page.locator(`.menu--compose [data-compose-set^="${key}~"]`).evaluateAll((items) => items.map((item) => item.dataset.composeSet.split("~")[1]));
    await page.keyboard.press("Escape");
    return list;
  };
  const choose = async (value) => {
    await modelButton.click();
    await page.locator(`.menu--compose [data-compose-set="${value}"]`).click();
  };
  assert((await offered("model")).includes("sonnet"), "the account's own list");
  assert.deepEqual(await offered("effort"), ["", "low", "medium", "high", "xhigh", "max"], "every level the account's models take, before the agent reports");
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "chat_models" && c.args.id === "chatty")), "a reopened window asks for the last list");
  await emitChat([{ type: "models", model: null, effort: null, models: [
    { id: "opus", name: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: null, is_default: true },
    { id: "claude-haiku-4-5", name: "Haiku 4.5", efforts: [], default_effort: null, is_default: false },
    { id: "claude-sonnet-4-6", name: "Sonnet 4.6", efforts: ["low", "medium", "high", "max"], default_effort: null, is_default: false },
  ] }]);
  await modelButton.getByText("Opus 5.5").waitFor();
  assert.deepEqual(await offered("model"), ["", "opus", "claude-haiku-4-5", "claude-sonnet-4-6"]);
  await choose("model~claude-sonnet-4-6");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_set_model"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "chat_set_model").args), { id: "chatty", model: "claude-sonnet-4-6" });
  assert(!(await offered("effort")).includes("xhigh"), "only the levels this model takes");
  await choose("effort~max");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_set_effort"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "chat_set_effort").args), { id: "chatty", effort: "max" });
  await modelButton.getByText("Sonnet 4.6, max").waitFor();
  // A model with no effort levels offers none, and the level it cannot take
  // goes back to the default.
  await choose("model~claude-haiku-4-5");
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "chat_set_effort").length === 2);
  assert.deepEqual(await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "chat_set_effort").at(-1).args), { id: "chatty", effort: null });
  assert.deepEqual(await offered("effort"), []);
  await choose("model~");
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "chat_set_model").at(-1).args.model === null);
  await emitChat([
    { type: "user", id: "u1", text: "Add a test for the code step" },
    { type: "turn_started" },
    { type: "thinking", id: "k1", delta: "The code step lives in login.js; a unit test is enough." },
    { type: "text", id: "a1", delta: "I'll add a test " },
    { type: "text", id: "a1", delta: "and run the suite." },
    { type: "tool", id: "t1", kind: "command", name: "Bash", title: "Run `npm test`", detail: "npm test -- login" },
    { type: "tool_result", id: "t1", ok: true, output: "PASS login.test.js\n  ✓ signs in with a code (12 ms)\n\nTests: 1 passed" },
    { type: "file_change", id: "f1", path: "src/login.test.js", diff: "--- a/src/login.test.js\n+++ b/src/login.test.js\n@@ -1,3 +1,6 @@\n import { login } from './login.js';\n-test.todo('code');\n+test('signs in with a code', async () => {\n+  expect(await login('a@b.c', '123456')).toBe(true);\n+});" },
    { type: "approval", request: "r1", kind: "command", title: "Run `git commit -m \"Test the code step\"`", detail: "git commit -m \"Test the code step\"", always: true },
  ]);
  await chat.locator(".msg--assistant", { hasText: "I'll add a test and run the suite." }).waitFor();
  await page.locator(".tab-item--selected .tab-glyph--waiting").waitFor();
  await chat.locator(".chat__asks .approval").waitFor();
  const tool = chat.locator(".tool--command");
  assert.equal(await tool.getAttribute("open"), null, "tool cards start folded");
  await tool.locator(".tool__title code", { hasText: "npm test" }).click();
  await tool.locator(".tool__output", { hasText: "Tests: 1 passed" }).waitFor();
  await tool.locator(".tool__detail", { hasText: "npm test -- login" }).waitFor();
  await chat.locator(".tool--file .tool__title").click();
  await chat.locator(".tool--file .diff-line--add", { hasText: "signs in with a code" }).waitFor();
  assert.equal(await chat.locator(".tool--file .tool__added").textContent(), "+3");
  const approval = chat.locator(".approval", { hasText: "git commit" });
  assert.equal(await approval.locator("[data-chat-answer]").count(), 3, "Allow, Allow for session, Deny");
  // A redraw that lands between a scroll and its scroll event — they arrive a
  // frame late — leaves the chat where it was scrolled to, not where it was.
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const log = chat.locator(".chat__log");
  assert.ok(await log.evaluate((node) => node.scrollHeight - node.clientHeight > 60), "the chat scrolls");
  await log.evaluate((node) => new Promise((resolve) => {
    node.scrollTop = 0;
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  const callsBeforeChatScroll = await page.evaluate(() => window.checkCalls.length);
  await log.evaluate((node) => {
    node.scrollTop = 50;
    window.emitTauri("session:changed", "chatty");
  });
  await page.waitForFunction((count) => window.checkCalls.length > count, callsBeforeChatScroll);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await chat.locator(".chat__log").evaluate((node) => node.scrollTop), 50, "the chat stays where it was scrolled to");
  await page.setViewportSize({ width: 1280, height: 840 });
  // A redraw from elsewhere keeps an opened card open.
  await page.evaluate(() => window.emitTauri("session:changed", "chatty"));
  await page.waitForTimeout(100);
  assert.notEqual(await tool.getAttribute("open"), null);
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 1360 });
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/chat-${theme}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  await approval.locator('[data-chat-answer="always"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_answer"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "chat_answer").args), { id: "chatty", request: "r1", decision: "always" });
  await emitChat([{ type: "approval_resolved", request: "r1" }]);
  await chat.locator(".approval--resolved", { hasText: "Allowed for this session" }).waitFor();
  await page.locator(".tab-item--selected .dot--running").waitFor();
  await emitChat([
    { type: "text", id: "a2", delta: "Committed. The suite passes." },
    { type: "turn_ended", usage: { input: 1200, output: 340, cache_read: 0, cache_write: 0 }, error: null },
  ]);
  await page.locator(".tab-item--selected .tab-glyph--done, .tab-item--selected .dot--idle, .tab-item--selected .dot--done").first().waitFor();
  await chat.locator(".chat-working").waitFor({ state: "detached" });
  await chat.locator(".composer__send").waitFor();
  // The composer keeps what is typed through a redraw, and Enter sends.
  const composer = chat.locator("#chat-input-chatty");
  // Images dropped onto the chat or pasted are attached; another file's path
  // is typed. Neither is sent.
  const box = await chat.locator(".chat__composer").boundingBox();
  await page.evaluate(([x, y]) => window.convoyDrop(["/tmp/shot.png", "/work/notes.md"], x, y), [box.x + 40, box.y + 20]);
  await chat.locator("[data-chat-unattach]").waitFor();
  assert.equal(await composer.inputValue(), "/work/notes.md ");
  await composer.evaluate((input) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForFunction(() => document.querySelectorAll("[data-chat-unattach]").length === 2);
  if (shots) await page.screenshot({ path: `${shots}/chat-images.png` });
  await chat.locator("[data-chat-unattach]").first().click();
  await chat.locator("[data-chat-unattach]").first().click();
  await chat.locator("[data-chat-unattach]").waitFor({ state: "detached" });
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "chat_send"))), "attaching sends nothing");
  // A key pasted into a message is warned about before it goes.
  await composer.fill("deploy with ghp_0123456789abcdefghijABCDEFGHIJ12");
  await composer.press("Enter");
  await page.locator(".toast", { hasText: "looks like a GitHub token" }).waitFor();
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "chat_send"))), "not sent on the first try");
  await composer.fill("");
  // Dictation puts what is heard into the draft and sends nothing.
  await page.evaluate(() => {
    class Heard {
      start() { setTimeout(() => this.onresult?.({ results: [[{ transcript: "добавь тест" }]] }), 10); }
      stop() { this.onend?.(); }
    }
    window.SpeechRecognition = Heard;
    window.webkitSpeechRecognition = Heard;
  });
  await composer.fill("Пожалуйста");
  await chat.locator('[data-action="dictate"]').click();
  await page.waitForFunction(() => document.querySelector("#chat-input-chatty")?.value === "Пожалуйста добавь тест");
  await chat.locator('[data-action="dictate"][aria-pressed="true"]').click();
  await chat.locator('[data-action="dictate"][aria-pressed="false"]').waitFor();
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "chat_send"))), "dictation sends nothing");
  await composer.fill("");
  await composer.fill("Now tidy the error messages");
  await page.evaluate(() => window.emitTauri("session:changed", "chatty"));
  await page.waitForTimeout(100);
  assert.equal(await composer.inputValue(), "Now tidy the error messages");
  await composer.press("Enter");
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_send"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "chat_send").args), { id: "chatty", text: "Now tidy the error messages", images: [] });
  assert.equal(await composer.inputValue(), "");
  await chat.locator(".msg--user", { hasText: "Now tidy the error messages" }).waitFor();
  // The echo takes the place of the message put up while sending.
  await emitChat([{ type: "user", id: "u2", text: "Now tidy the error messages" }, { type: "turn_started" }]);
  // While it works, Enter adds to the turn; the key with ⌘, or the button,
  // stops it for the message.
  const lastSent = () => page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "chat_send").at(-1).args);
  await chat.locator("[data-chat-now]").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/chat-working-send.png` });
  for (const [text, go, now] of [
    ["And the tests", () => composer.press("Enter"), undefined],
    ["Stop, only the errors", () => composer.press("Meta+Enter"), true],
    ["Only the parser", () => chat.locator("[data-chat-now]").click(), true],
  ]) {
    await composer.fill(text);
    await go();
    await page.waitForFunction((text) => window.checkCalls.some((c) => c.cmd === "chat_send" && c.args.text === text), text);
    assert.equal((await lastSent()).now, now, text);
    await emitChat([{ type: "user", id: `u-${text}`, text }]);
    await chat.locator(".msg--user", { hasText: text }).waitFor();
    await page.waitForTimeout(50);
    assert.equal(await chat.locator(".msg--user", { hasText: text }).count(), 1);
  }
  await chat.locator("[data-chat-stop]").click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_interrupt" && c.args.id === "chatty"));
  await emitChat([{ type: "turn_ended", usage: null, error: "Interrupted by the user" }]);
  await chat.locator(".chat-error", { hasText: "Interrupted by the user" }).waitFor();
  assert.equal(await chat.locator(".msg--user", { hasText: "Now tidy the error messages" }).count(), 1);
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 1360 });
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/chat-after-${theme}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  // A quick command that submits is sent as a message, not typed into a PTY.
  await chat.locator('[data-compose="attach~chatty"]').click();
  await page.locator('.menu--compose [data-action="quick-menu"]').click();
  const quickBox = await page.locator(".menu--anchored").boundingBox();
  assert(quickBox.y + quickBox.height <= 840, "the composer's menu opens upwards, inside the window");
  await page.locator('[data-quick="q1"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_send" && c.args.text === "npm test"));
  assert.equal(await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "quick_command_send" && c.args.sessionId === "chatty").length), 0);
  // Switching a running chat to the terminal asks, stops, saves the view and
  // starts it again in the terminal.
  await page.locator(".crumb--session").click();
  await page.locator('.menu [data-menu-act="view"]').click();
  await page.locator(".modal", { hasText: "The agent stops and resumes in Terminal" }).getByRole("button", { name: "Switch" }).click();
  await page.locator("#terminal-host").waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_start" && c.args.id === "chatty"));
  const switched = await page.evaluate(() => window.checkCalls.filter((c) => ["session_stop", "session_view", "session_start"].includes(c.cmd) && c.args.id === "chatty").map((c) => [c.cmd, c.args.view]));
  assert.deepEqual(switched, [["session_stop", undefined], ["session_view", "terminal"], ["session_start", undefined]]);
  assert.equal(await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "chat_history" && c.args.id === "chatty").length), 1, "history is read once");
  // Stopped in the terminal, it stays a terminal: what it printed is still
  // there, under a line saying it stopped.
  await page.evaluate(() => window.emitTauri("terminal:data", { id: "chatty", data: "working…" }));
  await page.evaluate(() => {
    window.mockSessions.find((item) => item.id === "chatty").running = false;
    window.emitTauri("terminal:exit", { id: "chatty", cause: "stopped", code: 0 });
  });
  await page.waitForFunction(() => document.querySelector("#terminal-host .xterm-rows")?.textContent.includes("session stopped"));
  assert.equal(await page.locator("#terminal-host").count(), 1);
  assert.equal(await page.locator(".chat-slot--readonly").count(), 0);
  // Put to sleep, a session says so wherever it shows, not just "Closed".
  await page.evaluate(() => {
    window.mockSessions.push({ id: "dozy", project_id: "project", title: "Dozy", agent: "claude", provider_id: "p-dozy", started: true, running: false, pinned: false, review_of: null });
    window.emitTauri("terminal:exit", { id: "dozy", cause: "hibernated", code: 0 });
  });
  await goHome();
  await pickRow("project");
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.line-item[data-menu-session="dozy"]', { hasText: "sleep" }).waitFor();
  // Opened after a restart, a stopped session shows its saved output as a
  // terminal; only one with next to nothing saved shows its conversation.
  await page.evaluate(() => {
    for (const [id, title] of [["busy", "Email integration"], ["quiet", "Spike"]]) {
      window.mockSessions.push({ id, project_id: "project", title, agent: "claude", provider_id: `p-${id}`, started: true, running: false, pinned: false, review_of: null });
    }
  });
  await goHome();
  await page.locator('[data-open="busy"]').first().click();
  await page.waitForFunction(() => document.querySelector("#terminal-host .xterm-rows")?.textContent.includes("Pushed to main as 0fc2782"));
  assert.equal(await page.locator(".chat-slot--readonly").count(), 0);
  await goHome();
  await page.locator('[data-open="quiet"]').first().click();
  await page.locator(".ask-box--paused").waitFor();
  await page.locator(".chat-slot--readonly .chat").waitFor();
  assert.equal(await page.locator(".chat-slot--readonly .composer").isVisible(), false);
  // With the chat off, that session is a terminal too.
  const switchChat = async (on) => {
    await page.locator('.sidebar [data-action="settings"]').click();
    await page.locator('[data-settings-section="Agents"]').click();
    await page.locator('[data-pref-toggle="chat_view"]').click();
    await page.waitForFunction((value) => window.savedSettings.chat_view === value, on);
    await page.locator('[data-action="close-settings"]').click();
  };
  await switchChat(false);
  await page.locator("#terminal-host").waitFor();
  assert.equal(await page.locator('.chat-slot').count(), 0);
  await switchChat(true);

  // ---------------------------------------------------------- approvals inbox --
  // Two chat sessions ask — one never opened in this window — and a terminal
  // session waits: one inbox, newest first, answered in place, in step with
  // the chat's own card.
  await page.evaluate(() => {
    window.mockSessions.push(
      { id: "chat-a", project_id: "project", title: "Ship the release", agent: "claude", provider_id: "pa", started: true, running: true, pinned: false, review_of: null, view: "chat" },
      { id: "chat-b", project_id: "other", title: "Migrate the database", agent: "codex", provider_id: "pb", started: true, running: true, pinned: false, review_of: null, view: "chat" },
    );
  });
  await goHome();
  await page.locator('[data-open="chat-a"]').first().click();
  const chatA = page.locator('.chat[data-chat="chat-a"]');
  await chatA.waitFor();
  const emitTo = (id, events) => page.evaluate(([target, list]) => list.forEach((event) => window.emitTauri("chat:event", { id: target, event })), [id, events]);
  await emitTo("chat-a", [{ type: "turn_started" }, { type: "approval", request: "r10", kind: "command", title: "Run `npm run release`", detail: "npm run release -- --tag next", always: true }]);
  await page.waitForTimeout(20);
  await emitTo("chat-b", [{ type: "turn_started" }, { type: "approval", request: "r20", kind: "edit", title: "Edit db/migrate.sql", detail: "--- a/db/migrate.sql\n+++ b/db/migrate.sql\n@@ -1 +1,2 @@\n ALTER TABLE users ADD COLUMN code text;\n+CREATE INDEX users_code ON users (code);", always: false }]);
  // The inbox opens over the chat.
  await page.keyboard.press(`${primary}+Alt+a`);
  await inbox.waitFor();
  const rows = inbox.locator(".inbox-row");
  await rows.nth(2).waitFor();
  assert.equal(await rows.count(), 3);
  const places = await rows.locator(".inbox-row__session").allTextContents();
  assert.deepEqual(places, ["Migrate the database", "Ship the release", "Fix login"], "newest first");
  const rowA = rows.filter({ hasText: "Ship the release" });
  const rowB = rows.filter({ hasText: "Migrate the database" });
  const rowTerminal = rows.filter({ hasText: "Fix login" });
  assert.equal((await rowB.locator(".inbox-row__project").textContent()).trim(), "Other");
  assert.equal(await rowA.locator("[data-inbox-answer]").count(), 3, "Allow, Allow for session, Deny");
  assert.equal(await rowB.locator("[data-inbox-answer]").count(), 2, "no session-wide answer offered");
  // A terminal session can only be opened: it answers in its own terminal.
  assert.equal(await rowTerminal.locator("[data-inbox-answer]").count(), 0);
  await rowTerminal.locator(".inbox-row__hint", { hasText: "answered in its own terminal" }).waitFor();
  await rowTerminal.locator("[data-inbox-open]").waitFor();
  // The short detail expands to the whole of it.
  assert.equal(await rowB.locator(".inbox-row__full").count(), 0);
  await rowB.locator("[data-inbox-expand]").click();
  await rowB.locator(".inbox-row__full", { hasText: "CREATE INDEX users_code" }).waitFor();
  assert.equal(await rowB.locator("[data-inbox-expand]").getAttribute("aria-expanded"), "true");
  if (shots) {
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${shots}/inbox-${theme}.png` });
    }
    await paint("light");
  }
  // Allow from the inbox: busy here and on the chat's card until resolved.
  await rowA.locator('[data-inbox-answer="allow"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_answer" && c.args.id === "chat-a"));
  assert.deepEqual(await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "chat_answer").at(-1).args), { id: "chat-a", request: "r10", decision: "allow" });
  assert(await rowA.locator('[data-inbox-answer="allow"]').isDisabled(), "busy until resolved");
  assert(await chatA.locator('.approval [data-chat-answer="allow"]').isDisabled(), "the chat's card is busy too");
  await emitTo("chat-a", [{ type: "approval_resolved", request: "r10" }]);
  await rowA.waitFor({ state: "detached" });
  await chatA.locator(".approval--resolved", { hasText: "Allowed" }).waitFor();
  assert.equal(await rows.count(), 2);
  // The keyboard reaches the rows; Esc closes the inbox.
  await inbox.focus();
  // WebKit on macOS tabs to buttons only with Option, as Safari does unless
  // full keyboard access is on.
  await page.keyboard.press(process.env.CONVOY_TEST_ENGINE === "webkit" ? "Alt+Tab" : "Tab");
  assert(await page.evaluate(() => !!document.activeElement?.closest(".inbox")), "Tab moves into the inbox");
  await page.keyboard.press("Escape");
  await inbox.waitFor({ state: "detached" });
  // The palette has it, and so does a shortcut.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("Needs you");
  await page.locator(".palette__row", { hasText: "Needs you…" }).first().waitFor();
  await page.keyboard.press("Enter");
  await inbox.waitFor();
  await page.keyboard.press("Escape");
  await inbox.waitFor({ state: "detached" });
  await page.keyboard.press(`${mod}+Alt+a`);
  await inbox.waitFor();
  // Open goes to a session this window had never shown, its card waiting.
  await rowB.locator("[data-inbox-open]").click();
  await inbox.waitFor({ state: "detached" });
  const chatB = page.locator('.chat[data-chat="chat-b"]');
  await chatB.locator(".approval", { hasText: "db/migrate.sql" }).waitFor();
  // Denied from the card: the inbox follows.
  await chatB.locator('[data-chat-answer="deny"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "chat_answer" && c.args.id === "chat-b" && c.args.decision === "deny"));
  await emitTo("chat-b", [{ type: "approval_resolved", request: "r20" }]);
  await goHome();
  await page.locator(".home__head :is(h1, h2)", { hasText: /decisions? waits? for you/ }).waitFor();
  assert.equal(await page.locator(".home-row", { hasText: "db/migrate.sql" }).count(), 0, "what is answered no longer waits");

  // Every string the inbox shows has its Russian.
  const ru = (await import("../src/locales/ru.js")).default.strings;
  const { readFile } = await import("node:fs/promises");
  const inboxSource = await readFile(new URL("../src/views-inbox.js", import.meta.url), "utf8");
  const keys = [...inboxSource.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]);
  keys.push("Needs you…", "What the agents are waiting on you for, in every project");
  assert(keys.length > 15, "the inbox's strings were found");
  assert.deepEqual(keys.filter((key) => !(key in ru)), [], "untranslated inbox strings");

  // ------------------------------------------------------------ helpers --
  // Any session can start helpers, with nothing to choose for it in the New
  // session sheet; a supervisor is chosen there. Helpers nest under it in the sidebar, show as live cards in its chat,
  // and as a menu in its terminal's header.
  await pickRow("project");
  await page.locator('.sidebar [data-action="new-session"]').click();
  await pickIn("attach", "more~");
  const supervisorToggle = page.locator('.modal [data-toggle="supervisor"]');
  await supervisorToggle.waitFor();
  assert.equal(await supervisorToggle.getAttribute("aria-pressed"), "false", "not a supervisor unless asked");
  assert.equal(await page.locator('.modal [data-toggle="manager"]').count(), 0, "helpers need no choice");
  await supervisorToggle.click();
  assert.equal(await page.locator('.modal [data-toggle="supervisor"]').getAttribute("aria-pressed"), "true");
  if (shots) await page.screenshot({ path: `${shots}/new-session-supervisor.png` });
  await page.locator("#draft-title").fill("Lead the refactor");
  await page.locator('[data-action="start-more-done"]').click();
  await pickIn("agent", "agent~claude");
  await start.locator('[data-compose-set="view~chat"]').click();
  await page.locator("#start-prompt").fill("Lead the others");
  await page.locator('[data-action="start-send"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_create" && c.args.manager === true && c.args.title === "Lead the refactor"));
  await page.locator('.tab-item--selected[data-tab-open="lead"]').waitFor();
  // Two helpers appear, as the backend says after a spawn.
  await page.evaluate(() => {
    window.mockSessions.push(
      { id: "helper-1", project_id: "project", parent_id: "lead", title: "Write parser tests", agent: "codex", provider_id: "", started: true, running: true, pinned: false, review_of: null, view: "chat", branch: "convoy/parser-tests-1a2b3c" },
      { id: "helper-2", project_id: "project", parent_id: "lead", title: "Update the changelog", agent: "claude", provider_id: "p9", started: true, running: true, pinned: false, review_of: null, view: "chat" },
    );
    window.emitTauri("session:spawned", { id: "helper-2", parent: "lead" });
  });
  // The manager's chat: one card per helper, updated by the helpers' events.
  const leadChat = page.locator('.chat[data-chat="lead"]');
  await leadChat.locator(".helper-card").nth(1).waitFor();
  assert.equal(await leadChat.locator(".helper-card").count(), 2);
  const cardOne = leadChat.locator('.helper-card[data-helper="helper-1"]');
  assert.equal(await cardOne.locator(".helper-card__title").textContent(), "Write parser tests");
  await cardOne.locator(".helper-card__status", { hasText: "Working" }).waitFor();
  const emitHelper = (events) => page.evaluate((list) => list.forEach((event) => window.emitTauri("chat:event", { id: "helper-1", event })), events);
  await emitHelper([{ type: "turn_started" }, { type: "approval", request: "h1", kind: "command", title: "Run `cargo test`", detail: "cargo test", always: true }]);
  await leadChat.locator('.helper-card--waiting[data-helper="helper-1"] .helper-card__status', { hasText: "Waiting for you" }).waitFor();
  await emitHelper([{ type: "approval_resolved", request: "h1" }, { type: "text_done", id: "m1", text: "Added 6 tests; all pass." }, { type: "turn_ended", usage: { input: 1, output: 1, cache_read: 0, cache_write: 0 }, error: null }]);
  await cardOne.locator(".helper-card__status", { hasText: "Idle" }).waitFor();
  await leadChat.locator(".helpers__count", { hasText: "2 · 1 working" }).waitFor();
  if (shots) {
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/helpers-${theme}.png` });
    }
    await paint("light");
  }
  // Open goes to the helper, whose chat leads back to its manager.
  await cardOne.locator(".helper-card__open").click();
  const helperChat = page.locator('.chat[data-chat="helper-1"]');
  await helperChat.locator(".helpers--of .helpers__parent", { hasText: "Lead the refactor" }).waitFor();
  await helperChat.locator(".helpers__parent").click();
  await page.locator('.tab-item--selected[data-tab-open="lead"]').waitFor();
  // Shown as a terminal, the manager's helpers are among its tools.
  await page.evaluate(() => {
    Object.assign(window.mockSessions.find((item) => item.id === "lead"), { view: "terminal", running: false, started: true });
    window.emitTauri("session:spawned", { id: "helper-2", parent: "lead" });
  });
  await openTool("skills");
  await page.locator(".tools [data-open]").nth(1).waitFor();
  assert.equal(await page.locator(".tools [data-open]").count(), 2);
  if (shots) await page.waitForTimeout(200), await page.screenshot({ path: `${shots}/helpers-tool.png` });
  await page.locator('.tools [data-open="helper-2"]', { hasText: "Working" }).click();
  await page.locator('.tab-item--selected[data-tab-open="helper-2"]').waitFor();
  // The manager's activity names its helpers.
  await page.evaluate(() => window.activity.unshift(
    { id: "h2", at: new Date().toISOString(), kind: "done", session_id: "lead", title: "Lead the refactor", detail: "Helper finished: Write parser tests", project_id: "project", project: "Example" },
    { id: "h1", at: new Date(Date.now() - 1000).toISOString(), kind: "started", session_id: "lead", title: "Lead the refactor", detail: "Started helper: Write parser tests", project_id: "project", project: "Example" },
  ));
  await page.keyboard.press(`${primary}+Shift+a`);
  const feed = page.locator(".activity-feed");
  await feed.locator(".activity__title", { hasText: "helper finished" }).waitFor();
  await feed.locator(".activity__title", { hasText: "started helper" }).waitFor();
  assert.equal(await feed.locator(".activity", { hasText: "started helper" }).locator(".activity__meta").textContent(), "Example · Write parser tests");
  await page.keyboard.press("Escape");
  await feed.waitFor({ state: "detached" });
  // Every string the helpers show has its Russian.
  const helpersSource = await readFile(new URL("../src/views-helpers.js", import.meta.url), "utf8");
  const helperKeys = [...helpersSource.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]);
  helperKeys.push("Working", "Waiting for you", "Idle", "Closed", "Starting", "Helper", "Supervisor", "Supervises the other sessions", "Sessions know about each other", "wrote to a session",
    "started helper", "helper finished", "helper failed", "helper stopped");
  assert.deepEqual(helperKeys.filter((key) => !(key in ru)), [], "untranslated helper strings");
  assert("helper" in (await import("../src/locales/ru.js")).default.plurals, "helper has its Russian plural");

  // ---------------------------------------------------------- automations --
  // A project's Automations tab: empty, then one made in the editor, listed
  // with its schedule, next and last run; switched off and on, run now,
  // edited and deleted.
  await pickRow("project");
  await page.locator('[data-tab="automations"]').click();
  const autoEmpty = page.locator(".none");
  await autoEmpty.getByText("No automations yet").waitFor();
  if (shots) await page.screenshot({ path: `${shots}/automations-empty.png` });
  await page.locator('.header [data-auto="new"]').click();
  const editor = page.locator('.modal[aria-label="New automation"]');
  await editor.waitFor();
  // Weekdays at nine until told otherwise, with the next runs shown.
  assert.equal(await editor.locator('[data-set="auto-kind"][data-value="weekdays"]').getAttribute("aria-pressed"), "true");
  await editor.locator(".auto-preview li").nth(2).waitFor();
  await editor.locator("#auto-title").fill("Morning triage");
  await editor.locator("#auto-prompt").fill("Triage the new issues and summarise them.");
  await editor.locator('[data-auto-day="sat"]').click();
  assert.equal(await editor.locator('[data-auto-day="sat"]').getAttribute("aria-pressed"), "true");
  assert.equal(await editor.locator("#auto-title").inputValue(), "Morning triage", "a click keeps what was typed");
  await editor.locator("#auto-at").fill("07:30");
  // No day at all is refused, live.
  for (const day of ["mon", "tue", "wed", "thu", "fri", "sat"]) await editor.locator(`[data-auto-day="${day}"]`).click();
  await editor.locator(".auto-preview__error", { hasText: "Pick at least one day." }).waitFor();
  for (const day of ["mon", "tue", "wed", "thu", "fri", "sat"]) await editor.locator(`[data-auto-day="${day}"]`).click();
  await editor.locator(".auto-preview li").nth(2).waitFor();
  await editor.locator('[data-toggle="auto-worktree"]').click();
  assert.equal(await editor.locator('[data-toggle="auto-catchup"]').getAttribute("aria-pressed"), "true", "catch-up is on by default");
  assert.equal(await editor.locator("#auto-retries").inputValue(), "0", "no retries unless asked");
  await editor.locator("#auto-retries").selectOption("2");
  if (shots) {
    // Tall enough to show the whole sheet.
    await page.setViewportSize({ width: 1280, height: 1080 });
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/automation-editor-${theme}.png` });
    }
    await paint("light");
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  await editor.locator('[data-action="automation-save"]').click();
  await editor.waitFor({ state: "detached" });
  const created = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "automation_save").at(-1).args.input);
  assert.deepEqual(
    { ...created, model: undefined, effort: undefined },
    {
      id: null, project_id: "project", title: "Morning triage", prompt: "Triage the new issues and summarise them.",
      agent: "claude", model: undefined, effort: undefined, profile_id: null, view: "terminal", worktree: true,
      schedule: { kind: "weekdays", at: "07:30", days: ["mon", "tue", "wed", "thu", "fri", "sat"] },
      enabled: true, catch_up: true, retries: 2, skills: [],
    },
  );
  const autoRow = page.locator('.auto-row[data-automation="auto1"]');
  await autoRow.waitFor();
  assert.equal(await autoRow.locator(".setting__title").textContent(), "Morning triage");
  const scheduleLine = (await autoRow.locator(".setting__hint").textContent()).replace(/\s+/g, " ").trim();
  assert.match(scheduleLine, /^Mon, Tue, Wed, Thu, Fri, Sat at 07:30.*, next in 1 h\./);
  assert.match(await autoRow.locator(".setting__hint span[title]").getAttribute("title"), /\d/, "the exact time on hover");
  await autoRow.locator(".setting__hint", { hasText: "Never run" }).waitFor();
  // A run finished: its result, and a link to its session.
  await page.evaluate(() => {
    window.automations[0].last_run = { at: Math.floor(Date.now() / 1000) - 600, session_id: "builder", status: "done" };
    window.emitTauri("automation:changed", "auto1");
  });
  await autoRow.locator(".setting__hint", { hasText: "Done" }).waitFor();
  // Switched off: paused, no next run; and on again.
  await autoRow.locator('[data-toggle="auto-enabled:auto1"]').click();
  await page.locator(".auto-row--off", { hasText: "paused" }).waitFor();
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "automation_enable" && c.args.id === "auto1" && c.args.enabled === false)));
  await page.locator('[data-toggle="auto-enabled:auto1"]').click();
  await page.locator('.auto-row:not(.auto-row--off)[data-automation="auto1"]').waitFor();
  // Run now: a toast, and the row says it is running until it is not.
  await autoRow.locator('[data-auto="run"]').click();
  await page.locator(".toast", { hasText: "Started Morning triage" }).waitFor();
  await autoRow.locator('[data-auto="run"][disabled]', { hasText: "Running…" }).waitFor();
  await page.evaluate(() => {
    Object.assign(window.automations[0], { running: false, last_run: { ...window.automations[0].last_run, status: "done" } });
    window.emitTauri("automation:finished", { id: "auto1", title: "Morning triage", project_id: "project", session_id: "builder", status: "done", note: "" });
  });
  await page.locator(".toast", { hasText: "Automation finished: Morning triage" }).waitFor();
  await autoRow.locator('[data-auto="run"]:not([disabled])').waitFor();
  // Two more, for the list's look.
  await page.evaluate(() => {
    window.automations.push(
      { id: "auto2", project_id: "project", title: "Dependency check", prompt: "Look for outdated dependencies and open a PR.", agent: "codex", model: "", effort: "", profile_id: null, view: "terminal", worktree: true, schedule: { kind: "every", hours: 6, from: "09:00" }, enabled: true, catch_up: false, history: [], last_run: { at: Math.floor(Date.now() / 1000) - 7200, session_id: "nowhere", status: "failed", note: "Stopped before it finished." }, running: false },
      { id: "auto3", project_id: "project", title: "Weekly release notes", prompt: "Draft release notes from this week's merged PRs.", agent: "claude", model: "", effort: "", profile_id: null, view: "chat", worktree: false, schedule: { kind: "weekdays", at: "17:00", days: ["fri"] }, enabled: false, catch_up: true, history: [], last_run: { at: Math.floor(Date.now() / 1000) - 86400 * 3, session_id: "builder", status: "skipped", note: "Still running" }, running: false },
    );
    window.emitTauri("automation:changed", "");
  });
  await page.locator('.auto-row[data-automation="auto3"]').waitFor();
  assert.match((await page.locator('.auto-row[data-automation="auto2"] .setting__hint').textContent()).replace(/\s+/g, " "), /Every 6 hours from 09:00/);
  assert.match((await page.locator('.auto-row[data-automation="auto3"] .setting__hint').textContent()).replace(/\s+/g, " "), /Fri at 05:00 PM|Fri at 17:00/);
  if (shots) {
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/automations-${theme}.png` });
    }
    await paint("light");
  }
  // Edit: the editor opens filled in; a new schedule is sent as one.
  await page.locator('.auto-row[data-automation="auto1"] [data-auto="edit"]').click();
  const editEditor = page.locator('.modal[aria-label="Edit automation"]');
  await editEditor.waitFor();
  assert.equal(await editEditor.locator("#auto-title").inputValue(), "Morning triage");
  assert.equal(await editEditor.locator('[data-toggle="auto-worktree"]').getAttribute("aria-pressed"), "true");
  await editEditor.locator('[data-set="auto-kind"][data-value="every"]').click();
  await editEditor.locator("#auto-hours").selectOption("6");
  await editEditor.locator('[data-set="auto-agent"][data-value="codex"]').click();
  await editEditor.locator('[data-action="automation-save"]').click();
  await editEditor.waitFor({ state: "detached" });
  const edited = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "automation_save").at(-1).args.input);
  assert.deepEqual([edited.id, edited.agent, edited.schedule], ["auto1", "codex", { kind: "every", hours: 6, from: "09:00" }]);
  // A failed run waiting for its retry says when; the toast says so too.
  await page.evaluate(() => {
    Object.assign(window.automations.find((item) => item.id === "auto1"), {
      retries: 2, retry_at: Math.floor(Date.now() / 1000) + 60,
      last_run: { at: Math.floor(Date.now() / 1000), status: "failed", note: "The agent exited with code 3.", session_id: null },
    });
    window.emitTauri("automation:finished", { id: "auto1", title: "Morning triage", project_id: "project", session_id: "x", status: "failed", note: "The agent exited with code 3.", retry: 1, retries: 2 });
  });
  await page.locator(".toast", { hasText: "Trying again in a minute (1 of 2)" }).waitFor();
  await page.locator('.auto-row[data-automation="auto1"] .setting__hint', { hasText: "Failed · retrying in 1 min" }).waitFor();
  // The palette has both.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("New automation");
  await page.locator(".palette__row", { hasText: "New automation…" }).first().waitFor();
  await page.keyboard.press("Enter");
  await page.locator('.modal[aria-label="New automation"]').waitFor();
  await page.keyboard.press("Escape");
  // Delete asks first; the rows go.
  for (const id of ["auto1", "auto2", "auto3"]) {
    await page.locator(`.auto-row[data-automation="${id}"] [data-auto="delete"]`).click();
    await page.locator(".modal", { hasText: "Sessions it already started stay." }).locator('[data-action="confirm-generic"]').click();
    await page.locator(`.auto-row[data-automation="${id}"]`).waitFor({ state: "detached" });
  }
  await autoEmpty.waitFor();
  // Every string the automations show has its Russian.
  const autoSources = await Promise.all(["../src/views-automations.js", "../src/automations.js"].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  const autoKeys = autoSources.flatMap((source) => [...source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]));
  autoKeys.push("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun", "Running", "Done", "Failed", "Skipped", "Automations",
    "New automation…", "Run a prompt on a schedule in the current project", "The current project's scheduled prompts",
    "Automation finished: {title}", "Automation failed: {title}",
    "automation started", "automation finished", "automation failed",
    "Still running", "Stopped before it finished.", "Convoy closed while it ran.", "Its last run is still going.",
    "Pick at least one day.", "Pick a time as HH:MM.", "Pick between 1 and 24 hours.", "Give the automation a title.", "Write the prompt the agent runs.");
  assert(autoKeys.length > 60, "the automations' strings were found");
  assert.deepEqual(autoKeys.filter((key) => !(key in ru)), [], "untranslated automation strings");

  // --------------------------------------------------------------- skills --
  // Settings → Skills: empty with three templates, one added with a click,
  // one written in the editor (with a Markdown preview) and set automatic.
  // The New session sheet offers those that suit the agent, the automatic
  // one already picked, and sends what was picked; a chat's chip switches
  // a session's skills; deleting one asks first.
  const bothThemes = async (name) => {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/${name}-${theme}.png` });
    }
    await paint("light");
  };
  await page.locator('[data-action="settings"]').first().click();
  await page.locator('[data-settings-section="Skills"]').click();
  await page.locator(".skill-empty", { hasText: "No skills yet" }).waitFor();
  assert.equal(await page.locator(".skill-template").count(), 4);
  await bothThemes("skills-empty");
  await page.locator('.skill-template[data-skill-template="tests"]').click();
  await page.locator(".skill-row", { hasText: "Write tests first" }).waitFor();
  const fromTemplate = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "skill_save").at(-1).args.input);
  assert.equal(fromTemplate.name, "Write tests first");
  assert.match(fromTemplate.body, /a test that fails/);
  assert.equal(await page.locator(".skill-template").count(), 3, "an added template is no longer offered");

  await page.locator('[data-skill="new"]').first().click();
  const skillEditor = page.locator('.modal[aria-label="New skill"]');
  await skillEditor.waitFor();
  await skillEditor.locator("#skill-name").fill("Pineapple sign-off");
  await skillEditor.locator("#skill-description").fill("A visible check that skills reach the agent");
  await skillEditor.locator("#skill-body").fill("Always end your reply with the word **PINEAPPLE**.");
  await skillEditor.locator('[data-toggle="skill-auto"]').click();
  await skillEditor.locator('[data-skill="preview"]').click();
  await skillEditor.locator(".skill-preview strong", { hasText: "PINEAPPLE" }).waitFor();
  await skillEditor.locator('[data-skill="write"]').click();
  assert.equal(await skillEditor.locator("#skill-body").inputValue(), "Always end your reply with the word **PINEAPPLE**.", "the preview keeps what was written");
  await bothThemes("skill-editor");
  await skillEditor.locator('[data-skill="save"]').click();
  await skillEditor.waitFor({ state: "detached" });
  const written = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "skill_save").at(-1).args.input);
  assert.deepEqual(written, { id: null, name: "Pineapple sign-off", description: "A visible check that skills reach the agent", body: "Always end your reply with the word **PINEAPPLE**.", project_id: null, agents: "both", auto: true, roles: null, projects: null });
  // A Codex-only one in this project, for the agent filter.
  await page.locator('[data-skill="new"]').first().click();
  await page.locator("#skill-name").fill("Codex review style");
  await page.locator("#skill-body").fill("Review like a senior engineer.");
  await page.locator('[data-set="skill-agents"][data-value="codex"]').click();
  await page.locator("#skill-project").selectOption("project");
  await page.locator('[data-skill="save"]').click();
  await page.locator(".skill-row", { hasText: "Codex review style" }).waitFor();
  const codexOnly = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "skill_save").at(-1).args.input);
  assert.deepEqual([codexOnly.agents, codexOnly.project_id, codexOnly.auto], ["codex", "project", false]);
  await page.locator(".skill-row", { hasText: "Pineapple sign-off" }).locator(".skill-tag--auto").waitFor();
  await page.locator(".skill-row", { hasText: "Codex review style" }).locator(".skill-tag", { hasText: "Example" }).waitFor();
  await bothThemes("skills-settings");

  // The agents' own skills: picked, for chosen projects and roles.
  await page.locator('[data-skill="import"]').first().click();
  await page.locator(".modal", { hasText: "Import skills from your agents" }).waitFor();
  // Ticking a skill keeps the list where it was scrolled.
  const listTop = await page.evaluate(() => {
    const list = document.querySelector('[data-scroll="skill-import"]');
    list.scrollTop = list.scrollHeight;
    return list.scrollTop;
  });
  assert(listTop > 0, "the list scrolls");
  await page.locator('[data-import-pick="/home/me/.agents/skills/guard/SKILL.md"]').click();
  assert.equal(await page.evaluate(() => document.querySelector('[data-scroll="skill-import"]').scrollTop), listTop, "the list keeps its place");
  await page.locator('[data-import-pick="/home/me/.agents/skills/guard/SKILL.md"]').click();
  await page.locator('[data-import-pick="/home/me/.claude/skills/eskhata-qa/SKILL.md"]').click();
  // The search narrows the list by name, description or source.
  await page.locator("#skill-import-search").fill("eskhata");
  assert.deepEqual(await page.locator(".import-row:not(.import-row--project) .import-row__name").evaluateAll((rows) => rows.map((row) => row.firstChild.textContent.trim())), ["eskhata-qa"]);
  await page.locator("#skill-import-search").fill("");
  await page.locator('[data-import-scope="chosen"]').click();
  await page.locator('[data-import-project="project"]').click();
  await page.locator('[data-import-role="qa"]').click();
  if (shots) await page.waitForTimeout(300), await page.screenshot({ path: `${shots}/skill-import.png` });
  await page.locator('.modal [data-skill="import-run"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "skills_import"
    && c.args.paths.length === 1 && c.args.paths[0].endsWith("eskhata-qa/SKILL.md")
    && c.args.projects.includes("project") && c.args.roles.includes("qa") && c.args.roles.includes("build")));
  await page.locator(".toast", { hasText: "Imported 1 skill" }).waitFor();
  const ids = await page.evaluate(() => Object.fromEntries(window.skills.map((item) => [item.name, item.id])));
  await page.locator('[data-action="close-settings"]').click();

  // New session: the automatic skill is picked already; Codex's own only
  // shows for Codex; what is picked is sent.
  await pickRow("project");
  await page.locator('.sidebar [data-action="new-session"]').click();
  await pickIn("agent", "agent~claude");
  await start.locator('[data-compose-set="view~terminal"]').click();
  // The skills, behind the plus: opened, they stay open while picking.
  const openSkills = async () => {
    await start.locator('[data-compose="attach~new"]').click();
    await page.locator('.menu--compose [data-compose="skills~new"]').click();
  };
  const offers = (name) => page.locator(`.menu--compose [data-compose-set="skill~${ids[name]}"]`);
  await openSkills();
  await offers("Pineapple sign-off").waitFor();
  assert.equal(await offers("Pineapple sign-off").getAttribute("aria-checked"), "true", "automatic skills are preselected");
  assert.equal(await offers("Write tests first").getAttribute("aria-checked"), "false");
  assert.equal(await offers("Codex review style").count(), 0, "a Codex skill is not offered for Claude");
  await offers("Write tests first").click();
  await page.keyboard.press("Escape");
  await pickIn("agent", "agent~codex");
  await openSkills();
  await offers("Codex review style").waitFor();
  assert.equal(await offers("Write tests first").getAttribute("aria-checked"), "true", "a pick survives a change of agent when it still applies");
  await page.keyboard.press("Escape");
  await pickIn("agent", "agent~claude");
  await bothThemes("new-session-skills");
  await pickIn("attach", "more~");
  await page.locator("#draft-title").fill("Skilled session");
  await page.locator('[data-action="start-more-done"]').click();
  await page.locator('[data-action="start-send"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_create" && c.args.title === "Skilled session"));
  const createdWith = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "session_create").at(-1).args.skills);
  assert.deepEqual(createdWith, [ids["Pineapple sign-off"], ids["Write tests first"]]);

  // A chat's skills, switched on and off beside it.
  await page.evaluate(() => {
    (window.chatHistory ??= {})["pairing"] = [{ type: "user", id: "k1", text: "Pair with me on the parser." }, { type: "text_done", id: "k2", text: "Sure — where should we start?" }];
    window.mockSessions.push({ id: "pairing", project_id: "project", title: "Pair on the parser", agent: "claude", provider_id: "p7", started: true, running: false, pinned: false, review_of: null, view: "chat", skills: [] });
  });
  await goHome();
  await page.locator('[data-open="pairing"]').first().click();
  await page.locator('[data-compose="attach~pairing"]').click();
  await page.locator('.menu--compose [data-action="skills-menu"]').click();
  const skillsTool = page.locator(".tools__body");
  const pineapple = skillsTool.locator(`[data-skill-toggle="${ids["Pineapple sign-off"]}"]`);
  await pineapple.waitFor();
  assert.equal(await skillsTool.locator("[data-skill-toggle]").count(), 2, "only Claude's and both agents' skills");
  await skillsTool.getByText("next starts").waitFor();
  assert.equal(await pineapple.getAttribute("aria-pressed"), "false");
  await pineapple.click();
  await page.waitForFunction((id) => window.checkCalls.some((c) => c.cmd === "session_skills" && c.args.id === "pairing" && c.args.skills.join() === id), ids["Pineapple sign-off"]);
  await skillsTool.locator('[data-skill-toggle][aria-pressed="true"]').waitFor();
  await bothThemes("chat-skills");
  await pineapple.click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "session_skills").at(-1).args.skills.length === 0);
  await page.locator('.workbench__bar [data-tool="toggle"]').click();

  // The palette reaches both; delete asks first and the row goes.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("New skill");
  await page.locator(".palette__row", { hasText: "New skill…" }).first().waitFor();
  await page.keyboard.press("Enter");
  await page.locator('.modal[aria-label="New skill"]').waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("Skills…");
  await page.locator(".palette__row", { hasText: "Skills…" }).first().click();
  await page.locator(".skill-row", { hasText: "Codex review style" }).waitFor();
  await page.locator(".skill-row", { hasText: "Codex review style" }).locator('[data-skill="delete"]').click();
  await page.locator(".modal", { hasText: "It comes off every session" }).locator('[data-action="confirm-generic"]').click();
  await page.locator(".skill-row", { hasText: "Codex review style" }).waitFor({ state: "detached" });
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "skill_delete")));
  await page.locator('[data-action="close-settings"]').click();

  // Every string the skills show has its Russian.
  const skillSources = await Promise.all(["../src/views-skills.js", "../src/skills.js"].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  const skillKeys = skillSources.flatMap((source) => [...source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]));
  // The starter templates' names, descriptions and bodies, as written.
  const templateBlock = skillSources[0].slice(skillSources[0].indexOf("export const TEMPLATES"), skillSources[0].indexOf("];", skillSources[0].indexOf("export const TEMPLATES")));
  const templateTexts = [...templateBlock.matchAll(/(?:name|description|body): "((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
  assert.equal(templateTexts.length, 12, "four templates, each with a name, description and body");
  skillKeys.push("Skills", "Skills…", "New skill…", "Instructions you attach to sessions, tasks and automations", "Write instructions once and attach them to sessions",
    "All agents", "Give the skill a name.", "Write what the skill tells the agent.", "A skill with this name already exists.", "Pick Claude, Codex or both.");
  skillKeys.push(...templateTexts);
  assert(skillKeys.length > 50, "the skills' strings were found");
  assert.deepEqual(skillKeys.filter((key) => !(key.replace(/\\n/g, "\n") in ru)), [], "untranslated skill strings");
  assert(ru.skill === undefined && (await import("../src/locales/ru.js")).default.plurals.skill, "the count has its Russian forms");
  // ---------------------------------------------------------------- usage
  // While the first scan runs the page says so; the numbers arrive with the
  // event that follows it.
  await page.evaluate(() => { window.usageEmpty = true; window.usageScanning = true; document.querySelectorAll(".toast").forEach((node) => node.remove()); });
  await page.locator('.sidebar [data-action="limits"]').click();
  await page.locator('.limits [data-action="usage-page"]').click();
  await page.locator(".usage-empty", { hasText: "Reading transcripts" }).waitFor();
  await page.locator(".usage-status", { hasText: "Reading new transcript lines" }).waitFor();
  await page.evaluate(() => { window.usageEmpty = false; window.usageScanning = false; window.emitTauri("usage:updated", null); });
  await page.locator(".usage-tile").first().waitFor();
  assert.equal(await page.locator(".usage-tile").count(), 4);
  const lastUsage = () => page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args);
  assert.equal((await lastUsage()).days, 30);
  assert.equal(await page.locator(".usage-col").count(), 30);
  assert(await page.locator(".usage-bar--claude").count() > 20);
  assert(await page.locator(".usage-bar--codex").count() > 10);
  assert.equal(await page.locator("rect.usage-heat").count(), 84);
  // Antigravity, an ACP agent, is the third series, named after itself.
  assert(await page.locator(".usage-bar--acp").count() > 10);
  assert.deepEqual((await page.locator(".usage-legend__item").allTextContents()).map((text) => text.trim()), ["Claude", "Codex", "Antigravity"]);
  assert.match(await page.locator(".usage-tile", { hasText: "Estimated cost" }).textContent(), /\$\d/);
  await page.locator(".usage-notice", { hasText: "gpt-6-astra" }).waitFor();
  const usageModels = page.locator(".usage-card", { hasText: "By model" }).locator("tbody tr");
  assert.equal(await usageModels.count(), 4);
  assert.match(await usageModels.filter({ hasText: "gemini-3-pro" }).textContent(), /Antigravity/);
  assert.equal((await usageModels.filter({ hasText: "gpt-6-astra" }).locator("td").last().textContent()).trim(), "—");
  const usageProjects = page.locator(".usage-card", { hasText: "By project" }).locator("tbody tr");
  assert.deepEqual((await usageProjects.locator(".usage-table__name").allTextContents()).map((text) => text.trim()), ["Example", "Other", "No project"]);
  // A tooltip on hover, and on the heatmap too.
  await page.locator(".usage-col").nth(25).hover();
  const usageTip = page.locator(".usage-tip");
  await usageTip.waitFor({ state: "visible" });
  assert.match(await usageTip.textContent(), /Claude/);
  assert.match(await usageTip.textContent(), /Estimated cost/);
  await page.locator("rect.usage-heat").nth(80).hover();
  assert.match(await usageTip.textContent(), /tokens/);
  if (shots) {
    await page.setViewportSize({ width: 1280, height: 1240 });
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.locator(".usage-col").nth(22).hover();
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/usage-${theme}.png` });
      await page.locator('[data-scroll="usage"]').evaluate((node) => (node.scrollTop = node.scrollHeight));
      await page.mouse.move(5, 5);
      await page.waitForTimeout(100);
      await page.screenshot({ path: `${shots}/usage-tables-${theme}.png` });
      await page.locator('[data-scroll="usage"]').evaluate((node) => (node.scrollTop = 0));
    }
    await paint("light");
    await page.setViewportSize({ width: 1280, height: 840 });
  }
  await page.mouse.move(5, 5);
  // Range, project and agent each ask again.
  await page.locator('[data-usage-days="7"]').click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args.days === 7);
  await page.locator(".usage-col").nth(6).waitFor();
  assert.equal(await page.locator(".usage-col").count(), 7);
  await page.locator("#usage-project").selectOption("other");
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args.projectId === "other");
  await page.locator('[data-usage-agent="codex"]').click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args.agent === "codex");
  assert.deepEqual(await lastUsage(), { days: 7, projectId: "other", agent: "codex" });
  // One series: no legend box, and the colour stays Codex's.
  await page.locator('[data-usage-agent="codex"][aria-pressed="true"]').waitFor();
  await page.waitForFunction(() => !document.querySelector(".usage--refreshing"));
  assert.equal(await page.locator(".usage-legend").count(), 0);
  assert.equal(await page.locator(".usage-bar--claude").count(), 0);
  assert(await page.locator(".usage-bar--codex").count() > 0);
  // The chart's table twin.
  await page.locator("[data-usage-table]").click();
  assert.equal(await page.locator(".usage-card", { hasText: "Tokens per day" }).locator("tbody tr").count(), 7);
  await page.locator("[data-usage-table]").click();
  // Antigravity has a filter of its own.
  await page.locator('[data-usage-agent="acp:antigravity"]').click();
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args.agent === "acp:antigravity");
  await page.waitForFunction(() => !document.querySelector(".usage--refreshing") && document.querySelector('[data-usage-agent="acp:antigravity"][aria-pressed="true"]'));
  assert.equal(await page.locator(".usage-bar--codex").count(), 0);
  assert(await page.locator(".usage-bar--acp").count() > 0);
  await page.locator('[data-usage-agent=""]').click();
  await page.locator("#usage-project").selectOption("");
  await page.locator('[data-usage-days="30"]').click();
  await page.waitForFunction(() => { const a = window.checkCalls.filter((c) => c.cmd === "usage_stats").at(-1).args; return a.days === 30 && !a.projectId && !a.agent; });
  // The palette has it.
  await goHome();
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("Usage");
  await page.locator(".palette__row", { hasText: /^\s*Usage\s/ }).first().click();
  await page.locator(".usage-tile").first().waitFor();
  // Prices: from the notice to the editor; an edit saves, a model seen with
  // no price is one click to add, and the defaults come back.
  await page.locator(".usage-notice [data-settings-open]").click();
  await page.locator('.window__item[data-settings-section="Usage & limits"][aria-current="true"]').waitFor();
  const priceRows = page.locator(".usage-prices__table tbody tr");
  await priceRows.nth(1).waitFor();
  assert.equal(await priceRows.count(), 2);
  assert.equal(await page.locator("#price-0-input").inputValue(), "4");
  assert(await page.locator('[data-price-save="1"][disabled]').count());
  await page.locator("#price-0-input").fill("4.5");
  await page.locator(".usage-prices__dirty").waitFor();
  await page.locator('.usage-chip[data-price-add="gpt-6-astra"]').click();
  assert.equal(await priceRows.count(), 3);
  assert.equal(await page.locator("#price-2-model").inputValue(), "gpt-6-astra");
  await page.locator("#price-2-input").fill("1.25");
  await page.locator("#price-2-output").fill("10");
  if (shots) {
    for (const theme of ["light", "dark"]) {
      await paint(theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/usage-prices-${theme}.png` });
    }
    await paint("light");
  }
  await page.locator('[data-price-save="1"]').click();
  await page.locator(".toast", { hasText: "Prices saved" }).waitFor();
  const savedPrices = await page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "usage_prices_save").at(-1).args.prices);
  assert.equal(savedPrices.length, 3);
  assert.equal(savedPrices[0].input, 4.5);
  assert.deepEqual([savedPrices[2].model, savedPrices[2].input, savedPrices[2].output, savedPrices[2].cache_read], ["gpt-6-astra", 1.25, 10, null]);
  await page.locator('[data-price-save="1"][disabled]').waitFor();
  await page.locator('[data-price-remove="2"]').click();
  assert.equal(await priceRows.count(), 2);
  await page.locator('[data-price-reset="1"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "usage_prices_reset"));
  await page.waitForFunction(() => document.querySelectorAll(".usage-prices__table tbody tr").length === 1);
  await page.locator('[data-action="close-settings"]').click();
  // Every string the Usage page and the price editor show has its Russian.
  const usageSources = await Promise.all(["../src/views-usage.js", "../src/usage.js"].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  const usageKeys = usageSources.flatMap((source) => [...source.matchAll(/\bt\("((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]));
  usageKeys.push("Usage", "Usage prices", "Tokens and estimated cost by day, model and project", "Model", "Input", "Output", "Cache read", "Cache write", "Reasoning", "Total", "Estimated cost", "Cache write 5m", "Cache write 1h");
  assert(usageKeys.length > 50, "the usage strings were found");
  assert.deepEqual(usageKeys.filter((key) => !(key in ru)), [], "untranslated usage strings");
  for (const word of ["model", "request"]) assert(word in (await import("../src/locales/ru.js")).default.plurals, `${word} has its Russian plural`);

  // A session shows what its conversation spent; a fork continues a copy of
  // it in a new session, resumed at once.
  await page.keyboard.press(`${primary}+k`);
  await page.locator("#palette-input").fill("Fix login");
  await page.locator(".palette__row", { hasText: "Fix login" }).first().click();
  await page.locator('.workbench__bar .crumb--session', { hasText: "Fix login" }).waitFor();
  await page.locator('.workbench__bar [data-action="session-menu"]').first().click();
  await page.locator('.menu [data-menu-act="more"]').click();
  await page.locator('.menu [data-menu-act="spend"]', { hasText: "$3.40" }).waitFor();
  await page.keyboard.press("Escape");
  await sessionAct("fork");
  await page.locator('.workbench__bar .crumb--session', { hasText: "Fix login · fork" }).waitFor();
  await page.locator(".toast", { hasText: "The original is unchanged." }).waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_start" && c.args.id === "builder-fork"));
  // Checkpoints: what a turn changed, and going back to one.
  await openTool("back");
  await page.locator(".turns__row").nth(2).waitFor();
  assert.match(await page.locator(".turns__row").nth(1).textContent(), /Before: fix the token race/);
  await page.locator('.turns__row').first().locator('[data-action="turn-open"]').click();
  await page.locator(".turns__file", { hasText: "src/auth.rs" }).waitFor();
  await page.locator(".turns__patch .diff-line--add").first().waitFor();
  await page.locator('.turns__row').nth(1).locator('[data-action="turn-back"]').click();
  await page.locator(".turns__file", { hasText: "src/race.rs" }).waitFor();
  await page.locator('[data-action="turn-back-confirm"]').click();
  await page.locator(".toast", { hasText: "back at checkpoint 2" }).waitFor();
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "turn_restore" && c.args.number === 2 && c.args.id.startsWith("builder"))));
  await page.locator(".tools .turns__row").first().waitFor();
  // A session's pull request: find it, read a failed check's log, resolve
  // a comment, send the rest to the agent.
  await openTool("pr");
  await page.locator('[data-action="pr-find"]').click();
  await page.locator(".pr-check", { hasText: "CI / test" }).waitFor();
  await page.locator('.pr-check--failed [data-action="pr-log"]').click();
  await page.locator(".pr-check__log", { hasText: "E0308" }).waitFor();
  await page.locator('.pr-thread', { hasText: "Add a test" }).locator('[data-action="pr-resolve"]').click();
  await page.locator(".pr-thread", { hasText: "Add a test" }).waitFor({ state: "detached" });
  await page.locator('[data-action="pr-watch"]').click();
  await page.locator('[data-action="pr-watch"][aria-pressed="true"]').waitFor();
  await page.locator('[data-action="pr-send"]:not([disabled])', { hasText: "2" }).click();
  await page.locator(".toast", { hasText: "Sent to the agent" }).waitFor();
  const sent = await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "pr_send").args);
  assert.deepEqual([sent.checks, sent.threads], [["CI / test"], ["T1"]]);
  assert(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "pr_watch" && c.args.on === true)));
  // Closing a running session's tab puts its agent to sleep once it is not
  // working, so a forgotten session does not hold memory.
  await page.locator('.tab-item[data-tab-open="builder-fork"] [data-tab-close]').click();
  await page.locator('.tab-item[data-tab-open="builder-fork"]').waitFor({ state: "detached" });
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "session_hibernate" && c.args.id === "builder-fork"));
  // The app the session works on, run with a port of its own.
  await pickRow("project");
  await page.locator('.sidebar__list [data-open="builder"]').click();
  // Without Chrome it opens in the user's own browser.
  await page.evaluate(() => (window.browserHost = (cmd) => { if (cmd === "browser_open") throw "Google Chrome was not found. Install it, then try again."; }));
  await sessionAct("app");
  await page.locator(".run-bar", { hasText: "Running on http://localhost:41234/" }).waitFor();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "plugin:opener|open_url" && c.args.url === "http://localhost:41234/"));
  await page.locator('[data-run="stop"]').click();
  await page.locator(".run-bar", { hasText: "Not running" }).waitFor();
  // One that fails shows what it said.
  await page.evaluate(() => (window.previewExit = 1));
  await page.locator('[data-run="start"]').click();
  await page.locator(".run-bar__log", { hasText: "Missing script" }).waitFor();
  await page.locator(".run-bar", { hasText: "exit code 1" }).waitFor();
  await page.locator('.workbench__bar [data-tool="toggle"]').click();
  await page.evaluate(() => { window.previewExit = null; });
  // The session goes to another agent, in the same folder, with a brief.
  await sessionAct("handoff");
  await page.locator(".handoff__brief", { hasText: "You are taking over" }).waitFor();
  await page.locator("[data-handoff-agent]").selectOption("codex");
  await page.locator("[data-handoff-note]").fill("Finish the tests.");
  await page.locator('[data-action="handoff-go"]').click();
  await page.locator(".toast", { hasText: "Handed over" }).waitFor();
  const handed = await page.evaluate(() => window.checkCalls.find((c) => c.cmd === "session_handoff").args);
  assert.deepEqual([handed.agent, handed.note], ["codex", "Finish the tests."]);
  await sessionAct("view");
  await page.locator(".modal").getByRole("button", { name: "Switch" }).click();
  await page.locator(".composer__input").waitFor();
  // What goes on beside the work does not redraw the window under someone
  // typing; it follows once they pause.
  await page.waitForTimeout(700);
  assert(await page.evaluate(async () => {
    window.drawn = document.querySelector(".shell");
    for (let key = 0; key < 10; key += 1) {
      document.querySelector(".composer__input").dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      window.emitTauri("usage:updated", null);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return window.drawn.isConnected;
  }), "a figure from the background redrew the window while typing");
  await page.waitForFunction(() => !window.drawn.isConnected);
  await browserPanel(page);

  assert.equal(await page.locator(".toast--error").count(), 0);
  assert.deepEqual(await page.evaluate(() => [...window.unkeptScrollers]), [], "scrollers that lose their place on a re-render");
  assert.deepEqual(errors, []);
  assert.equal(await page.locator(".toast--error").count(), 0);
  if (process.env.CONVOY_TEST_SCREENSHOT) await page.screenshot({ path: process.env.CONVOY_TEST_SCREENSHOT });
  console.log("PASS: folder → builder → review → feedback; Linear MCP import → per-task model; sidebar menus; settled dialogs; settings page saves; chat session events, approval, composer and view switch; approvals inbox across sessions; manager sessions with nested helpers, live helper cards and the helpers menu; automations: editor, list, switch, run now, edit, delete; skills: templates, editor and preview, picker in New session, chat chip menu, delete; usage page: tiles, charts, tables, filters, tooltips, prices editor; checkpoints: turn changes and going back; pull requests: find, logs, resolve, watch, send; line comments to the agent; convoy.json for the team; Convoy as an MCP server; handing a session to another agent; preview; budgets; pasted keys; stages in convoy.json; dictation; no browser errors. IPC mocked.");
} finally {
  await browser?.close();
  await server.close();
}
