import { test } from "node:test";
import assert from "node:assert/strict";
import { joinDetails, splitDetails } from "../../src/task-defaults.js";

test("what must be true for a task comes apart from its text and goes back", () => {
  const whole = joinDetails("Fix the link.\n", "Opens once\n- Says why it failed\n\n");
  assert.equal(whole, "Fix the link.\n\n## Done when\n- Opens once\n- Says why it failed");
  const { text, criteria } = splitDetails(whole);
  assert.equal(text.trim(), "Fix the link.");
  assert.deepEqual(criteria, ["Opens once", "Says why it failed"]);
  assert.equal(joinDetails(text, criteria.join("\n")), whole);
  assert.equal(joinDetails("Only text", " "), "Only text");
  assert.deepEqual(splitDetails(null), { text: "", criteria: [] });
});
