// The design system holds: the stylesheets take their sizes, spaces,
// corners, layers, timings and colours from tokens.css (DESIGN.md), and every
// token they use exists. A value that has to be typed by hand says why on its
// line with `ds-allow`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const styles = new URL("../../src/styles/", import.meta.url);
const source = new URL("../../src/", import.meta.url);
const sheets = readdirSync(styles)
  .filter((name) => name.endsWith(".css") && name !== "tokens.css" && name !== "fonts.css")
  .map((name) => [name, readFileSync(new URL(name, styles), "utf8")]);

/// Each declaration of every sheet but tokens.css, with where it is. Custom
/// property definitions are skipped: a component's own token may hold a
/// literal (the usage charts' series colours are validated where they live).
function declarations() {
  const found = [];
  for (const [name, text] of sheets) {
    const clean = text.replace(/\/\*[\s\S]*?\*\//g, (comment) => (comment.includes("ds-allow") ? "DS-ALLOW" : comment.replace(/[^\n]/g, " ")));
    clean.split("\n").forEach((line, index) => {
      if (line.includes("DS-ALLOW")) return;
      // A rule written on one line holds several declarations after its brace.
      for (const part of line.replace(/^[^{]*\{/, "").replace(/\}.*$/, "").split(";")) {
        const match = part.match(/^\s*([a-z0-9-]+)\s*:\s*(.*?)\s*$/);
        if (!match || match[1].startsWith("--") || /^(a|button|input|hover|focus|active|before|after)$/.test(match[1])) continue;
        found.push({ where: `${name}:${index + 1}`, property: match[1], value: match[2] });
      }
    });
  }
  return found;
}

const offenders = (rule) =>
  declarations()
    .filter(rule)
    .map(({ where, property, value }) => `${where} ${property}: ${value}`);

test("spaces come from the spacing scale", () => {
  // 0 and a 1px hairline nudge are not spaces; calc() may add to a token.
  const literal = /(^|[\s(])-?(?!1px\b)\d+(\.\d+)?px\b/;
  assert.deepEqual(
    offenders(({ property, value }) => /^(padding|margin|gap|row-gap|column-gap)(-|$)/.test(property) && !/calc|min\(|max\(|clamp/.test(value) && literal.test(value)),
    [],
  );
});

test("corners, type, weights and layers come from their tokens", () => {
  assert.deepEqual(offenders(({ property, value }) => /radius$/.test(property) && /\d+(\.\d+)?px/.test(value)), []);
  assert.deepEqual(offenders(({ property, value }) => property === "font-size" && /\d+(\.\d+)?px/.test(value)), []);
  assert.deepEqual(offenders(({ property, value }) => property === "font-weight" && /^\d+$/.test(value)), []);
  assert.deepEqual(offenders(({ property, value }) => property === "z-index" && /^-?\d+$/.test(value) && value !== "0"), []);
});

test("transitions use the motion tokens", () => {
  assert.deepEqual(offenders(({ property, value }) => property.startsWith("transition") && /\b\d+(\.\d+)?m?s\b/.test(value)), []);
});

test("colours come from tokens, so every theme recolours them", () => {
  // A mask's black is its shape, not a colour anyone sees.
  assert.deepEqual(
    offenders(({ property, value }) => !property.includes("mask") && /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(value)),
    [],
  );
});

test("every token a stylesheet uses is defined", () => {
  const all = readdirSync(styles).map((name) => readFileSync(new URL(name, styles), "utf8")).join("\n");
  const scripts = readdirSync(source)
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(new URL(name, source), "utf8"))
    .join("\n");
  const defined = new Set([
    ...[...all.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]),
    // Set from scripts: a theme's colours, a width dragged, a row's depth.
    ...[...scripts.matchAll(/["'`](--[a-z0-9-]+)["'`]/g)].map((match) => match[1]),
    ...[...scripts.matchAll(/(--[a-z0-9-]+):/g)].map((match) => match[1]),
  ]);
  const used = new Set([...all.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]));
  assert.deepEqual([...used].filter((name) => !defined.has(name)).sort(), []);
});

test("the scales are the ones DESIGN.md describes", () => {
  const tokens = readFileSync(new URL("tokens.css", styles), "utf8");
  const value = (name) => tokens.match(new RegExp(`\\s${name}:\\s*([^;]+);`))?.[1];
  assert.deepEqual(
    ["xs", "sm", "base", "md", "lg", "xl", "2xl", "3xl"].map((step) => value(`--text-${step}`)),
    ["11px", "12px", "13px", "14px", "16px", "18px", "20px", "24px"],
  );
  assert.deepEqual(
    ["0-5", "1", "1-5", "2", "2-5", "3", "3-5", "4", "5", "6", "7", "8"].map((step) => value(`--space-${step}`)),
    ["2px", "4px", "6px", "8px", "10px", "12px", "14px", "16px", "20px", "24px", "28px", "32px"],
  );
  assert.ok(Number(value("--z-toast")) > Number(value("--z-overlay")), "a toast shows above a dialog");
});
