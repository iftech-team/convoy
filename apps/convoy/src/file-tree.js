import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { HighlightStyle, LanguageDescription, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { openSearchPanel } from "@codemirror/search";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";
import { icons } from "./icons.js";
import { button, empty, escape, field, modal, value } from "./ui.js";
import { t } from "./i18n.js";
import { attempt, call, done, state, toast } from "./state.js";
import { activeTheme } from "./themes.js";
import { markdown } from "./views-files.js";

const SIDEBAR_KEY = "convoy.sidebar.trees";
const EDITOR_KEYS = new Set(["f", "g", "d", "i", "/", "[", "]"]);

const trees = new Map();
const entries = new Map();
const sidebarTrees = new Set(stored());

const language = new Compartment();
const look = new Compartment();
const wrapping = new Compartment();

let host = { render() {}, confirm() {}, browse() {}, openModal() {}, closeDialog() {}, openMenu() {} };
let view = null;
let shown = null;
let focused = null;
let reading = 0;

function stored() {
  try {
    const ids = JSON.parse(localStorage.getItem(SIDEBAR_KEY) ?? "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

function remember() {
  try {
    localStorage.setItem(SIDEBAR_KEY, JSON.stringify([...sidebarTrees]));
  } catch {
    return;
  }
}

const keyOf = (id, path) => `${id}\n${path}`;
const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const within = (path, directory) => path === directory || path.startsWith(`${directory}/`);
const none = (text) => `<div class="list__none">${escape(text)}</div>`;

function treeOf(id) {
  if (!trees.has(id)) trees.set(id, { nodes: {}, open: new Set(), pending: new Set() });
  return trees.get(id);
}

function rootOf(id) {
  if (state.files?.id === id && state.files.snapshot?.directory) return state.files.snapshot.directory;
  return state.projects.find((item) => item.id === id)?.path ?? "";
}

function current(files = state.files) {
  const edit = files?.edit;
  if (!edit || files.view !== "files" || edit.id !== files.id) return null;
  return files.selection?.kind === "file" && files.selection.path === edit.path ? edit : null;
}

async function load(id, directory) {
  const tree = treeOf(id);
  if (tree.pending.has(directory)) return;
  tree.pending.add(directory);
  const result = await attempt("files_tree", { id, path: directory });
  tree.pending.delete(directory);
  tree.nodes[directory] = result.ok ? result.value : [];
  if (!result.ok) {
    for (const path of [...tree.open]) if (within(path, directory)) tree.open.delete(path);
  }
  host.render();
}

async function reload(id) {
  if (!trees.has(id)) return;
  await Promise.all(["", ...treeOf(id).open].map((directory) => load(id, directory)));
}

function marks(files, id) {
  const changes = new Map();
  const touched = new Set();
  if (files?.id !== id) return { changes, touched };
  for (const change of files.snapshot?.changes ?? []) {
    const path = change.path.replace(/\/$/, "");
    changes.set(path, change);
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) touched.add(parts.slice(0, depth).join("/"));
  }
  return { changes, touched };
}

function rows(id, { inset = 8 } = {}) {
  const tree = treeOf(id);
  if (!tree.nodes[""]) {
    load(id, "");
    return none(t("Reading…"));
  }
  if (!tree.nodes[""].length) return none(t("No files."));

  const files = state.files;
  const { changes, touched } = marks(files, id);
  const selected = files?.id === id && files.view === "files" && files.selection?.kind === "file" ? files.selection.path : "";
  const of = `data-tree-of="${escape(id)}"`;
  const out = [];
  const walk = (directory, depth) => {
    const pad = `style="padding-left:${inset + depth * 14}px"`;
    for (const entry of tree.nodes[directory] ?? []) {
      const change = changes.get(entry.path);
      const mark = change ? (change.untracked ? "U" : (change.status.trim()[0] ?? "M")) : "";
      const tone = change?.untracked ? " tree__row--new" : change || touched.has(entry.path) ? " tree__row--changed" : "";
      const path = escape(entry.path);
      if (entry.dir) {
        const open = tree.open.has(entry.path);
        out.push(`
          <button class="change tree__row${tone}" data-tree-dir="${path}" ${of} ${pad} aria-expanded="${open}" title="${path}">
            <span class="tree__twist${open ? " tree__twist--open" : ""}">${icons.chevronRight}</span>
            <span class="tree__icon">${icons.folder}</span>
            <span class="change__path">${escape(entry.name)}</span>
            ${mark ? `<span class="tree__mark">${escape(mark)}</span>` : ""}
          </button>`);
        if (!open) continue;
        if (tree.nodes[entry.path]) walk(entry.path, depth + 1);
        else out.push(`<div class="tree__wait" style="padding-left:${inset + 28 + (depth + 1) * 14}px">${escape(t("Reading…"))}</div>`);
        continue;
      }
      out.push(`
        <button class="change tree__row${tone}${entry.path === selected ? " change--on" : ""}" data-tree-file="${path}" ${of} ${pad} title="${path}">
          <span class="tree__twist"></span>
          <span class="tree__icon">${icons.page}</span>
          <span class="change__path">${escape(entry.name)}</span>
          ${entries.get(keyOf(id, entry.path))?.dirty ? `<span class="tree__unsaved" title="${escape(t("Unsaved changes"))}"></span>` : ""}
          ${mark ? `<span class="tree__mark">${escape(mark)}</span>` : ""}
        </button>`);
    }
  };
  walk("", 0);
  return out.join("");
}

export const treeList = (files) => rows(files.id);

export const treeActions = () => `
  <div class="files__actions">
    ${button({ label: t("New file…"), icon: "plus", action: "tree-new-file" })}
    ${button({ label: t("New folder…"), icon: "folder", action: "tree-new-folder" })}
    <span class="section__spacer"></span>
    ${button({ icon: "minus", action: "tree-collapse", kind: "quiet", title: t("Collapse all folders") })}
  </div>`;

export const sidebarTreeShown = (id) => sidebarTrees.has(id);

export const sidebarTree = (id) => (sidebarTrees.has(id) ? `<div class="sidebar__tree">${rows(id, { inset: 22 })}</div>` : "");

export const treeMenu = (menu, item, divider, reveal) =>
  [
    item(t("New file…"), "new-file", { icon: "plus" }),
    item(t("New folder…"), "new-folder", { icon: "folder" }),
    divider,
    item(t("Rename…"), "rename", { icon: "edit" }),
    item(reveal, "reveal", { icon: "folder" }),
    ...(menu.dir ? [] : [item(t("Open in its app"), "open", { icon: "open" })]),
    item(t("Copy path"), "copy-path", { icon: "copy" }),
    item(t("Copy relative path"), "copy-relative", { icon: "copy" }),
    divider,
    item(t("Move to Trash"), "trash", { icon: "trash", danger: true }),
  ].join("");

export function treeNameDialog(dialog) {
  const titles = { file: t("New file"), folder: t("New folder"), rename: t("Rename") };
  const confirms = { file: t("Create"), folder: t("Create"), rename: t("Rename") };
  return modal({
    title: titles[dialog.mode],
    hint: dialog.base ? t("In {folder}", { folder: dialog.base }) : "",
    body: field(
      t("Name"),
      `<input id="tree-name" value="${escape(dialog.name)}" maxlength="400" spellcheck="false" autocomplete="off" autocapitalize="off" />`,
      dialog.mode === "rename" ? "" : t("A name with slashes creates the folders in between."),
    ),
    foot: `
      ${button({ label: t("Cancel"), data: { dismiss: "1" } })}
      ${button({ label: confirms[dialog.mode], action: "tree-name-confirm", kind: "primary" })}`,
  });
}

function sizeLabel(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function editorView(files) {
  if (files.view !== "files" || files.selection?.kind !== "file") return null;
  const edit = current(files);
  if (!edit) return none(t("Reading…"));
  const tools = `
    ${button({ icon: "open", action: "file-open", kind: "quiet", title: t("Open in its app") })}
    ${button({ icon: "folder", action: "file-reveal", kind: "quiet", title: t("Show in folder") })}
    ${button({ icon: "copy", action: "file-copy", kind: "quiet", title: t("Copy path") })}`;
  const name = `<span class="editor__name" title="${escape(edit.path)}">${escape(edit.path)}</span>`;
  const bar = (inner) => `<div class="editor__bar">${name}${inner}</div>`;
  if (edit.kind === "image") {
    return `
      <div class="editor">
        ${bar(`<span class="section__spacer"></span>${tools}`)}
        <div class="editor__rendered"><img class="preview__image" alt=""
             src="data:${escape(edit.image.mime)};base64,${escape(edit.image.data)}" /></div>
      </div>`;
  }
  if (edit.kind === "unavailable") {
    return `
      <div class="editor">
        ${bar(`<span class="section__spacer"></span>${tools}`)}
        ${empty("page", t("This file is not shown here"), t(edit.reason))}
      </div>`;
  }
  if (edit.kind === "binary") {
    const note =
      edit.shown < edit.size
        ? t("Binary, {size}: the first {shown} as bytes", { size: sizeLabel(edit.size), shown: sizeLabel(edit.shown) })
        : t("Binary, {size}: shown as bytes", { size: sizeLabel(edit.size) });
    return `
      <div class="editor">
        ${bar(`<span class="editor__note">${escape(note)}</span><span class="section__spacer"></span>${tools}`)}
        <div class="editor__body" id="file-editor-host"></div>
      </div>`;
  }
  return `
    <div class="editor">
      ${bar(`
        ${edit.dirty ? `<span class="tree__unsaved" title="${escape(t("Unsaved changes"))}"></span>` : ""}
        ${edit.encoding !== "UTF-8" || edit.bom ? `<span class="editor__note">${escape(edit.bom ? `${edit.encoding} BOM` : edit.encoding)}</span>` : ""}
        ${edit.crlf ? '<span class="editor__note">CRLF</span>' : ""}
        <span class="section__spacer"></span>
        ${edit.markdown ? button({ label: edit.rendered ? t("Edit") : t("Preview"), action: "editor-preview" }) : ""}
        ${tools}
        ${edit.dirty ? button({ label: t("Discard changes"), action: "editor-revert" }) : ""}
        ${button({ label: t("Save"), action: "editor-save", kind: edit.dirty ? "primary" : "", disabled: !edit.dirty })}`)}
      ${
        edit.rendered
          ? `<div class="editor__rendered"><div class="preview__markdown">${markdown(edit.state.doc.toString())}</div></div>`
          : '<div class="editor__body" id="file-editor-host"></div>'
      }
    </div>`;
}

function unitOf(text) {
  if (/^\t/m.test(text)) return "\t";
  return /^ {4}\S/m.test(text) && !/^ {2}\S/m.test(text) ? "    " : "  ";
}

function lookFor(theme) {
  const color = theme.colors;
  const faint = "color-mix(in srgb, var(--text) 5%, transparent)";
  const style = HighlightStyle.define([
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.self], color: color.magenta },
    { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.inserted], color: color.green },
    { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.unit, tags.attributeName], color: color.yellow },
    { tag: [tags.comment, tags.meta, tags.processingInstruction], color: color.brightBlack, fontStyle: "italic" },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName], color: color.blue },
    { tag: [tags.typeName, tags.className, tags.namespace], color: color.cyan },
    { tag: [tags.tagName, tags.deleted, tags.invalid], color: color.red },
    { tag: [tags.propertyName, tags.labelName], color: color.brightBlue },
    { tag: [tags.escape, tags.constant(tags.variableName), tags.special(tags.variableName)], color: color.brightMagenta },
    { tag: tags.heading, color: color.blue, fontWeight: "600" },
    { tag: tags.strong, fontWeight: "600" },
    { tag: tags.emphasis, fontStyle: "italic" },
    { tag: tags.strikethrough, textDecoration: "line-through" },
    { tag: [tags.link, tags.url], color: color.cyan, textDecoration: "underline" },
  ]);
  const frame = EditorView.theme(
    {
      "&": { flex: "1", minWidth: "0", height: "100%", color: "var(--text)", backgroundColor: "var(--bg)", fontSize: "12.5px" },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
      ".cm-content": { caretColor: "var(--accent)", padding: "10px 0" },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
      ".cm-gutters": { color: "var(--text-faint)", backgroundColor: "var(--bg)", borderRight: "1px solid var(--border)" },
      ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 14px" },
      ".cm-activeLine": { backgroundColor: faint },
      ".cm-activeLineGutter": { color: "var(--text-muted)", backgroundColor: faint },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
        backgroundColor: color.selectionBackground ?? "var(--accent-soft-hover)",
      },
      ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },
      ".cm-searchMatch": { backgroundColor: "var(--state-review-soft)", outline: "1px solid var(--border-strong)" },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--accent-soft-hover)" },
      "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--accent-soft-hover)", outline: "none" },
      ".cm-foldPlaceholder": { color: "var(--text-muted)", backgroundColor: "var(--bg-hover)", border: "none" },
      ".cm-panels": { color: "var(--text)", backgroundColor: "var(--bg-subtle)" },
      ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
      ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
      ".cm-textfield": { color: "var(--text)", backgroundColor: "var(--bg)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" },
      ".cm-button": { color: "var(--text)", backgroundImage: "none", backgroundColor: "var(--bg-hover)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" },
      ".cm-tooltip": { color: "var(--text)", backgroundColor: "var(--bg-subtle)", border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)" },
      ".cm-tooltip-autocomplete ul li[aria-selected]": { color: "var(--accent-text)", backgroundColor: "var(--accent-soft-hover)" },
    },
    { dark: theme.kind === "dark" },
  );
  return [frame, syntaxHighlighting(style)];
}

