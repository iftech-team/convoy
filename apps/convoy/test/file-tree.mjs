import { chromium, webkit } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";

const server = await createServer({ server: { host: "127.0.0.1", port: 1422, strictPort: true } });
await server.listen();
let browser;
try {
  browser =
    process.env.CONVOY_TEST_ENGINE === "webkit"
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ executablePath: process.env.CONVOY_TEST_BROWSER || undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((theme) => {
    localStorage.setItem("convoy.language", "en");
    window.disk = {
      "README.md": "# Example\n\nHello **tree**.\n",
      ".env": "KEY=1\n",
      "src/app/core/deep/a/b/c/d/main.py": "def f():\n    return 1\n",
      "src/app/util.js": "\r\nexport const one = 1;\r\nexport const two = 2;\r\n",
      "legacy/old.txt": "Привет\n",
      "bin/blob.bin": null,
      "long.txt": Array.from({ length: 600 }, (_, index) => `line ${index + 1}`).join("\n"),
    };
    window.folders = new Set();
    window.encodings = { "legacy/old.txt": "windows-1251" };
    const hash = (text) => `h${text.length}:${text.slice(-12)}`;
    const under = (path, directory) => path === directory || path.startsWith(`${directory}/`);
    const projects = [{ id: "project", title: "Example", path: "/fixture/Example", sessions: 0, running: 0 }];
    window.calls = [];
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      transformCallback: () => 1,
      invoke: async (cmd, args) => {
        window.calls.push({ cmd, args });
        if (cmd === "settings_read") return { theme, default_view: "terminal", default_agent: "claude", font_size: 13, scrollback: 10000, claude_usage: false, notifications: false, keep_awake: "off", hibernate_minutes: 0, shortcuts: {}, storage: "/fixture" };
        if (cmd === "workspace_read") return { projects, sessions: [], running: [], storage: "/fixture/workspace.json" };
        if (cmd === "monitor_tick") return { states: [], hibernate: [], changed: false };
        if (cmd === "planning_read") return { tasks: [], queued: 0, specs: [] };
        if (cmd === "git_status") return { branch: "main", changed_files: 1 };
        if (cmd === "files_snapshot") return {
          branch: "main", files: [], branches: ["main"], directory: "/fixture/Example", log: [], upstream: null,
          changes: [{ status: " M", staged: false, untracked: false, conflict: false, path: "src/app/core/deep/a/b/c/d/main.py", original: null }],
        };
        if (cmd === "files_tree") {
          const prefix = args.path ? `${args.path}/` : "";
          const seen = new Map();
          for (const path of [...Object.keys(window.disk), ...[...window.folders].map((folder) => `${folder}/`)]) {
            if (!path.startsWith(prefix)) continue;
            const [name, ...rest] = path.slice(prefix.length).split("/");
            if (name) seen.set(name, { name, path: prefix + name, dir: rest.length > 0 });
          }
          return [...seen.values()].sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
        }
        if (cmd === "files_tree_read") {
          const text = window.disk[args.path];
          if (text === undefined) throw "That file is no longer there.";
          if (text === null) return { kind: "binary", text: "00000000  00 9f 92 96 6f 6b                                 |....ok|\n", size: 6, shown: 6 };
          return { kind: "text", text, hash: hash(text), markdown: args.path.endsWith(".md"), encoding: window.encodings[args.path] ?? "UTF-8", bom: false };
        }
        if (cmd === "files_tree_write") {
          if (!args.force && hash(window.disk[args.path]) !== args.hash) return { kind: "conflict" };
          window.disk[args.path] = args.text;
          return { kind: "saved", hash: hash(args.text) };
        }
        if (cmd === "files_tree_create") {
          if (args.path in window.disk || window.folders.has(args.path)) throw "Something with that name is already there.";
          if (args.dir) window.folders.add(args.path);
          else window.disk[args.path] = "";
          return null;
        }
        if (cmd === "files_tree_rename") {
          for (const path of Object.keys(window.disk)) {
            if (!under(path, args.from)) continue;
            window.disk[args.to + path.slice(args.from.length)] = window.disk[path];
            delete window.disk[path];
          }
          return null;
        }
        if (cmd === "files_tree_trash") {
          for (const path of Object.keys(window.disk)) if (under(path, args.path)) delete window.disk[path];
          window.folders.delete(args.path);
          return null;
        }
        if (/_(read|list|for|all)$/.test(cmd) || cmd.endsWith("s")) return [];
        return null;
      },
    };
  }, process.env.CONVOY_TEST_THEME ?? "light");
  await page.goto("http://127.0.0.1:1422/");

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  const end = process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End";
  const redo = process.platform === "darwin" ? "Meta+Shift+z" : "Control+y";
  const main = page.locator(".files__column");
  const dir = (path, scope = main) => scope.locator(`[data-tree-dir="${path}"]`);
  const file = (path, scope = main) => scope.locator(`[data-tree-file="${path}"]`);
  const content = page.locator(".cm-content");
  const disk = (path) => page.evaluate((key) => window.disk[key], path);
  const saved = (path, text) => page.waitForFunction(([key, want]) => window.disk[key] === want, [path, text]);
  const shows = (text) => page.waitForFunction((want) => document.querySelector(".cm-content")?.innerText.includes(want), text);
  const confirm = () => page.locator('.modal [data-action="confirm-generic"]').click();
  const name = async (text) => {
    await page.locator("#tree-name").fill(text);
    await page.keyboard.press("Enter");
    await page.locator(".modal").waitFor({ state: "detached" });
  };
  const pick = async (row, act) => {
    await row.click({ button: "right" });
    await page.locator(`[data-menu-act="${act}"]`).click();
  };

  const project = page.locator('[data-project="project"]').first();
  await project.waitFor();
  await pick(project, "files");

  await dir("src").waitFor();
  assert.equal(await main.locator("[data-tree-dir]").count(), 3);
  assert.equal(await file(".env").count(), 1);
  const deep = "src/app/core/deep/a/b/c/d/main.py";
  for (const path of ["src", "src/app", "src/app/core", "src/app/core/deep", "src/app/core/deep/a", "src/app/core/deep/a/b", "src/app/core/deep/a/b/c", "src/app/core/deep/a/b/c/d"]) {
    await dir(path).click();
  }
  await file(deep).waitFor();
  assert.match(await file(deep).getAttribute("class"), /tree__row--changed/);
  assert.match(await dir("src").getAttribute("class"), /tree__row--changed/);

  await file(deep).click();
  await shows("return 1");
  const save = page.locator('[data-action="editor-save"]');
  assert.equal(await save.isDisabled(), true);
  await page.waitForFunction(() => {
    const word = [...document.querySelectorAll(".cm-line span")].find((span) => span.textContent === "def");
    return word && getComputedStyle(word).color !== getComputedStyle(document.querySelector(".cm-content")).color;
  });

  await content.click();
  await page.keyboard.press(end);
  await page.keyboard.type("x = 2");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.type("y = 3");
  await page.waitForFunction(() => !document.querySelector('[data-action="editor-save"]').disabled);
  assert.equal(await file(deep).locator(".tree__unsaved").count(), 1);
  if (process.env.CONVOY_TEST_SHOT) await page.screenshot({ path: process.env.CONVOY_TEST_SHOT });
  await page.keyboard.press(`${mod}+s`);
  await saved(deep, "def f():\n    return 1\nx = 2\n    y = 3");
  await page.waitForFunction(() => document.querySelector('[data-action="editor-save"]').disabled);
  assert.equal(await main.locator(".tree__unsaved").count(), 0);

  await page.waitForTimeout(700);
  await page.keyboard.type("!");
  await page.keyboard.press(`${mod}+z`);
  await page.waitForFunction(() => document.querySelector('[data-action="editor-save"]').disabled);
  await page.keyboard.press(`${mod}+f`);
  await page.locator(".cm-search").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".cm-search").waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".files").count(), 1);

  const hides = (text) => page.waitForFunction((gone) => !document.querySelector(".cm-content")?.innerText.includes(gone), text);
  const drafted = "def f():\n    return 1\nx = 2\n    y = 3\n# draft";
  await content.click();
  await page.keyboard.press(end);
  await page.keyboard.press("Enter");
  await page.keyboard.type("# draft");
  await file("README.md").click();
  await shows("Hello **tree**.");
  await page.locator('[data-action="editor-preview"]').click();
  assert.match(await page.locator(".preview__markdown").innerHTML(), /<strong>tree<\/strong>/);
  await file(deep).click();
  await shows("# draft");
  await content.click();
  await page.keyboard.press(`${mod}+z`);
  await hides("# draft");
  await page.keyboard.press(redo);
  await shows("# draft");

  await page.evaluate((path) => { window.disk[path] = "agent wrote this\n"; }, deep);
  await page.keyboard.press(`${mod}+s`);
  await page.locator(".modal").waitFor();
  assert.equal(await disk(deep), "agent wrote this\n");
  await confirm();
  await saved(deep, drafted);

  await content.click();
  await page.keyboard.type("!!");
  await page.locator('[data-action="editor-revert"]').click();
  await confirm();
  await hides("!!");
  await shows("# draft");
  assert.equal(await save.isDisabled(), true);

  await file("src/app/util.js").click();
  await shows("export const two");
  assert.equal(await page.locator(".editor__note", { hasText: "CRLF" }).count(), 1);
  await content.click();
  await page.keyboard.press(end);
  await page.keyboard.type("// end");
  await page.keyboard.press(`${mod}+s`);
  await saved("src/app/util.js", "\r\nexport const one = 1;\r\nexport const two = 2;\r\n// end");

  await dir("legacy").click();
  await file("legacy/old.txt").click();
  await shows("Привет");
  assert.equal(await page.locator(".editor__note", { hasText: "windows-1251" }).count(), 1);
  await content.click();
  await page.keyboard.press(end);
  await page.keyboard.type("мир");
  await page.keyboard.press(`${mod}+s`);
  await saved("legacy/old.txt", "Привет\nмир");
  assert.equal(await page.evaluate(() => window.calls.findLast((call) => call.cmd === "files_tree_write").args.encoding), "windows-1251");

  await dir("bin").click();
  await file("bin/blob.bin").click();
  await shows("|....ok|");
  assert.equal(await save.count(), 0);
  await content.click();
  await page.keyboard.type("zzz");
  assert.equal(await content.innerText().then((text) => text.includes("zzz")), false);

  await file("long.txt").click();
  await shows("line 1");
  await page.locator(".cm-scroller").evaluate((node) => { node.scrollTop = 4000; });
  await page.waitForFunction(() => /line [23]\d\d/.test(document.querySelector(".cm-content").innerText));
  const top = () =>
    page.evaluate(() => {
      const edge = document.querySelector(".cm-scroller").getBoundingClientRect().top;
      return [...document.querySelectorAll(".cm-line")].find((line) => line.getBoundingClientRect().bottom > edge + 2).textContent;
    });
  await page.waitForTimeout(300);
  const before = await top();
  await dir("bin").click();
  await page.waitForTimeout(300);
  assert.equal(await top(), before);
  assert.match(before, /line [23]\d\d/);

  await page.locator('[data-action="tree-new-file"]').click();
  await name("src/api/v1/routes.ts");
  await saved("src/api/v1/routes.ts", "");
  await file("src/api/v1/routes.ts").waitFor();
  assert.match(await file("src/api/v1/routes.ts").getAttribute("class"), /change--on/);
  await content.click();
  await page.keyboard.type("export {};");

  await pick(dir("src/api"), "new-folder");
  await name("models");
  await dir("src/api/models").waitFor();

  await pick(file("src/api/v1/routes.ts"), "rename");
  assert.equal(await page.locator("#tree-name").inputValue(), "routes.ts");
  await name("urls.ts");
  await file("src/api/v1/urls.ts").waitFor();
  assert.equal(await file("src/api/v1/routes.ts").count(), 0);
  await shows("export {};");
  await page.keyboard.press(`${mod}+s`);
  await saved("src/api/v1/urls.ts", "export {};");

  await pick(dir("src/api/v1"), "rename");
  await name("v2");
  await file("src/api/v2/urls.ts").waitFor();
  assert.match(await file("src/api/v2/urls.ts").getAttribute("class"), /change--on/);

  await pick(file("src/api/v2/urls.ts"), "trash");
  await confirm();
  await file("src/api/v2/urls.ts").waitFor({ state: "detached" });
  assert.equal(await disk("src/api/v2/urls.ts"), undefined);
  assert.equal(await page.locator(".cm-editor").count(), 0);

  const side = page.locator(".sidebar");
  await page.locator('[data-tree-project="project"]').click();
  await file("README.md", side).waitFor();
  await page.locator('[data-action="files-close"]').click();
  assert.equal(await page.locator(".files").count(), 0);
  await file("legacy/old.txt", side).click();
  await shows("мир");
  assert.match(await file("legacy/old.txt", side).getAttribute("class"), /change--on/);
  await page.locator('[data-tree-project="project"]').click();
  assert.equal(await side.locator("[data-tree-file]").count(), 0);

  await page.evaluate(() => { window.disk["src/app/new.txt"] = "new\n"; });
  await page.locator('[data-action="files-refresh"]').click();
  await file("src/app/new.txt").waitFor();
  await page.locator('[data-action="tree-collapse"]').click();
  assert.equal(await main.locator("[data-tree-file]").count(), 3);

  assert.deepEqual(errors, []);
  console.log("file tree: ok");
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    console.error("calls:", await page.evaluate(() => window.calls.slice(-8).map((call) => `${call.cmd} ${JSON.stringify(call.args ?? {}).slice(0, 90)}`)).catch(() => []));
    console.error("editor:", await page.evaluate(() => document.querySelector(".files__preview")?.innerText.slice(0, 300)).catch(() => ""));
    if (process.env.CONVOY_TEST_SHOT) await page.screenshot({ path: process.env.CONVOY_TEST_SHOT }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
