import { anchorStyle } from "./views.js";
// Files & Changes.
//
// Four views over one folder: the working tree, the files themselves, the
// commit log and the branches. Every destructive action is narrow, and each
// one asks before it runs.

import { icons } from "./icons.js";
import { button, escape, empty, menuItem } from "./ui.js";
import { markdown } from "./markdown.js";
import { language, t } from "./i18n.js";
import { filesPage, project, session, state } from "./state.js";
import { annotate, annotateFile, commentBox, commentableLines, commentsBar } from "./review-comments.js";

/// The session comments on lines go to: the one whose folder this is, or
/// the open session of the project shown.
export function commentTarget(files) {
  if (!files) return null;
  if (state.sessions.some((item) => item.id === files.id)) return files.id;
  const open = session();
  if (open && open.project_id === files.id) return open.id;
  // Otherwise the project's running session, when there is just one.
  const running = state.sessions.filter((item) => item.project_id === files.id && state.running.includes(item.id) && !item.review_of);
  return running.length === 1 ? running[0].id : null;
}

const VIEWS = [
  ["changes", "Changes", "diff"],
  ["files", "Files", "folder"],
  ["log", "Log", "clock"],
  ["branches", "Branches", "git"],
];

/// What Files & Changes can show from here: the open session's folder, its
/// project, and the other projects of the same group — the macOS picker for a
/// folder of repositories, where each repository is a project.
function fileTargets() {
  const current = project();
  const targets = [];
  const open = session();
  if (open?.working_directory) targets.push([open.id, t("{title} (worktree)", { title: open.title })]);
  if (current) targets.push([current.id, current.title]);
  if (current?.group) {
    for (const item of state.projects) {
      if (item.group === current.group && item.id !== current.id) targets.push([item.id, item.title]);
    }
  }
  return targets;
}

export function filesView() {
  const files = filesPage();
  if (!files) return "";
  const snapshot = files.snapshot;

  return `
    <div class="files">
      <div class="files__bar">
        ${button({ icon: "back", action: "files-close", kind: "quiet", title: t("Back") })}
        <div class="segmented">
          ${VIEWS.map(
            ([key, label]) =>
              `<button data-files-view="${key}" aria-pressed="${files.view === key}">${escape(t(label))}</button>`,
          ).join("")}
        </div>
        ${
          fileTargets().length > 1
            ? `<select id="files-repo" class="files__repo" title="${escape(t("Repository"))}">${fileTargets()
                .map(([id, name]) => `<option value="${escape(id)}"${id === files.id ? " selected" : ""}>${escape(name)}</option>`)
                .join("")}</select>`
            : ""
        }
        <span class="crumb__muted">
          ${snapshot ? escape(snapshot.branch) : "…"}
          ${snapshot ? ` · ${escape(t("{count} changed", { count: snapshot.changes.length }))}` : ""}
        </span>
        ${
          snapshot?.upstream
            ? `<span class="files__sync" title="${escape(t("Compared with {name}", { name: snapshot.upstream.name }))}">↑${snapshot.upstream.ahead} ↓${snapshot.upstream.behind}</span>`
            : ""
        }
        <span class="section__spacer"></span>
        ${button({ icon: "refresh", action: "files-refresh", kind: "icon", title: t("Refresh") })}
        ${button({
          label: t("Side by side"),
          icon: "split",
          action: "files-split",
          kind: files.sideBySide ? "primary" : "",
        })}
        ${button({ label: t("Wrap"), action: "files-wrap", kind: files.wrap ? "primary" : "" })}
        ${files.preview?.kind === "markdown" ? button({ label: files.raw ? t("Rendered") : t("Raw"), action: "files-raw" }) : ""}
        ${button({ label: t("Remote"), icon: "git", action: "files-remote" })}
      </div>
      ${commentsBar(state.lineComments?.[files.id], commentTarget(files))}
      <div class="files__body">
        <div class="files__column">
          <div class="files__scroll" data-scroll="files">${list(files)}</div>
          ${actions(files)}
        </div>
        <div class="files__preview" data-scroll="preview">${preview(files)}</div>
      </div>
      ${commitBar(files)}
    </div>`;
}

