// Every terminal theme sets all 16 ANSI colours for its own background, the
// default stands in for an unknown choice, and Convoy's own themes keep their
// colours readable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ANSI_NAMES, DEFAULT_THEME, TERMINAL_THEMES, themeFor, themesOf, uiVariables } from "../../src/themes.js";
import { untranslated } from "./helpers.mjs";

const HEX = /^#[0-9a-f]{6}$/i;

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("each theme has a unique id, a kind and a full palette", () => {
  assert.equal(new Set(TERMINAL_THEMES.map((theme) => theme.id)).size, TERMINAL_THEMES.length);
  for (const theme of TERMINAL_THEMES) {
    assert.ok(["light", "dark"].includes(theme.kind), theme.id);
    for (const key of ["background", "foreground", "cursor", "cursorAccent", ...ANSI_NAMES]) {
      assert.match(theme.colors[key], HEX, `${theme.id}.${key}`);
    }
    assert.ok(theme.colors.selectionBackground, theme.id);
  }
});

test("a light theme is light and a dark theme is dark", () => {
  for (const theme of TERMINAL_THEMES) {
    const light = luminance(theme.colors.background) > 0.5;
    assert.equal(light, theme.kind === "light", theme.id);
  }
});

test("several themes of each kind, the default among them", () => {
  for (const kind of ["light", "dark"]) {
    assert.ok(themesOf(kind).length >= 3, kind);
    assert.ok(themesOf(kind).some((theme) => theme.id === DEFAULT_THEME[kind]), kind);
  }
});

test("an unknown or other-kind choice falls back to the default", () => {
  assert.equal(themeFor("light", "nord").id, DEFAULT_THEME.light);
  assert.equal(themeFor("dark", "no-such-theme").id, DEFAULT_THEME.dark);
  assert.equal(themeFor("dark", null).id, DEFAULT_THEME.dark);
  assert.equal(themeFor("dark", "dracula").id, "dracula");
});

test("Convoy's own themes keep text and colours readable on their background", () => {
  for (const theme of TERMINAL_THEMES.filter((each) => each.own)) {
    const { background, foreground } = theme.colors;
    assert.ok(contrast(foreground, background) >= 7, `${theme.id} foreground`);
    // The shade that matches the background's own end is for backgrounds.
    const skip = theme.kind === "light" ? ["white", "brightWhite"] : ["black"];
    for (const name of ANSI_NAMES.filter((each) => !skip.includes(each))) {
      assert.ok(contrast(theme.colors[name], background) >= 3, `${theme.id}.${name}: ${contrast(theme.colors[name], background).toFixed(2)}`);
    }
  }
});

test("the theme settings have their Russian", () => {
  assert.deepEqual(untranslated(["Light theme", "Dark theme", "The window and its terminals when it is light.", "The window and its terminals when it is dark."]), []);
});

test("a theme that colours the window keeps its text and accent readable", () => {
  for (const theme of TERMINAL_THEMES.filter((each) => each.ui)) {
    const { ui } = theme;
    for (const key of ["bg", "subtle", "sunken", "hover", "active", "border", "borderStrong", "text", "muted", "faint", "accent", "accentText"]) {
      assert.match(ui[key], HEX, `${theme.id}.ui.${key}`);
    }
    assert.ok(contrast(ui.text, ui.bg) >= 7, `${theme.id} text: ${contrast(ui.text, ui.bg).toFixed(2)}`);
    assert.ok(contrast(ui.muted, ui.bg) >= 4.5, `${theme.id} muted: ${contrast(ui.muted, ui.bg).toFixed(2)}`);
    assert.ok(contrast(ui.faint, ui.bg) >= 2.5, `${theme.id} faint: ${contrast(ui.faint, ui.bg).toFixed(2)}`);
    assert.ok(contrast(ui.accentText, ui.bg) >= 4.5, `${theme.id} accent text: ${contrast(ui.accentText, ui.bg).toFixed(2)}`);
    // Primary buttons draw white text on the accent.
    assert.ok(contrast("#ffffff", ui.accent) >= 3, `${theme.id} button: ${contrast("#ffffff", ui.accent).toFixed(2)}`);
    // The terminal sits on the window's own background.
    assert.equal(theme.colors.background, ui.bg, theme.id);
  }
});

