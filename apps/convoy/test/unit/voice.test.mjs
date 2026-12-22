import test from "node:test";
import assert from "node:assert/strict";
import { joinHeard, speechLanguage, voiceAvailable } from "../../src/voice.js";

test("what is heard joins the draft with one space", () => {
  assert.equal(joinHeard("", " fix the login "), "fix the login");
  assert.equal(joinHeard("Please", "fix it"), "Please fix it");
  assert.equal(joinHeard("Please ", "fix it"), "Please fix it");
  assert.equal(joinHeard("Keep", "  "), "Keep");
});

test("Russian and English are recognised in their own language", () => {
  assert.equal(speechLanguage("ru"), "ru-RU");
  assert.equal(speechLanguage("en"), "en-US");
  assert.equal(speechLanguage("de"), "en-US");
  assert.equal(voiceAvailable(), false);
});