function list(files) {
  const snapshot = files.snapshot;
  if (!snapshot) return `<div class="list__none">${escape(t("Reading…"))}</div>`;

  if (files.view === "changes") {
    if (!snapshot.changes.length) {
      return `<div class="list__none">${escape(t("Nothing has changed."))}</div>`;
    }
    return `
      ${snapshot.changes
        .map(
          (change) => `
        <button class="change${selected(files, change.path) ? " change--on" : ""}"
                data-change="${escape(change.path)}">
          <span class="change__status${change.conflict ? " change__status--bad" : ""}">${escape(change.status)}</span>
          <span class="change__path" title="${escape(change.path)}">${escape(tail(change.path))}</span>
        </button>`,
        )
        .join("")}
`;
  }

  if (files.view === "files") {
    if (!snapshot.files.length) {
      return `<div class="list__none">${escape(t("No files."))}</div>`;
    }
    return snapshot.files
      .map(
        (name) => `
      <button class="change${selected(files, name) ? " change--on" : ""}"
              data-file="${escape(name)}">
        <span class="change__path" title="${escape(name)}">${escape(tail(name))}</span>
      </button>`,
      )
      .join("");
  }

  if (files.view === "log") {
    if (!snapshot.log.length) {
      return `<div class="list__none">${escape(t("No commits yet."))}</div>`;
    }
    return `
      ${snapshot.log
        .map(
          (commit) => `
        <button class="commit${files.selection?.commit === commit.id ? " change--on" : ""}"
                data-commit="${escape(commit.id)}">
          <span class="commit__subject">${escape(commit.subject)}</span>
          <span class="commit__meta">
            ${escape(commit.short)} · ${escape(commit.author)} · ${escape(commit.date.split("T")[0] ?? "")}
          </span>
        </button>`,
        )
        .join("")}
`;
  }

  return `
    ${snapshot.branches
      .map(
        (branch) => `
      <button class="change${files.branch === branch ? " change--on" : ""}"
              data-branch="${escape(branch)}">
        <span class="change__path">${escape(branch)}</span>
        ${branch === snapshot.branch ? `<span class="badge--muted badge">${escape(t("current"))}</span>` : ""}
      </button>`,
      )
      .join("")}
`;
}

/// The actions belong to the list, not inside it: a bar that scrolls away with
/// the rows is a bar the user cannot find when the list is long.
function actions(files) {
  if (!files.snapshot) return "";
  if (files.view === "changes") {
    return `
      <div class="files__actions">
        ${button({ label: t("Stage"), action: "stage" })}
        ${button({ label: t("Unstage"), action: "unstage" })}
        ${button({ label: t("Stage all"), action: "stage-all" })}
        ${button({ label: t("Unstage all"), action: "unstage-all" })}
        ${
          files.selection && files.snapshot.changes.some((change) => change.path === files.selection.path && change.conflict)
            ? button({ label: t("Mark resolved"), action: "resolve", kind: "primary" })
            : ""
        }
        ${button({ icon: "open", action: "file-open", kind: "quiet", title: t("Open in its app") })}
        ${button({ icon: "folder", action: "file-reveal", kind: "quiet", title: t("Show in folder") })}
        ${button({ icon: "copy", action: "file-copy", kind: "quiet", title: t("Copy path") })}
        ${button({ label: t("Discard"), action: "discard", kind: "danger" })}
        ${button({ label: t("Trash"), action: "trash", kind: "danger" })}
        ${button({ label: t("Discard hunk"), action: "discard-hunk", kind: "danger" })}
      </div>`;
  }
  if (files.view === "log") {
    return `
      <div class="files__actions">
        ${button({ label: t("Copy SHA"), action: "copy-sha" })}
        ${button({ label: t("Copy subject"), action: "copy-subject" })}
        ${button({ label: t("Revert"), action: "revert", kind: "danger" })}
        ${button({ label: t("Reset soft"), action: "reset-soft", kind: "danger" })}
        ${button({ label: t("Reset mixed"), action: "reset-mixed", kind: "danger" })}
      </div>`;
  }
  if (files.view === "branches") {
    return `
      <div class="files__actions">
        ${button({ label: t("Switch"), action: "switch-branch" })}
        ${button({ label: t("New branch…"), action: "new-branch" })}
      </div>`;
  }
  return "";
}

/// A path is identified by its end, so that is the end kept. `direction: rtl`
/// does this in CSS but moves a trailing slash to the front, which turns
/// `src/commands/` into `/src/commands`.
const tail = (path, max = 42) =>
  path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;

