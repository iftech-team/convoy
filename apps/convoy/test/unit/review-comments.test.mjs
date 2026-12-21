import { test } from "node:test";
import assert from "node:assert/strict";
import { annotate, annotateFile, commentFrom, commentsMessage } from "../../src/review-lines.js";

const DIFF = `diff --git a/src/a.rs b/src/a.rs
index 1..2 100644
--- a/src/a.rs
+++ b/src/a.rs
@@ -10,4 +10,5 @@ fn main() {
 keep
-old
+new one
+new two
 tail
diff --git a/src/b.rs b/src/b.rs
--- a/src/b.rs
+++ b/src/b.rs
@@ -1,1 +1,1 @@
-x
+y`;

test("diff lines carry their file and their number", () => {
  const lines = annotate(DIFF);
  const numbered = lines.filter((line) => line.line).map((line) => [line.kind, line.path, line.line]);
  assert.deepEqual(numbered, [
    ["", "src/a.rs", 10],
    ["del", "src/a.rs", 11],
    ["add", "src/a.rs", 11],
    ["add", "src/a.rs", 12],
    ["", "src/a.rs", 13],
    ["del", "src/b.rs", 1],
    ["add", "src/b.rs", 1],
  ]);
});

test("a pick becomes a comment on one file's lines", () => {
  const lines = annotate(DIFF);
  const from = lines.findIndex((line) => line.text === "+new one");
  const to = lines.findIndex((line) => line.text === " tail");
  const comment = commentFrom(lines, to, from, "  Name these better ");
  assert.deepEqual(comment, { path: "src/a.rs", start: 11, end: 13, snippet: "+new one\n+new two\n tail", body: "Name these better" });
  assert.equal(commentFrom(lines, 0, 1, "headers only"), null);
  assert.equal(commentFrom(lines, from, from, "   "), null);
});

test("a plain file is numbered from one, and the message names every place", () => {
  const lines = annotateFile("a\nb\nc", "README.md");
  const comment = commentFrom(lines, 1, 1, "Typo");
  assert.equal(comment.start, 2);
  const message = commentsMessage([comment, { ...comment, start: 1, end: 3, body: "Shorter" }]);
  assert.match(message, /1\. `README\.md:2`/);
  assert.match(message, /2\. `README\.md:1-3`/);
  assert.match(message, /Address each comment/);
});
