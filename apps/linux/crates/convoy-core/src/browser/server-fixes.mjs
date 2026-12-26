// What chrome-devtools-mcp gets wrong for an agent, put right as Node loads it
// (`--import`, see browser.rs). Its version is pinned, so each place is found
// by its text; one that is gone stops the server rather than losing the fix.
import * as modules from "node:module";

const MAC = process.platform === "darwin";
/// Chrome without a window has no menu, so on macOS it does not know these.
/// The panel has the same table (browser-input.js).
const COMMANDS = {
  "Meta+a": "selectAll",
  "Meta+z": "undo",
  "Meta+Shift+z": "redo",
  "Meta+y": "redo",
  "Meta+ArrowLeft": "moveToBeginningOfLine",
  "Meta+ArrowRight": "moveToEndOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+Shift+ArrowLeft": "moveToBeginningOfLineAndModifySelection",
  "Meta+Shift+ArrowRight": "moveToEndOfLineAndModifySelection",
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Alt+ArrowLeft": "moveWordLeft",
  "Alt+ArrowRight": "moveWordRight",
  "Alt+Shift+ArrowLeft": "moveWordLeftAndModifySelection",
  "Alt+Shift+ArrowRight": "moveWordRightAndModifySelection",
  "Alt+Backspace": "deleteWordBackward",
};