test("Catppuccin comes in all four flavours, Latte light and the rest dark", () => {
  const flavours = TERMINAL_THEMES.filter((theme) => theme.id.startsWith("catppuccin-"));
  assert.deepEqual(
    flavours.map((theme) => [theme.id, theme.kind]),
    [["catppuccin-latte", "light"], ["catppuccin-frappe", "dark"], ["catppuccin-macchiato", "dark"], ["catppuccin-mocha", "dark"]],
  );
});

// The default pair is written down three times: here for a theme that is
// chosen, in tokens.css for what shows before a script has run, and in the
// window Rust opens. Each block of tokens.css is read as name → value.
const css = readFileSync(new URL("../../src/styles/tokens.css", import.meta.url), "utf8");
const block = (from) => Object.fromEntries([...css.slice(css.indexOf(from)).split("\n}")[0].matchAll(/(--[a-z0-9-]+): ([^;]+);/g)].map((match) => [match[1], match[2]]));
const LIGHT = block(":root {");
const DARK = block(':root[data-theme="dark"] {\n  --bg');
const TOKENS = { light: LIGHT, dark: { ...LIGHT, ...DARK } };

test("tokens.css and the window's first colour are the default themes", () => {
  assert.deepEqual(block("@media (prefers-color-scheme: dark)"), DARK);
  for (const kind of ["light", "dark"]) {
    const theme = themeFor(kind, null);
    for (const [name, value] of Object.entries({ ...uiVariables(theme), "--term-bg": theme.colors.background, "--term-fg": theme.colors.foreground })) {
      if (HEX.test(value)) assert.equal(TOKENS[kind][name], value, `${kind} ${name}`);
    }
  }
  const rust = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const [, ...channels] = rust.match(/Color\(0x(\w\w), 0x(\w\w), 0x(\w\w), 255\)/);
  assert.equal(`#${channels.join("")}`, DARK["--bg"]);
});

const STATES = ["idle", "running", "review", "open", "testing", "done", "failed"];

test("the default themes read on every surface: text 4.5:1, marks and field edges 3:1", () => {
  for (const [kind, token] of Object.entries(TOKENS)) {
    const needs = (name, on, least) => {
      const ratio = contrast(token[`--${name}`], token[`--${on}`]);
      assert.ok(ratio >= least, `${kind} --${name} on --${on}: ${ratio.toFixed(2)}`);
    };
    for (const surface of ["bg", "bg-sidebar", "bg-subtle", "bg-sunken", "bg-hover", "bg-active"]) {
      for (const text of ["text", "text-muted", "text-faint", "accent-text", ...STATES.map((state) => `state-${state}-text`)]) needs(text, surface, 4.5);
      for (const mark of ["accent", "border-field", ...STATES.map((state) => `state-${state}`)]) needs(mark, surface, 3);
    }
    for (const state of STATES) needs(`state-${state}-text`, `state-${state}-soft`, 4.5);
    for (const solid of ["accent", "state-failed-solid"]) needs("on-accent", solid, 4.5);
  }
});

// Machado, Oliveira and Fernandes (2009), full severity; the distance is
// OKLab's, ×100, where 5 is about as close as two dots can be told apart.
const BLIND = {
  protan: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deutan: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritan: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};
function seen(hex, m) {
  const c = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const [r, g, b] = [0, 3, 6].map((at) => Math.min(1, Math.max(0, m[at] * c[0] + m[at + 1] * c[1] + m[at + 2] * c[2])));
  const [l, n, s] = [0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b, 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b].map(Math.cbrt);
  return [0.2104542553 * l + 0.793617785 * n - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * n + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * n - 0.808675766 * s];
}

test("any two states stay apart for someone colour-blind", () => {
  for (const [kind, token] of Object.entries(TOKENS)) {
    for (const [sight, matrix] of Object.entries(BLIND)) {
      STATES.forEach((one, at) => {
        for (const other of STATES.slice(at + 1)) {
          const [a, b] = [one, other].map((state) => seen(token[`--state-${state}`], matrix));
          const apart = 100 * Math.hypot(...a.map((value, index) => value - b[index]));
          assert.ok(apart >= 5, `${kind} ${one} and ${other}, ${sight}: ${apart.toFixed(1)}`);
        }
      });
    }
  }
});