const selected = (files, path) =>
  files.selection && "path" in files.selection && files.selection.path === path;

const LINES = 3000;

function preview(files) {
  const shown = files.preview;
  if (!shown) {
    return empty("diff", t("Nothing selected"), t("Choose a file or a commit."));
  }
  if (shown.kind === "image") {
    return `<img class="preview__image" alt=""
                 src="data:${escape(shown.mime)};base64,${escape(shown.data)}" />`;
  }
  if (shown.kind === "markdown") {
    return files.raw
      ? `<pre class="preview__text${files.wrap ? " preview__text--wrap" : ""}">${escape(shown.text)}</pre>`
      : `<div class="preview__markdown">${markdown(shown.text)}</div>`;
  }
  if (shown.kind === "split") {
    return `
      <div class="split">
        ${shown.rows
          .map((row) =>
            row.separator
              ? `<div class="split__hunk">${escape(row.separator)}</div>`
              : `<div class="split__row">
                   ${side(row.left, "left")}
                   ${side(row.right, "right")}
                 </div>`,
          )
          .join("")}
      </div>`;
  }
  if (!shown.text.trim()) {
    return empty("check", t("Nothing to show"), t("This selection has no differences."));
  }
  // A very long diff is drawn in part until asked for the rest, as on macOS:
  // tens of thousands of lines make the page crawl.
  const lines = shown.text.split("\n");
  const cut = !files.loadAll && lines.length > LINES;
  const text = cut ? lines.slice(0, LINES).join("\n") : shown.text;
  // Diffs and plain files take comments on their lines, for the agent.
  const path = files.selection?.path ?? "";
  const commentable = shown.language === "diff" || (files.view === "files" && path);
  if (commentable) {
    files.lines = shown.language === "diff" ? annotate(text, path) : annotateFile(text, path);
    return `<pre class="preview__text preview__text--lines${files.wrap ? " preview__text--wrap" : ""}">${commentableLines(files.lines, files.pick, state.lineComments?.[files.id] ?? [])}</pre>
      ${commentBox(files.lines, files.pick, files.pickText ?? "")}
      ${cut ? `<div class="preview__more">${button({ label: t("Load all {count} lines", { count: lines.length.toLocaleString(language()) }), action: "files-load-all" })}</div>` : ""}`;
  }
  files.lines = null;
  return `<pre class="preview__text${files.wrap ? " preview__text--wrap" : ""}">${highlight(text, shown.language)}</pre>
    ${cut ? `<div class="preview__more">${button({ label: t("Load all {count} lines", { count: lines.length.toLocaleString(language()) }), action: "files-load-all" })}</div>` : ""}`;
}

function side(cell, which) {
  if (!cell) return `<span class="split__cell split__cell--gap"></span>`;
  const [number, body] = cell;
  return `
    <span class="split__cell split__cell--${which}">
      <span class="split__number">${number}</span>
      <span class="split__text">${escape(body)}</span>
    </span>`;
}

/// Diff colouring only. Full syntax highlighting would mean shipping a
/// grammar set for a preview pane; the useful signal here is what changed.
export function highlight(text, language) {
  if (language !== "diff") return escape(text);
  // Each line is a block of its own, so none is parted by a line break too.
  return text
    .split("\n")
    .map((line) => {
      const kind = line.startsWith("+++") || line.startsWith("---")
        ? "head"
        : line.startsWith("@@")
          ? "hunk"
          : line.startsWith("+")
            ? "add"
            : line.startsWith("-")
              ? "del"
              : line.startsWith("diff ") || line.startsWith("index ")
                ? "head"
                : "";
      return `<span class="diff-line${kind ? ` diff-line--${kind}` : ""}">${escape(line)}</span>`;
    })
    .join("");
}

function commitBar(files) {
  if (files.view !== "changes") return "";
  return `
    <div class="commit-bar">
      <textarea id="commit-message" placeholder="${escape(t("Commit message"))}"
                spellcheck="false">${escape(files.message)}</textarea>
      <div class="commit-bar__actions">
        ${button({ label: t("Commit"), action: "commit", kind: "primary" })}
        ${button({ label: t("Commit & Push"), action: "commit-push" })}
        ${button({ label: t("Amend"), action: "amend" })}
        ${button({ label: t("Generate with Claude"), action: "generate", icon: "bolt" })}
      </div>
    </div>`;
}

