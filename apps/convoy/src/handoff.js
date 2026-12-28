// Handing a session over to another agent (convoy-core handoff): pick the
// agent, read the brief it gets, add a word of your own. The old session
// stops and is archived; the new one starts in the same folder.

import { attempt, call, state, toast } from "./state.js";
import { button, escape, modal } from "./ui.js";
import { agentKey, agentOptions } from "./agents.js";
import { installedAgents } from "./onboarding.js";
import { t } from "./i18n.js";

export function handoffDialog(dialog) {
  const options = agentOptions({ installed: installedAgents(state.diagnostics), chosen: dialog.agent })
    .filter(([value]) => value !== dialog.from);
  const picker = `<select class="input" data-handoff-agent aria-label="${escape(t("Agent"))}">
      ${options.map(([value, name]) => `<option value="${escape(value)}"${value === dialog.agent ? " selected" : ""}>${escape(name)}</option>`).join("")}
    </select>`;
  return modal({
    title: t("Hand over to another agent"),
    hint: t("The new agent works in the same folder and branch and takes over the task. This session stops and is archived; its conversation stays readable."),
    wide: true,
    body: `
      <label class="field"><span class="field__label">${escape(t("Agent"))}</span>${picker}</label>
      <label class="field"><span class="field__label">${escape(t("Your words for it (optional)"))}</span>
        <textarea class="input handoff__note" data-handoff-note rows="2" placeholder="${escape(t("Finish the tests, then open the pull request."))}">${escape(dialog.note ?? "")}</textarea></label>
      <div class="field__label">${escape(t("What it is told"))}</div>
      <pre class="handoff__brief" data-scroll="handoff-brief">${escape(dialog.brief ?? t("Reading…"))}</pre>`,
    foot: `${button({ label: t("Cancel"), kind: "quiet", data: { dismiss: "1" } })}
      ${button({ label: dialog.busy ? t("Handing over…") : t("Hand over"), kind: "primary", action: "handoff-go", disabled: dialog.busy || !dialog.agent || !options.length })}`,
  });
}

export function installHandoff({ render, openModal, openSession, loadWorkspace }) {
  async function open(session) {
    const from = agentKey(session);
    const first = agentOptions({ installed: installedAgents(state.diagnostics) }).find(([value]) => value !== from);
    const dialog = { kind: "handoff", id: session.id, from, agent: first?.[0] ?? "", note: "", brief: null };
    openModal(dialog);
    const result = await attempt("handoff_preview", { id: session.id });
    if (state.dialog !== dialog) return;
    dialog.brief = result.ok ? result.value : result.error;
    render();
  }

  function onInput(target) {
    const dialog = state.dialog;
    if (dialog?.kind !== "handoff") return false;
    if (target.matches("[data-handoff-agent]")) dialog.agent = target.value;
    else if (target.matches("[data-handoff-note]")) dialog.note = target.value;
    else return false;
    return true;
  }

  async function onClick(target) {
    const dialog = state.dialog;
    if (target.dataset?.action !== "handoff-go" || dialog?.kind !== "handoff") return false;
    dialog.busy = true;
    render();
    const id = await call("session_handoff", { id: dialog.id, agent: dialog.agent, model: null, note: dialog.note || null });
    if (state.dialog === dialog) state.dialog = null;
    if (!id) {
      render();
      return true;
    }
    await loadWorkspace();
    openSession(id);
    toast(t("Handed over. The new agent has the brief."));
    return true;
  }

  return { open, onInput, onClick };
}