function apply(entry, spec) {
  if (view && shown === entry) view.dispatch(spec);
  else entry.state = entry.state.update(spec).state;
}

export function installFileTree(given) {
  host = given;

  function watch(entry) {
    return EditorView.updateListener.of((update) => {
      entry.state = update.state;
      if (!update.docChanged || entry.readOnly) return;
      const dirty = !update.state.doc.eq(entry.saved);
      if (dirty === entry.dirty) return;
      entry.dirty = dirty;
      setTimeout(host.render);
    });
  }

  function textEntry(id, path, got) {
    const binary = got.kind === "binary";
    const theme = activeTheme();
    const wrap = !!state.files?.wrap && !binary;
    const windows = binary ? 0 : got.text.split("\r\n").length - 1;
    const entry = {
      id,
      path,
      kind: got.kind,
      hash: got.hash ?? "",
      encoding: got.encoding ?? "UTF-8",
      bom: !!got.bom,
      markdown: !!got.markdown,
      size: got.size ?? 0,
      shown: got.shown ?? 0,
      readOnly: binary,
      rendered: false,
      dirty: false,
      theme: theme.id,
      wrap,
      top: 0,
      left: 0,
    };
    entry.state = EditorState.create({
      doc: got.text,
      extensions: [
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              save();
              return true;
            },
          },
        ]),
        basicSetup,
        keymap.of([indentWithTab]),
        indentUnit.of(unitOf(got.text)),
        EditorState.readOnly.of(binary),
        language.of([]),
        look.of(lookFor(theme)),
        wrapping.of(wrap ? EditorView.lineWrapping : []),
        watch(entry),
      ],
    });
    entry.saved = entry.state.doc;
    entry.crlf = windows > 0 && windows * 2 >= entry.saved.lines - 1;
    if (!binary) {
      LanguageDescription.matchFilename(languages, nameOf(path))
        ?.load()
        .then((support) => entries.get(keyOf(entry.id, entry.path)) === entry && apply(entry, { effects: language.reconfigure(support) }))
        .catch(() => {});
    }
    return entry;
  }

  function prune() {
    const kept = state.files?.edit;
    for (const [key, entry] of entries) if (!entry.dirty && entry !== kept) entries.delete(key);
  }

  async function read() {
    const files = state.files;
    if (files?.selection?.kind !== "file") return;
    const { id } = files;
    const { path } = files.selection;
    const key = keyOf(id, path);
    const known = entries.get(key);
    files.preview = null;
    if (known?.dirty) {
      files.edit = known;
      return host.render();
    }
    reading += 1;
    const mine = reading;
    files.edit = known ?? null;
    host.render();
    const got = await call("files_tree_read", { id, path });
    if (mine !== reading || state.files?.id !== id || state.files.selection?.path !== path) return;
    let entry;
    if (!got) entry = { id, path, kind: "unavailable", reason: "This file could not be read." };
    else if (got.kind === "image") entry = { id, path, kind: "image", image: got };
    else if (got.kind === "unavailable") entry = { id, path, kind: "unavailable", reason: got.reason };
    else if (known?.kind === "text" && got.kind === "text" && known.hash === got.hash && !entries.get(key)?.dirty) entry = entries.get(key);
    else if (entries.get(key)?.dirty) entry = entries.get(key);
    else entry = textEntry(id, path, got);
    entries.set(key, entry);
    state.files.edit = entry;
    prune();
    host.render();
  }

  async function save(force = false) {
    const entry = current();
    if (!entry?.state || entry.readOnly || entry.saving || (!entry.dirty && !force)) return;
    const doc = entry.state.doc;
    entry.saving = true;
    const result = await call("files_tree_write", {
      id: entry.id,
      path: entry.path,
      text: doc.sliceString(0, undefined, entry.crlf ? "\r\n" : "\n"),
      hash: entry.hash,
      encoding: entry.encoding,
      bom: entry.bom,
      force,
    });
    entry.saving = false;
    if (!result) return;
    if (result.kind === "conflict") {
      return host.confirm(
        t("This file changed on disk"),
        t("Something else wrote to it after it was opened here. Saving replaces that with what is in the editor."),
        () => save(true),
      );
    }
    entry.saved = doc;
    entry.hash = result.hash;
    entry.dirty = !entry.state.doc.eq(doc);
    toast(t("Saved"));
    host.render();
    const snapshot = await attempt("files_snapshot", { id: entry.id });
    if (snapshot.ok && state.files?.id === entry.id) {
      state.files.snapshot = snapshot.value;
      host.render();
    }
  }

  function revert() {
    const entry = current();
    if (!entry?.dirty) return;
    host.confirm(t("Discard your changes to this file?"), t("The editor goes back to what is saved on disk."), () => {
      entries.delete(keyOf(entry.id, entry.path));
      if (state.files?.edit === entry) state.files.edit = null;
      return read();
    });
  }

  function toggle(id, directory) {
    const tree = treeOf(id);
    if (tree.open.has(directory)) {
      tree.open.delete(directory);
      return host.render();
    }
    tree.open.add(directory);
    host.render();
    return load(id, directory);
  }

  function reveal(id, path) {
    const tree = treeOf(id);
    const parts = path.split("/").slice(0, -1);
    const opened = [];
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join("/");
      if (!tree.open.has(directory)) opened.push(directory);
      tree.open.add(directory);
    }
    return Promise.all(opened.filter((directory) => !tree.nodes[directory]).map((directory) => load(id, directory)));
  }

  async function openFile(id, path) {
    if (state.files?.id !== id || state.page) await host.browse(id);
    const files = state.files;
    if (!files || files.id !== id) return;
    files.view = "files";
    files.selection = { kind: "file", path };
    return read();
  }

  function toggleProject(id) {
    if (sidebarTrees.has(id)) sidebarTrees.delete(id);
    else sidebarTrees.add(id);
    remember();
    host.render();
  }

  function moved(id, from, to) {
    const tree = treeOf(id);
    const swap = (path) => (to == null ? null : to + path.slice(from.length));
    for (const path of [...tree.open]) {
      if (!within(path, from)) continue;
      tree.open.delete(path);
      if (to != null) tree.open.add(swap(path));
    }
    for (const path of Object.keys(tree.nodes)) if (within(path, from)) delete tree.nodes[path];
    for (const [key, entry] of [...entries]) {
      if (entry.id !== id || !within(entry.path, from)) continue;
      entries.delete(key);
      if (to == null) continue;
      entry.path = swap(entry.path);
      entries.set(keyOf(id, entry.path), entry);
    }
    const files = state.files;
    if (files?.id !== id || files.selection?.kind !== "file" || !within(files.selection.path, from)) return;
    if (to == null) {
      files.selection = null;
      files.edit = null;
    } else {
      files.selection = { kind: "file", path: swap(files.selection.path) };
    }
  }

  async function refresh(id, ...directories) {
    const tree = treeOf(id);
    const stale = [...tree.open].filter((directory) => !tree.nodes[directory]);
    const wanted = [...new Set([...directories, ...stale])].filter((directory) => directory === "" || tree.open.has(directory));
    await Promise.all(wanted.map((directory) => load(id, directory)));
    if (state.files?.id !== id) return;
    const snapshot = await attempt("files_snapshot", { id });
    if (snapshot.ok && state.files?.id === id) {
      state.files.snapshot = snapshot.value;
      host.render();
    }
  }

  function ask(mode, id, base, path = "") {
    host.openModal({ kind: "tree-name", mode, id, base, path, name: mode === "rename" ? nameOf(path) : "" });
    const input = document.querySelector("#tree-name");
    if (!input) return;
    input.focus();
    const dot = input.value.lastIndexOf(".");
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }

  async function confirmName() {
    const dialog = state.dialog;
    if (dialog?.kind !== "tree-name") return;
    const name = value("tree-name").trim().replace(/^\/+|\/+$/g, "");
    if (!name) return toast(t("Give it a name."));
    const { id, mode, base } = dialog;
    const target = base ? `${base}/${name}` : name;
    if (mode === "rename") {
      if (target === dialog.path) return host.closeDialog();
      if (!(await done("files_tree_rename", { id, from: dialog.path, to: target }))) return;
      host.closeDialog();
      moved(id, dialog.path, target);
      await reveal(id, target);
      return refresh(id, parentOf(dialog.path), parentOf(target));
    }
    if (!(await done("files_tree_create", { id, path: target, dir: mode === "folder" }))) return;
    host.closeDialog();
    if (mode === "folder") treeOf(id).open.add(target);
    await reveal(id, mode === "folder" ? `${target}/` : target);
    await refresh(id, ...target.split("/").map((_, depth, parts) => parts.slice(0, depth).join("/")), target);
    if (mode === "file") return openFile(id, target);
  }

  function trash(id, path, dir) {
    const unsaved = [...entries.values()].some((entry) => entry.id === id && entry.dirty && within(entry.path, path));
    host.confirm(
      t('Move "{name}" to the Trash?', { name: nameOf(path) }),
      unsaved ? t("What was typed in it and not saved goes with it.") : dir ? t("The folder and everything in it can be put back from the Trash.") : t("It can be put back from the Trash."),
      async () => {
        if (!(await done("files_tree_trash", { id, path }))) return;
        moved(id, path, null);
        host.render();
        return refresh(id, parentOf(path));
      },
    );
  }

  async function menu(target, act) {
    host.render();
    const { id, path, dir } = target;
    const base = dir ? path : parentOf(path);
    if (act === "new-file") return ask("file", id, base);
    if (act === "new-folder") return ask("folder", id, base);
    if (act === "rename") return ask("rename", id, parentOf(path), path);
    if (act === "trash") return trash(id, path, dir);
    if (act === "reveal" || act === "open") return done("files_open", { id, path, reveal: act === "reveal" });
    if (act === "copy-path" || act === "copy-relative") {
      const root = rootOf(id);
      const separator = root.includes("\\") ? "\\" : "/";
      await navigator.clipboard.writeText(act === "copy-relative" || !root ? path : `${root}${separator}${path.split("/").join(separator)}`);
      return toast(t("Path copied"));
    }
  }

  function create(mode) {
    const files = state.files;
    if (!files) return;
    const base = files.selection?.kind === "file" ? parentOf(files.selection.path) : "";
    ask(mode, files.id, base);
  }

  function refocus(active) {
    if (active !== view.contentDOM && active.isConnected) return active.focus({ preventScroll: true });
    view.focus();
    const { anchor, head } = view.state.selection.main;
    const from = view.domAtPos(anchor);
    const to = view.domAtPos(head);
    view.root.getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
  }

  function beforeRender() {
    const active = document.activeElement;
    focused = view?.dom.isConnected && view.dom.contains(active) ? active : null;
    if (!view || !shown || !view.dom.isConnected) return;
    shown.top = view.scrollDOM.scrollTop;
    shown.left = view.scrollDOM.scrollLeft;
  }

  function afterRender() {
    const node = document.querySelector("#file-editor-host");
    const entry = current();
    const active = focused;
    focused = null;
    if (!node || !entry?.state) return;
    const swapped = shown !== entry;
    if (!view) view = new EditorView({ state: entry.state, parent: node });
    else {
      if (swapped) view.setState(entry.state);
      node.append(view.dom);
    }
    shown = entry;
    const theme = activeTheme();
    const wrap = !!state.files?.wrap && !entry.readOnly;
    const effects = [];
    if (entry.theme !== theme.id) effects.push(look.reconfigure(lookFor(theme)));
    if (entry.wrap !== wrap) effects.push(wrapping.reconfigure(wrap ? EditorView.lineWrapping : []));
    if (effects.length) {
      entry.theme = theme.id;
      entry.wrap = wrap;
      view.dispatch({ effects });
    }
    view.scrollDOM.scrollTop = entry.top;
    view.scrollDOM.scrollLeft = entry.left;
    view.requestMeasure();
    if (active && !swapped && !state.dialog && !state.menu) refocus(active);
  }

  let inEditor = false;
  addEventListener("keydown", (event) => (inEditor = !!event.target?.closest?.(".cm-editor")), true);
  addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !inEditor) return;
      if (state.dialog || state.menu) return;
      event.stopImmediatePropagation();
      if (event.defaultPrevented) return;
      event.preventDefault();
      view?.contentDOM.blur();
    },
    false,
  );

  addEventListener(
    "keydown",
    (event) => {
      if (!state.files || state.dialog || state.menu || event.target?.closest?.(".cm-editor")) return;
      const primary = /mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primary || event.altKey || event.shiftKey || event.code !== "KeyS" || !current()?.dirty) return;
      event.preventDefault();
      event.stopPropagation();
      save();
    },
    true,
  );

  return {
    read,
    save,
    revert,
    reload: () => state.files && reload(state.files.id),
    beforeRender,
    afterRender,
    menu,
    confirmName,
    toggleProject,
    newFile: () => create("file"),
    newFolder: () => create("folder"),
    collapse() {
      if (!state.files) return;
      treeOf(state.files.id).open.clear();
      host.render();
    },
    preview() {
      const entry = current();
      if (!entry?.markdown) return;
      entry.rendered = !entry.rendered;
      host.render();
    },
    find() {
      if (!view || !view.dom.isConnected || !current()?.state) return false;
      view.focus();
      return openSearchPanel(view);
    },
    keeps(event) {
      if (!event.target?.closest?.(".cm-editor")) return false;
      const primary = /mac/i.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      return primary && !event.altKey && EDITOR_KEYS.has(event.key.toLowerCase());
    },
    onClick(data) {
      if (data.treeProject) return toggleProject(data.treeProject), true;
      if (data.treeDir) return toggle(data.treeOf, data.treeDir), true;
      if (data.treeFile) return openFile(data.treeOf, data.treeFile), true;
      return false;
    },
    onContextMenu(event) {
      const row = event.target.closest("[data-tree-dir],[data-tree-file]");
      if (!row) return false;
      event.preventDefault();
      const dir = row.dataset.treeDir != null;
      host.openMenu({ kind: "tree", id: row.dataset.treeOf, path: dir ? row.dataset.treeDir : row.dataset.treeFile, dir, x: event.clientX, y: event.clientY });
      return true;
    },
    unsaved: () => [...entries.values()].filter((entry) => entry.dirty).length,
  };
}
