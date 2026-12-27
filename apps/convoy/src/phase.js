// Where a task stands, in five phases a person can follow: To do, Working,
// Needs you, Ready, Done. The backend keeps its finer statuses (the pipeline
// and the tracker mapping need them); this is how the window shows them.
//
// A status alone does not say it: "review" is both a reviewer at work and a
// task that passed everything and waits for a person. So the phase reads the
// task's runs too — its plan, review, QA, publication and document — and
// whether their sessions still run.
//
// Pure: no imports. Labels are English keys with values; views call t(). One
// that begins with {agent} says who is at work or asks: state.js adds who.

/// The board's columns, left to right: [key, label, tone].
export const PHASES = [
  ["todo", "To do", "idle"],
  ["working", "In progress", "running"],
  ["needs_you", "Needs you", "review"],
  ["ready", "Ready", "testing"],
  ["done", "Done", "done"],
];


/// The steps a task can go through, in order: [key, label].
export const STEPS = [
  ["plan", "Plan"],
  ["build", "Build"],
  ["review", "Review"],
  ["test", "Test"],
  ["publish", "Publish"],
  ["document", "Document"],
];

/// What each step's session is called when it stalls or asks something.
const STALLED = {
  plan: ["Planner stopped · resume it", "{agent} is asking you about the plan"],
  build: ["Builder stopped · run it again", "{agent} is asking you about the code"],
  review: ["Reviewer stopped · resume it", "{agent} is asking you about the review"],
  test: ["QA agent stopped · resume it", "{agent} is asking you about the tests"],
  publish: ["PR author stopped · resume it", "{agent} is asking you about the pull request"],
  document: ["Doc writer stopped · resume it", "{agent} is asking you about the document"],
};

/// Every label a phase can carry, for the translation check.
export const PHASE_LABELS = [
  ...PHASES.map(([, label]) => label),
  ...STEPS.map(([, label]) => label),
  ...Object.values(STALLED).flat(),
  "Not used",
  "Not yet",
  "Running",
  "Waits for you",
  "Failed",
  "Skipped",
  "Done · PR #{number}",
  "Planner stopped without a plan",
  "Not published",
  "No document written",
  "Reviewer gave no verdict",
  "QA gave no verdict",
  "Out of fix rounds ({round}/{max})",
  "Review failed",
  "Needs a look",
  "Approve the plan",
  "{agent} is planning",
  "Waits for {tasks}",
  "Plan approved · waiting to build",
  "Task changed · will plan again",
  "Waiting to start",
  "{agent} is writing code",
  "{agent} is trying again by itself · {attempt} of {max}",
  "{agent} is trying again · attempt {attempt}",
  "Agent exited with code {code} · retry it",
  "You stopped it · retry it",
  "Failed: {reason}",
  "Builder stopped · retry it",
  "{agent} is fixing the code",
  "{agent} is fixing the code · round {round}/{max}",
  "Fixes waiting · run to apply",
  "Sent back · run it again",
  "{agent} is writing the pull request",
  "Opening the pull request",
  "{agent} is writing the document",
  "Running checks",
  "Waiting for the test environment",
  "{agent} is testing",
  "{agent} is reviewing",
  "{agent} is reviewing · fix {round}/{max}",
  "Tests after the review",
  "PR #{number} open",
  "PR open",
  "QA passed",
  "Reviewed",
  "Review skipped",
  "Documented",
  "Built · check it",
  "Unknown status {status}",
];

/// The pull request's number, from a GitHub, GitLab or Gitea link.
export const prNumber = (url) => String(url ?? "").match(/\/(?:pull|pulls|merge_requests|pull-requests)\/(\d+)/)?.[1] ?? null;

const result = (phase, step, label, vars = {}, tone = null, extra = {}) => ({
  phase,
  step,
  label,
  vars,
  tone: tone ?? PHASES.find(([key]) => key === phase)[2],
  session: null,
  action: null,
  ...extra,
});

/// A stage whose session should be at work: stalled when its process ended,
/// asking when its agent waits. Otherwise null, and the stage is working.
function stageTrouble(step, sessionId, live) {
  if (!sessionId) return null;
  const facts = live?.session?.(sessionId);
  if (!facts) return null;
  const [stalled, asking] = STALLED[step];
  if (facts.started && !facts.running) return result("needs_you", step, stalled, {}, "failed", { session: sessionId, action: "open-session" });
  if (facts.running && facts.agent === "waiting") return result("needs_you", step, asking, {}, "review", { session: sessionId, action: "open-session" });
  return null;
}

