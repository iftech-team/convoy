// The Docs tab: the project doc and specs kept in the repository under
// `.specdesk`, the documents agents wrote for tasks, and the repository's own
// Markdown. Specifications from the workspace, as older Convoy kept them, are
// listed here too: Docs is the one place for specs.
// A list; a document opens in its place, over the page's whole width.

import { icons } from "./icons.js";
import { t } from "./i18n.js";
import { button, escape, menuItem } from "./ui.js";
import { markdown } from "./markdown.js";
import { state } from "./state.js";
import { when } from "./views-history.js";

export const PROJECT_DOC = ".specdesk/PROJECT.md";
export const SPECS = ".specdesk/specs/";

const nameOf = (file) => file.replace(SPECS, "").replace(".specdesk/", "").replace(/\.md$/, "");
const kindOf = (file) => (file === PROJECT_DOC ? t("Project doc") : file.startsWith(SPECS) ? t("Specification") : "Markdown");

const row = (attributes, icon, title, kind, at) => `
  <button class="line-row" ${attributes}>
    ${icons[icon]}
    <span class="line-row__title">${escape(title)}</span>
    <span class="line-row__cell line-row__cell--extra line-row__cell--wide">${escape(kind)}</span>
    <span class="line-row__cell">${at ? escape(when(at)) : ""}</span>
  </button>`;

const fileRow = (file) => row(`data-doc="${escape(file)}" title="${escape(file)}"`, file === PROJECT_DOC ? "book" : "doc", nameOf(file), kindOf(file), state.docs.times?.get(file));

/// A document written for a task: by its tracker key and title, with where
/// the task stands.
const taskDocRow = (doc) =>
  row(
    `data-task-doc="${escape(doc.path)}" title="${escape(doc.path)}"`,
    "doc",
    [doc.task_key, doc.task_title ?? doc.title].filter(Boolean).join(" · "),
    [doc.kind === "pdf" ? t("Task document, PDF") : t("Task document"), doc.task_status ? t(doc.task_status) : ""].filter(Boolean).join(", "),
    Date.parse(doc.created ?? ""),
  );

/// A specification kept in the workspace, from before specs were files: still
/// readable and approvable, and each can be turned into a file.
const olderSpec = (spec) =>
  row(`data-spec="${escape(spec.id)}"`, "doc", spec.title, `${t("Specification")}, ${spec.approved ? t("approved") : t("draft")}`, Date.parse(spec.updated_at ?? spec.created_at ?? ""));

function list() {
  const { files, taskDocs = [] } = state.docs;
  const specs = files.filter((file) => file.startsWith(SPECS));
  const others = files.filter((file) => file !== PROJECT_DOC && !file.startsWith(SPECS));
  const rows = [
    ...(files.includes(PROJECT_DOC) ? [fileRow(PROJECT_DOC)] : []),
    ...specs.map(fileRow),
    ...(state.planning?.specs ?? []).map(olderSpec),
    ...taskDocs.map(taskDocRow),
    ...others.map(fileRow),
  ].join("");
  return `
    <div class="page" data-scroll="doc-list">
      ${
        files.includes(PROJECT_DOC)
          ? ""
          : `<div class="ask-box">
              <span class="ask-box__text">${escape(t("There is no project doc yet. It gives every agent the context it needs."))}</span>
              ${button({ label: t("Write project doc with AI"), icon: "sparkles", action: "doc-write-project" })}
            </div>`
      }
      ${rows || `<div class="none">${escape(t("No documents yet. A specification helps the agent understand what exactly is needed."))}</div>`}
    </div>`;
}

export function docsView() {
  const docs = state.docs;
  if (!docs) return "";
  if (!docs.selected && !docs.taskDoc) return list();
  const file = docs.selected;
  const doc = docs.taskDoc ? (docs.taskDocs ?? []).find((item) => item.path === docs.taskDoc) : null;
  const actions = docs.taskDoc
    ? button({ label: t("Open in the system viewer"), icon: "open", data: { "task-doc-open": docs.taskDoc } })
    : `${
        docs.editing
          ? button({ label: docs.dirty ? t("Save") : t("Done"), icon: "check", action: docs.dirty ? "doc-save" : "doc-done", kind: docs.dirty ? "primary" : "" })
          : button({ label: t("Edit"), icon: "edit", action: "doc-edit" })
      }
      ${file.startsWith(SPECS) ? button({ label: t("Create task"), icon: "plus", action: "doc-task" }) : ""}`;
  const body = docs.loading
    ? `<p class="pref-muted">${escape(t("Loading…"))}</p>`
    : docs.pdf
      ? `<iframe class="docs__pdf" src="${escape(docs.pdf)}" title="${escape(doc?.title ?? "")}"></iframe>`
      : docs.editing
        ? `<textarea id="doc-editor" class="docs__editor" spellcheck="false" aria-label="${escape(t("Document text"))}">${escape(docs.text)}</textarea>`
        : `<div class="docs__render">${markdown(docs.text)}</div>`;
  return `
    <div class="page" data-scroll="doc">
      <button class="page-back" data-action="doc-back">${icons.chevronLeft}${escape(t("Docs"))}</button>
      <div class="task-page__title-row">
        <h1 class="task-page__title">${escape(doc?.title ?? nameOf(file ?? docs.taskDoc))}</h1>
        ${actions}
        ${button({ icon: "more", kind: "quiet", title: t("Document actions"), action: "doc-menu" })}
      </div>
      <p class="docs__kind">${escape(docs.taskDoc ? t("Task document") : `${kindOf(file)}, ${file}`)}</p>
      ${body}
    </div>`;
}

/// What else can be done with the open document.
export function docMenu(anchor) {
  const { selected: file, taskDoc } = state.docs;
  const rows = taskDoc
    ? [menuItem("folder", t("Show in Finder"), `data-task-doc-reveal="${escape(taskDoc)}"`)]
    : [
        file === PROJECT_DOC ? menuItem("sparkles", t("Refresh with AI"), 'data-action="doc-write-project"') : "",
        file.startsWith(SPECS) ? menuItem("sparkles", t("Draft with AI"), 'data-action="doc-draft-spec"') : "",
        menuItem("refresh", t("Reload from disk"), 'data-action="doc-reload"'),
        menuItem("copy", t("Copy path"), 'data-action="doc-copy-path"'),
      ];
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchor}">${rows.join("")}</div>
    </div>`;
}
