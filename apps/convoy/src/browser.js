// The browser beside a session: the Chrome the agents drive (convoy-core
// browser), shown here and driven by hand too. It runs without a window of its
// own; this panel talks to it over its DevTools socket, draws the frames it
// sends and passes the mouse and the keyboard back.
//
// The element is made once and moved into place after each render, as the
// terminals are.

import { Channel } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { address, consoleNote, elementNote, fillsWindow, keyPress, MAC } from "./browser-input.js";
import { anySession, attempt, call, state, toast } from "./state.js";
import { invoke } from "./transport.js";
import { icons } from "./icons.js";
import { button, escape } from "./ui.js";
import { installRunBar } from "./run-bar.js";
import { t } from "./i18n.js";

const WIDTH_KEY = "convoy.browser.width";
const SIZES = { phone: [390, 844], tablet: [768, 1024], laptop: [1280, 800] };

// ------------------------------------------------- run inside the page ---

const selectAt = (x, y) => {
  const list = document.elementFromPoint(x, y)?.closest("select");
  if (!list || list.disabled || list.multiple || list.size > 1) return null;
  const box = list.getBoundingClientRect();
  return {
    left: box.left,
    top: box.bottom,
    width: box.width,
    index: list.selectedIndex,
    options: [...list.options].map((option) => ({ label: option.label, disabled: option.disabled })),
  };
};
const chooseAt = (x, y, index) => {
  const list = document.elementFromPoint(x, y)?.closest("select");
  if (!list) return;
  list.focus();
  list.selectedIndex = index;
  for (const name of ["input", "change"]) list.dispatchEvent(new Event(name, { bubbles: true }));
};
const selectedText = () => {
  const field = document.activeElement;
  if (typeof field?.selectionStart === "number") return field.value.slice(field.selectionStart, field.selectionEnd);
  return String(getSelection());
};

/// The element under a point: its place, and what tells it apart to an agent.
const blockAt = (x, y) => {
  let block = document.elementFromPoint(x, y);
  while (block?.shadowRoot?.elementFromPoint(x, y) && block.shadowRoot.elementFromPoint(x, y) !== block) block = block.shadowRoot.elementFromPoint(x, y);
  if (!block) return null;
  const steps = [];
  for (let node = block; node && node !== document.documentElement && steps.length < 5; node = node.parentElement) {
    if (node.id) {
      steps.unshift(`#${CSS.escape(node.id)}`);
      break;
    }
    const alike = [...(node.parentElement?.children ?? [])].filter((other) => other.localName === node.localName);
    steps.unshift(node.localName + (alike.length > 1 ? `:nth-of-type(${alike.indexOf(node) + 1})` : ""));
  }
  const { left, top, width, height } = block.getBoundingClientRect();
  return { box: { left, top, width, height }, selector: steps.join(" > "), text: (block.innerText || block.alt || block.ariaLabel || block.placeholder || "").slice(0, 200) };
};
/// Where the page says its icon is. Runs inside the page.
const iconOf = () => document.querySelector('link[rel~="icon"]')?.href ?? new URL("/favicon.ico", location.href).href;

/// `only` is the one page this shows, in a window of its own; the panel beside
/// a session shows all the others.
/// The size the page has, as the picture counts it, and its window's width.
// ponytail: clicks land right on a page a phone would shrink; picking an element on one does not.
const sizeOf = () => [Math.round(innerWidth * visualViewport.scale), Math.round(innerHeight * visualViewport.scale), outerWidth];

