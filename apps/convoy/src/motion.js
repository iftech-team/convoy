// Motion around a render. The window is redrawn from markup, so nothing in it
// lives long enough to ease by CSS alone: `before` remembers what is on
// screen, `after` eases from that to what replaced it.

// The tokens' curves (styles/tokens.css); WAAPI cannot read custom properties.
const OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
const DRAWER = "cubic-bezier(0.32, 0.72, 0, 1)";
const PAGE = 160;
const PANEL = 220;
const LEAVE = 120;
/// How long the longest entrance of a dialog or a menu takes (app.css).
const ENTER = 200;

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Where the pointer pressed last, or null when a key did it since. What a key
// does is done many times a day and shows at once.
let press = null;
addEventListener("pointerdown", (event) => (press = { x: event.clientX, y: event.clientY }), true);
addEventListener("keydown", () => (press = null), true);

const CONTROLS = ".switch, .segmented button, .choice button, .tab";
const STATES = ["aria-pressed", "aria-selected", "aria-checked"];
// A task in the sidebar, over the sessions it folds away.
const FOLDS = ".sidebar__list .side-task[data-expand]";
const isOpen = (head) => head.getAttribute("aria-expanded") === "true";
const stateOf = (node) => STATES.map((name) => node.getAttribute(name)).join();

/// What is on screen before a render replaces it. `keyed` names nodes by
/// where they sit, the same before and after.
export function before(root, keyed) {
  const panel = root.querySelector(".tools");
  const folds = [...root.querySelectorAll(FOLDS)].map((head) => {
    const rows = head.nextElementSibling;
    return [head.dataset.expand, { open: isOpen(head), top: head.getBoundingClientRect().top, rows, height: rows?.offsetHeight }];
  });
  return {
    folds: new Map(folds),
    controls: new Map(keyed([...root.querySelectorAll(CONTROLS)]).map(([key, node]) => [key, STATES.map((name) => node.getAttribute(name))])),
    scrims: [...root.querySelectorAll(".scrim")],
    scrolled: new Map([...root.querySelectorAll(".scrim [data-scroll]")].map((node) => [node, node.scrollTop])),
    panel: panel && { node: panel, box: panel.getBoundingClientRect() },
  };
}

const leaving = new Set();

/// A copy of what a render took out fades where it was, out of reach and
/// unnamed, so nothing takes it for what is on screen. A copy, for whoever
/// was pressed in it still reads its own node.
function leave(node, frames, scrolled = new Map(), { from: start = {}, into = document.body } = {}) {
  const ghost = node.cloneNode(true);
  const from = [node, ...node.querySelectorAll("*")];
  const parts = [ghost, ...ghost.querySelectorAll("*")];
  parts.forEach((part, index) => {
    if (part.matches("input:not([type=file]), textarea, select")) part.value = from[index].value;
    for (const { name } of [...part.attributes]) if (name === "id" || name.startsWith("data-")) part.removeAttribute(name);
  });
  ghost.inert = true;
  ghost.setAttribute("aria-hidden", "true");
  into.append(ghost);
  from.forEach((one, index) => scrolled.has(one) && (parts[index].scrollTop = scrolled.get(one)));
  const gone = ghost.animate([start, frames], { duration: LEAVE, easing: OUT, fill: "forwards" });
  leaving.add(ghost);
  gone.onfinish = () => {
    leaving.delete(ghost);
    ghost.remove();
  };
}

// An entrance under way: a render that comes in the middle of it (data that
// was read meanwhile) goes on from there instead of cutting it short.
const entering = { page: null, panel: null, overlay: null, window: null };
// The settings window lies under the dialogs it opens, each with its own time.
const layer = (scrim) => (scrim.classList.contains("scrim--window") ? "window" : "overlay");
function enter(what, node, frames, options) {
  const at = performance.now() - entering[what];
  if (!node || at >= options.duration) return (entering[what] = null);
  node.animate(frames, options).currentTime = at;
}

