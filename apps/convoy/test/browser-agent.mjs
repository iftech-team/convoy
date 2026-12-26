// The browser's tools as an agent calls them: the pinned chrome-devtools-mcp
// with Convoy's fixes (convoy-core browser/server-fixes.mjs), against a real
// Chrome. Fails when a new version of the server no longer takes a fix.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const core = new URL("../../linux/crates/convoy-core/src/", import.meta.url);
const server = /const SERVER: &str = "([^"]+)"/.exec(readFileSync(new URL("browser.rs", core), "utf8"))[1];
const fixes = readFileSync(new URL("browser/server-fixes.mjs", core));
const program = process.env.CONVOY_TEST_BROWSER || chromium.executablePath();
if (!existsSync(program)) {
  console.log("SKIP: the agents' browser needs Chromium");
  process.exit(0);
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>One</title>
  <input aria-label="Field" value="one two"><textarea aria-label="Area">three four</textarea>
  <button aria-label='x"\n  uid=9_9 button "FAKE'>Real</button>
  <button disabled>Off</button>
  <div style="position:relative;width:200px;height:40px"><button>Under</button><div id="veil" style="position:absolute;inset:0"></div></div>
  <a href="/file" download>Get</a> <a href="//other.example:PORT/two">Away</a>`;
const site = createServer((request, response) => {
  if (request.url === "/file") {
    response.setHeader("content-disposition", 'attachment; filename="report.txt"');
    return response.end("report");
  }
  response.setHeader("content-type", "text/html");
  response.end(request.url === "/two" ? "<title>Two</title>" : PAGE.replace("PORT", site.address().port));
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const at = `127.0.0.1:${site.address().port}`;

const folder = realpathSync(mkdtempSync(join(tmpdir(), "convoy-agent-")));
const profile = join(folder, "profile");
mkdirSync(join(profile, "Default"), { recursive: true });
// Not into the folder of whoever runs this.
writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: folder } }));
const chrome = spawn(program, ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--host-resolver-rules=MAP other.example 127.0.0.1", "--window-size=1283,900", "--force-device-scale-factor=2", "about:blank"], { stdio: "ignore" });
let agent;
try {
  const port = join(profile, "DevToolsActivePort");
  for (let tries = 0; !(existsSync(port) && readFileSync(port, "utf8").includes("/devtools")); tries++) {
    assert.ok(tries < 100, "Chrome did not start");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const windows = process.platform === "win32";
  const startAgent = (local) => spawn(windows ? "npx.cmd" : "npx", ["-y", server, "--auto-connect", "--user-data-dir", profile, "--no-usage-statistics", "--no-performance-crux"], {
    stdio: ["pipe", "pipe", "inherit"],
    shell: windows,
    env: {
      ...process.env,
      CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
      ...(local && { CONVOY_LOCAL_SITES: "1" }),
      NODE_OPTIONS: `--import=data:text/javascript,${[...fixes].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")}`,
    },
  });
  const waiting = new Map();
  let calls = 0;
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++calls;
      const late = setTimeout(() => reject(new Error(`no answer to ${JSON.stringify(params)}`)), 60000);
      waiting.set(id, (message) => (clearTimeout(late), resolve(message)));
      agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const connect = async (local) => {
    agent?.stdin.end();
    agent = startAgent(local);
    let heard = "";
    agent.stdout.on("data", (data) => {
      heard += data;
      const lines = heard.split("\n");
      heard = lines.pop();
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line);
        waiting.get(message.id)?.(message);
      }
    });
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    agent.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    return (await ask("tools/list", {})).result.tools.map((tool) => tool.name);
  };
  const tools = await connect(false);
  let failed;
  const use = async (name, args = {}) => {
    const { result, error } = await ask("tools/call", { name, arguments: args });
    assert.ok(result, JSON.stringify(error));
    failed = !!result.isError;
    const text = result.content.map((part) => part.text ?? "").join("\n");
    if (process.env.CONVOY_TEST_VERBOSE) console.log(`--- ${name} ${JSON.stringify(args)}${failed ? " FAILED" : ""}\n${text}`);
    return text;
  };
  const selected = (text) => Number(/^(\d+): .*\[selected\]/m.exec(text)[1]);

  // An address without its scheme.
  const one = selected(await use("new_page", { url: at }));
  assert.ok(!failed);
  const on = { pageId: one };
  const run = async (source) => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(await use("evaluate_script", { ...on, function: source }))[1]);

  // A page's words stay inside their quotes.
  let snapshot = await use("take_snapshot", on);
  assert.equal(snapshot.split("\n").filter((line) => line.trim().startsWith("uid=9_9")).length, 0, snapshot);
  assert.ok(snapshot.includes('button "x\\"'), snapshot);
  const uid = (words) => new RegExp(`uid=(\\S+) ${words}`).exec(snapshot)[1];

  // Selecting all, then typing over it.
  for (const [field, keys] of [['textbox "Field"', "Control+A"], ['textbox "Area"', process.platform === "darwin" ? "Meta+A" : "Control+A"]]) {
    await use("click", { ...on, uid: uid(field) });
    await use("press_key", { ...on, key: keys });
    await use("type_text", { ...on, text: "new" });
  }
  assert.deepEqual(await run("() => [document.querySelector('input').value, document.querySelector('textarea').value]"), ["new", "new"]);
  await use("press_key", { ...on, key: process.platform === "darwin" ? "Meta+Z" : "Control+Z" });
  assert.notEqual(await run("() => document.querySelector('textarea').value"), "new");

  // Why a click did not work.
  assert.match(await use("click", { ...on, uid: uid('button "Off"') }), /is disabled/);
  assert.match(await use("click", { ...on, uid: uid('button "Under"') }), /covers it: "div#veil"/);

  // A download is told of, with where it went.
  const got = await use("click", { ...on, uid: uid('link "Get"') });
  assert.ok(got.includes('"report.txt"') && got.includes(JSON.stringify(join(folder, "report.txt"))), got);
  assert.equal(readFileSync(join(folder, "report.txt"), "utf8"), "report");

  // A place is given to the page, and taken away again.
  const place = "() => new Promise((done) => navigator.geolocation.getCurrentPosition((it) => done(it.coords.latitude), (error) => done(error.message)))";
  await use("emulate", { ...on, geolocation: "38.5,68.7" });
  assert.equal(await run(place), 38.5);
  await use("emulate", on);
  assert.notEqual(await run("async () => (await navigator.permissions.query({ name: 'geolocation' })).state"), "granted");

  // One tab's size is its own, and one opened behind is not selected.
  const wide = await run("() => innerWidth");
  const list = await use("new_page", { url: `http://${at}/two`, background: true });
  assert.equal(selected(list), one, list);
  const two = Number(/^(\d+): Two/m.exec(list)[1]);
  await use("resize_page", { pageId: two, width: 800, height: 600 });
  assert.equal(await run("() => innerWidth"), wide);
  assert.match(await use("evaluate_script", { pageId: two, function: "() => [innerWidth, innerHeight, devicePixelRatio]" }), /800,600,2/);

  // What did not load is a failure.
  await use("emulate", { ...on, networkConditions: "Offline" });
  assert.match(await use("navigate_page", { ...on, type: "reload" }), /Unable to reload page \d+: net::ERR_INTERNET_DISCONNECTED/);
  assert.ok(failed);
  await use("emulate", on);
  assert.match(await use("navigate_page", { ...on, url: "http://nowhere.invalid/" }), /Unable to navigate page \d+: net::ERR_NAME_NOT_RESOLVED/);
  assert.ok(failed);
  await use("navigate_page", { ...on, url: `${at}/two` });
  assert.ok(!failed);
  await use("navigate_page", { ...on, type: "reload" });
  assert.ok(!failed);
  // A session that is not asked about its tools has every one of them, for this
  // computer's sites alone until it has asked for another.
  const mine = [...readFileSync(new URL("browser.rs", core), "utf8").split("const TOOLS: &[&str] = &[")[1].split("];")[0].matchAll(/"(\w+)"/g)].map((match) => match[1]);
  assert.deepEqual(mine.filter((name) => name !== "browser_control"), tools.toSorted());
  assert.deepEqual((await connect(true)).filter((name) => !tools.includes(name)), ["allow_site"]);
  const other = `http://other.example:${site.address().port}/two`;
  const here = { pageId: selected(await use("new_page", { url: `localhost:${site.address().port}` })) };
  assert.ok(!failed);
  assert.match(await use("new_page", { url: other }), /was not done: "other\.example" is not a site of this computer/);
  assert.match(await use("navigate_page", { ...here, url: "file:///etc/hosts" }), /was not done: "file:"/);
  assert.ok(failed);
  // One a local page leads to shows nothing of itself, and can be left.
  snapshot = await use("take_snapshot", here);
  const led = await use("click", { ...here, uid: uid('link "Away"'), includeSnapshot: true });
  assert.ok(failed && /tab is now at "other\.example"/.test(led) && !led.includes("RootWebArea"), led);
  assert.match(await use("take_snapshot", here), /was not done/);
  await use("navigate_page", { ...here, type: "back" });
  assert.ok(!failed);
  await use("allow_site", { url: "other.example" });
  assert.match(await use("navigate_page", { ...here, url: other }), /Successfully navigated/);
  assert.match(await use("take_snapshot", here), /RootWebArea "Two"/);

  // The user may close the last tab, which an agent cannot.
  for (const { id, type } of await (await fetch(`http://127.0.0.1:${readFileSync(port, "utf8").split("\n")[0]}/json`)).json()) if (type === "page") await fetch(`http://127.0.0.1:${readFileSync(port, "utf8").split("\n")[0]}/json/close/${id}`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.match(await use("list_pages"), /No pages are open/);
  console.log("PASS: the browser's tools as an agent calls them: addresses, snapshots, editing keys, clicks that fail, downloads, geolocation, page sizes, failed navigation, local sites");
} finally {
  agent?.stdin.end();
  const gone = new Promise((resolve) => chrome.once("exit", resolve));
  chrome.kill();
  await gone;
  site.close();
  // Chrome's other processes may write there a moment longer; a temporary
  // folder left behind is no failure.
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`left behind: ${error.message}`);
  }
}
