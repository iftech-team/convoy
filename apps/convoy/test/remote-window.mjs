import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";

// A window opened on another host (?remote=<id>): real DOM, mocked IPC. What
// the host would answer comes through `remote_invoke`; the app's own commands
// (`remote_status`, the plugins) are answered here.
const server = await createServer({ server: { host: "127.0.0.1", port: 1422, strictPort: true } });
await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CONVOY_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const calls = [];
    window.checkCalls = calls;
    const listeners = {};
    const callbacks = new Map();
    window.emitTauri = (event, payload) => (listeners[event] ?? []).forEach((handler) => callbacks.get(handler)?.({ event, id: 0, payload }));
    const settings = { theme: "light", default_view: "terminal", default_agent: "claude", font_size: 13, scrollback: 10000, claude_usage: false, notifications: false, keep_awake: "off", hibernate_minutes: 0, shortcuts: {} };
    window.approvals = [{ id: "builder", at: Date.now() - 5000, event: { type: "approval", request: "r1", kind: "command", title: "rm -rf build", detail: "" } }];
    const hosted = async (cmd, args) => {
      if (cmd === "chat_approvals") return window.approvals;
      if (cmd === "settings_read") return { ...settings, storage: "/srv/convoy" };
      if (cmd === "workspace_read") return { projects: [], sessions: [], running: [], storage: "/srv/convoy/workspace.json" };
      if (cmd === "remote_agent_states") return { builder: "waiting" };
      if (cmd === "project_open") return 1;
      if (["planning_read", "tasks_all", "profiles_read", "acp_agents_list", "acp_registry_list", "integrations_list", "automations_list", "skills_list", "activity_read", "chat_approvals", "quick_commands_read", "setup_checks", "limits_read", "pr_summaries"].includes(cmd)) return cmd === "limits_read" ? {} : [];
      return null;
    };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "remote-h1" }, currentWebview: { label: "remote-h1", windowLabel: "remote-h1" } },
      transformCallback: (callback) => { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") { (listeners[args.event] ??= []).push(args.handler); return args.handler; }
        if (cmd === "remote_status") return { state: "online", configured: true, deviceId: "me", hostEnabled: false, serverUrl: "http://relay", name: "me" };
        if (cmd === "remote_hosts") return [{ id: "h1", name: "Build server", kind: "server", version: "0.1.0", platform: "linux", online: true, last_seen: 0 }];
        if (cmd === "remote_invoke") return hosted(args.cmd, args.args);
        if (cmd === "remote_watch") return null;
        if (cmd.startsWith("plugin:")) return null;
        throw new Error(`Unmocked IPC: ${cmd}`);
      },
    };
  });
  await page.goto("http://127.0.0.1:1422/?remote=h1&name=Build%20server");
  await page.locator(".status__host", { hasText: "Server: Build server" }).waitFor();
  await page.locator(".status__host .relay-dot--on").waitFor();
  assert.equal(await page.title(), "Convoy — Build server");

  // Every call to the backend went to the host; none to this machine's own.
  const own = await page.evaluate(() => window.checkCalls.map((c) => c.cmd).filter((cmd) => !cmd.startsWith("plugin:") && !cmd.startsWith("remote_")));
  assert.deepEqual(own, []);
  const hostCalls = () => page.evaluate(() => window.checkCalls.filter((c) => c.cmd === "remote_invoke").map((c) => c.args.cmd));
  const first = await hostCalls();
  assert.ok(first.includes("workspace_read") && first.includes("remote_agent_states"), first.join());
  // Approvals asked before the window opened are waiting on the host.
  assert.ok(first.includes("chat_approvals"), first.join());
  await page.locator('.nav [data-action="home"]').click();
  await page.locator(".home h1", { hasText: "1 decision waits for you" }).waitFor();
  assert.ok(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "remote_invoke" && c.args.host === "h1")));

  // The host's own window runs the drivers; this one must not run them twice.
  await page.waitForTimeout(12000);
  const later = await hostCalls();
  for (const driver of ["monitor_tick", "pipeline_tick", "intake_tick", "keep_awake", "update_status", "macos_import_preview"]) {
    assert.ok(!later.includes(driver), `${driver} ran in a window on another host`);
  }
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "update_status"))));

  // A folder is a path on the host: typed, not picked.
  await page.locator('[data-action="open-folder"]').first().click();
  await page.locator(".modal #host-path").fill("/srv/projects/app");
  await page.locator('[data-action="host-path-ok"]').click();
  await page.waitForFunction(() => window.checkCalls.some((c) => c.cmd === "remote_invoke" && c.args.cmd === "project_open" && c.args.args.path === "/srv/projects/app"));
  assert.ok(!(await page.evaluate(() => window.checkCalls.some((c) => c.cmd === "plugin:dialog|open"))));

  // The host's event reaches the window; its own do not.
  await page.evaluate(() => window.emitTauri("remote:event", { name: "session:changed", payload: "" }));
  await page.waitForFunction(() => window.checkCalls.filter((c) => c.cmd === "remote_invoke" && c.args.cmd === "workspace_read").length > 1);

  // The host drops out of the relay's list and comes back: what was missed
  // meanwhile is read again, approvals included.
  const count = (cmd) => page.evaluate((name) => window.checkCalls.filter((c) => c.cmd === "remote_invoke" && c.args.cmd === name).length, cmd);
  const before = { workspace: await count("workspace_read"), approvals: await count("chat_approvals"), states: await count("remote_agent_states") };
  const host = (online) => ({ id: "h1", name: "Build server", kind: "server", version: "0.1.0", platform: "linux", online, last_seen: 0 });
  // It is answered from another device while the link is down.
  await page.evaluate(() => (window.approvals = []));
  await page.evaluate((offline) => window.emitTauri("remote:hosts", [offline]), host(false));
  await page.waitForTimeout(300);
  assert.equal(await count("workspace_read"), before.workspace, "nothing is read while the host is away");
  await page.evaluate((online) => window.emitTauri("remote:hosts", [online]), host(true));
  await page.waitForFunction((was) => window.checkCalls.filter((c) => c.cmd === "remote_invoke" && c.args.cmd === "chat_approvals").length > was, before.approvals);
  assert.ok((await count("workspace_read")) > before.workspace, "the workspace is read again");
  await page.locator('.nav [data-action="home"]').click();
  await page.locator(".home h1", { hasText: "No decision waits for you" }).waitFor();
  assert.ok((await count("remote_agent_states")) > before.states, "the agents' states are read again");
  assert.deepEqual(errors, []);
  console.log("PASS: a window on another host talks only to that host, runs no drivers, takes a folder as a path, follows the host's events, and reads everything again when the host comes back.");
} finally {
  await browser?.close();
  await server.close();
}
