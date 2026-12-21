// Checkpoints of a session's folder, one at each edge of an agent's turn:
// what each turn changed, and going back to one. The rules are in
// convoy-core (git::turns); this is the sheet that shows them.

import { attempt, call, state, toast } from "./state.js";
import { button, escape, modal } from "./ui.js";
import { highlight } from "./views-files.js";
import { when } from "./views-history.js";
import { t } from "./i18n.js";

const STATUS = { A: "added", M: "changed", D: "removed", T: "changed" };

function label(turn) {
  const text = turn.label ?? "";
  if (text.startsWith("Before: ")) return t("Before: {message}", { message: text.slice(8) });
  if (text.startsWith("Before going back to checkpoint ")) {
    return t("Before going back to checkpoint {number}", { number: text.slice(32) });
  }
  return t(text);
}

function fileList(files) {
  if (!files?.length) return `<p class="modal__hint">${escape(t("No files differ."))}</p>`;
  return `<ul class="turns__files">${files
    .map(
      (file) => `<li class="turns__file turns__file--${STATUS[file.status] ?? "changed"}">
        <span class="turns__status">${escape(file.status)}</span><span>${escape(file.path)}</span></li>`,
    )
    .join("")}</ul>`;
}

export function turnsDialog(dialog) {
  const rows = dialog.turns ?? [];
  const opened = dialog.opened;
  const body = dialog.loading
    ? `<p class="modal__hint">${escape(t("Reading checkpoints…"))}</p>`
    : !dialog.available
      ? `<p class="modal__hint">${escape(t("This session's folder is not in a Git repository, so it keeps no checkpoints."))}</p>`
      : !rows.length
        ? `<p class="modal__hint">${escape(t("No checkpoints yet. One is taken when a turn starts and when it ends."))}</p>`
        : `<div class="turns">${rows
            .map((row, index) => {
              const previous = rows[index + 1];
              const open = opened === row.number;
              return `<div class="turns__row${open ? " turns__row--open" : ""}">
                <div class="turns__head">
                  <span class="turns__number">#${row.number}</span>
                  <span class="turns__label" title="${escape(row.label)}">${escape(label(row))}</span>
                  <span class="turns__when">${escape(when(row.at * 1000))}</span>
                  ${previous ? `<span class="turns__count">${escape(t("{count} files", { count: row.files }))}</span>` : ""}
                  ${previous ? button({ label: open ? t("Hide") : t("Changes"), kind: "quiet", action: "turn-open", data: { turn: row.number, from: previous.number } }) : ""}
                  ${index > 0 || dialog.dirty ? button({ label: t("Go back here…"), kind: "quiet", action: "turn-back", data: { turn: row.number } }) : ""}
                </div>
                ${open ? `<div class="turns__changes">${dialog.changes ? `${fileList(dialog.changes.files)}<pre class="preview__text turns__patch" data-scroll="turn-patch">${highlight(dialog.changes.patch.slice(0, 400_000), "diff")}</pre>` : `<p class="modal__hint">${escape(t("Reading…"))}</p>`}</div>` : ""}
              </div>`;
            })
            .join("")}</div>`;
  return modal({
    title: t("Checkpoints"),
    hint: t("{title} · the folder between the agent's turns. Going back rewrites files only: the index, commits and ignored files such as .env stay as they are.", { title: dialog.title }),
    wide: true,
    body,
    foot: `
      ${dialog.available ? button({ label: t("Take a checkpoint now"), action: "turn-record" }) : ""}
      ${button({ label: t("Close"), data: { dismiss: "1" } })}`,
  });
}

export function turnBackDialog(dialog) {
  return modal({
    title: t("Go back to checkpoint {number}?", { number: dialog.number }),
    hint: t("These files are put back as they were. The present is saved as a checkpoint first, so this can be undone."),
    wide: true,
    body: dialog.changes ? fileList(dialog.changes.files) : `<p class="modal__hint">${escape(t("Reading…"))}</p>`,
    foot: `
      ${button({ label: t("Cancel"), action: "turns-reopen" })}
      ${button({ label: t("Go back"), action: "turn-back-confirm", kind: "danger-solid", disabled: !dialog.changes?.files?.length })}`,
  });
}

export function installTurns({ render, openModal }) {
  async function load(dialog) {
    const result = await attempt("turns_list", { id: dialog.id });
    if (state.dialog !== dialog) return;
    dialog.loading = false;
    if (!result.ok) {
      toast(result.error, "error");
      dialog.available = false;
    } else {
      dialog.available = result.value.available;
      dialog.turns = result.value.turns;
      // Whether the folder moved on since the newest checkpoint, so the
      // newest one can be gone back to as well.
      const newest = dialog.turns[0];
      if (newest) {
        const now = await attempt("turn_diff", { id: dialog.id, from: newest.number, to: null });
        dialog.dirty = now.ok && now.value.files.length > 0;
      }
    }
    render();
  }

  function open(session) {
    const dialog = { kind: "turns", id: session.id, title: session.title, loading: true, turns: [] };
    openModal(dialog);
    load(dialog);
  }

  async function onClick(target) {
    const data = target.dataset ?? {};
    const dialog = state.dialog;
    if (!dialog || (dialog.kind !== "turns" && dialog.kind !== "turn-back")) return false;
    switch (data.action) {
      case "turn-open": {
        const number = Number(data.turn);
        if (dialog.opened === number) {
          dialog.opened = null;
          return render(), true;
        }
        dialog.opened = number;
        dialog.changes = null;
        render();
        const changes = await call("turn_diff", { id: dialog.id, from: Number(data.from), to: number });
        if (state.dialog === dialog && dialog.opened === number) {
          dialog.changes = changes ?? { files: [], patch: "" };
          render();
        }
        return true;
      }
      case "turn-record": {
        const made = await call("turn_record", { id: dialog.id, label: "Checkpoint" });
        if (made === undefined) return true;
        toast(made ? t("Checkpoint {number} taken.", { number: made.number }) : t("Nothing changed since the last checkpoint."));
        dialog.loading = true;
        render();
        await load(dialog);
        return true;
      }
      case "turn-back": {
        const number = Number(data.turn);
        const back = { kind: "turn-back", id: dialog.id, title: dialog.title, number, changes: null, from: dialog };
        openModal(back);
        // What going back changes: the checkpoint against the folder now.
        const changes = await call("turn_diff", { id: dialog.id, from: number, to: null });
        if (state.dialog === back) {
          back.changes = changes ?? { files: [], patch: "" };
          render();
        }
        return true;
      }
      case "turns-reopen": {
        open({ id: dialog.id, title: dialog.title });
        return true;
      }
      case "turn-back-confirm": {
        const result = await attempt("turn_restore", { id: dialog.id, number: dialog.number });
        if (!result.ok) {
          toast(result.error, "error");
          return true;
        }
        toast(t("The folder is back at checkpoint {number}.", { number: dialog.number }));
        open({ id: dialog.id, title: dialog.title });
        return true;
      }
      default:
        return false;
    }
  }

  return { open, onClick };
}
