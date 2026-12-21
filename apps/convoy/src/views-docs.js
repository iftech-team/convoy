// The Docs tab, as the macOS app has it: the project doc and specs kept in
// the repository under `.specdesk`, beside the repository's own Markdown.
// Specifications from the workspace, as older Convoy kept them, are listed
// here too: Docs is the one place for specs.
// A list on the left, the rendered file (or its editor) on the right.

import { icons } from "./icons.js";
import { t } from "./i18n.js";
import { button, escape, hint } from "./ui.js";
import { markdown } from "./views-files.js";
import { state } from "./state.js";

export const PROJECT_DOC = ".specdesk/PROJECT.md";
export const SPECS = ".specdesk/specs/";

const nameOf = (file) => file.replace(SPECS, "").replace(".specdesk/", "");

function fileRow(file) {
  const docs = state.docs;
  const glyph = file === PROJECT_DOC ? icons.book : file.startsWith(SPECS) ? icons.doc : icons.page;
  return `
    <button class="doc-file${file.startsWith(".specdesk") ? " doc-file--ours" : ""}" data-doc="${escape(file)}"
            aria-current="${docs.selected === file}" title="${escape(file)}">
      ${glyph}<span>${escape(nameOf(file))}</span>
    </button>`;
}

/// Specifications kept in the workspace, from before specs were files: still
/// readable and approvable, and each can be turned into a file.
function olderSpecs() {
  const specs = state.planning?.specs ?? [];
  if (!specs.length) return "";
  return `<div class="doc-group">${escape(t("Older specifications"))}</div>${specs
    .map(
      (spec) => `
      <button class="doc-file doc-file--older" data-spec="${escape(spec.id)}" title="${escape(spec.title)}">
        ${icons.doc}<span class="doc-file__name">${escape(spec.title)}</span>
        <span class="doc-file__meta">${escape(spec.approved ? t("approved") : t("draft"))}</span>
      </button>`,
    )
    .join("")}`;
}

function group(title, files) {
  if (!files.length) return "";
  return `<div class="doc-group">${escape(title)}</div>${files.map(fileRow).join("")}`;
}

/// Documents written for the project's tasks, newest first: by its tracker
/// key and title, with when it was written and where the task stands.
function taskDocRow(doc) {
  const docs = state.docs;
  const label = doc.task_key ? `${doc.task_key} · ${doc.task_title ?? doc.title}` : doc.task_title ?? doc.title;
  const date = doc.created ? doc.created.slice(0, 10) : "";
  return `
    <button class="doc-file doc-file--task" data-task-doc="${escape(doc.path)}"
            aria-current="${docs.taskDoc === doc.path}" title="${escape(doc.path)}">
      ${doc.kind === "pdf" ? icons.doc : icons.page}
      <span class="doc-file__name">${escape(label)}</span>
      <span class="doc-file__meta">${escape([doc.kind === "pdf" ? "PDF" : "MD", date, doc.task_status ? t(doc.task_status) : ""].filter(Boolean).join(" · "))}</span>
    </button>`;
}

function taskDocViewer() {
  const docs = state.docs;
  const doc = (docs.taskDocs ?? []).find((item) => item.path === docs.taskDoc);
  return `
    <div class="docs__bar">
      <span class="docs__path" title="${escape(docs.taskDoc)}">${escape(doc?.title ?? docs.taskDoc)}</span>
      <span class="section__spacer"></span>
      ${button({ label: t("Open in the system viewer"), icon: "open", data: { "task-doc-open": docs.taskDoc } })}
      ${button({ icon: "folder", kind: "quiet", title: t("Show in Finder"), data: { "task-doc-reveal": docs.taskDoc } })}
    </div>
    ${
      docs.loading
        ? `<div class="docs__render"><p class="pref-muted">${escape(t("Loading…"))}</p></div>`
        : docs.pdf
          ? `<iframe class="docs__pdf" src="${escape(docs.pdf)}" title="${escape(doc?.title ?? "")}"></iframe>`
          : `<div class="docs__render" data-scroll="doc">${markdown(docs.text)}</div>`
    }`;
}

