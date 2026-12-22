import test from "node:test";
import assert from "node:assert/strict";
import { findKeys, withoutKeys } from "../../src/secrets.js";

test("finds pasted keys by shape, not words that merely contain a prefix", () => {
  const text = "use sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 and ghp_0123456789abcdefghijABCDEFGHIJ12 please";
  const found = findKeys(text);
  assert.deepEqual(found.map((f) => f.kind), ["Anthropic API key", "GitHub token"]);
  assert.ok(text.slice(found[0].start, found[0].end).startsWith("sk-ant-api03"));
  assert.deepEqual(findKeys("the task-ant-farm and sk-short and mask-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"), []);
});

test("takes keys out of a message", () => {
  assert.equal(withoutKeys("token: glpat-abcdefghijklmnopqrstuv end"), "token: [GitLab token removed] end");
});
