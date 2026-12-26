// Where a window's calls and events go: its own backend, or another host's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTransport, staysLocal } from "../../src/transport-core.js";

/// A backend that records what it was asked and what it is listening for.
function backend(answers = {}) {
  const calls = [];
  const listeners = [];
  return {
    calls,
    listeners,
    tauriInvoke: async (command, args) => {
      calls.push([command, args]);
      return answers[command];
    },
    tauriListen: async (name, handler) => {
      listeners.push([name, handler]);
      return () => {};
    },
  };
}

test("without a host the window talks to its own backend", async () => {
  const own = backend({ workspace_read: "mine" });
  const transport = makeTransport({ host: null, ...own });
  assert.equal(transport.isRemote, false);
  assert.equal(await transport.invoke("workspace_read", { a: 1 }), "mine");
  assert.deepEqual(own.calls, [["workspace_read", { a: 1 }]]);
  await transport.listen("session:changed", () => {});
  assert.equal(own.listeners[0][0], "session:changed");
});

test("on another host a command goes to that host", async () => {
  const own = backend({ remote_invoke: { sessions: [] } });
  const transport = makeTransport({ host: "h1", ...own });
  assert.equal(transport.isRemote, true);
  assert.equal(transport.remoteHost, "h1");
  assert.deepEqual(await transport.invoke("sessions_for", { projectId: "p" }), { sessions: [] });
  assert.deepEqual(own.calls, [["remote_invoke", { host: "h1", cmd: "sessions_for", args: { projectId: "p" } }]]);
});

test("a command with no arguments is sent with an empty object", async () => {
  const own = backend();
  await makeTransport({ host: "h1", ...own }).invoke("workspace_read");
  assert.deepEqual(own.calls[0][1].args, {});
});

test("what belongs to this machine stays on it", async () => {
  const own = backend();
  const transport = makeTransport({ host: "h1", ...own });
  await transport.invoke("clipboard_write", { text: "x" });
  await transport.invoke("image_read", { path: "/a.png" });
  await transport.invoke("plugin:opener|open_url", { url: "https://a.b" });
  await transport.invoke("remote_status");
  await transport.invoke("remote_open_host", { host: "h2" });
  assert.deepEqual(own.calls.map(([command]) => command), ["clipboard_write", "image_read", "plugin:opener|open_url", "remote_status", "remote_open_host"]);
  // The host's agents' states are the host's to say.
  assert.equal(staysLocal("remote_agent_states"), false);
  for (const command of ["remote_queues", "remote_queue_start", "remote_queue_stop"]) assert.equal(staysLocal(command), false, command);
  assert.equal(staysLocal("remote_publish_queues"), true);
  assert.equal(staysLocal("remote_invoke"), true);
});

test("a link the host would open in its browser is opened here", async () => {
  const own = backend({ remote_invoke: "https://tracker/PR-1" });
  const transport = makeTransport({ host: "h1", ...own });
  assert.equal(await transport.invoke("task_pr_open", { id: "t" }), null);
  assert.deepEqual(own.calls.map(([command]) => command), ["remote_invoke", "plugin:opener|open_url"]);
  assert.deepEqual(own.calls[1][1], { url: "https://tracker/PR-1" });
});

test("a failed call rejects as it does locally", async () => {
  const own = backend();
  own.tauriInvoke = async () => {
    throw "Host is offline";
  };
  await assert.rejects(makeTransport({ host: "h1", ...own }).invoke("workspace_read"), /Host is offline/);
});

test("on another host events are the host's, by name", async () => {
  const own = backend();
  const transport = makeTransport({ host: "h1", ...own });
  const seen = [];
  await transport.listen("chat:event", (event) => seen.push(event));
  assert.equal(own.listeners[0][0], "remote:event");
  const [, handler] = own.listeners[0];
  handler({ payload: { name: "session:changed", payload: "s1" } });
  handler({ payload: { name: "chat:event", payload: { id: "s1" } } });
  assert.deepEqual(seen, [{ payload: { id: "s1" } }]);
});
