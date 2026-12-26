import { test } from "node:test";
import assert from "node:assert/strict";

// The interface's helpers set the page's language as they load.
globalThis.document ??= { documentElement: {} };
const { markdown } = await import("../../src/markdown.js");
const flat = (text) => markdown(text).replace(/\n/g, "");

test("a tracker's description keeps its structure", () => {
  assert.equal(flat("### Goal\nOne **bold**\ntwo _soft_"), "<h3>Goal</h3><p>One <strong>bold</strong><br>two <em>soft</em></p>");
  assert.match(flat("* a\n  * b\n* [x] c"), /<ul class="md-list"><li>a<ul class="md-list"><li>b<\/li><\/ul><\/li><li><span class="md-check">☑<\/span> +c<\/li><\/ul>/);
  assert.equal(flat("***x***"), "<p><em><strong>x</strong></em></p>");
  assert.equal(flat("> hi\n\n---"), '<blockquote class="md-quote"><p>hi</p></blockquote><hr class="md-rule">');
  assert.equal(flat("snake_case_name"), "<p>snake_case_name</p>");
  assert.match(flat("1. a\n   ```\n   x\n   ```\n2. b"), /^<ol class="md-list"><li>a<pre class="md-code"><code>x<\/code><\/pre><\/li><li>b<\/li><\/ol>$/);
});

test("tables keep their alignment and their escaped pipes", () => {
  const html = flat("| A | B |\n|:--|--:|\n| `x\\|y` | **2** |");
  assert.match(html, /^<div class="md-table"><table>.*<\/table><\/div>$/);
  assert.match(html, /<code>x\|y<\/code>/);
  assert.match(html, /<td align="right"><strong>2<\/strong><\/td>/);
});

test("links are links, and only to the web or mail", () => {
  assert.equal(flat("[Linear](<https://linear.app/a_b_c>)"), '<p><a href="https://linear.app/a_b_c">Linear</a></p>');
  assert.equal(flat("[a][1]\n\n[1]: https://a.b/"), '<p><a href="https://a.b/">a</a></p>');
  assert.equal(flat("See https://a.b/c_d_e."), '<p>See <a href="https://a.b/c_d_e">https://a.b/c_d_e</a>.</p>');
  assert.equal(flat("![shot](https://a.b/i.png)"), '<p><a href="https://a.b/i.png">shot</a></p>');
  assert.equal(flat("[file](src/a.js)"), '<p><span title="src/a.js">file</span></p>');
});

test("HTML is text, wherever it stands", () => {
  const hostile = [
    "<img src=x onerror=alert(1)>", "a <b onclick=x>b</b>", "<script>alert(1)</script>", "[x](javascript:alert(1))", "[x](JaVaScRiPt:alert(1))",
    "[x](data:text/html,<script>1</script>)", '[x](https://a.b "\\" onclick=\\"y")', '![" onerror="x](javascript:x)', "[<img src=x>](https://a.b)",
    "```\"><img src=x>\n<img src=x>\n```", "`<img src=x>`", "|<img src=x>|\n|-|\n|<svg onload=x>|", "<br onclick=x>", "# <img src=x>", "- <iframe>", '[x](https://a.b/"onclick="y)',
  ];
  const known = /<(\/?(p|a|span|pre|code|div|table|thead|tbody|tr|th|td|h1|ul|li)|br)( (href="(https?:|mailto:)[^"]*"|title="[^"]*"|class="md-[a-z]+"))*>/g;
  for (const text of hostile) assert.doesNotMatch(markdown(text).replace(known, ""), /[<>]/, text);
  assert.match(markdown("a<br>b"), /a<br>b/);
});

test("odd text always ends, and soon", () => {
  const started = performance.now();
  for (const text of ["", null, "- ", "```", "\u0000", ">".repeat(20000), "[".repeat(5000), "*a ".repeat(5000), `${"  ".repeat(50)}- a\n`.repeat(200)])
    assert.equal(typeof markdown(text), "string");
  assert.ok(performance.now() - started < 5000);
});
