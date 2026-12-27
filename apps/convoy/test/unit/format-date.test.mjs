// The kept formatter says what `toLocale…` said, and a time that is not one
// does not take the render down.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.document ??= { documentElement: {} };
const { formatDate, language } = await import("../../src/i18n.js");

test("a date reads as toLocaleString writes it", () => {
  const at = Date.UTC(2026, 1, 3, 15, 4);
  const options = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
  assert.equal(formatDate(at, options), new Date(at).toLocaleString(language(), options));
  assert.equal(formatDate(at, { day: "numeric", month: "short" }), new Date(at).toLocaleDateString(language(), { day: "numeric", month: "short" }));
  assert.equal(formatDate(NaN, options), "Invalid Date");
});
