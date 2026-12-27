// What a new task starts with, in one place: every way of making a task (the
// New task form, a spec, a doc, an import) reads its defaults from here, so
// the same project gives the same task whichever door it comes through.
//
// Pure: no imports, so the unit tests load it as it is. Labels are English
// source keys; the views put them through t().

/// Nothing leaves the machine unless the project opts in. The backend's own
/// default (`PublishMode::None`) is the same.
export const DEFAULT_TASK_MODE = "none";

/// How a finished task is published, in the order the choices are shown.
export const TASK_MODES = [
  ["none", "Don't publish"],
  ["pr", "Pull request"],
  ["push", "Push"],
];

/// The label for one mode, as an English key.
export const taskModeLabel = (mode) => TASK_MODES.find(([id]) => id === mode)?.[1] ?? TASK_MODES[0][1];

/// The project's publish mode, or the default when it never chose one.
export function taskModeOf(project) {
  const mode = project?.task_mode;
  return TASK_MODES.some(([id]) => id === mode) ? mode : DEFAULT_TASK_MODE;
}

/// The fields a new task takes from its project and the app's settings. The
/// model, effort and account are per machine and added by the caller.
export function newTaskDefaults(project, settings) {
  return {
    agent: project?.default_agent || settings?.default_agent || "claude",
    mode: taskModeOf(project),
    auto_review: !!project?.review_auto,
    plan_first: !!project?.plan_first_default,
  };
}

const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", deepseek: "DeepSeek" };
/// ACP agents' names, by `acp:<id>`, as their list was last read.
let acpNames = {};

export function registerAgentNames(names) {
  acpNames = { ...names };
}

/// An agent's name as people know it. Product names, not translated. An
/// ACP agent not listed (yet) goes by its id.
export const agentName = (agent) =>
  AGENT_NAMES[agent] ?? acpNames[agent] ?? (typeof agent === "string" && agent.startsWith("acp:") ? agent.slice(4) : AGENT_NAMES.claude);

const CRITERIA = /(?:^|\n+)## (?:Done when|Готово, когда)[ \t]*\n((?:\s*- .*(?:\n|$))+)\s*$/;

/// A task's details apart from the list they end with: what must be true for
/// it to be done, one condition a line. Kept in the details, so the agent and
/// a reviewer read it with the rest.
export function splitDetails(details) {
  const text = String(details ?? "");
  const found = text.match(CRITERIA);
  if (!found) return { text, criteria: [] };
  return { text: text.slice(0, found.index), criteria: found[1].split("\n").map((line) => line.replace(/^\s*- /, "").trim()).filter(Boolean) };
}

export function joinDetails(text, criteria, heading = "Done when") {
  const lines = String(criteria ?? "").split("\n").map((line) => line.replace(/^\s*- /, "").trim()).filter(Boolean);
  if (!lines.length) return text ?? "";
  return `${text?.trim() ? `${text.trimEnd()}\n\n` : ""}## ${heading}\n${lines.map((line) => `- ${line}`).join("\n")}`;
}