// ------------------------------------------------- beside a session --

/// How many of a repository's files are listed before a search narrows them.
const LISTED = 300;

/// The same folder in the panel beside a session (tool-panel.js): one list,
/// where a row opens in place. What the page's bars hold is in two menus.
export function filesBeside(files, kind) {
  const snapshot = files?.snapshot;
  if (!snapshot) return `<p class="tools__note">${escape(t("Reading…"))}</p>`;
  if (kind === "files") {
    const term = (files.filter ?? "").toLowerCase();
    const found = snapshot.files.filter((name) => name.toLowerCase().includes(term));
    return `
      ${snapshot.files.length > 12 ? `<input class="field__input" id="files-filter" type="search" value="${escape(files.filter ?? "")}" placeholder="${escape(t("Find a file"))}" aria-label="${escape(t("Find a file"))}" spellcheck="false" autocomplete="off" />` : ""}
      ${
        found.length
          ? `<div class="tools__box">${found.slice(0, LISTED).map((name) => fileRow(files, name, `data-file="${escape(name)}"`, icons.page)).join("")}</div>`
          : `<p class="tools__note">${escape(t("No files."))}</p>`
      }
      ${found.length > LISTED ? `<p class="tools__note">${escape(t("{count} more. Search to narrow the list.", { count: found.length - LISTED }))}</p>` : ""}`;
  }
  const more = button({ icon: "more", kind: "quiet", title: t("More actions"), action: "files-more" });
  if (files.view === "log" || files.view === "branches") {
    return `
      <div class="tools__acts">${button({ label: files.view === "log" ? t("Log") : t("Branches"), icon: "back", kind: "quiet", data: { "files-view": "changes" } })}<span class="section__spacer"></span>${more}</div>
      <div class="tools__box tools__box--list">${list(files)}</div>
      ${files.selection || files.view === "branches" ? actions(files) : ""}
      ${files.preview ? `<div class="tools__box">${preview(files)}</div>` : ""}`;
  }
  const chosen = snapshot.changes.filter((change) => change.staged).length;
  return `
    ${commentsBar(state.lineComments?.[files.id], commentTarget(files))}
    ${
      snapshot.changes.length
        ? `<div class="tools__box">${snapshot.changes.map((change) => fileRow(files, change.path, `data-change="${escape(change.path)}"`, icons[selected(files, change.path) ? "chevronDown" : "chevron"], change)).join("")}</div>`
        : `<p class="tools__note">${escape(t("Nothing has changed."))}</p>`
    }
    ${
      files.committing && snapshot.changes.length
        ? `<div class="commit-bar">
             <textarea id="commit-message" rows="3" placeholder="${escape(t("Commit message"))}" aria-label="${escape(t("Commit message"))}" spellcheck="false">${escape(files.message)}</textarea>
             <p class="tools__note">${escape(chosen && chosen < snapshot.changes.length ? t("{count} of {total} files go into it.", { count: chosen, total: snapshot.changes.length }) : t("All the changes go into it."))}</p>
             <div class="tools__acts">
               ${button({ label: t("Commit"), action: "commit", kind: "primary" })}
               ${button({ label: t("Commit & Push"), action: "commit-push" })}
               ${button({ label: t("Write the message"), action: "generate", icon: "sparkles", kind: "quiet" })}
             </div>
           </div>`
        : ""
    }
    <div class="tools__acts">
      ${snapshot.changes.length && !files.committing ? button({ label: t("Commit…"), icon: "commit", action: "commit-open" }) : ""}
      ${button({ label: t("Pull request"), icon: "pull", kind: snapshot.changes.length ? "" : "quiet", data: { tool: "open", key: "pr" } })}
      <span class="section__spacer"></span>
      ${more}
    </div>`;
}