/// A stage at work, unless its session stalled or asks something.
const working = (step, label, sessionId, live, vars = {}) =>
  stageTrouble(step, sessionId, live) ?? result("working", step, label, vars, null, { session: sessionId ?? null, action: sessionId ? "open-session" : null });

const rounds = (task) => ({ round: task.round ?? 0, max: task.max_rounds ?? 2 });

/// Why a failed task stopped, in words: the core's reasons as it writes
/// them, any other as it came.
export function failure(error) {
  const text = String(error ?? "").trim();
  const code = text.match(/^Agent exited with code (-?\d+)\.?$/)?.[1];
  if (code != null) return ["Agent exited with code {code} · retry it", { code: Number(code) }];
  if (/^Session stopped by user\.?$/.test(text)) return ["You stopped it · retry it", {}];
  if (text) return ["Failed: {reason}", { reason: text.replace(/\.$/, "") }];
  return ["Builder stopped · retry it", {}];
}

/// Why a task needs attention: the run that failed last.
function attention(task) {
  if (task.plan?.status === "drafting") return result("needs_you", "plan", "Planner stopped without a plan", {}, "failed", { session: task.plan.session_id ?? null, action: "open-session" });
  const candidates = [];
  if (task.publish_run?.status === "failed") candidates.push([task.publish_run.finished, "publish", "Not published", {}]);
  if (task.docs_run?.status === "failed") candidates.push([task.docs_run.finished, "document", "No document written", {}]);
  if (task.review?.status === "no_verdict") candidates.push([task.review.finished, "review", "Reviewer gave no verdict", {}]);
  if (task.review?.status === "failed") candidates.push([task.review.finished, "review", "Out of fix rounds ({round}/{max})", rounds(task)]);
  if (task.qa?.status === "no_verdict") candidates.push([task.qa.finished, "test", "QA gave no verdict", {}]);
  if (task.qa?.status === "failed") candidates.push([task.qa.finished, "test", "Out of fix rounds ({round}/{max})", rounds(task)]);
  if (!candidates.length) return result("needs_you", "build", "Needs a look", {}, "failed", { action: "open-task" });
  const [newest] = candidates.sort((a, b) => String(b[0] ?? "").localeCompare(String(a[0] ?? "")));
  return result("needs_you", newest[1], newest[2], newest[3], "failed", { action: "open-task" });
}

/// Everything automatic is over and the task waits for a person to check it
/// and mark it done: what it went through, in a few words.
function ready(task) {
  const parts = [];
  const number = prNumber(task.pr_url);
  if (task.pr_url) parts.push(number ? ["PR #{number} open", { number }] : ["PR open", {}]);
  if (task.qa?.status === "passed") parts.push(["QA passed", {}]);
  if (task.review?.status === "passed") parts.push(["Reviewed", {}]);
  else if (task.review?.status === "skipped") parts.push(["Review skipped", {}]);
  if (task.docs?.length) parts.push(["Documented", {}]);
  const step = task.pr_url ? "publish" : task.qa?.status === "passed" ? "test" : task.review ? "review" : "build";
  if (!parts.length) return result("ready", step, "Built · check it", {}, null, { action: "mark-done" });
  return result("ready", step, parts[0][0], parts[0][1], null, { action: "mark-done", parts });
}

/// The step a task that has not begun, or was stopped, goes to next.
export const nextStep = (task) => (task.plan_first && task.plan?.status !== "approved" ? "plan" : "build");

