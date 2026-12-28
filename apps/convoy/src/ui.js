// The pieces every screen is built from. Markup only — no state, no calls.

import { icons } from "./icons.js";
import { countWord, t } from "./i18n.js";
import { GLOSSARY } from "./glossary.js";

export const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ],
  );

/// "1 task", "2 tasks". Small, but a count that reads wrong is the kind of
/// detail that makes an app feel unfinished. Russian has three forms; they
/// live in the locale under the English singular.
export const plural = (count, one, many = `${one}s`) =>
  `${count} ${countWord(count, one, many)}`;

/// Shortens a path for a place that cannot hold it, keeping the end, which is
/// the part that identifies it.
export const shorten = (value, max = 48) => {
  const text = String(value ?? "");
  return text.length <= max ? text : `…${text.slice(-(max - 1))}`;
};

export const button = ({
  label = "",
  icon = "",
  action = "",
  data = {},
  kind = "",
  title = "",
  disabled = false,
}) => {
  const attributes = Object.entries(data)
    .map(([key, value]) => `data-${key}="${escape(value)}"`)
    .join(" ");
  return `<button class="button${kind ? ` button--${kind}` : ""}"
    ${action ? `data-action="${escape(action)}"` : ""} ${attributes}
    ${title ? `title="${escape(title)}"` : ""} ${!label && title ? `aria-label="${escape(title)}"` : ""} ${disabled ? "disabled" : ""}>
    ${icons[icon] ?? ""}${label ? escape(label) : ""}
  </button>`;
};

/// A "?" that explains a glossary term on hover or focus (hints.js).
export const hint = (term) => {
  const [title, line] = GLOSSARY[term] ?? [];
  if (!line) return "";
  return `<span class="hint" tabindex="0" role="note" data-hint="${escape(t(line))}"
                aria-label="${escape(t("What is {term}?", { term: t(title) }))}">?</span>`;
};

export const empty = (icon, title, text) => `
  <div class="empty">
    <span class="empty__mark">${icons[icon] ?? icons.folder}</span>
    <h2 class="empty__title">${escape(title)}</h2>
    <p class="empty__text">${escape(text)}</p>
  </div>`;

/// A labelled control. A set of buttons is a named group rather than a
/// `<label>`, which would send a click on its text to the first button.
export const field = (label, control, note = "", term = "") => {
  const group = !/<(input|select|textarea)\b/.test(control);
  const tag = group ? "div" : "label";
  return `
  <${tag} class="field"${group ? ` role="group" aria-label="${escape(label)}"` : ""}>
    <span class="field__label">${escape(label)}${term ? ` ${hint(term)}` : ""}</span>
    ${control}
    ${note ? `<span class="field__note">${escape(note)}</span>` : ""}
  </${tag}>`;
};

export const textInput = (id, value, placeholder = "") =>
  `<input id="${id}" value="${escape(value)}" placeholder="${escape(placeholder)}"
          spellcheck="false" />`;

export const textArea = (id, value, placeholder = "", rows = 4) =>
  `<textarea id="${id}" spellcheck="false" rows="${rows}"
             placeholder="${escape(placeholder)}">${escape(value)}</textarea>`;

/// Options are `[value, label]`, or `[value, label, iconMarkup]`.
export const choice = (key, options, selected) => `
  <div class="choice">
    ${options
      .map(
        ([value, label, mark = ""]) =>
          `<button data-set="${key}" data-value="${escape(value)}"
                   aria-pressed="${value === selected}">${mark}${escape(label)}</button>`,
      )
      .join("")}
  </div>`;

export const segmented = (key, options, selected) => `
  <div class="segmented">
    ${options
      .map(
        ([value, label]) =>
          `<button data-set="${key}" data-value="${escape(value)}"
                   aria-pressed="${value === selected}">${escape(label)}</button>`,
      )
      .join("")}
  </div>`;

