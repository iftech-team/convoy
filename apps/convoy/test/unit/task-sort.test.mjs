// The order of tasks on the Tasks page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TASK_SORTS, priorityRank, sortTasks } from "../../src/task-sort.js";
import { untranslated } from "./helpers.mjs";

const task = (id, priority) => ({ id, source: priority ? { priority } : null });
const ids = (tasks) => tasks.map((item) => item.id).join("");

test("the queue's order, the newest first, or the most urgent first", () => {
  const tasks = [task("a"), task("b", "Low"), task("c", "Urgent"), task("d", "High"), task("e", "Urgent")];
  assert.equal(ids(sortTasks(tasks, "queue")), "abcde");
  assert.equal(ids(sortTasks(tasks, "newest")), "edcba");
  // Equal ones keep the queue's order; none comes last.
  assert.equal(ids(sortTasks(tasks, "priority")), "cedba");
  assert.equal(ids(tasks), "abcde");
});

test("by the task's number, not its letters; none comes last", () => {
  const keyed = (id, key) => ({ id, source: key ? { key } : null });
  const tasks = [keyed("a", "SON-10"), keyed("b"), keyed("c", "SON-2"), keyed("d", "APP-7"), keyed("e"), keyed("f", "SON-1")];
  assert.equal(ids(sortTasks(tasks, "number")), "dfcabe");
});

test("each tracker's words for a priority", () => {
  for (const scale of [
    ["Urgent", "High", "Medium", "Low", "No priority"],
    ["Highest", "High", "Medium", "Low", "Lowest", null],
    ["Blocker", "Major", "Minor", "Trivial", "Whenever"],
    ["P0", "P1", "P2", "P3", "P4", undefined],
    ["Срочный", "Высокий", "Средний", "Низкий", "Самый низкий", ""],
  ]) {
    const ranks = scale.map(priorityRank);
    assert.deepEqual(ranks, [...new Set(ranks)].sort((a, b) => a - b), scale.join(", "));
  }
});

test("every order has its Russian", () => {
  assert.deepEqual(untranslated(TASK_SORTS.map(([, label]) => label)), []);
});