/// Where a task stands. `live.session(id)` answers, for a session the window
/// knows, `{ running, started, agent }`; without it nothing is called stalled.
export function taskPhase(task, live = null) {
  switch (task.status) {
    case "done": {
      const number = prNumber(task.pr_url);
      return number ? result("done", null, "Done · PR #{number}", { number }) : result("done", null, "Done");
    }
    case "failed":
      return result("needs_you", "build", ...failure(task.last_error), "failed", { action: "retry", session: task.session_id ?? null });
    case "attention":
      return attention(task);
    case "plan_review":
      return result("needs_you", "plan", "Approve the plan", {}, "review", { action: "approve-plan", session: task.plan?.session_id ?? null });
    case "planning":
      return working("plan", "{agent} is planning", task.plan?.session_id, live);
    case "queued": {
      const step = nextStep(task);
      if (task.blocked_by?.length) return result("todo", step, "Waits for {tasks}", { tasks: task.blocked_by.join(", ") }, null, { action: "run" });
      if (task.plan?.status === "approved") return result("todo", "build", "Plan approved · waiting to build", {}, null, { action: "run" });
      if (task.plan?.status === "changes_requested") return result("todo", "plan", "Task changed · will plan again", {}, null, { action: "run" });
      return result("todo", step, "Waiting to start", {}, null, { action: "run" });
    }
    case "building":
      if (task.round > 0) return working("build", "{agent} is fixing the code · round {round}/{max}", task.session_id, live, rounds(task));
      if (task.attempts > 0 && task.started_by === "auto-retry") {
        return working("build", "{agent} is trying again by itself · {attempt} of {max}", task.session_id, live, { attempt: task.attempts, max: task.retries || task.attempts });
      }
      if (task.attempts > 0) return working("build", "{agent} is trying again · attempt {attempt}", task.session_id, live, { attempt: task.attempts + 1 });
      return working("build", "{agent} is writing code", task.session_id, live);
    case "changes": {
      if (live?.session?.(task.session_id)?.running) {
        return task.round > 0 ? working("build", "{agent} is fixing the code · round {round}/{max}", task.session_id, live, rounds(task)) : working("build", "{agent} is fixing the code", task.session_id, live);
      }
      const label = task.findings ? "Fixes waiting · run to apply" : "Sent back · run it again";
      return result("needs_you", "build", label, {}, "open", { action: "run", session: task.session_id ?? null });
    }
    case "review":
    case "pr":
    case "testing": {
      const publish = task.publish_run?.status;
      if (publish === "writing") return working("publish", "{agent} is writing the pull request", task.publish_run.session_id, live);
      if (publish === "publishing") return result("working", "publish", "Opening the pull request");
      if (task.docs_run?.status === "writing") return working("document", "{agent} is writing the document", task.docs_run.session_id, live);
      const qa = task.qa?.status;
      if (qa === "checking") return result("working", "test", "Running checks");
      if (qa === "queued") return result("working", "test", "Waiting for the test environment");
      if (qa === "testing") return working("test", "{agent} is testing", task.qa.session_id, live);
      if (task.review?.status === "reviewing") {
        const label = task.round > 0 ? "{agent} is reviewing · fix {round}/{max}" : "{agent} is reviewing";
        return working("review", label, task.review.session_id, live, rounds(task));
      }
      if (qa === "waiting") return result("working", "test", "Tests after the review");
      // A review of this round that failed or said nothing, and nothing
      // running after it: the fix round did not start.
      if (task.review && (task.review.round ?? 0) === (task.round ?? 0)) {
        if (task.review.status === "failed") return result("needs_you", "review", "Review failed", {}, "failed", { action: "open-task" });
        if (task.review.status === "no_verdict") return result("needs_you", "review", "Reviewer gave no verdict", {}, "failed", { action: "open-task" });
      }
      return ready(task);
    }
    default:
      return result("needs_you", null, "Unknown status {status}", { status: task.status }, "failed");
  }
}

/// Whether a person may move a task by hand: not while something works on it.
export const movable = (phase) => phase.phase !== "working";

/// The status a drop on a column sets, or null when that column takes no
/// drop. Working runs the task instead; that is the caller's to do.
export function dropStatus(task, target) {
  switch (target) {
    case "todo":
      return "queued";
    case "ready":
      return task.pr_url ? "pr" : "review";
    case "done":
      return "done";
    default:
      return null;
  }
}

// ----------------------------------------------------------------- steps --

const RUN_STATES = {
  plan: { drafting: "active", waiting: "you", approved: "passed", changes_requested: "pending" },
  review: { reviewing: "active", passed: "passed", failed: "failed", no_verdict: "failed", skipped: "skipped" },
  test: { checking: "active", queued: "active", waiting: "pending", testing: "active", passed: "passed", failed: "failed", no_verdict: "failed" },
  publish: { writing: "active", publishing: "active", published: "passed", failed: "failed" },
  document: { writing: "active", written: "passed", failed: "failed" },
};

/// What each step state is called on the task's page.
export const STEP_STATES = {
  off: "Not used",
  pending: "Not yet",
  active: "Running",
  you: "Waits for you",
  passed: "Done",
  failed: "Failed",
  skipped: "Skipped",
};