export const toggle = (key, on, label) =>
  `<button class="switch" data-toggle="${escape(key)}" aria-pressed="${!!on}"
           aria-label="${escape(label)}"></button>`;

export const setting = (title, note, control, term = "") => `
  <div class="setting">
    <div class="setting__text">
      <div class="setting__title">${escape(title)}${term ? ` ${hint(term)}` : ""}</div>
      ${note ? `<div class="setting__hint">${escape(note)}</div>` : ""}
    </div>
    <div class="setting__control">${control}</div>
  </div>`;

export const group = (label, rows) => `
  <div class="group">
    ${label ? `<div class="group__label">${escape(label)}</div>` : ""}
    ${rows}
  </div>`;

/// One row of a menu: its icon, its name with an optional second line, then
/// what stands at the far edge: a shortcut or a count, and a tick when chosen.
export const menuItem = (icon, label, attributes, { end = "", on = null, note = "", danger = false } = {}) => `
  <button class="menu__item${danger ? " menu__item--danger" : ""}" ${on === null ? 'role="menuitem"' : `role="menuitemradio" aria-checked="${on}"`} ${attributes}>
    ${icon ? `<span class="menu__icon">${icons[icon] ?? icon}</span>` : ""}
    <span class="menu__label">${escape(label)}${note ? `<small>${escape(note)}</small>` : ""}</span>
    ${end !== "" ? `<span class="menu__hint">${escape(end)}</span>` : ""}
    ${on ? `<span class="menu__tick">${icons.check}</span>` : ""}
  </button>`;

/// A window's title, its hint and the button that closes it.
export const modalHead = (title, hint = "", action = "") => `
      <div class="modal__head">
        <h2 class="modal__title">${escape(title)}</h2>
        <button class="button button--icon" ${action ? `data-action="${action}"` : 'data-dismiss="1"'} aria-label="${escape(t("Close"))}">${icons.close}</button>
        ${hint ? `<div class="modal__hint">${hint}</div>` : ""}
      </div>`;

/// A large window over the app, with its own list of sections: Settings and
/// a project's settings.
export const bigWindow = ({ title, action, nav, body, scroll }) => `
  <div class="scrim scrim--window" data-dismiss="1">
    <div class="window" role="dialog" aria-modal="true" aria-label="${escape(title)}">
      ${modalHead(title, "", action)}
      <div class="window__body">
        <nav class="window__nav" data-scroll="${scroll}-nav" aria-label="${escape(t("Sections"))}">${nav}</nav>
        <div class="window__page" data-scroll="${scroll}">${body}</div>
      </div>
    </div>
  </div>`;

/// A modal. `foot` holds its actions; the scrim behind it dismisses.
export const modal = ({ title, hint = "", body, foot, note = "", wide = false }) => `
  <div class="scrim" data-dismiss="1">
    <div class="modal${wide ? " modal--wide" : ""}" role="dialog" aria-modal="true"
         aria-label="${escape(title)}">
      ${modalHead(title, escape(hint))}
      <div class="modal__body" data-scroll="modal">${body}</div>
      ${note ? `<p class="modal__note">${note}</p>` : ""}
      <div class="modal__foot">${foot}</div>
    </div>
  </div>`;

export const confirm = ({ title, body, confirmLabel, action, danger = true }) =>
  modal({
    title,
    body: `<p class="modal__hint">${escape(body)}</p>`,
    foot: `
      ${button({ label: t("Cancel"), kind: "quiet", data: { dismiss: "1" } })}
      ${button({ label: confirmLabel, action, kind: danger ? "danger-solid" : "primary" })}`,
  });

/// Reads the value of a field the current dialog rendered.
export const value = (id) => document.querySelector(`#${id}`)?.value ?? "";
export const numberValue = (id, fallback) => {
  const parsed = Number(document.querySelector(`#${id}`)?.value);
  return Number.isFinite(parsed) ? Math.round(parsed) : fallback;
};
