// Worktrees that are no longer needed (convoy-core cleanup). They go by
// themselves; this is the list Settings opens to free the space now, with
// the reason each one stays or goes.

import { attempt, state, toast } from "./state.js";
import { button, escape, modal, plural } from "./ui.js";
import { when } from "./views-history.js";
import { t } from "./i18n.js";

export function sizeLabel(bytes) {
  if (bytes >= 1e9) return t("{size} GB", { size: (bytes / 1e9).toFixed(1) });
  return t("{size} MB", { size: Math.ceil(bytes / 1e6) });
}

/// Said once, whether the worktrees went by themselves or were picked.
export const cleanedLabel = ({ removed, bytes }) =>
  t("Removed {worktrees}, {size} freed", { worktrees: plural(removed, "worktree"), size: sizeLabel(bytes) });

/// Nothing else holds what is in it: removed only when asked about by name.
const unsaved = (tree) => tree.reason === "unsaved" || tree.reason === "broken";
const unneeded = (tree) => ["closed", "finished", "idle"].includes(tree.reason);

function why(tree) {
  switch (tree.reason) {
    case "busy":
      return t("In use now");
    case "unsaved":
      return tree.changes ? t("Uncommitted: {files}", { files: plural(tree.changes, "file") }) : t("Commits that are on no branch");
    case "broken":
      return t("Its repository cannot be read");
    case "closed":
      return t("Its sessions are archived or deleted");
    case "finished":
      return t("Its work is done or merged");
    case "idle":
      return t("Not used for a long time");
    default:
      return t("Still being worked on");
  }
}

const picked = (dialog) => (dialog.trees ?? []).filter((tree) => dialog.checked[tree.directory]);

function row(dialog, tree) {
  return `
    <label class="import__row sweep__row">
      <input type="checkbox" data-cleanup-check="${escape(tree.directory)}"
             ${dialog.checked[tree.directory] ? " checked" : ""}${tree.reason === "busy" || dialog.busy ? " disabled" : ""} />
      <span class="import__title">
        <div>${escape(tree.title)}</div>
        <div class="import__meta">${escape([why(tree), tree.branch, when(tree.last_used * 1000)].filter(Boolean).join(" · "))}</div>
      </span>
      <span class="sweep__when">${escape(sizeLabel(tree.bytes))}</span>
    </label>`;
}

export function cleanupDialog(dialog) {
  const chosen = picked(dialog);
  const risky = chosen.filter(unsaved);
  if (dialog.confirming) {
    return modal({
      title: t("Delete work that is saved nowhere else?"),
      body: `
        <p class="modal__hint">${escape(t("These worktrees hold files or commits that exist only there. They cannot be brought back."))}</p>
        <div class="import__list sweep__list" data-scroll="cleanup-risky">${risky
          .map((tree) => `<div class="import__row"><span class="import__title"><div>${escape(tree.title)}</div><div class="import__meta">${escape(why(tree))}</div></span></div>`)
          .join("")}</div>`,
      foot: `
        ${button({ label: t("Back"), action: "cleanup-back" })}
        ${button({ label: t("Delete anyway"), action: "cleanup-run", kind: "danger-solid" })}`,
    });
  }
  let body;
  if (!dialog.trees) body = `<div class="sweep__scanning" role="status"><span class="spinner" aria-hidden="true"></span>${escape(t("Measuring worktrees…"))}</div>`;
  else if (!dialog.trees.length) body = `<p class="sweep__empty">${escape(t("Convoy has no worktrees."))}</p>`;
  else body = `<div class="import__list sweep__list" data-scroll="cleanup">${dialog.trees.map((tree) => row(dialog, tree)).join("")}</div>`;
  const bytes = chosen.reduce((sum, tree) => sum + tree.bytes, 0);
  return modal({
    title: t("Clean up worktrees"),
    hint: t("Only folders Convoy created. Your project's own folder is never touched, and a branch with unmerged commits is kept."),
    wide: true,
    body,
    foot: `
      ${button({ label: t("Cancel"), kind: "quiet", data: { dismiss: "1" } })}
      ${button({
        label: dialog.busy ? t("Removing…") : chosen.length ? t("Free {size}", { size: sizeLabel(bytes) }) : t("Clean up"),
        action: "cleanup-run",
        kind: "primary",
        disabled: dialog.busy || !chosen.length,
      })}`,
  });
}

export function installCleanup({ render, openModal, closeDialog, loadWorkspace }) {
  async function open() {
    const dialog = { kind: "cleanup", trees: null, checked: {} };
    openModal(dialog);
    const result = await attempt("worktrees_scan");
    if (state.dialog !== dialog) return;
    if (!result.ok) {
      closeDialog();
      return toast(result.error, "error");
    }
    dialog.trees = result.value;
    for (const tree of dialog.trees) dialog.checked[tree.directory] = unneeded(tree);
    render();
  }

  async function run(dialog) {
    const chosen = picked(dialog);
    const discard = chosen.filter(unsaved).map((tree) => tree.directory);
    if (discard.length && !dialog.confirming) {
      dialog.confirming = true;
      return render();
    }
    dialog.confirming = false;
    dialog.busy = true;
    render();
    const result = await attempt("worktrees_clean", { directories: chosen.map((tree) => tree.directory), discard });
    if (state.dialog === dialog) closeDialog();
    if (!result.ok) return toast(result.error, "error");
    if (result.value.removed) toast(cleanedLabel(result.value));
    for (const [title, reason] of result.value.failed) toast(`${title}: ${reason}`, "error");
    await loadWorkspace();
  }

  function onInput(target) {
    const dialog = state.dialog;
    const directory = target.dataset?.cleanupCheck;
    if (dialog?.kind !== "cleanup" || !directory) return false;
    dialog.checked[directory] = target.checked;
    render();
    return true;
  }

  async function onClick(target) {
    const action = target.dataset?.action;
    if (action === "cleanup-open") {
      await open();
      return true;
    }
    const dialog = state.dialog;
    if (dialog?.kind !== "cleanup") return false;
    if (action === "cleanup-back") {
      dialog.confirming = false;
      render();
      return true;
    }
    if (action !== "cleanup-run" || dialog.busy) return false;
    await run(dialog);
    return true;
  }

  return { onInput, onClick };
}
