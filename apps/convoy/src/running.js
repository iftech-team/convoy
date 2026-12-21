// What runs and why: the reason behind each running agent, and a project's
// queue in words. Pure, so the views and the tests share one answer.
//
// A reason is `[label, vars]`, translated where it is shown.

const quote = (title) => String(title ?? "").trim() || "—";

/// The task a session works for, and in which role.
export function roleOf(id, tasks) {
  for (const task of tasks) {
    if (task.session_id === id) return ["build", task];
    if (task.review?.session_id === id) return ["review", task];
    if (task.qa?.session_id === id) return ["test", task];
    if (task.plan?.session_id === id) return ["plan", task];
    if (task.docs_run?.session_id === id) return ["document", task];
    if (task.publish_run?.session_id === id) return ["publish", task];
  }
  return [null, null];
}

/// Why `session` runs: for a task (and who started it), an automation, a
/// manager, or you.
export function runReason(session, { tasks = [], automations = [], sessions = [] } = {}) {
  const [role, task] = roleOf(session.id, tasks);
  if (task) {
    const vars = { task: quote(task.title) };
    switch (role) {
      case "build":
        if (task.round > 0) return ["Fixing “{task}” after review, round {round}", { ...vars, round: task.round }];
        if (task.started_by === "auto-retry") return ["Retrying “{task}” by itself, {attempt} of {max}", { ...vars, attempt: task.attempts, max: task.retries || task.attempts }];
        if (task.started_by === "retry") return ["Retrying “{task}”", vars];
        if (task.started_by === "queue") return ["Building “{task}”, started by the queue", vars];
        return ["Building “{task}”", vars];
      case "review":
        return ["Reviewing “{task}”", vars];
      case "test":
        return ["Testing “{task}”", vars];
      case "plan":
        return ["Planning “{task}”", vars];
      case "document":
        return ["Writing the document for “{task}”", vars];
      default:
        return ["Writing the pull request for “{task}”", vars];
    }
  }
  const automation = automations.find((item) => item.last_run?.session_id === session.id);
  if (automation) {
    if (automation.last_run.attempt) {
      return ["Automation “{name}”, retrying by itself, {attempt} of {max}", { name: quote(automation.title), attempt: automation.last_run.attempt, max: automation.retries || automation.last_run.attempt }];
    }
    return automation.last_run.manual
      ? ["Automation “{name}”, run by you", { name: quote(automation.title) }]
      : ["Automation “{name}”, on its schedule", { name: quote(automation.title) }];
  }
  if (session.review_of) {
    const builder = sessions.find((item) => item.id === session.review_of);
    return ["Reviewing “{task}”", { task: quote(builder?.title) }];
  }
  if (session.parent_id) {
    const manager = sessions.find((item) => item.id === session.parent_id);
    return ["Helper of “{name}”", { name: quote(manager?.title) }];
  }
  return ["Started by you", {}];
}

/// When each session last started or resumed, from the activity feed
/// (newest first), in ms.
export function startTimes(events) {
  const at = new Map();
  for (const event of events ?? []) {
    if (!event.session_id || at.has(event.session_id)) continue;
    if (event.kind === "started" || event.kind === "resumed") at.set(event.session_id, Date.parse(event.at));
  }
  return at;
}

/// How long since `then`, short: "40 s", "12 min", "3 h 5 min".
export function since(then, now = Date.now()) {
  if (!Number.isFinite(then)) return "";
  const minutes = Math.floor((now - then) / 60000);
  if (minutes < 1) return ["{count} s", { count: Math.max(0, Math.floor((now - then) / 1000)) }];
  if (minutes < 60) return ["{count} min", { count: minutes }];
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? ["{hours} h {minutes} min", { hours, minutes: minutes % 60 }] : ["{hours} h", { hours }];
}

/// A project's queue in words: whether it runs, why it stopped, what it
/// builds, what comes next and what waits on what.
export function queueState(tasks, { on = false, paused = null } = {}) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const building = tasks.filter((task) => task.status === "building" || task.status === "planning");
  const queued = tasks.filter((task) => task.status === "queued");
  const waitsFor = (task) => (task.depends_on ?? []).map((id) => byId.get(id)).filter((other) => other && other.status !== "done");
  const ready = queued.filter((task) => !waitsFor(task).length);
  const blocked = queued.filter((task) => waitsFor(task).length).map((task) => [task, waitsFor(task)]);
  const failed = tasks.filter((task) => task.status === "failed");
  const state = on ? "running" : paused ? "paused" : queued.length ? "stopped" : "idle";
  return { state, paused, building, queued, next: ready[0] ?? null, blocked, failed };
}
