// The browser beside a session, against a real Chrome: the page is drawn, and
// the mouse and the keyboard reach it. Part of flows.mjs.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const PAGE = `<!doctype html><meta charset="utf-8"><title>Fixture</title><link rel="icon" href="/icon.svg">
  <script>heard=[];for(const type of ["mousedown","keydown"])addEventListener(type,(event)=>heard.push([type,event.key??[event.clientX,event.clientY]].join(" ")),true)</script>
  <style>body{margin:0}body>*{position:absolute;left:0;width:200px;height:40px;box-sizing:border-box}</style>
  <input id="name" style="top:0"><select id="size" style="top:50px"><option>small<option>medium<option>large</select>
  <button style="top:100px" onclick="document.title=confirm('Sure?')+' '+event.isTrusted">Ask</button>
  <a style="top:150px" href="/second" target="_blank">Second</a>`;

/// What the backend does, in the window: the browser's socket passed through,
/// and what it would say of who drives.
function backend(address) {
  let socket;
  window.browserHost = (cmd, args) => {
    if (cmd === "browser_send") return void socket.send(args.text);
    if (cmd === "browser_window") return void (window.browserWindows = [...(window.browserWindows ?? []), args.page]);
    if (cmd === "browser_control") return void window.browserSays("control", args.take ? { holder: "user", session: null, message: null } : { holder: "free" });
    window.browserSays = (what, params) => args.messages.onmessage(JSON.stringify({ method: `Convoy.${what}`, params }));
    socket = new WebSocket(address);
    socket.onmessage = ({ data }) => args.messages.onmessage(data);
    socket.onclose = () => args.messages.onmessage("");
    return new Promise((resolve) => (socket.onopen = () => resolve(null)));
  };
}

export async function browserPanel(page) {
  const program = process.env.CONVOY_TEST_BROWSER || chromium.executablePath();
  if (!existsSync(program)) return console.log("SKIP: the browser panel needs Chromium");
  const profile = mkdtempSync(join(tmpdir(), "convoy-browser-"));
  const site = createServer((request, response) => {
    response.setHeader("content-type", request.url === "/icon.svg" ? "image/svg+xml" : "text/html");
    if (request.url === "/icon.svg") return response.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4" cy="4" r="4" fill="teal"/></svg>');
    response.end(request.url === "/second" ? "<title>Second page</title>" : PAGE);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const chrome = spawn(
    program,
    ["--headless=new", "--no-sandbox", "--remote-debugging-port=0", "--remote-allow-origins=*", `--user-data-dir=${profile}`, "--no-first-run", "--window-size=1283,900", "--force-device-scale-factor=2", "about:blank"],
    { stdio: "ignore" },
  );
  // What the page last heard, for a failure only CI has.
  let heard = () => {};
  try {
    const port = join(profile, "DevToolsActivePort");
    for (let tries = 0; !(existsSync(port) && readFileSync(port, "utf8").includes("/devtools")); tries++) {
      assert.ok(tries < 100, "Chrome did not start");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const [number, path] = readFileSync(port, "utf8").split("\n");
    await page.evaluate(backend, `ws://127.0.0.1:${number}${path.trim()}`);

    await page.locator('[data-action="browser"]').click();
    await page.locator(".browser__frame[src]").waitFor();
    await page.locator("#browser-address").fill(`127.0.0.1:${site.address().port}`);
    await page.locator("#browser-address").press("Enter");
    const title = (text) => page.locator('.browser__tab[aria-selected="true"]', { hasText: text }).waitFor();
    await title("Fixture");
    // Chrome's first page is used, not left beside another.
    assert.equal(await page.locator(".browser__tab").count(), 1);
    const screen = page.locator(".browser__screen");
    const click = (y) => screen.click({ position: { x: 60, y } });
    // What the page holds, read by a client of its own, as an agent would.
    const agent = await chromium.connectOverCDP(`http://127.0.0.1:${number}`);
    const fixture = agent.contexts()[0].pages().find((item) => item.url().includes(site.address().port));
    // Unheard, the client would dismiss the page's dialogs itself.
    fixture.on("dialog", () => {});
    fixture.setDefaultTimeout(8000);
    heard = () => fixture.evaluate(() => ({ heard: heard.slice(-8), focus: document.activeElement.id, name: document.querySelector("#name").value, size: [innerWidth, innerHeight], visible: document.visibilityState }));
    const becomes = (selector, value) => fixture.waitForFunction(([at, text]) => document.querySelector(at).value === text, [selector, value]);

    // Chrome drops a click on a page it has not drawn yet, so this waits, as
    // anyone would, until the panel shows more than an empty page.
    await page.waitForFunction(() => {
      const image = document.querySelector(".browser__frame");
      if (!image.complete || !image.naturalWidth) return false;
      const paper = Object.assign(document.createElement("canvas"), { width: image.naturalWidth, height: image.naturalHeight }).getContext("2d");
      paper.drawImage(image, 0, 0);
      const { data } = paper.getImageData(0, 0, image.naturalWidth, Math.min(200, image.naturalHeight));
      const [red, green, blue] = data.slice(-4);
      for (let at = 0; at < data.length; at += 4) if (Math.abs(data[at] - red) + Math.abs(data[at + 1] - green) + Math.abs(data[at + 2] - blue) > 60) return true;
      return false;
    });
    await click(20);
    await page.keyboard.type("Hello");
    await becomes("#name", "Hello");
    // A render takes the panel out of the window and puts it back: the
    // keyboard stays in the page.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText("Ж");
    await becomes("#name", "HellЖ");

    await click(70);
    await page.locator(".browser__menu [data-browser-option]", { hasText: "large" }).click();
    await becomes("#size", "large");

    await click(120);
    await page.locator(".browser__note", { hasText: "Sure?" }).waitFor();
    await page.locator('[data-browser="accept"]').click();
    await title("true true");

    await click(165);
    await title("Second page");
    await page.locator(".browser__tab", { hasText: "Second page" }).locator("[data-browser-close]").click();
    await title("true true");

    await page.locator('[data-browser="allow"]').click();
    await page.waitForFunction(() => window.savedSettings.agent_browser === true);
    await page.locator(".browser__note").waitFor({ state: "hidden" });

    // An agent at work keeps the user out until they take over.
    const driver = (params) => page.evaluate((next) => window.browserSays("control", next), params);
    const says = (text) => page.locator(".browser__control", { hasText: text }).waitFor();
    const stop = page.locator(".browser__stop");
    assert.ok(await stop.isHidden());
    await driver({ holder: "agent", session: "gone" });
    await stop.waitFor();
    assert.match(await stop.getAttribute("title"), /Your clicks and typing are off/);
    assert.ok(await page.locator("#browser-address").isDisabled());
    await click(20);
    await page.keyboard.type("no");
    await click(120);
    await page.waitForTimeout(300);
    assert.equal(await fixture.evaluate(() => document.querySelector("#name").value), "HellЖ");
    assert.equal(await page.locator(".browser__note:visible").count(), 0, "the button was not pressed");
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-locked.png` });
    await stop.click();
    await says("You have control");
    await click(20);
    await page.keyboard.type("!");
    await fixture.waitForFunction(() => document.querySelector("#name").value.includes("!"));
    await page.locator('[data-browser="give"]').click();
    await page.locator(".browser__control").waitFor({ state: "hidden" });
    // The agent hands it over itself, with what it needs.
    await driver({ holder: "user", session: "gone", message: "Sign in <b>please</b>" });
    await says("The agent asks you: Sign in <b>please</b>");
    assert.ok(await page.locator("#browser-address").isEnabled());
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser.png` });
    await page.locator('[data-browser="give"]').click();

    // A screenshot, and a comment on an element or an area, go into the message.
    const images = (count) => page.waitForFunction((n) => document.querySelectorAll(".composer__image").length === n, count);
    const message = (text) => page.waitForFunction((part) => document.querySelector(".composer__input").value.includes(part), text);
    // The panel grew as the line below it went: a frame has every pixel of it.
    await page.waitForFunction(() => {
      const image = document.querySelector(".browser__frame");
      return Math.abs(image.naturalHeight - document.querySelector(".browser__screen").clientHeight * devicePixelRatio) < 2;
    });
    await page.locator('[data-browser="shoot"]').click();
    await images(1);
    await page.locator('[data-browser="pick"]').click();
    await screen.hover({ position: { x: 60, y: 120 } });
    await page.locator(".browser__mark").waitFor();
    await click(120);
    await page.locator("#browser-comment").fill("Make it");
    // A render does not take what is being written.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.keyboard.type(" green");
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-comment.png` });
    await page.keyboard.press("Enter");
    await images(2);
    await message('element `body > button` ("Ask")]\nMake it green');
    assert.equal(await fixture.title(), "true true", "the button was not pressed");
    const at = await screen.boundingBox();
    await page.mouse.move(at.x + 10, at.y + 60);
    await page.mouse.down();
    await page.mouse.move(at.x + 150, at.y + 160, { steps: 4 });
    await page.mouse.up();
    await page.locator("#browser-comment").fill("Too tight");
    await page.locator('[data-browser="comment"]').click();
    await images(3);
    await message("the outlined area]\nToo tight");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".browser--picking").count(), 0);

    // The page's menu.
    const menu = async (pick) => {
      await page.locator('[data-browser="more"]').click();
      if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-more.png` });
      await page.locator(`.browser__more ${pick}`).click();
    };
    await fixture.evaluate(() => console.error("It broke"));
    await menu('[data-browser="troubles"]');
    await message("- error: It broke");
    await menu('[data-browser="shoot-whole"]');
    await images(4);
    await menu('[data-value="dark"]');
    await fixture.waitForFunction(() => matchMedia("(prefers-color-scheme: dark)").matches);
    await menu('[data-value="light"]');
    await fixture.waitForFunction(() => matchMedia("(prefers-color-scheme: light)").matches);
    await menu('[data-value="phone"]');
    await fixture.waitForFunction(() => innerWidth === 390 && innerHeight === 844);
    await page.waitForTimeout(300);
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-phone.png` });
    // The mouse finds its place on the smaller page.
    const sheet = await page.locator(".browser__sheet").boundingBox();
    await page.mouse.click(sheet.x + (60 * sheet.width) / 390, sheet.y + (20 * sheet.height) / 844);
    await page.keyboard.type("+");
    await fixture.waitForFunction(() => document.querySelector("#name").value.includes("+"));
    await menu('[data-value="fit"]');
    const wide = (await screen.boundingBox()).width;
    await fixture.waitForFunction((width) => Math.abs(innerWidth - width) < 2, wide);
    await menu('[data-browser="zoom-in"]');
    await fixture.waitForFunction((width) => Math.abs(innerWidth - width / 1.1) < 2, wide);
    await page.locator('.browser__more [data-browser="zoom-out"]').click();
    await fixture.waitForFunction((width) => Math.abs(innerWidth - width) < 2, wide);
    await fixture.evaluate(() => (document.cookie = "kept=1"));
    await page.locator('.browser__more [data-browser="wipe"]').click();
    await page.locator('[data-browser="wipe-now"]').click();
    await fixture.waitForFunction(() => document.cookie === "" && document.title === "Fixture");
    // The panel has given the page the height the note left.
    const tall = (await screen.boundingBox()).height;
    await fixture.waitForFunction((height) => Math.abs(innerHeight - height) < 2, tall);

    // An agent's size for the page stays, shown whole, and the mouse still
    // finds its place; without one the page is the panel's again.
    const cdp = await fixture.context().newCDPSession(fixture);
    const metrics = (width, height) => cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 0, mobile: false });
    await metrics(1000, 600);
    await page.waitForFunction(() => {
      const box = document.querySelector(".browser__sheet").getBoundingClientRect();
      return Math.abs(box.width / box.height - 1000 / 600) < 0.01;
    });
    const small = await page.locator(".browser__sheet").boundingBox();
    await page.mouse.click(small.x + (60 * small.width) / 1000, small.y + (20 * small.height) / 600);
    await page.keyboard.type("~");
    await fixture.waitForFunction(() => document.querySelector("#name").value.includes("~"));
    // Another tab coming to the front leaves it be.
    await click((165 * small.height) / 600 + small.y - (await screen.boundingBox()).y);
    await title("Second page");
    assert.equal(await fixture.evaluate(() => innerWidth), 1000);
    await page.locator(".browser__tab", { hasText: "Second page" }).locator("[data-browser-close]").click();
    await title("Fixture");
    await page.waitForTimeout(1500);
    assert.equal(await fixture.evaluate(() => innerWidth), 1000);
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await fixture.waitForFunction((width) => Math.abs(innerWidth - width) < 2, wide);
    await click(165);
    await title("Second page");
    assert.ok(Math.abs((await fixture.evaluate(() => innerWidth)) - wide) < 2, "a tab left behind keeps its size");
    await page.locator(".browser__tab", { hasText: "Second page" }).locator("[data-browser-close]").click();
    await title("Fixture");

    // The tab shows its page's icon, and moves to a window of its own and back.
    await page.locator('.browser__tab img[src^="data:image/svg"]').waitFor();
    assert.equal(await page.locator(".browser__shown b").textContent(), `127.0.0.1:${site.address().port}`);
    await page.locator('[data-browser="popout"]').click();
    const [id] = await page.evaluate(() => window.browserWindows);
    await page.evaluate((away) => window.browserSays("windows", [away]), id);
    await page.locator(".browser__status", { hasText: "in their own windows" }).waitFor();
    assert.equal(await page.locator(".browser__tab").count(), 0);
    const own = await page.context().browser().newPage();
    await own.addInitScript(() => {
      window.windowCalls = [];
      const metadata = { currentWindow: { label: "browser-x" }, currentWebview: { label: "browser-x", windowLabel: "browser-x" } };
      const invoke = async (cmd, args) => {
        window.windowCalls.push({ cmd, args });
        if (cmd === "settings_read") return { theme: "dark", agent_browser: true };
        if (cmd.startsWith("browser_")) return window.browserHost(cmd, args);
      };
      window.__TAURI_INTERNALS__ = { metadata, transformCallback: () => 1, invoke };
    });
    await own.addInitScript({ content: `(${backend})("ws://127.0.0.1:${number}${path.trim()}")` });
    await own.goto(new URL(`/browser.html?page=${id}`, page.url()).href);
    await own.locator(".browser__frame[src]").waitFor();
    assert.ok(await own.locator(".browser__top").isHidden());
    // The page has the window's size, not the panel's any more.
    const across = (await own.locator(".browser__screen").boundingBox()).width;
    await fixture.waitForFunction((width) => Math.abs(innerWidth - width) < 2, across);
    await own.locator(".browser__screen").click({ position: { x: 60, y: 20 } });
    await own.keyboard.type("?");
    await fixture.waitForFunction(() => document.querySelector("#name").value.includes("?"));
    await own.waitForFunction(() => window.windowCalls.some((call) => call.cmd === "plugin:window|set_title" && call.args.value === "Fixture"));
    if (process.env.CONVOY_TEST_SHOTS) await own.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-window.png` });
    // A page it opens gets a window too, and stays out of the panel.
    await own.locator(".browser__screen").click({ position: { x: 60, y: 165 } });
    const [child] = await (await own.waitForFunction(() => window.browserWindows)).jsonValue();
    await page.evaluate((away) => window.browserSays("windows", away), [id, child]);
    await page.waitForFunction(() => !document.querySelector(".browser__tab"));
    await own.close();
    await page.evaluate(() => window.browserSays("windows", []));
    await title("Fixture");
    await page.locator(".browser__frame[src]").waitFor();
    await page.locator('[data-browser="expand"]').click();
    assert.equal(await page.locator(".browser-dock--wide").count(), 1);
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-wide.png` });
    await page.locator('[data-browser="expand"]').click();
    // With every tab closed, the page an agent opens is the one shown.
    for (const open of agent.contexts()[0].pages()) await open.close();
    await page.waitForFunction(() => !document.querySelector(".browser__tab"));
    const next = await agent.contexts()[0].newPage();
    await next.goto(`http://127.0.0.1:${site.address().port}/second`);
    await title("Second page");
    await page.locator(".browser__frame[src]").waitFor();
    // The session's app gets a tab once it answers, and keeps that one.
    const app = createServer((request, response) => response.setHeader("content-type", "text/html").end("<title>The app</title><p>Running"));
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    await page.evaluate((url) => (window.previewUrl = url), `http://127.0.0.1:${app.address().port}/`);
    await page.locator('[data-run="start"]').click();
    await title("The app");
    await page.locator(".browser__tab", { hasText: "Second page" }).locator("[data-browser-tab]").click();
    await title("Second page");
    await page.locator('[data-run="open"]').click();
    await title("The app");
    assert.equal(await page.locator(".browser__tab").count(), 2);
    if (process.env.CONVOY_TEST_SHOTS) await page.screenshot({ path: `${process.env.CONVOY_TEST_SHOTS}/browser-app.png` });
    app.closeAllConnections();
    app.close();
    await page.locator('[data-browser="hide"]').click();
    assert.equal(await page.locator(".browser-dock").count(), 0);
    await agent.close();
  } catch (error) {
    console.error("The page:", await Promise.resolve(heard()).catch(String));
    throw error;
  } finally {
    const gone = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill();
    await gone;
    site.close();
    // Windows lets go of the profile a moment later.
    // Chrome's other processes may write there a moment longer; a temporary
    // folder left behind is no failure.
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.warn(`left behind: ${error.message}`);
    }
  }
}