/// `share` puts a text and a picture into the message being written to the
/// session's agent, not sent. It answers why it could not, or null.
export function installBrowser({ render, savePref, share, only = null }) {
  /// The connection to the browser, a new object each time.
  let socket = null;
  let connecting = null;
  let calls = 0;
  const waiting = new Map();
  /// The open pages, by their id: what the tabs show.
  const pages = new Map();
  let active = null;
  /// The connection to the active page, inside the socket, and to every page
  /// shown so far: letting one go would undo the size the page has, under an
  /// agent at work in it.
  let session = null;
  const sessions = new Map();
  /// The sizes pages were given here, and by agents: those are left alone.
  const ours = new Map();
  const theirs = new Map();
  let laidOut = 0;
  let visible = false;
  let size = { width: 0, height: 0 };
  let focused = null;
  /// Who drives (convoy-core browser::control), and whether that keeps the
  /// user's clicks and typing out.
  let driver = { holder: "free" };
  let locked = false;
  /// The pages shown in windows of their own.
  let away = new Set();
  /// Every page that was open when this connected is known: another is new.
  let ready = false;
  let wide = false;
  /// Each page's icon, as [the site it is from, data address].
  const pictures = new Map();
  const downloads = new Map();
  /// How the page is laid out: a device's size or the panel's own, the
  /// colours it is asked for, and the zoom.
  const look = { size: "fit", colours: "app", zoom: 1 };
  /// Elements are being picked to comment on, not clicked.
  let picking = false;

  const root = document.createElement("div");
  root.className = "browser";
  root.innerHTML = `
    <div class="browser__top" ${only ? "hidden" : ""}>
      <div class="browser__tabs" role="tablist"></div>
      ${button({ icon: "popout", kind: "quiet", title: t("Open this page in its own window"), data: { browser: "popout" } })}
      ${button({ icon: "expand", kind: "quiet", title: t("Expand or shrink"), data: { browser: "expand" } })}
      ${button({ icon: "sidebarRight", kind: "quiet", title: t("Hide the browser"), data: { browser: "hide" } })}
    </div>
    <div class="browser__bar">
      ${button({ icon: "arrowLeft", kind: "quiet", title: t("Back"), data: { browser: "back" } })}
      ${button({ icon: "arrowRight", kind: "quiet", title: t("Forward"), data: { browser: "forward" } })}
      ${button({ icon: "refresh", kind: "quiet", title: t("Reload"), data: { browser: "reload" } })}
      <div class="browser__where">
        <input class="browser__address" id="browser-address" type="text" spellcheck="false" autocomplete="off"
               aria-label="${escape(t("Address or search"))}" placeholder="${escape(t("Address or search"))}" />
        <div class="browser__shown" aria-hidden="true"></div>
        ${button({ icon: "open", kind: "quiet", title: t("Open in your own browser"), data: { browser: "external" } })}
      </div>
      ${button({ icon: "camera", kind: "quiet", title: t("Add a screenshot to the message"), data: { browser: "shoot" } })}
      ${button({ icon: "pointer", kind: "quiet", title: t("Comment on an element or an area"), data: { browser: "pick" } })}
      ${button({ icon: "more", kind: "quiet", title: t("More"), data: { browser: "more" } })}
      ${only ? button({ icon: "sidebarRight", kind: "quiet", title: t("Put it back beside the session"), data: { browser: "dock" } }) : ""}
    </div>
    <div class="run-bar" hidden></div>
    <div class="browser__note" hidden></div>
    <div class="browser__screen">
      <div class="browser__sheet"><img class="browser__frame" alt="" draggable="false" /></div>
      <textarea class="browser__keys" id="browser-keys" aria-label="${escape(t("Page"))}" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
      <div class="browser__status" hidden></div>
      <button class="button button--danger-solid browser__stop" data-browser="take" hidden>${icons.stop}${escape(t("Stop"))}</button>
    </div>
    <div class="browser__control" role="status" hidden></div>`;
  const find = (name) => root.querySelector(`.browser__${name}`);
  const [tabs, field, shown, note, screen, sheet, frame, keys, status, stop, control] = ["tabs", "address", "shown", "note", "screen", "sheet", "frame", "keys", "status", "stop", "control"].map(find);

  // ------------------------------------------------------------ socket ---

  /// Sends one command, to the active page unless `to` is null. Answers its
  /// result, or null when it failed or the browser went away.
  function send(method, params = {}, to = session) {
    if (!socket || to === undefined) return Promise.resolve(null);
    const id = ++calls;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      const text = JSON.stringify({ id, method, params, ...(to ? { sessionId: to } : {}) });
      invoke("browser_send", { text }).catch(() => {});
    });
  }
  /// Commands to a page while none is connected are dropped, not sent to the
  /// browser itself.
  /// While an agent works, so is what would disturb it; letting go of a
  /// button or a key is not, or it would stay down.
  const DISTURBS = /^(Input\.|Page\.(navigate|reload|handleJavaScriptDialog))/;
  const toPage = (method, params) =>
    !session || (locked && DISTURBS.test(method) && !["mouseReleased", "keyUp"].includes(params?.type)) ? Promise.resolve(null) : send(method, params);

  async function evaluate(run, ...args) {
    const expression = `(${run})(${args.map((value) => JSON.stringify(value)).join(",")})`;
    const answer = toPage("Runtime.evaluate", { expression, returnByValue: true });
    // A page stopped in a dialog or a loop never answers.
    const late = new Promise((resolve) => setTimeout(resolve, 400, null));
    return (await Promise.race([answer, late]))?.result?.value ?? null;
  }

  function say(text, again = false) {
    status.hidden = !text;
    status.innerHTML = text ? `<p>${escape(text)}</p>${again ? button({ label: t("Try again"), data: { browser: "connect" } }) : ""}` : "";
  }

  function lost(text) {
    socket = null;
    session = null;
    active = null;
    ready = false;
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
    pages.clear();
    for (const known of [sessions, ours, theirs]) known.clear();
    driver = { holder: "free" };
    drawControl();
    frame.removeAttribute("src");
    draw();
    drawNote();
    say(text, true);
  }

  /// Whoever asks while it connects waits for the same connection.
  const connect = () => (connecting ??= begin().finally(() => (connecting = null)));

  async function begin() {
    if (socket) return;
    say(t("Starting the browser…"));
    const messages = new Channel();
    messages.onmessage = (text) => {
      if (text) return heard(JSON.parse(text));
      if (socket === messages) lost(t("The browser closed."));
    };
    const opened = await attempt("browser_open", { messages });
    if (!opened.ok) return say(t(opened.error), true);
    socket = messages;
    say("");
    // Answers once every page already open was reported.
    await send("Target.setDiscoverTargets", { discover: true }, null);
    if (!only) send("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: true }, null);
    if (only) return pages.has(only) ? select(only) : getCurrentWindow().close();
    // Chrome that has only just started may still be opening its first page: one
    // made here as well would stay behind as an empty tab.
    for (let tries = 0; !pages.size && socket && tries < 20; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!pages.size) await send("Target.createTarget", { url: "about:blank" }, null);
    ready = true;
    if (!active) await select(last());
  }

  /// The pages with a tab here, and the one to show when none was chosen.
  const here = () => [...pages.values()].filter((page) => (only ? page.targetId === only : !away.has(page.targetId)));
  const last = () => here().at(-1)?.targetId;

  function heard(message) {
    if (message.id) {
      waiting.get(message.id)?.(message.error ? null : message.result);
      waiting.delete(message.id);
      return;
    }
    const { method, params } = message;
    if (method === "Convoy.control") {
      const asked = params.message && params.message !== driver.message;
      driver = params;
      if (asked && !visible) toast(t("An agent needs you in the browser: {text}", { text: params.message }));
      return drawControl();
    }
    if (method === "Convoy.windows") {
      if (only) return;
      const back = [...away].find((id) => !params.includes(id) && pages.has(id));
      away = new Set(params);
      // Its own window gives the page its size now.
      for (const id of away) if (sessions.has(id) && id !== active) letGo(id);
      if (back) select(back);
      else if (away.has(active)) {
        const gone = active;
        select(last());
        letGo(gone);
      }
      return draw();
    }
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      const info = params.targetInfo;
      if (info.type !== "page") return;
      const before = pages.get(info.targetId);
      const fresh = !before;
      pages.set(info.targetId, info);
      // A page an agent or a link opened comes to the front; one opened from a
      // window of its own gets such a window too.
      if (fresh && only && active && info.openerId === only) call("browser_window", { page: info.targetId });
      else if (fresh && ready && !away.has(info.openerId)) select(info.targetId);
      // Nor is the agent's page left behind when it goes on in another tab.
      else if (locked && !only && before && before.url !== info.url && !away.has(info.targetId)) select(info.targetId);
      draw();
    } else if (method === "Target.targetDestroyed") {
      if (!pages.delete(params.targetId)) return;
      for (const known of [pictures, sessions, ours, theirs]) known.delete(params.targetId);
      if (only === params.targetId) return getCurrentWindow().close();
      if (active === params.targetId) select(last());
      draw();
    } else if (method === "Browser.downloadWillBegin") {
      downloads.set(params.guid, params.suggestedFilename);
    } else if (method === "Browser.downloadProgress") {
      if (params.state === "inProgress" || !downloads.has(params.guid)) return;
      if (params.state === "completed") toast(t("Downloaded {name}", { name: params.filePath || downloads.get(params.guid) }));
      downloads.delete(params.guid);
    } else if (message.sessionId !== session) {
      return;
    } else if (method === "Page.screencastFrame") {
      send("Page.screencastFrameAck", { sessionId: params.sessionId });
      clearTimeout(awaited);
      frame.src = `data:image/jpeg;base64,${params.data}`;
    } else if (method === "Page.javascriptDialogOpening") {
      ask(params);
    } else if (method === "Page.javascriptDialogClosed") {
      drawNote();
    } else trouble(method, params);
  }

  // ------------------------------------------------------------- pages ---

  async function select(id) {
    if (active === id) return;
    const before = session;
    active = id ?? null;
    session = null;
    frame.removeAttribute("src");
    draw();
    drawNote();
    // Without Page a dialog there does not wait for an answer nobody sees.
    if (before) for (const method of ["Page.stopScreencast", "Page.disable"]) send(method, {}, before);
    if (!id) return say(socket && pages.size ? t("The open pages are in their own windows.") : "");
    say("");
    if (!sessions.has(id)) {
      const attached = await send("Target.attachToTarget", { targetId: id, flatten: true }, null);
      if (!attached) return;
      if (active !== id || sessions.has(id)) return void send("Target.detachFromTarget", { sessionId: attached.sessionId }, null);
      sessions.set(id, attached.sessionId);
    }
    session = sessions.get(id);
    toPage("Page.enable");
    // The caret blinks and focus styles show though no window has the focus.
    toPage("Emulation.setFocusEmulationEnabled", { enabled: true });
    toPage("Page.bringToFront");
    colour();
    arrange();
    picture(id);
  }

  function letGo(id) {
    // Said outright: Chrome on Windows and Linux leaves the page the size this
    // connection gave it, which its new window would take for an agent's.
    if (ours.has(id)) send("Emulation.clearDeviceMetricsOverride", {}, sessions.get(id));
    send("Target.detachFromTarget", { sessionId: sessions.get(id) }, null);
    for (const known of [sessions, ours, theirs]) known.delete(id);
  }

  async function arrange() {
    const id = active;
    laidOut = 0;
    await measure();
    if (active === id && !laidOut) show();
  }

  /// Whose size the page has: an agent may have given it one, and Chrome does
  /// not say so.
  async function measure() {
    const id = active;
    const [width, height, across] = (await evaluate(sizeOf)) ?? [];
    // Just laid out here, the page may not have followed yet.
    if (!width || !visible || id !== active || (laidOut && performance.now() - laidOut < 900)) return;
    const has = (known) => known && Math.abs(width - known[0]) < 2 && Math.abs(height - known[1]) < 2;
    if (has(theirs.get(id) ?? ours.get(id))) return;
    // Nobody gives the page a size.
    if (fillsWindow(width, across)) withdraw();
    else if (has(ours.get(id))) theirs.delete(id);
    else {
      theirs.set(id, [width, height]);
      Object.assign(look, { size: "fit", zoom: 1 });
    }
    show();
  }

  /// Forgets a page's size, for one to be given anew: Chrome passes over the
  /// size a connection has set already.
  function withdraw() {
    theirs.delete(active);
    if (ours.delete(active)) toPage("Emulation.clearDeviceMetricsOverride");
  }

  /// Fetches the icon of the page shown. Chrome does it: a page's icon may be
  /// on another site, and this window loads nothing from outside.
  async function picture(id) {
    const at = pages.get(id)?.url;
    const site = /^https?:\/\/[^/]+/.exec(at ?? "")?.[0];
    if (id !== active || !site || pictures.get(id)?.[0] === site) return;
    pictures.set(id, [site, null]);
    const url = await evaluate(iconOf);
    const frameId = (await toPage("Page.getFrameTree"))?.frameTree.frame.id;
    if (!url || !frameId) return pictures.delete(id);
    const options = { disableCache: false, includeCredentials: false };
    const stream = url.startsWith("data:image/") ? null : (await toPage("Network.loadNetworkResource", { frameId, url, options }))?.resource?.stream;
    // ponytail: one read, a megabyte at most; an icon larger than that is left out.
    const read = stream && (await toPage("IO.read", { handle: stream, size: 1 << 20 }));
    if (stream) toPage("IO.close", { handle: stream });
    if (pages.get(id)?.url.startsWith(site) !== true) return pictures.delete(id);
    const drawn = read?.data && (read.base64Encoded || read.data.includes("<svg"));
    const body = drawn && (read.base64Encoded ? read.data : btoa(unescape(encodeURIComponent(read.data))));
    pictures.set(id, [site, stream === null ? url : body && `data:image/${read.base64Encoded ? "png" : "svg+xml"};base64,${body}`]);
    draw();
  }

  /// Has the page laid out at the size asked for, and its frames sent.
  function show() {
    const box = screen.getBoundingClientRect();
    if (!visible || !session || box.width < 1 || box.height < 1) return;
    const given = SIZES[look.size] ?? theirs.get(active);
    const [width, height] = given ?? [box.width / look.zoom, box.height / look.zoom];
    size = { width: Math.round(width), height: Math.round(height) };
    laidOut = performance.now();
    const fit = given ? Math.min(1, box.width / width, box.height / height) : look.zoom;
    const drawn = { width: size.width * fit, height: size.height * fit };
    Object.assign(sheet.style, given ? { width: `${drawn.width}px`, height: `${drawn.height}px` } : { width: "", height: "" });
    if (!theirs.has(active)) {
      ours.set(active, [size.width, size.height]);
      // ponytail: a device's size alone; its touch and user agent when a site needs them.
      toPage("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: fit > 1 ? devicePixelRatio * fit : 0, mobile: false });
    }
    film({ format: "jpeg", quality: 85, maxWidth: Math.round(drawn.width * devicePixelRatio), maxHeight: Math.round(drawn.height * devicePixelRatio) });
  }

  /// Has Chrome send the page's frames. Begun again, or a still page keeps its
  /// last frame, of the old size; and again when none came, as happens to a page
  /// that was just opening.
  let awaited = 0;
  function film(params, tries = 5) {
    toPage("Page.stopScreencast");
    toPage("Page.startScreencast", params);
    clearTimeout(awaited);
    if (tries) awaited = setTimeout(() => visible && session && film(params, tries - 1), 1000);
  }

  function colour() {
    const dark = getComputedStyle(document.documentElement).colorScheme.includes("dark");
    const value = look.colours === "app" ? (dark ? "dark" : "light") : look.colours;
    toPage("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  }

  function hide() {
    toPage("Page.stopScreencast");
  }

  // Chrome reports a page's new address but not a title that changed later.
  setInterval(async () => {
    if (!visible || !socket) return;
    const open = (await send("Target.getTargets", {}, null))?.targetInfos ?? [];
    let changed = false;
    for (const info of open) {
      const known = pages.get(info.targetId);
      if (!known || (known.title === info.title && known.url === info.url)) continue;
      pages.set(info.targetId, info);
      changed = true;
    }
    if (changed) draw();
    picture(active);
    measure();
  }, 1000);

  let settle = 0;
  new ResizeObserver(() => {
    clearTimeout(settle);
    settle = setTimeout(show, 100);
  }).observe(screen);

  async function step(by) {
    const history = await toPage("Page.getNavigationHistory");
    const entry = history?.entries[history.currentIndex + by];
    if (entry) toPage("Page.navigateToHistoryEntry", { entryId: entry.id });
  }

  async function navigate(text) {
    const url = address(text);
    if (!url) return;
    if (!socket) await connect();
    if (!(await toPage("Page.navigate", { url }))) toast(t("Could not open the link"));
    focusPage();
  }

  /// Shows the session's app: in the tab that has it, else in a new one.
  async function openApp(url) {
    if (!socket) await connect();
    // Without Chrome there is still the user's own browser.
    if (!socket) return invoke("plugin:opener|open_url", { url }).catch(() => toast(t("Could not open the link")));
    if (locked) return toast(t("An agent is working here. Your clicks and typing are off."));
    const site = new URL(url).origin;
    const open = here().find((page) => page.url === site || page.url.startsWith(`${site}/`));
    if (open) {
      await select(open.targetId);
      toPage("Page.reload");
    } else if (active && blank(pages.get(active)?.url)) toPage("Page.navigate", { url });
    else send("Target.createTarget", { url }, null);
  }
  const app = only ? null : installRunBar(root.querySelector(".run-bar"), openApp);

  // -------------------------------------------------------------- draw ---

  const blank = (url) => !url || url === "about:blank" || url.startsWith("chrome://new");

  function draw() {
    const name = (page) => (blank(page.url) ? t("New page") : page.title || page.url);
    tabs.innerHTML = `${here()
      .map((page) => {
        const picture = pictures.get(page.targetId)?.[1];
        return `
        <div class="browser__tab" role="tab" aria-selected="${page.targetId === active}">
          <button class="browser__tab-title" data-browser-tab="${escape(page.targetId)}" title="${escape(page.title || page.url)}">${picture ? `<img src="${escape(picture)}" alt="" />` : icons.preview}<span>${escape(name(page))}</span></button>
          <button class="browser__tab-close" data-browser-close="${escape(page.targetId)}" aria-label="${escape(t("Close"))}">${icons.close}</button>
        </div>`;
      })
      .join("")}${button({ icon: "plus", kind: "quiet", title: t("New page"), data: { browser: "new" } })}`;
    const url = pages.get(active)?.url;
    // The site stands out and the rest is dimmed; the field itself has it all.
    const [, site, rest] = /^https?:\/\/([^/?#]+)(.*)$/.exec(url ?? "") ?? [null, blank(url) ? "" : url, ""];
    shown.innerHTML = `<b>${escape(site)}</b>${escape(rest === "/" ? "" : rest)}`;
    root.classList.toggle("browser--blank", !site);
    if (only && active) getCurrentWindow().setTitle(name(pages.get(active))).catch(() => {});
    if (document.activeElement !== field) field.value = blank(url) ? "" : url;
    guard();
  }

  /// Who drives: a button over the page that stops an agent at work, or a
  /// line below it while the user has the browser.
  function drawControl() {
    const item = driver.holder === "agent" ? anySession(driver.session) : null;
    const before = locked;
    locked = driver.holder === "agent";
    root.classList.toggle("browser--locked", locked);
    stop.hidden = !locked;
    stop.title = item ? t("{name} is working here. Your clicks and typing are off.", { name: item.title }) : t("An agent is working here. Your clicks and typing are off.");
    if (locked && !before) root.querySelector(".browser__menu")?.remove();
    control.hidden = driver.holder !== "user";
    const text = driver.message ? t("The agent asks you: {text}", { text: driver.message }) : t("You have control. Agents wait until you give it back.");
    const html = `<span>${escape(text)}</span>${button({ label: t("Give back to agents"), kind: "primary", data: { browser: "give" } })}`;
    // Drawn only when it changes, so its button is not replaced under a click.
    if (control.dataset.drawn !== html) {
      control.innerHTML = html;
      control.dataset.drawn = html;
    }
    guard();
  }

  /// Turns off the buttons that would disturb an agent at work. Looking
  /// through the tabs stays.
  function guard() {
    const actions = ["back", "forward", "reload", "new", "accept", "refuse", "hard", "wipe", "wipe-now", "zoom-in", "zoom-out"].map((name) => `[data-browser="${name}"]`);
    const disturbing = `${actions}, .browser__address, .browser__prompt, .browser__tab-close, [data-browser-look]`;
    for (const node of root.querySelectorAll(disturbing)) node.disabled = locked;
  }

  /// The line above the page, when it has no dialog open: whether agents
  /// can use the browser.
  function drawNote() {
    root.querySelector(".browser__menu")?.remove();
    note.hidden = !!only || !!state.settings.agent_browser;
    note.innerHTML = note.hidden ? "" : `<span>${escape(t("Agents can't use this browser yet."))}</span>${button({ label: t("Let them use it"), kind: "quiet", data: { browser: "allow" } })}`;
  }

  /// An alert, a confirm or a prompt: the page waits until it is answered,
  /// here or by the agent.
  function ask({ message, type, defaultPrompt }) {
    note.hidden = false;
    note.innerHTML = `
      <span>${escape(message)}</span>
      ${type === "prompt" ? `<input class="browser__prompt" id="browser-prompt" type="text" value="${escape(defaultPrompt ?? "")}" />` : ""}
      ${type === "alert" ? "" : button({ label: t("Cancel"), kind: "quiet", data: { browser: "refuse" } })}
      ${button({ label: t("OK"), kind: "primary", data: { browser: "accept" } })}`;
    guard();
  }

  function answer(accept) {
    const text = root.querySelector(".browser__prompt")?.value;
    toPage("Page.handleJavaScriptDialog", { accept, ...(text === undefined ? {} : { promptText: text }) });
    drawNote();
  }

  // ------------------------------------------------------------- mouse ---

  const BUTTONS = ["left", "middle", "right", "back", "forward"];
  const point = (event) => {
    const box = sheet.getBoundingClientRect();
    return { x: ((event.clientX - box.left) / box.width) * size.width, y: ((event.clientY - box.top) / box.height) * size.height };
  };
  const held = (event) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  // One after another: a press first asks the page what is under it.
  let turn = Promise.resolve();
  const inTurn = (run) => (turn = turn.then(run, run));
  const mouse = (type, event, more = {}) => {
    const params = { type, ...point(event), modifiers: held(event), buttons: event.buttons, ...more };
    inTurn(() => void toPage("Input.dispatchMouseEvent", params));
  };
  const focusPage = () => keys.focus({ preventScroll: true });
  let pressed = false;

  screen.addEventListener("mousedown", (event) => {
    if (event.target.closest(".browser__status, .browser__menu, .browser__stop, .browser__comment")) return;
    event.preventDefault();
    if (picking) return pickFrom(event);
    root.querySelector(".browser__menu")?.remove();
    focusPage();
    if (locked || !sheet.contains(event.target)) return;
    const { x, y } = point(event);
    const params = { type: "mousePressed", x, y, modifiers: held(event), button: BUTTONS[event.button], buttons: event.buttons, clickCount: event.detail || 1 };
    pressed = true;
    inTurn(async () => {
      // Chrome draws a list's options in a window of its own, which the
      // frames leave out, so they are listed here.
      const list = event.button === 0 ? await evaluate(selectAt, x, y) : null;
      if (list) return locked || options(list, x, y);
      toPage("Input.dispatchMouseEvent", params);
    });
  });
  addEventListener("mouseup", (event) => {
    if (!pressed) return;
    pressed = false;
    mouse("mouseReleased", event, { button: BUTTONS[event.button], clickCount: event.detail || 1 });
  });
  let moved = null;
  addEventListener("mousemove", (event) => {
    if (picking) return pickOver(event);
    if (!pressed && !(event.target instanceof Node && screen.contains(event.target))) return;
    // One a frame is as many as can be seen.
    if (!moved) requestAnimationFrame(() => (mouse("mouseMoved", moved, { button: pressed ? "left" : "none" }), (moved = null)));
    moved = event;
  });
  screen.addEventListener(
    "wheel",
    (event) => {
      if (event.target.closest(".browser__menu, .browser__comment")) return;
      if (picking) unmark();
      event.preventDefault();
      root.querySelector(".browser__menu")?.remove();
      const unit = event.deltaMode === 1 ? 16 : 1;
      mouse("mouseWheel", event, { deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
    },
    { passive: false },
  );

  function options(list, x, y) {
    const menu = document.createElement("div");
    menu.className = "browser__menu";
    menu.setAttribute("role", "listbox");
    menu.innerHTML = list.options
      .map((option, index) => `<button role="option" aria-selected="${index === list.index}" data-browser-option="${index}" ${option.disabled ? "disabled" : ""}>${escape(option.label)}</button>`)
      .join("");
    Object.assign(menu.style, { left: `${(list.left / size.width) * 100}%`, top: `${(list.top / size.height) * 100}%`, minWidth: `${(list.width / size.width) * 100}%` });
    menu.addEventListener("click", (event) => {
      const chosen = event.target.closest("[data-browser-option]");
      if (!chosen) return;
      evaluate(chooseAt, x, y, Number(chosen.dataset.browserOption));
      menu.remove();
      focusPage();
    });
    sheet.append(menu);
    // Room below may be short: it rises until all of it shows.
    const over = menu.offsetTop + menu.offsetHeight - sheet.clientHeight;
    if (over > 0) menu.style.top = `${Math.max(0, menu.offsetTop - over)}px`;
    menu.querySelector('[aria-selected="true"]')?.focus();
  }

  // ------------------------------------------------- into the message ---

  /// A picture of the page as it is shown, or null.
  const shoot = async (more = {}) => (await toPage("Page.captureScreenshot", { format: "jpeg", quality: 85, ...more }))?.data ?? null;

  async function give(text, data) {
    const refused = await share({ text, image: data && { media_type: "image/jpeg", data, name: "browser.jpg" } });
    toast(refused ? t(refused) : t("Added to the message."), refused ? "error" : "info");
  }

  async function shootPage(whole) {
    const area = whole && (await toPage("Page.getLayoutMetrics"))?.cssContentSize;
    // Sent at one pixel to a point, and no longer than an agent can look at.
    const clip = area && { x: 0, y: 0, width: area.width, height: Math.min(area.height, 7500), scale: 1 / devicePixelRatio };
    const data = await shoot(clip ? { captureBeyondViewport: true, clip } : {});
    if (!data) return toast(t("Could not take a screenshot"), "error");
    await give("", data);
  }

  /// The part of a picture of the page around `box`, with the box outlined.
  async function cut(data, box) {
    const image = new Image();
    image.src = `data:image/jpeg;base64,${data}`;
    await image.decode();
    const scale = image.naturalWidth / size.width;
    const margin = 32;
    const left = Math.max(0, box.left - margin);
    const top = Math.max(0, box.top - margin);
    const width = Math.min(size.width, box.left + box.width + margin) - left;
    const height = Math.min(size.height, box.top + box.height + margin) - top;
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: Math.max(1, width * scale), height: Math.max(1, height * scale) });
    const paper = canvas.getContext("2d");
    paper.scale(scale, scale);
    paper.drawImage(image, -left, -top, size.width, size.height);
    paper.strokeStyle = getComputedStyle(root).getPropertyValue("--state-failed");
    paper.lineWidth = 2;
    paper.strokeRect(box.left - left, box.top - top, box.width, box.height);
    return canvas.toDataURL("image/jpeg", 0.9).split(",")[1];
  }

  let looking = false;
  /// Where a drag over an area began.
  let from = null;
  const unmark = () => root.querySelector(".browser__mark")?.remove();
  const uncomment = () => root.querySelector(".browser__comment")?.remove();

  function pick(on = !picking) {
    picking = on;
    from = null;
    unmark();
    uncomment();
    root.classList.toggle("browser--picking", on);
    root.querySelector('[data-browser="pick"]').setAttribute("aria-pressed", String(on));
    if (on) focusPage();
  }

  function mark(box) {
    let drawn = root.querySelector(".browser__mark");
    if (!drawn) {
      drawn = document.createElement("div");
      drawn.className = "browser__mark";
      sheet.append(drawn);
    }
    const across = (value) => `${(value / size.width) * 100}%`;
    const down = (value) => `${(value / size.height) * 100}%`;
    Object.assign(drawn.style, { left: across(box.left), top: down(box.top), width: across(box.width), height: down(box.height) });
  }

  const between = (a, b) => ({ left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });
  const dragged = (box) => box.width > 6 || box.height > 6;

  async function pickOver(event) {
    if (root.querySelector(".browser__comment")) return;
    const at = point(event);
    if (from) return dragged(between(from, at)) ? mark(between(from, at)) : undefined;
    if (looking || !(event.target instanceof Node && sheet.contains(event.target))) return;
    looking = true;
    const block = await evaluate(blockAt, at.x, at.y);
    looking = false;
    if (picking && block && !from && !root.querySelector(".browser__comment")) mark(block.box);
  }

  function pickFrom(event) {
    if (event.button !== 0 || !sheet.contains(event.target)) return;
    uncomment();
    from = point(event);
    addEventListener("mouseup", async (up) => {
      const start = from;
      from = null;
      if (!picking || !start) return;
      const area = between(start, point(up));
      const picked = dragged(area) ? { box: area } : await evaluate(blockAt, start.x, start.y);
      if (picked && picking) comment(picked);
    }, { once: true });
  }

  /// The box to write in, beside what was picked. What it says goes into the
  /// message with a picture of the place.
  function comment(picked) {
    mark(picked.box);
    const form = document.createElement("div");
    form.className = "browser__comment";
    form.innerHTML = `
      <textarea class="field__input" id="browser-comment" rows="3" aria-label="${escape(t("Comment"))}" placeholder="${escape(t("What should change here?"))}"></textarea>
      <div class="browser__comment-actions">
        ${button({ label: t("Cancel"), kind: "quiet", data: { browser: "uncomment" } })}
        ${button({ label: t("Add to the message"), kind: "primary", data: { browser: "comment" } })}
      </div>`;
    const text = form.querySelector("textarea");
    const add = async () => {
      if (!text.value.trim()) return text.focus();
      // The page may move on while this is written, so it is drawn by now.
      const data = await photo;
      uncomment();
      unmark();
      await give(elementNote({ ...picked, url: pages.get(active)?.url, comment: text.value }), data);
      if (picking) focusPage();
    };
    const photo = shoot().then((data) => data && cut(data, picked.box)).catch(() => null);
    form.querySelector('[data-browser="comment"]').addEventListener("click", add);
    text.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        add();
      } else if (event.key === "Escape") {
        uncomment();
        unmark();
        focusPage();
      }
    });
    screen.append(form);
    const area = screen.getBoundingClientRect();
    const at = root.querySelector(".browser__mark").getBoundingClientRect();
    const within = (value, limit) => `${Math.max(8, Math.min(value, limit - 8))}px`;
    const below = at.bottom - area.top + 8;
    form.style.left = within(at.left - area.left, area.width - form.offsetWidth);
    form.style.top = within(below + form.offsetHeight + 8 > area.height ? at.top - area.top - form.offsetHeight - 8 : below, area.height - form.offsetHeight);
    text.focus();
  }

  /// The page's errors and warnings so far. Chrome keeps them and tells them
  /// all to whoever starts listening, so nothing listens until this is asked.
  async function troubles() {
    heardTroubles = [];
    toPage("Log.enable");
    await toPage("Runtime.enable");
    await new Promise((resolve) => setTimeout(resolve, 200));
    toPage("Log.disable");
    toPage("Runtime.disable");
    const found = heardTroubles;
    heardTroubles = null;
    if (!found.length) return toast(t("This page has no errors or warnings."));
    await give(consoleNote(pages.get(active)?.url, found));
  }
  let heardTroubles = null;
  function trouble(method, params) {
    if (!heardTroubles) return;
    if (method === "Runtime.consoleAPICalled" && ["error", "warning", "assert"].includes(params.type)) {
      heardTroubles.push(`${params.type}: ${params.args.map((arg) => arg.value ?? arg.description ?? arg.type).join(" ")}`);
    } else if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      heardTroubles.push(`error: ${exception?.description ?? text}`);
    } else if (method === "Log.entryAdded" && ["error", "warning"].includes(params.entry.level)) {
      heardTroubles.push(`${params.entry.level}: ${params.entry.text} ${params.entry.url ?? ""}`);
    }
  }

  // -------------------------------------------------------- the page's menu ---

  const lessMore = () => root.querySelector(".browser__more")?.remove();
  addEventListener("mousedown", (event) => {
    if (!event.target.closest?.('.browser__more, [data-browser="more"]')) lessMore();
  });

  function more() {
    if (root.querySelector(".browser__more")) return lessMore();
    const choice = (group, value, label) => `<button class="menu__item" role="menuitemradio" aria-checked="${look[group] === value}" data-browser-look="${group}" data-value="${value}">${escape(label)}</button>`;
    const item = (action, label) => `<button class="menu__item" role="menuitem" data-browser="${action}">${escape(label)}</button>`;
    const menu = document.createElement("div");
    menu.className = "menu browser__more";
    menu.setAttribute("role", "menu");
    menu.innerHTML = `
      ${item("shoot-whole", t("Add the whole page as a picture"))}
      ${item("troubles", t("Add console errors to the message"))}
      <div class="browser__group">${escape(t("Page size"))}</div>
      ${choice("size", "fit", t("As the panel"))}
      ${Object.entries({ phone: t("Phone"), tablet: t("Tablet"), laptop: t("Laptop") }).map(([key, label]) => choice("size", key, `${label} · ${SIZES[key].join("×")}`)).join("")}
      <div class="browser__group">${escape(t("Colours"))}</div>
      ${choice("colours", "app", t("As Convoy"))}${choice("colours", "light", t("Light"))}${choice("colours", "dark", t("Dark"))}
      <div class="browser__group browser__zoom">${escape(t("Zoom"))}
        ${button({ icon: "minus", kind: "quiet", title: t("Zoom out"), data: { browser: "zoom-out" } })}
        <b>${Math.round(look.zoom * 100)}%</b>
        ${button({ icon: "plus", kind: "quiet", title: t("Zoom in"), data: { browser: "zoom-in" } })}
      </div>
      ${item("hard", t("Reload without the cache"))}
      ${item("wipe", t("Clear this site's data…"))}`;
    root.append(menu);
    menu.style.top = `${root.querySelector(".browser__bar").getBoundingClientRect().bottom - root.getBoundingClientRect().top + 4}px`;
    guard();
  }

  function zoom(by) {
    look.zoom = Math.min(3, Math.max(0.5, Math.round((look.zoom + by) * 100) / 100));
    look.size = "fit";
    withdraw();
    show();
    lessMore();
    more();
  }

  /// Cookies and all: it signs the user out there, and every agent.
  function wipe() {
    const origin = /^https?:\/\/[^/]+/.exec(pages.get(active)?.url ?? "")?.[0];
    if (!origin) return;
    note.hidden = false;
    note.innerHTML = `<span>${escape(t("Clear cookies and data of {site}? You and the agents will be signed out there.", { site: origin }))}</span>${button({ label: t("Cancel"), kind: "quiet", data: { browser: "keep" } })}${button({ label: t("Clear"), kind: "danger-solid", data: { browser: "wipe-now" } })}`;
    note.dataset.origin = origin;
  }

  // ---------------------------------------------------------- keyboard ---

  /// The page's selection, onto the clipboard. WebKit allows it only within
  /// the key press, so it is handed the text as a promise.
  function copy() {
    const text = evaluate(selectedText).then((value) => value ?? "");
    const some = text.then((value) => value || Promise.reject(new Error("Nothing is selected")));
    const written = MAC
      ? navigator.clipboard.write([new ClipboardItem({ "text/plain": some.then((value) => new Blob([value], { type: "text/plain" })) })])
      : some.then(async (value) => (await invoke("clipboard_write", { text: value })) || navigator.clipboard.writeText(value));
    written.catch(() => text.then((value) => value && toast(t("Could not copy to the clipboard"), "bad")));
    return text;
  }

  keys.addEventListener("keydown", (event) => {
    // An input method is composing; its text arrives when it is done.
    if (event.isComposing || event.keyCode === 229) return;
    if (picking && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      return pick(false);
    }
    const command = MAC ? event.metaKey : event.ctrlKey;
    if (command && !event.altKey) {
      if (event.code === "KeyV") return event.stopPropagation(); // arrives as a paste
      if (event.code === "KeyC" || event.code === "KeyX") {
        event.preventDefault();
        event.stopPropagation();
        const copied = copy();
        if (event.code === "KeyX") copied.then((text) => text && toPage("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }));
        return;
      }
      if (event.code === "KeyR" || event.code === "KeyL") {
        event.preventDefault();
        event.stopPropagation();
        return event.code === "KeyR" ? toPage("Page.reload") : (field.focus(), field.select());
      }
    }
    const press = keyPress(event);
    if (!press) return;
    event.preventDefault();
    event.stopPropagation();
    inTurn(() => void toPage("Input.dispatchKeyEvent", press));
  });
  keys.addEventListener("keyup", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const { key, code, keyCode } = event;
    inTurn(() => void toPage("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers: held(event) }));
  });
  // What no key press carries: a composed word, dictation, an emoji.
  const typed = () => {
    if (keys.value) toPage("Input.insertText", { text: keys.value });
    keys.value = "";
  };
  keys.addEventListener("compositionend", typed);
  keys.addEventListener("input", (event) => event.isComposing || typed());
  keys.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain");
    if (text) toPage("Input.insertText", { text });
  });

  // ------------------------------------------------------------ the bar ---

  field.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.isComposing) navigate(field.value);
    else if (event.key === "Escape") {
      event.preventDefault();
      focusPage();
      draw();
    }
  });
  field.addEventListener("focus", () => field.select());

  const actions = {
    back: () => step(-1),
    forward: () => step(1),
    reload: () => toPage("Page.reload"),
    hide: () => toggle(),
    shoot: () => shootPage(false),
    "shoot-whole": () => (lessMore(), shootPage(true)),
    pick: () => pick(),
    uncomment: () => (uncomment(), unmark()),
    more,
    troubles: () => (lessMore(), troubles()),
    "zoom-in": () => zoom(0.1),
    "zoom-out": () => zoom(-0.1),
    hard: () => (lessMore(), toPage("Page.reload", { ignoreCache: true })),
    wipe: () => (lessMore(), wipe()),
    keep: () => drawNote(),
    "wipe-now": async () => {
      await toPage("Storage.clearDataForOrigin", { origin: note.dataset.origin, storageTypes: "all" });
      drawNote();
      toPage("Page.reload");
    },
    popout: () => active && call("browser_window", { page: active }),
    dock: () => getCurrentWindow().close(),
    expand: () => {
      wide = !wide;
      root.closest(".browser-dock").classList.toggle("browser-dock--wide", wide);
    },
    external: () => {
      const url = pages.get(active)?.url;
      if (/^https?:/.test(url ?? "")) invoke("plugin:opener|open_url", { url }).catch(() => toast(t("Could not open the link")));
    },
    connect,
    new: async () => {
      await send("Target.createTarget", { url: "about:blank" }, null);
      field.focus();
    },
    take: async () => {
      await call("browser_control", { take: true });
      focusPage();
    },
    give: () => call("browser_control", { take: false }),
    accept: () => answer(true),
    refuse: () => answer(false),
    allow: async () => {
      await savePref({ agent_browser: true });
      drawNote();
      toast(t("Sessions launched from now on can use the browser."));
    },
  };
  root.addEventListener("click", (event) => {
    event.stopPropagation();
    const target = event.target.closest("button");
    const { browser: action, browserTab, browserClose, browserLook, value } = target?.dataset ?? {};
    if (action) actions[action]?.();
    else if (browserLook) {
      look[browserLook] = value;
      if (browserLook === "size") {
        look.zoom = 1;
        withdraw();
      }
      lessMore();
      colour();
      show();
    }
    else if (browserTab) select(browserTab);
    else if (browserClose) send("Target.closeTarget", { targetId: browserClose }, null);
  });
  root.addEventListener("contextmenu", (event) => {
    event.stopPropagation();
    if (screen.contains(event.target)) event.preventDefault();
  });
  root.addEventListener("focusin", (event) => (focused = event.target));

  // ------------------------------------------------------------ in place ---

  let width = Number(localStorage.getItem(WIDTH_KEY)) || 560;
  function grip(handle) {
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const dock = handle.parentElement;
      const from = event.clientX;
      const before = dock.getBoundingClientRect().width;
      handle.setPointerCapture(event.pointerId);
      const move = (next) => {
        width = Math.max(320, Math.round(before + from - next.clientX));
        dock.style.width = `${width}px`;
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("lostpointercapture", () => {
        handle.removeEventListener("pointermove", move);
        localStorage.setItem(WIDTH_KEY, String(width));
      }, { once: true });
    });
  }

  function toggle() {
    state.browser = !state.browser;
    state.menu = null;
    render();
    if (state.browser) focusPage();
  }

  /// Opens the panel with the session's app running in it.
  function runApp() {
    if (!state.browser) toggle();
    app.ask();
  }

  /// The panel's place beside the session, when it is open.
  const dock = () => (state.browser ? `<aside class="browser-dock ${wide ? "browser-dock--wide" : ""}" style="width:${width}px" aria-label="${escape(t("Browser"))}"><div class="browser-dock__grip"></div><div class="browser-dock__host" id="browser-host"></div></aside>` : "");

  /// Whether the keyboard is in the panel, asked before a render takes the
  /// panel out of the window.
  const holdsFocus = () => root.contains(document.activeElement);

  function mount(refocus) {
    const slot = document.querySelector("#browser-host");
    if (!slot) {
      if (visible) hide();
      visible = false;
      return;
    }
    slot.append(root);
    app?.follow(anySession(state.sessionId));
    if (slot.previousElementSibling) grip(slot.previousElementSibling);
    if (refocus && focused?.isConnected && !state.dialog && !state.menu) focused.focus({ preventScroll: true });
    if (visible) return;
    visible = true;
    drawControl();
    draw();
    drawNote();
    if (socket) arrange();
    else connect();
  }

  return { toggle, runApp, appChanged: () => app.changed(), dock, holdsFocus, mount };
}