/// Who takes each step before its session exists, as the core picks them:
/// the task's own agent, but the project's reviewer (or the other agent from
/// the builder's) and its QA agent. Null where no agent works: checks that
/// only run commands, a plain push.
function stepAgents(task, project) {
  const own = task.agent ?? null;
  const by = task.stages;
  if (by) {
    return {
      plan: by.plan?.agent,
      build: by.build?.agent,
      review: by.review?.agent,
      test: project?.qa_agent || task.own_stages?.includes("qa") ? by.qa?.agent : null,
      publish: task.mode === "push" ? null : by.pr?.agent,
      document: by.docs?.agent,
    };
  }
  return {
    plan: own,
    build: own,
    review: project?.review_agent || (own && (own === "claude" || own === "deepseek" ? "codex" : "claude")),
    test: project?.qa_agent || null,
    publish: task.mode === "push" ? null : own,
    document: own,
  };
}

/// How long a step has worked: `{ ms, since }`, `since` (in ms) while its
/// clock runs. Null when it never ran, or ran before times were kept and its
/// run does not say.
export function stepTime(task, key, now = Date.now()) {
  const kept = task.times?.[key];
  if (kept) {
    const since = kept.since ? Date.parse(kept.since) : null;
    const ms = (kept.spent ?? 0) * 1000 + (since ? Math.max(0, now - since) : 0);
    return ms || since ? { ms, since: since ? now - ms : null } : null;
  }
  const run = { review: task.review, test: task.qa, publish: task.publish_run, document: task.docs_run }[key];
  const ms = Date.parse(run?.finished ?? "") - Date.parse(run?.started ?? "");
  return ms >= 0 ? { ms, since: null } : null;
}

/// The task's six steps, each `{ key, label, on, state, session, agent }`:
/// whether it is part of this task, how far it got, the session that ran it
/// and the agent expected to when there is none yet. A
/// step that is off is listed too; the task's page leaves it out.
/// `arrow` is how the way on from the step looks: `done` behind where the
/// task stands, that step's own state where it stands, `idle` ahead.
export function taskSteps(task, project = null, live = null) {
  const now = taskPhase(task, live);
  const agents = stepAgents(task, project);
  const builderRuns = !!live?.session?.(task.session_id)?.running;
  const build = (() => {
    if (task.status === "building") return "active";
    if (task.status === "failed") return "failed";
    if (task.status === "changes") return builderRuns ? "active" : "you";
    if (["queued", "planning", "plan_review"].includes(task.status)) return "pending";
    return "passed";
  })();
  const steps = [
    { key: "plan", on: !!(task.plan_first || task.plan), state: RUN_STATES.plan[task.plan?.status] ?? "pending", session: task.plan?.session_id ?? null },
    { key: "build", on: true, state: build, session: task.session_id ?? null },
    { key: "review", on: !!(task.auto_review || task.review), state: RUN_STATES.review[task.review?.status] ?? "pending", session: task.review?.session_id ?? task.review_session_id ?? null },
    { key: "test", on: !!(project?.qa || task.qa), state: RUN_STATES.test[task.qa?.status] ?? "pending", session: task.qa?.session_id ?? null },
    {
      key: "publish",
      on: (task.mode && task.mode !== "none") || !!task.publish_run || !!task.pr_url,
      state: RUN_STATES.publish[task.publish_run?.status] ?? (task.pr_url ? "passed" : "pending"),
      session: task.publish_run?.session_id ?? null,
    },
    {
      key: "document",
      on: !!(project?.docs_auto || task.docs?.length || task.docs_run),
      state: RUN_STATES.document[task.docs_run?.status] ?? (task.docs?.length ? "passed" : "pending"),
      session: task.docs_run?.session_id ?? null,
    },
  ];
  const shown = steps.map((step) => {
    // The phase knows when a stage stalled or asks something.
    const state = !step.on ? "off" : now.step === step.key && now.phase === "needs_you" ? (now.tone === "failed" ? "failed" : "you") : step.state;
    return { ...step, agent: agents[step.key], label: STEPS.find(([key]) => key === step.key)[1], state, current: now.step === step.key && now.phase !== "done" };
  });
  // Where the task stands: its current step, or, with nothing left to run,
  // the last one that passed. What an earlier round left further on is ahead.
  const at = shown.findIndex((step) => step.current);
  const front = at >= 0 && shown[at].state !== "passed" ? at : shown.findLastIndex((step) => step.state === "passed");
  return shown.map((step, index) => ({
    ...step,
    arrow: index < front ? "done" : index === front && ["active", "you", "failed"].includes(step.state) ? step.state : "idle",
  }));
}