/// Text from a page kept on its own line, and inside its quotes.
const line = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => ({ "\n": "\\n", "\r": "\\r", "\t": "\\t" })[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const quoted = (text) => `"${line(String(text).replace(/["\\]/g, "\\$&"))}"`;

/// Sites of this computer alone: `.test` is never a public name.
const LOCAL = /^(localhost|.+\.localhost|.+\.test|127(\.\d+){3}|0\.0\.0\.0|\[::1\])$/;
/// What a site is allowed by: its host, else the kind of address it is.
const site = (text) => {
  const url = convoyFixes.address(text);
  return URL.canParse(url) ? new URL(url).hostname || new URL(url).protocol : url;
};
const allowed = new Set(["about:", "chrome-error:", "data:"]);

const located = new WeakMap();
const downloading = new WeakMap();

globalThis.convoyFixes = {
  line,
  quoted,

  /// The editing command a press stands for. Agents write Control+A on any
  /// system, and typing over what was not selected would spoil the text.
  commands(key, modifiers) {
    if (!MAC) return [];
    const held = new Set(modifiers);
    const letter = key.length === 1 ? key.toLowerCase() : key;
    if (held.has("Control") && !held.has("Meta") && "azy".includes(letter) && held.delete("Control")) held.add("Meta");
    if (held.has("Control")) return [];
    const command = COMMANDS[[...["Meta", "Alt", "Shift"].filter((name) => held.has(name)), letter].join("+")];
    return command ? [command] : [];
  },
  clipboard: (key, modifiers) =>
    MAC && modifiers.includes("Meta") && /^[cxv]$/i.test(key) ? " Only the page's own handler saw it: there is no clipboard here. Read text from a snapshot and write it with fill or type_text." : "",

  /// An address without its scheme: `localhost:8901/two` would be read as one
  /// of the scheme `localhost`.
  address(url) {
    const text = url?.trim();
    if (!text || /^[a-z][a-z\d+.-]*:\/\//i.test(text)) return url;
    const [, host, port] = /^(\[[\da-f:]+\]|[^\s/?#@:]+)(:\d+)?(?:[/?#]|$)/i.exec(text) ?? [];
    if (!host) return url;
    if (/^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(host)) return `http://${text}`;
    if (host.includes(".")) return `https://${text}`;
    return port ? `http://${text}` : url;
  },

  /// A session whose tools are not asked about has them for the sites of this
  /// computer (browser.rs, LOCAL). For any other its agent calls this tool,
  /// which it does ask about.
  siteTools: (zod) =>
    process.env.CONVOY_LOCAL_SITES
      ? [
          {
            name: "allow_site",
            description: "Ask the user to let you use a site that is not on this computer, before you open it. Sites on this computer (localhost, *.test) need no permission.",
            annotations: { category: "navigation", readOnlyHint: false },
            schema: { url: zod.string().describe("An address on the site.") },
            blockedByDialog: false,
            concurrency: "exclusive",
            verifyFilesSchema: {},
            handler: async ({ params }, response) => {
              const name = site(params.url);
              allowed.add(name);
              response.appendResponseLine(`${quoted(name)} may be used now.`);
            },
          },
        ]
      : [],

  /// Refuses a site nobody allowed: where a call leads, or the page it is on.
  visit(tool, params, page, response) {
    if (!process.env.CONVOY_LOCAL_SITES) return;
    const opens = tool.name === "new_page" || tool.name === "navigate_page";
    // Leaving such a page is always fine.
    const url = opens && !response ? params.url : page?.pptrPage.url();
    if (!url) return;
    const name = site(url);
    if (LOCAL.test(name) || allowed.has(name)) return;
    if (response?.error) throw response.error;
    throw new Error(`${response ? "Done, but the tab is now at" : "This was not done:"} ${quoted(name)}${response ? ", which" : ""} is not a site of this computer. Call allow_site to ask the user for it, or go to a local one.`);
  },

  /// Goes where `go` leads and fails when Chrome shows its error page there:
  /// a reload and the history do not say so themselves.
  async travel(page, go, url) {
    const tab = page.pptrPage;
    let reason;
    const failed = (request) => {
      if (request.isNavigationRequest() && request.frame() === tab.mainFrame()) reason = request.failure()?.errorText;
    };
    tab.on("requestfailed", failed);
    try {
      // Before the page's first script can ask.
      if (url) await located.get(tab)?.allow(url);
      await go();
    } finally {
      tab.off("requestfailed", failed);
    }
    if (tab.url().startsWith("chrome-error:")) throw new Error(`${reason ?? "the page did not load"}. The tab shows Chrome's error page`);
  },

  /// A place given to a page is of no use while it may not ask for it. Only
  /// the sites this tab opens may: to any other, Chrome would tell the real one.
  async location(page, on) {
    const tab = page.pptrPage;
    const before = located.get(tab);
    if (on === !!before) return;
    if (!on) {
      located.delete(tab);
      tab.off("framenavigated", before.moved);
      for (const origin of before.origins) await before.set(origin, "prompt").catch(() => {});
      return;
    }
    const origins = new Set();
    const set = (origin, state) => tab.browserContext().setPermission(origin, { permission: { name: "geolocation" }, state });
    const allow = async (url) => {
      const origin = URL.canParse(url) ? new URL(url).origin : "null";
      if (origin === "null" || origins.has(origin)) return;
      origins.add(origin);
      await set(origin, "granted");
    };
    const moved = (frame) => frame === tab.mainFrame() && allow(frame.url()).catch(() => {});
    located.set(tab, { origins, set, allow, moved });
    tab.on("framenavigated", moved);
    await allow(tab.url());
  },

  /// Why an element could not be used.
  async why(page, uid) {
    const plain = "The element did not become interactive within the configured timeout.";
    try {
      const handle = await page.getElementByUid(uid);
      const found = await handle.evaluate((node) => {
        if (!node.isConnected) return ["gone"];
        const element = node.nodeType === 1 ? node : node.parentElement;
        if (element.matches(":disabled")) return ["disabled"];
        const box = element.getBoundingClientRect();
        if (!box.width || !box.height || getComputedStyle(element).visibility !== "visible") return ["hidden"];
        const over = element.getRootNode().elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        if (!over || element.contains(over) || over.contains(element)) return [];
        return ["covered", over.localName + (over.id ? `#${over.id}` : "") + [...over.classList].map((name) => `.${name}`).join("")];
      });
      const reasons = {
        gone: "The element is no longer on the page. Take a new snapshot.",
        disabled: "The element is disabled.",
        hidden: "The element is not visible.",
        covered: `Another element covers it: ${quoted(String(found[1]).slice(0, 120))}.`,
      };
      return Object.hasOwn(reasons, found[0]) ? reasons[found[0]] : plain;
    } catch {
      return plain;
    }
  },

  /// Hears of the browser's downloads, and answers what to call once a tool
  /// is done: lines on those not told of yet.
  async downloads(browser) {
    if (!downloading.has(browser)) {
      const files = new Map();
      downloading.set(browser, files);
      try {
        const session = await browser.target().createCDPSession();
        session.on("Browser.downloadWillBegin", (file) => files.set(file.guid, { name: file.suggestedFilename, url: file.url, state: "inProgress" }));
        session.on("Browser.downloadProgress", ({ guid, state, filePath }) => files.has(guid) && Object.assign(files.get(guid), { state, path: filePath }));
        await session.send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true });
      } catch (error) {
        console.error("convoy: downloads will not be reported:", error);
      }
    }
    const files = downloading.get(browser);
    return async () => {
      const fresh = () => [...files.values()].some((file) => file.state === "inProgress" && !file.told);
      for (let tries = 0; tries < 20 && fresh(); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
      const lines = [];
      for (const [guid, file] of files) {
        const from = `${quoted(file.name)} from ${line(file.url).slice(0, 200)}`;
        if (file.state === "inProgress") {
          if (!file.told) lines.push(`The browser is downloading ${from}. A later call says when it is done.`);
          file.told = true;
          continue;
        }
        files.delete(guid);
        lines.push(file.state === "completed" ? `The browser downloaded ${from}${file.path ? ` to ${quoted(file.path)}` : ""}.` : `The download of ${from} was cancelled.`);
      }
      return lines;
    };
  },
};

const failing = (what, words) => [
  `response.appendResponseLine(\`Unable to ${what} selected page: \${error.message}.\`);`,
  `response.setError(new Error(\`Unable to ${words} page \${page.id}: \${error.message}.\`));`,
];
const FIXES = {
  "tools/pages.js": [
    ["validateUrl(request.params.url, {", "validateUrl((request.params.url = convoyFixes.address(request.params.url)), {", 2],
    ["await page.pptrPage.goto(request.params.url, options);", "await convoyFixes.travel(page, () => page.pptrPage.goto(request.params.url, options), request.params.url);"],
    ["await page.pptrPage.goBack(options);", "await convoyFixes.travel(page, () => page.pptrPage.goBack(options));"],
    ["await page.pptrPage.goForward(options);", "await convoyFixes.travel(page, () => page.pptrPage.goForward(options));"],
    [/await page\.pptrPage\.reload\((\{[^}]*\})\);/, "await convoyFixes.travel(page, () => page.pptrPage.reload($1));"],
    failing("navigate in the", "navigate"),
    failing("navigate back in the", "go back in"),
    failing("navigate forward in the", "go forward in"),
    failing("reload the", "reload"),
    // One opened in the background leaves the selection where it was.
    [/(response\.setIncludePages\(true\);\s+response\.setListThirdPartyDeveloperTools\(\);\s+\},\s+\};\s+\}\);\s+export const navigatePage)/, "if (request.params.background && previousPage && !previousPage.isClosed()) context.selectPage(previousPage);\n$1"],
    // The window is every tab's; the size is asked for one.
    [/await page\.pptrPage\.resize\(\{[^}]*\}\);/, "await page.emulate({ ...page.emulationSettings, viewport: { deviceScaleFactor: 0, ...page.emulationSettings.viewport, width: request.params.width, height: request.params.height } });"],
  ],
  "tools/tools.js": [
    ["import * as webmcpTools from './webmcp.js';", "import * as webmcpTools from './webmcp.js';\nimport { zod } from '../third_party/index.js';"],
    ["const tools = [];", "const tools = convoyFixes.siteTools(zod);"],
  ],
  "tools/input.js": [
    ["await page.pptrPage.keyboard.press(key);", "await page.pptrPage.keyboard.press(key, { commands: convoyFixes.commands(key, modifiers) });"],
    ["`Successfully pressed key: ${keys}`", "`Successfully pressed key: ${keys}.${convoyFixes.clipboard(key, modifiers)}`"],
    ["? 'The element did not become interactive within the configured timeout.'", "? await convoyFixes.why(page, uid)"],
  ],
  "McpPage.js": [
    ["await page.setGeolocation(null);", "await page.setGeolocation(null);\nawait convoyFixes.location(this, false);"],
    ["await page.setGeolocation(options.geolocation);", "await page.setGeolocation(options.geolocation);\nawait convoyFixes.location(this, true);"],
  ],
  "ToolHandler.js": [
    ["await validateToolFiles(tool, params, context, isLocalBrowser(browser));", "convoyFixes.visit(tool, params);\nawait validateToolFiles(tool, params, context, isLocalBrowser(browser));"],
    ["response.setPage(page);", "convoyFixes.visit(tool, params, page);\nresponse.setPage(page);"],
    // Thrown here, nothing of the page is answered.
    ["const devToolsData = await context.getDevToolsData(page);", "convoyFixes.visit(tool, params, page, response);\nconst devToolsData = await context.getDevToolsData(page);"],
    ["logger?.(`${tool.name} browser: resolved`);", "const downloads = await convoyFixes.downloads(browser);"],
    ["onTelemetryData(devToolsData, context.getSelectedMcpPageUrl(page));", "for (const line of await downloads()) response.appendResponseLine(line);\nonTelemetryData(devToolsData, context.getSelectedMcpPageUrl(page));"],
  ],
  // A page's words must not read as the server's own lines.
  "formatters/SnapshotFormatter.js": [
    ['`"${serializedAXNodeRoot.name}"`', "convoyFixes.quoted(serializedAXNodeRoot.name)"],
    ['`${attr}="${val}"`', "`${attr}=${convoyFixes.quoted(val)}`"],
  ],
  "formatters/ConsoleFormatter.js": [
    ["[${msg.type}] ${msg.text} (", "[${msg.type}] ${convoyFixes.line(msg.text)} ("],
    ["`Message: ${msg.type}> ${msg.text}`", "`Message: ${msg.type}> ${convoyFixes.line(msg.text)}`"],
  ],
  "McpResponse.js": [
    ["${truncateTitle(title)} (${url})", "${convoyFixes.line(truncateTitle(title))} (${url})"],
    ['"${dialog.defaultValue()}"', "${convoyFixes.quoted(dialog.defaultValue())}"],
    ["${dialog.type()}: ${dialog.message()}", "${dialog.type()}: ${convoyFixes.line(dialog.message())}"],
    ["if (regularPages.length) {", "if (!regularPages.length) response.push('No pages are open. Open one with new_page.');\nif (regularPages.length) {"],
  ],
};

if (!modules.registerHooks) throw new Error("The browser needs Node.js 22.15 or newer.");
modules.registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const name = /\/chrome-devtools-mcp\/out\/Default\/gen\/src\/(.+)$/.exec(url)?.[1];
    if (!Object.hasOwn(FIXES, name ?? "")) return loaded;
    let source = Buffer.from(loaded.source).toString();
    for (const [from, to, times = 1] of FIXES[name]) {
      const parts = source.split(from).length - 1;
      const found = typeof from === "string" ? parts : Number(from.test(source));
      if (found !== times) throw new Error(`Convoy's fix of ${name} no longer fits: ${from}`);
      source = typeof from === "string" ? source.replaceAll(from, () => to) : source.replace(from, to);
    }
    return { ...loaded, source };
  },
});
