// Why each agent runs, and a project's queue in words: one answer for the
// running menu, the Home cards and the Tasks page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { queueState, roleOf, runReason, since, startTimes } from "../../src/running.js";
import { untranslated } from "./helpers.mjs";

const task = (id, extra = {}) => ({ id, title: `Task ${id}`, status: "queued", round: 0, ...extra });

test("a task's session runs for its task, in its role, and says who started it", () => {
  const tasks = [
    task("a", { session_id: "s-build", status: "building", started_by: "queue" }),
    task("b", { session_id: "s-b", status: "building", started_by: "auto-retry", attempts: 2, retries: 3 }),
    task("c", { session_id: "s-c", status: "changes", round: 1 }),
    task("d", { review: { session_id: "s-review" }, qa: { session_id: "s-qa" }, plan: { session_id: "s-plan" }, docs_run: { session_id: "s-docs" } }),
  ];
  const reason = (id) => runReason({ id }, { tasks });
  assert.deepEqual(reason("s-build"), ["Building “{task}”, started by the queue", { task: "Task a" }]);
  assert.deepEqual(reason("s-b"), ["Retrying “{task}” by itself, {attempt} of {max}", { task: "Task b", attempt: 2, max: 3 }]);
  assert.deepEqual(reason("s-c"), ["Fixing “{task}” after review, round {round}", { task: "Task c", round: 1 }]);
  assert.equal(reason("s-review")[0], "Reviewing “{task}”");
  assert.equal(reason("s-qa")[0], "Testing “{task}”");
  assert.equal(reason("s-plan")[0], "Planning “{task}”");
  assert.equal(reason("s-docs")[0], "Writing the document for “{task}”");
  assert.deepEqual(roleOf("nobody", tasks), [null, null]);
});

test("otherwise an automation, a manager, or you", () => {
  const automations = [
    { title: "Nightly", last_run: { session_id: "s-auto", manual: false } },
    { title: "Triage", last_run: { session_id: "s-now", manual: true } },
  ];
  const sessions = [{ id: "m", title: "Manager" }];
  assert.deepEqual(runReason({ id: "s-auto" }, { automations }), ["Automation “{name}”, on its schedule", { name: "Nightly" }]);
  assert.deepEqual(runReason({ id: "s-now" }, { automations }), ["Automation “{name}”, run by you", { name: "Triage" }]);
  assert.deepEqual(runReason({ id: "h", parent_id: "m" }, { sessions }), ["Helper of “{name}”", { name: "Manager" }]);
  assert.deepEqual(runReason({ id: "x" }), ["Started by you", {}]);
  const retrying = [{ title: "Nightly", retries: 2, last_run: { session_id: "s-retry", attempt: 1 } }];
  assert.deepEqual(runReason({ id: "s-retry" }, { automations: retrying }), ["Automation “{name}”, retrying by itself, {attempt} of {max}", { name: "Nightly", attempt: 1, max: 2 }]);
});

test("how long it has run, from its newest start", () => {
  const events = [
    { session_id: "a", kind: "resumed", at: "2026-12-21T10:30:00Z" },
    { session_id: "a", kind: "started", at: "2026-12-21T09:00:00Z" },
    { session_id: "b", kind: "exited", at: "2026-12-21T10:00:00Z" },
  ];
  const at = startTimes(events);
  assert.equal(at.get("a"), Date.parse("2026-12-21T10:30:00Z"));
  assert.equal(at.has("b"), false);
  const now = Date.parse("2026-12-21T12:05:00Z");
  assert.deepEqual(since(at.get("a"), now), ["{hours} h {minutes} min", { hours: 1, minutes: 35 }]);
  assert.deepEqual(since(now - 12 * 60000, now), ["{count} min", { count: 12 }]);
  assert.deepEqual(since(now - 40000, now), ["{count} s", { count: 40 }]);
  assert.equal(since(undefined, now), "");
});

test("the queue in words: what builds, what is next, what waits on what", () => {
  const tasks = [
    task("a", { status: "building" }),
    task("b", { depends_on: ["a"] }),
    task("c"),
    task("d", { status: "failed" }),
    task("e", { depends_on: ["done"] }),
    task("done", { status: "done" }),
  ];
  const queue = queueState(tasks, { on: true });
  assert.equal(queue.state, "running");
  assert.deepEqual(queue.building.map((item) => item.id), ["a"]);
  assert.equal(queue.next.id, "c", "the first task that waits for nothing");
  assert.deepEqual(queue.blocked.map(([item, waits]) => [item.id, waits.map((other) => other.id)]), [["b", ["a"]]]);
  assert.deepEqual(queue.failed.map((item) => item.id), ["d"]);
  assert.equal(queueState(tasks, { paused: { reason: "x" } }).state, "paused");
  assert.equal(queueState(tasks).state, "stopped");
  assert.equal(queueState([task("z", { status: "done" })]).state, "idle");
});

test("every reason has its Russian", () => {
  const source = readFileSync(new URL("../../src/running.js", import.meta.url), "utf8");
  const labels = [...source.matchAll(/\["([^"]+)",/g)].map((match) => match[1]).filter((label) => /\{|you$/.test(label));
  assert.ok(labels.length >= 15, `found ${labels.length}`);
  assert.deepEqual(untranslated(labels), []);
});
