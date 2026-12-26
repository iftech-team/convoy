// The order of tasks within a phase. Only what is shown: the queue always
// takes tasks in the order they were added.
//
// Pure: no imports. Labels are English keys; views call t().

export const TASK_SORTS = [
  ["queue", "Queue order"],
  ["newest", "Newest first"],
  ["priority", "Priority"],
];

// Trackers name priorities in their own words, and Jira and Notion let people
// choose them. Checked in order, so "Highest" is not taken for "High".
const RANKS = [
  /urgent|highest|blocker|critical|\bp0\b|срочн|наивысш|критич|блокир/i,
  /lowest|trivial|\bp4\b|самый низк|наименьш|тривиал/i,
  /high|major|\bp1\b|высок/i,
  /medium|normal|\bp2\b|средн/i,
  /low|minor|\bp3\b|низк|незначит/i,
];
const WEIGHTS = [0, 4, 1, 2, 3];

/// 0 is the most urgent; none, or a word not known here, comes last.
export function priorityRank(priority) {
  const found = RANKS.findIndex((pattern) => pattern.test(priority ?? ""));
  return found < 0 ? 5 : WEIGHTS[found];
}

/// A copy of `tasks`, which come in the order they were added.
export function sortTasks(tasks, sort) {
  if (sort === "newest") return [...tasks].reverse();
  if (sort === "priority") return [...tasks].sort((a, b) => priorityRank(a.source?.priority) - priorityRank(b.source?.priority));
  return [...tasks];
}