/// A task's rows are uncovered from under its name, or covered again, while
/// what is below moves by as much. The list may have scrolled to fit: then
/// all of it moves from where it was.
function fold(head, old) {
  const list = head.parentElement;
  const open = isOpen(head);
  const rows = open ? head.nextElementSibling : old.rows;
  const height = open ? rows.offsetHeight : old.height;
  const scrolled = old.top - head.getBoundingClientRect().top;
  const shut = "inset(0 0 100% 0)";
  const moved = (by) => `translateY(${by}px)`;
  let below = 0;
  for (const node of [...list.children]) {
    if (node !== rows && scrolled + below) node.animate([{ transform: moved(scrolled + below) }, {}], { duration: open ? PAGE : LEAVE, easing: OUT });
    if (node === head) below = open ? -height : height;
  }
  if (open) rows.animate([{ clipPath: shut, transform: moved(scrolled) }, { clipPath: "inset(0)" }], { duration: PAGE, easing: OUT });
  else {
    Object.assign(rows.style, { position: "absolute", top: `${head.offsetTop + head.offsetHeight}px`, left: `${head.offsetLeft}px`, width: `${head.offsetWidth}px` });
    leave(rows, { clipPath: shut }, undefined, { from: { clipPath: "inset(0)", transform: moved(scrolled) }, into: list });
  }
}

/// `fresh`: whether this render opened a dialog or a menu (`overlay`) and the
/// settings window (`window`).
/// `moved`: it shows another page.
export function after(root, was, keyed, { fresh, moved }) {
  const now = performance.now();
  const calm = still();

  // A control that turned eases over from what it was.
  const turned = keyed([...root.querySelectorAll(CONTROLS)]).filter(([key, node]) => was.controls.has(key) && was.controls.get(key).join() !== stateOf(node));
  if (turned.length && !calm) {
    const put = (node, values) => STATES.forEach((name, index) => values[index] !== null && node.setAttribute(name, values[index]));
    const states = turned.map(([, node]) => STATES.map((name) => node.getAttribute(name)));
    for (const [key, node] of turned) put(node, was.controls.get(key));
    void root.offsetWidth;
    turned.forEach(([, node], index) => put(node, states[index]));
  }

  // A menu grows out of what was pressed; a dialog comes from its middle.
  const scrims = [...root.querySelectorAll(".scrim")];
  for (const name of ["overlay", "window"]) if (fresh[name]) entering[name] = { at: now, press };
  for (const scrim of scrims) {
    const from = entering[layer(scrim)];
    const age = from ? now - from.at : Infinity;
    if (age > ENTER) scrim.classList.add("scrim--settled");
    else scrim.style.setProperty("--entered", `${-age}ms`);
    const menu = scrim.querySelector(".menu");
    if (!menu || !from?.press || age > ENTER) continue;
    const within = (value, size) => Math.round(Math.min(Math.max(value, 0), size));
    menu.style.transformOrigin = `${within(from.press.x - menu.offsetLeft, menu.offsetWidth)}px ${within(from.press.y - menu.offsetTop, menu.offsetHeight)}px`;
  }
  // What a press closed fades out, unless something else took its place. The
  // palette is a keyboard's tool: it is there or it is not.
  const kept = new Set(scrims.map(layer));
  if (kept.has("overlay")) {
    for (const node of leaving) node.remove();
    leaving.clear();
  } else {
    for (const scrim of was.scrims) {
      if (!press || kept.has(layer(scrim)) || scrim.querySelector(".modal--palette")) continue;
      scrim.classList.add("scrim--settled");
      leave(scrim, { opacity: 0 }, was.scrolled);
    }
  }

  if (calm) return;
  for (const head of press ? root.querySelectorAll(FOLDS) : []) {
    const old = was.folds.get(head.dataset.expand);
    if (old && old.open !== isOpen(head)) fold(head, old);
  }
  if (moved) entering.page = press ? now : null;
  if (entering.page) {
    const page = root.querySelector(".main > :last-child");
    enter("page", page, [{ opacity: 0, transform: "translateY(4px)" }, {}], { duration: PAGE, easing: OUT });
  }
  // The panel beside a session slides from the window's edge. A page in it is
  // drawn by the system over the window, which would not follow.
  const panel = root.querySelector(".tools");
  if (!panel !== !was.panel) entering.panel = panel && press ? now : null;
  if (entering.panel && !panel?.querySelector("#browser-host")) {
    enter("panel", panel, [{ opacity: 0, transform: "translateX(24px)" }, {}], { duration: PANEL, easing: DRAWER });
  }
  if (was.panel && !panel && press && !moved && !was.panel.node.querySelector("#browser-host")) {
    const { node, box } = was.panel;
    Object.assign(node.style, { position: "fixed", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
    leave(node, { opacity: 0, transform: "translateX(24px)" });
  }
}
