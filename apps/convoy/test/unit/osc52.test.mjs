// What a program in a terminal may put on the clipboard with OSC 52.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clipboardText } from "../../src/osc52.js";

const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

test("the clipboard gets the text, decoded as UTF-8", () => {
  assert.equal(clipboardText(`c;${b64("alisher@zaza.tj")}`), "alisher@zaza.tj");
  assert.equal(clipboardText(`c;${b64("Пароль: ok ✓")}`), "Пароль: ok ✓");
});

test("naming no selection means the clipboard", () => {
  assert.equal(clipboardText(`;${b64("hi")}`), "hi");
  assert.equal(clipboardText(`pc;${b64("both")}`), "both");
});

test("only the primary selection, a read, or nothing is not a copy", () => {
  assert.equal(clipboardText(`p;${b64("hi")}`), null);
  assert.equal(clipboardText(`s0;${b64("hi")}`), null);
  assert.equal(clipboardText("c;?"), null);
  assert.equal(clipboardText("c;"), null);
  assert.equal(clipboardText(b64("no separator")), null);
});

test("text that is not base64, or not UTF-8, is dropped", () => {
  assert.equal(clipboardText("c;%%%not base64"), null);
  assert.equal(clipboardText(`c;${Buffer.from([0xff, 0xfe, 0x41]).toString("base64")}`), null);
});
