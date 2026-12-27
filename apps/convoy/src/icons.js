import { SOLAR } from "./solar.js";

// Inline SVG rather than an icon font: a few dozen glyphs do not justify a
// download, and `currentColor` makes them follow the theme for free.
export const icon = (paths, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">${paths}</svg>`;

/// One glyph by its name in the Solar set.
export const solar = (name, size) => icon(SOLAR[name], size);

export const icons = {
  search: solar("minimalistic-magnifier"),
  plus: solar("add"),
  minus: solar("minus"),
  gear: solar("settings"),
  refresh: solar("refresh"),
  open: solar("arrow-right-up"),
  play: solar("play"),
  stop: solar("stop"),
  pause: solar("pause"),
  terminal: solar("code-square"),
  copy: solar("copy"),
  folder: solar("folder-2"),
  review: solar("eye"),
  awake: solar("cup-hot"),
  limits: solar("chart-2"),
  chevron: solar("alt-arrow-right", 12),
  browser: solar("window-frame"),
  camera: solar("camera"),
  pointer: solar("cursor-square"),
  // Back and Forward are lines, the one exception to the bold set.
  arrowLeft: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12H4m6-6-6 6 6 6"/></svg>',
  arrowRight: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16m-6-6 6 6-6 6"/></svg>',
  arrowUp: solar("arrow-up"),
  popout: solar("square-top-down"),
  expand: solar("maximize-square-2"),
  shrink: solar("minimize-square-2"),
  sidebarRight: solar("panel-right"),
  back: solar("alt-arrow-left"),
  more: solar("menu-dots"),
  bolt: solar("bolt"),
  git: solar("git-branch"),
  diff: solar("git-diff"),
  pull: solar("git-pull-request"),
  merge: solar("git-merge"),
  list: solar("list"),
  board: solar("kanban"),
  trash: solar("trash-bin-minimalistic"),
  split: solar("columns-2"),
  inbox: solar("inbox-in"),
  clock: solar("clock-circle"),
  person: solar("user-circle"),
  download: solar("import"),
  close: solar("close"),
  check: solar("check"),
  chevronDown: solar("alt-arrow-down", 12),
  chevronRight: solar("alt-arrow-right", 12),
  chevronLeft: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-6 7 6 7"/></svg>',
  circle: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/></svg>',
  pin: solar("pin"),
  moon: solar("moon"),
  link: solar("link"),
  server: solar("server-2"),
  preview: solar("global"),
  history: solar("history"),
  edit: solar("pen"),
  archive: solar("archive"),
  branch: solar("git-branch"),
  sliders: solar("tuning-2"),
  paint: solar("palette"),
  sparkles: solar("magic-wand"),
  keyboard: solar("keyboard"),
  sidebar: solar("panel-left"),
  checkCircle: solar("check-circle"),
  paneFour: solar("grid-2x2"),
  paneOne: solar("window-frame"),
  cup: solar("cup-hot"),
  home: solar("home"),
  book: solar("book-2"),
  doc: solar("document-text"),
  page: solar("file"),
  bell: solar("bell"),
  approvals: solar("inbox-in"),
  warn: solar("danger-triangle"),
  helpers: solar("users-group-rounded"),
  calendar: solar("calendar"),
  monitor: solar("monitor"),
  shield: solar("shield-check"),
  mic: solar("microphone-2"),
  clip: solar("paperclip"),
  image: solar("gallery"),
  folderGit: solar("folder-git"),
  folderPlus: solar("folder-plus"),
  commit: solar("git-commit"),
  checklist: solar("checklist-minimalistic"),
  test: solar("test-tube"),
  chat: solar("chat-round-line"),
  cpu: solar("cpu"),
  undo: solar("undo-left"),
  question: solar("question-circle"),
  rocket: solar("rocket-2"),
  newSession: solar("pen-new-square"),
  thinking: solar("lightbulb-bolt"),
  fail: solar("close-circle"),
  plug: solar("plug-circle"),
  route: solar("route"),
  layers: solar("layers-minimalistic"),
  code: solar("programming"),
  transfer: solar("transfer-horizontal"),
  chats: solar("chat-round-dots"),
  note: solar("notebook-minimalistic"),
  docs: solar("documents"),
  filePlus: solar("folder-plus"),
  folderOpen: solar("folder-open"),
  restart: solar("restart"),
};

// The agents' own marks — the same artwork the macOS app uses. Claude keeps
// its colour; Codex follows the text colour, as a template image does there.
const CLAUDE_PATH = "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z";
const CODEX_PATH = "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";

/// DeepSeek's whale, from its site's own icon.
const DEEPSEEK_ICON = "data:image/png;base64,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";

export const agentIcon = (agent, size = 14) =>
  agent === "deepseek"
    ? `<img class="agent-icon" width="${size}" height="${size}" src="${DEEPSEEK_ICON}" alt="" />`
    : typeof agent === "string" && agent.startsWith("acp:")
    ? acpIcon(agent.slice(4), size)
    : agent === "claude"
    ? `<svg class="agent-icon" width="${size}" height="${size}" viewBox="0 0 24 24" aria-label="Claude Code"><path fill="#D97757" d="${CLAUDE_PATH}"/></svg>`
    : `<svg class="agent-icon" width="${size}" height="${size}" viewBox="0 0 24 24" aria-label="Codex"><path fill="currentColor" d="${CODEX_PATH}"/></svg>`;

/// Any other agent: its initial on a tile, tinted by its id so two agents
/// tell apart at a glance.
/// ACP agents' registry icons, by id, as `data:` URLs.
let acpIcons = {};
export function registerAgentIcons(icons) {
  acpIcons = { ...icons };
}

/// A registry icon drawn in the text's colour: registry icons are one-colour
/// shapes, black as published, so the shape is used as a mask, as the Codex
/// mark takes `currentColor`. Only a base64 SVG `data:` URL is accepted.
export function maskIcon(image, size = 14) {
  if (!image?.startsWith("data:image/svg+xml;base64,") || !/^[A-Za-z0-9+/=:;,.-]+$/.test(image)) return "";
  return `<span class="agent-icon agent-icon--mask" aria-hidden="true" style="width:${size}px;height:${size}px;-webkit-mask-image:url(${image});mask-image:url(${image})"></span>`;
}

function acpIcon(id, size) {
  const masked = maskIcon(acpIcons[id], size);
  if (masked) return masked;
  const tints = ["#4285F4", "#7C5CFF", "#16A085", "#E67E22", "#C0392B", "#2C3E50"];
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const letter = (id[0] ?? "?").toUpperCase().replace(/[^A-Z0-9]/, "?");
  return `<svg class="agent-icon" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="${tints[hash % tints.length]}"/><text x="12" y="16.5" text-anchor="middle" font-size="13" font-weight="600" font-family="system-ui, sans-serif" fill="#fff">${letter}</text></svg>`;
}

// The macOS palette, and the same name hash, so a project keeps its colour
// on every platform.
const PALETTE = ["#5E6AD2", "#4CAF83", "#E5A54B", "#D65C5C", "#3FA7D6", "#B067C9", "#8A8F98", "#E07C4C"];

export function projectTint(project) {
  if (project.color) return project.color;
  let hash = 5381n;
  for (const byte of new TextEncoder().encode(project.title ?? "")) {
    hash = (hash * 33n + BigInt(byte)) & 0xffffffffffffffffn;
  }
  return PALETTE[Number(hash % BigInt(PALETTE.length))];
}

/// The macOS app's symbol choices, keyed by their SF Symbols names so a
/// project's `sf:` icon means the same thing in either app.
export const SYMBOLS = {
  folder: SOLAR["folder-2"],
  shippingbox: SOLAR["box"],
  cart: SOLAR["cart-large-2"],
  creditcard: SOLAR["card"],
  iphone: SOLAR["smartphone"],
  globe: SOLAR["global"],
  "server.rack": SOLAR["server-2"],
  cpu: SOLAR["cpu"],
  terminal: SOLAR["code-square"],
  gearshape: SOLAR["settings"],
  "building.2": SOLAR["buildings"],
  "truck.box": SOLAR["delivery"],
  "chart.bar": SOLAR["chart-2"],
  "lock.shield": SOLAR["shield-keyhole"],
  "doc.text": SOLAR["document-text"],
  network: SOLAR["share-circle"],
  cloud: SOLAR["cloud"],
  "wrench.and.screwdriver": SOLAR["wrench"],
};

/// Image icons are read through the backend once and kept as data URLs.
const images = new Map();
const pending = new Set();
let onImage = () => {};
export const onIconLoaded = (handler) => {
  onImage = handler;
};

function imageFor(path) {
  if (images.has(path)) return images.get(path);
  if (!pending.has(path)) {
    pending.add(path);
    import("./transport.js")
      .then(({ invoke }) => invoke("icon_data", { path }))
      .then((url) => images.set(path, url))
      .catch(() => images.set(path, null))
      .finally(() => {
        pending.delete(path);
        onImage();
      });
  }
  return undefined;
}

export const forgetIcon = (path) => images.delete(path);

/**
 * The project's icon, as the macOS app draws it: an image (GitHub avatar,
 * favicon, upload), a symbol, an emoji, or a folder in its colour. A chosen
 * colour shows as a dot on anything but the folder.
 */
export function projectIcon(project, size = 15) {
  const value = project.icon ?? "";
  const tint = projectTint(project);
  const dot = project.color && value ? `<span class="project-icon__dot" style="background:${project.color}"></span>` : "";
  let inner;
  if (/^(gh|img):/.test(value)) {
    const url = imageFor(value.replace(/^(gh|img):/, ""));
    inner = url
      ? `<img src="${url}" width="${size}" height="${size}" alt="" />`
      : icon(SYMBOLS.folder, size);
  } else if (value.startsWith("sf:")) {
    inner = icon(SYMBOLS[value.slice(3)] ?? SYMBOLS.folder, size);
  } else if (value) {
    inner = `<span style="font-size:${size - 1}px">${value.replace(/[&<>"']/g, "")}</span>`;
  } else {
    inner = icon(SYMBOLS.folder, size);
  }
  // A group's plain folder is drawn filled, as the macOS sidebar draws it.
  const filled = project.is_group && !value ? " project-icon--group" : "";
  return `<span class="project-icon${filled}" style="color:${tint};width:${size + 2}px">${inner}${dot}</span>`;
}

/// The app icon — the same artwork as the macOS app's AppIcon.svg: three
/// chevrons in convoy on the violet squircle, without the drop shadow that
/// only reads at dock size.
export const appMark = (size = 22) => `
  <svg width="${size}" height="${size}" viewBox="100 100 824 824" aria-hidden="true">
    <defs>
      <linearGradient id="convoy-mark" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#6B78E6"/><stop offset="1" stop-color="#3D47A8"/>
      </linearGradient>
    </defs>
    <rect x="100" y="100" width="824" height="824" rx="186" fill="url(#convoy-mark)"/>
    <g fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round" stroke-width="86">
      <path d="M300 340 L472 512 L300 684" stroke-opacity="0.45"/>
      <path d="M440 340 L612 512 L440 684" stroke-opacity="0.7"/>
      <path d="M580 340 L752 512 L580 684"/>
    </g>
  </svg>`;
