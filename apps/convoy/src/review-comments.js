// Comments on lines of a diff or a file, sent to the agent in one message.
// Click a line to pick it, shift-click to stretch the pick, write what is
// wrong; the comments gather as a draft of the session they will go to, and
// Send hands them over with the lines they are about.

import { escape } from "./ui.js";
import { t } from "./i18n.js";

export { annotate, annotateFile, commentFrom, commentsMessage } from "./review-lines.js";

const place = (comment) => `${comment.path}:${comment.start}${comment.end !== comment.start ? `-${comment.end}` : ""}`;

/// The diff or file with each commentable line pickable, the pick marked,
/// and commented lines flagged.
export function commentableLines(lines, pick, comments = []) {
  const [low, high] = pick ? (pick.from <= pick.to ? [pick.from, pick.to] : [pick.to, pick.from]) : [-1, -1];
  const flagged = (line) =>
    line.path && comments.some((comment) => comment.path === line.path && line.line >= comment.start && line.line <= comment.end);
  return lines
    .map((line, index) => {
      const classes = ["diff-line"];
      if (line.kind) classes.push(`diff-line--${line.kind}`);
      const pickable = !!(line.path && line.line);
      if (pickable) classes.push("diff-line--pickable");
      if (index >= low && index <= high) classes.push("diff-line--picked");
      if (flagged(line)) classes.push("diff-line--commented");
      return pickable
        ? `<span class="${classes.join(" ")}" data-action="line-pick" data-line-index="${index}">${escape(line.text)}</span>`
        : `<span class="${classes.join(" ")}">${escape(line.text)}</span>`;
    })
    .join("\n");
}

/// The box under a pick: which lines, and the comment being written.
export function commentBox(lines, pick, draft = "") {
  if (!pick) return "";
  const [low, high] = pick.from <= pick.to ? [pick.from, pick.to] : [pick.to, pick.from];
  const picked = lines.slice(low, high + 1).filter((line) => line.path && line.line);
  if (!picked.length) return "";
  const first = picked[0];
  const last = picked[picked.length - 1];
  const where = `${first.path}:${first.line}${last.line !== first.line ? `-${last.line}` : ""}`;
  return `<div class="line-comment">
      <div class="line-comment__where"><code>${escape(where)}</code> <span>${escape(t("Shift-click another line to cover more."))}</span></div>
      <textarea id="line-comment-text" class="field__input" rows="3" placeholder="${escape(t("What should change here?"))}">${escape(draft)}</textarea>
      <div class="line-comment__actions">
        <button class="button button--quiet" data-action="dictate" data-field="line-comment-text" title="${escape(t("Dictate"))}">${escape(t("Dictate"))}</button>
        <span class="section__spacer"></span>
        <button class="button button--quiet" data-action="line-cancel">${escape(t("Cancel"))}</button>
        <button class="button button--primary" data-action="line-add">${escape(t("Add comment"))}</button>
      </div>
    </div>`;
}

/// The draft's bar: how many comments, sending them, dropping them.
export function commentsBar(comments, target) {
  if (!comments?.length) return "";
  return `<div class="line-comments">
      <span>${escape(t("{count} comments for the agent", { count: comments.length }))}</span>
      <span class="line-comments__list">${comments.map((comment, index) => `<button class="chip" data-action="line-remove" data-comment-index="${index}" title="${escape(`${comment.body}\n\n${t("Click to remove")}`)}">${escape(place(comment))} ×</button>`).join("")}</span>
      <span class="section__spacer"></span>
      <button class="button button--quiet" data-action="line-clear">${escape(t("Clear"))}</button>
      <button class="button button--primary" data-action="line-send" ${target ? "" : "disabled"} title="${escape(target ? "" : t("Open a session of this project to send them to"))}">${escape(t("Send to the agent"))}</button>
    </div>`;
}
