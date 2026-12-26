import { test } from "node:test";
import assert from "node:assert/strict";
import { address, consoleNote, elementNote, fillsWindow, keyPress } from "../../src/browser-input.js";

test("a page that fills its window was given no size, with a window frame or without", () => {
  assert.ok(fillsWindow(1283, 1283));
  assert.ok(fillsWindow(1267, 1283), "Windows");
  for (const width of [390, 768, 1000, 1024, 1280, 1366, 1920]) assert.ok(!fillsWindow(width, 1283), String(width));
});

test("what is typed into the address field opens a page or searches", () => {
  for (const [typed, url] of [
    ["  https://a.example/x?y=1 ", "https://a.example/x?y=1"],
    ["localhost:3000/tasks", "http://localhost:3000/tasks"],
    ["127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["example.com", "https://example.com"],
    ["пример.рф/путь", "https://пример.рф/путь"],
    ["192.168.0.4:5173", "https://192.168.0.4:5173"],
    ["about:blank", "about:blank"],
  ])
    assert.equal(address(typed), url);
  assert.equal(address("   "), null);
  for (const words of ["how to sort", "localhosting", "javascript:alert(1)", "me@example.com"])
    assert.equal(address(words), `https://www.google.com/search?q=${encodeURIComponent(words)}`);
});

const press = (key, code, keyCode, held = {}) => ({ key, code, keyCode, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...held });

test("keys go to the page as typed text, on any layout", () => {
  assert.equal(keyPress(press("ф", "KeyA", 65), true).text, "ф");
  assert.equal(keyPress(press("Enter", "Enter", 13), true).text, "\r");
  const arrow = keyPress(press("ArrowDown", "ArrowDown", 40), true);
  assert.deepEqual([arrow.type, arrow.text], ["rawKeyDown", undefined]);
});

test("editing shortcuts reach the page and Convoy's own do not", () => {
  assert.deepEqual(keyPress(press("ф", "KeyA", 65, { metaKey: true }), true).commands, ["selectAll"]);
  assert.deepEqual(keyPress(press("ArrowLeft", "ArrowLeft", 37, { altKey: true, shiftKey: true }), true).commands, ["moveWordLeftAndModifySelection"]);
  assert.equal(keyPress(press("k", "KeyK", 75, { metaKey: true }), true), null);
  assert.equal(keyPress(press("a", "KeyA", 65, { ctrlKey: true }), false).modifiers, 2);
  assert.equal(keyPress(press("k", "KeyK", 75, { ctrlKey: true }), false), null);
  // AltGr types a character on Windows, where it reads as Ctrl and Alt.
  assert.equal(keyPress(press("@", "KeyQ", 81, { ctrlKey: true, altKey: true }), false).text, "@");
});

test("a page's words reach the agent on one line, with nothing a terminal acts on", () => {
  const note = elementNote({ url: "https://a.example/", selector: "#go", text: "Go\n\u001b[201~\u0003now", comment: " Bigger " });
  assert.equal(note, '[In the browser: https://a.example/, element `#go` ("Go [201~ now")]\nBigger\n');
  assert.equal(elementNote({ url: "https://a.example/", comment: "x" }), "[In the browser: https://a.example/, the outlined area]\nx\n");
  assert.equal(consoleNote("https://a.example/", ["error: a\r\nb"]), "[Console of https://a.example/]\n- error: a b\n");
});