function fileRow(files, path, attributes, mark, change) {
  const on = selected(files, path);
  const says = !change
    ? ""
    : change.conflict
      ? `<span class="file-row__removed">${escape(t("conflict"))}</span>`
      : change.added == null
        ? `<span class="tools__says">${escape(change.untracked ? t("new") : change.status.trim())}</span>`
        : `${change.added ? `<span class="file-row__added">+${change.added}</span>` : ""}${change.removed ? `<span class="file-row__removed">−${change.removed}</span>` : ""}`;
  return `<div>
      <button class="file-row" ${attributes} aria-expanded="${!!on}" title="${escape(path)}">${mark}<span class="file-row__path">${escape(tail(path, 64))}</span>${change?.staged ? `<span class="file-row__staged" title="${escape(t("In the next commit"))}">${icons.check}</span>` : ""}${says}</button>
      ${
        on
          ? `<div class="file-row__open">
               <div class="tools__acts">
                 ${change ? (change.conflict ? button({ label: t("Mark resolved"), action: "resolve", kind: "quiet" }) : change.staged ? button({ label: t("Leave out of the commit"), action: "unstage", kind: "quiet" }) : button({ label: t("Into the commit"), action: "stage", kind: "quiet" })) : ""}
                 ${files.preview?.kind === "markdown" ? button({ label: files.raw ? t("Rendered") : t("Raw"), action: "files-raw", kind: "quiet" }) : ""}
                 <span class="section__spacer"></span>
                 ${button({ icon: "more", kind: "quiet", title: t("More for this file"), action: "file-more" })}
               </div>
               ${files.preview ? preview(files) : `<p class="tools__note">${escape(t("Reading…"))}</p>`}
             </div>`
          : ""
      }
    </div>`;
}

const popup = (rows) => `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchorStyle()}">${rows.filter(Boolean).join("")}</div>
    </div>`;
const LINE = '<div class="menu__divider"></div>';

/// What can be done with the folder in the panel, besides committing.
export function filesMenu() {
  const files = state.files;
  if (!files) return "";
  const { upstream } = files.snapshot ?? {};
  const act = (name) => `data-action="${name}"`;
  return popup([
    menuItem("clock", t("Log"), 'data-files-view="log"'),
    menuItem("git", t("Branches"), 'data-files-view="branches"', { end: files.snapshot?.branch ?? "" }),
    LINE,
    menuItem("download", t("Pull (fast-forward only)"), act("pull"), { end: upstream?.behind ? `↓${upstream.behind}` : "" }),
    menuItem("arrowUp", t("Push"), act("push"), { end: upstream?.ahead ? `↑${upstream.ahead}` : "" }),
    menuItem("transfer", t("Fetch"), act("fetch")),
    LINE,
    menuItem("check", t("Stage all"), act("stage-all")),
    menuItem("undo", t("Unstage all"), act("unstage-all")),
    menuItem("edit", t("Amend the latest commit…"), act("amend")),
    LINE,
    menuItem("split", t("Side by side"), act("files-split"), { on: files.sideBySide }),
    menuItem("list", t("Wrap"), act("files-wrap"), { on: !!files.wrap }),
    menuItem("refresh", t("Refresh"), act("files-refresh")),
  ]);
}

/// The same for the one file that is open.
export function fileMenu() {
  const files = state.files;
  const change = files?.snapshot?.changes.find((item) => item.path === files.selection?.path);
  if (!files?.selection) return "";
  const act = (name) => `data-action="${name}"`;
  const lost = change && files.view === "changes";
  return popup([
    menuItem("open", t("Open in its app"), act("file-open")),
    menuItem("folder", t("Show in folder"), act("file-reveal")),
    menuItem("copy", t("Copy path"), act("file-copy")),
    lost ? LINE : "",
    lost && files.selection.kind === "unstaged" ? menuItem("undo", t("Discard hunk"), act("discard-hunk"), { danger: true }) : "",
    lost && !change.untracked ? menuItem("undo", t("Discard the changes…"), act("discard"), { danger: true }) : "",
    lost && change.untracked ? menuItem("trash", t("Move to Trash…"), act("trash"), { danger: true }) : "",
  ]);
}

export function remoteMenu() {
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchorStyle()}">
        <button class="menu__item" data-action="fetch"><span>${escape(t("Fetch"))}</span></button>
        <button class="menu__item" data-action="pull"><span>${escape(t("Pull (fast-forward only)"))}</span></button>
        <button class="menu__item" data-action="push"><span>${escape(t("Push"))}</span></button>
        <div class="menu__divider"></div>
        <button class="menu__item" data-action="pr"><span>${escape(t("Create pull request"))}</span></button>
      </div>
    </div>`;
}

export { icons };