function viewer() {
  const docs = state.docs;
  if (docs.taskDoc) return taskDocViewer();
  const file = docs.selected;
  if (!file) {
    const hasDoc = docs.files.includes(PROJECT_DOC);
    return `
      <div class="docs__welcome">
        <span class="docs__badge">${icons.book}</span>
        <h2>${escape(t("Project doc and specs"))}</h2>
        <p>${escape(t("The project doc gives every agent the context it needs. Specs describe one piece of work each; tasks link to them."))}</p>
        <div class="docs__actions">
          ${
            hasDoc
              ? button({ label: t("Open project doc"), icon: "book", kind: "primary", data: { doc: PROJECT_DOC } })
              : button({ label: t("Write project doc with AI"), icon: "sparkles", kind: "primary", action: "doc-write-project" })
          }
          ${button({ label: t("New spec"), icon: "plus", action: "doc-new-spec" })}
        </div>
      </div>`;
  }
  const isSpec = file.startsWith(SPECS);
  return `
    <div class="docs__bar">
      <span class="docs__path" title="${escape(file)}">${escape(file)}</span>
      <span class="section__spacer"></span>
      ${file === PROJECT_DOC ? button({ label: t("Refresh with AI"), icon: "sparkles", action: "doc-write-project" }) : ""}
      ${isSpec ? button({ label: t("Draft with AI"), icon: "sparkles", action: "doc-draft-spec" }) : ""}
      ${isSpec ? button({ label: t("Task from spec"), icon: "plus", action: "doc-task" }) : ""}
      ${
        docs.editing
          ? button({ label: docs.dirty ? t("Save") : t("Done"), action: docs.dirty ? "doc-save" : "doc-done", kind: docs.dirty ? "primary" : "" })
          : button({ label: t("Edit"), icon: "edit", action: "doc-edit" })
      }
      ${button({ icon: "copy", action: "doc-copy-path", kind: "quiet", title: t("Copy path") })}
    </div>
    ${
      docs.editing
        ? `<textarea id="doc-editor" class="docs__editor" spellcheck="false" aria-label="${escape(t("Document text"))}">${escape(docs.text)}</textarea>`
        : `<div class="docs__render" data-scroll="doc">${docs.loading ? `<p class="pref-muted">${escape(t("Loading…"))}</p>` : markdown(docs.text)}</div>`
    }`;
}

export function docsView() {
  const docs = state.docs;
  if (!docs) return "";
  const hasDoc = docs.files.includes(PROJECT_DOC);
  const specs = docs.files.filter((file) => file.startsWith(SPECS));
  const others = docs.files.filter((file) => file !== PROJECT_DOC && !file.startsWith(SPECS));
  return `
    <div class="docs">
      <aside class="docs__list">
        <div class="docs__head">
          <span>${escape(t("Docs & specs"))}</span>
          ${button({ icon: "refresh", action: "doc-reload", kind: "quiet", title: t("Reload from disk") })}
        </div>
        <div class="docs__buttons">
          ${hasDoc ? "" : button({ label: t("Write project doc with AI"), icon: "sparkles", action: "doc-write-project", kind: "primary" })}
          ${button({ label: t("New spec…"), icon: "plus", action: "doc-new-spec", kind: hasDoc ? "primary" : "" })}
        </div>
        <div class="docs__files" data-scroll="doc-list">
          ${docs.taskDocs?.length ? `<div class="doc-group">${escape(t("Task documents"))}</div>${docs.taskDocs.map(taskDocRow).join("")}` : ""}
          ${group(t("Project doc"), hasDoc ? [PROJECT_DOC] : [])}
          ${group(t("Specs"), specs)}
          ${olderSpecs()}
          ${group(t("Other docs"), others)}
          ${docs.files.length ? "" : `<p class="docs__none">${escape(t("Nothing here yet."))}</p>`}
        </div>
        <p class="docs__note">${escape(t("Stored in the repo under .specdesk so agents read them as files."))} ${hint("specdesk")}</p>
      </aside>
      <section class="docs__view">${viewer()}</section>
    </div>`;
}
