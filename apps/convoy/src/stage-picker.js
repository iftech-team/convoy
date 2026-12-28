// Who does a stage of a task: three buttons in a row, the agent, its model
// and its effort, each with its menu. They stand on a project's stages and
// on a task's step that has not begun, where a choice is the task's own.

import { accountOptions, EFFORT_NAMES, effortLevels } from "./dialogs.js";
import { agentIcon, icons } from "./icons.js";
import { agentName } from "./task-defaults.js";
import { agentOptions, isAcp, isProviderAccount } from "./agents.js";
import { activeAccount, done, ensureModels, state } from "./state.js";
import { escape, menuItem } from "./ui.js";
import { t } from "./i18n.js";

/// A task's steps are named for people, the core's roles for agents.
export const STEP_ROLES = { plan: "plan", build: "build", review: "review", test: "qa", publish: "pr", document: "docs" };

/// The other agent reviews when nobody is named, as the core has it.
const otherAgent = (key) => (key === "claude" || key === "deepseek" ? "codex" : "claude");

/// Who does a stage in a project, `named` when it says so itself: what it
/// leaves out follows the builder, and a review the other agent.
export function projectStage(project, role) {
  const own = project.stages?.[role];
  if (own) return { ...own, named: true };
  if (role === "build") return { agent: project.default_agent || state.settings.default_agent || "claude" };
  if (role === "qa") return null;
  const build = projectStage(project, "build");
  return role === "review" ? { agent: otherAgent(build.agent) } : build;
}

const stageOf = ({ scope, id, role }) => {
  if (scope === "project") return projectStage(state.projectDraft ?? {}, role);
  const task = [...(state.planning?.tasks ?? []), ...(state.allTasks ?? [])].find((item) => item.id === id);
  return task?.stages?.[role] ?? null;
};

/// `deepseek` is Claude Code on its account: that is whose models it lists.
const engine = (who) => (who.agent === "deepseek" ? "claude" : who.agent);
const account = (who) => who.profile_id ?? "";

export function stageButtons(scope, id, role, who, name) {
  const at = `${scope}~${id}~${role}`;
  const button = (what, title, label, mark = "") => {
    const open = state.menu?.kind === "stage" && state.menu.at === `${at}~${what}`;
    return `<button class="button button--quiet stage-pick" data-stage-menu="${escape(`${at}~${what}`)}" aria-haspopup="menu" aria-expanded="${open}"
      aria-label="${escape(`${name}, ${t(title)}: ${label}`)}">${mark}<span class="stage-pick__label">${escape(label)}</span>${icons.chevronDown}</button>`;
  };
  if (!who) return button("agent", "Agent", t("No agent"));
  if (!isAcp(who.agent)) ensureModels(engine(who), account(who));
  const profile = accountOptions(engine(who)).find(([key]) => key && key === account(who))?.[1];
  const model = state.models?.[`${engine(who)}:${account(who)}`]?.find((item) => item.id === who.model)?.name ?? who.model;
  const levels = isAcp(who.agent) ? [] : effortLevels(engine(who), account(who), who.model ?? "");
  return (
    button("agent", "Agent", `${agentName(who.agent)}${profile ? `, ${profile}` : ""}`, agentIcon(who.agent, 15)) +
    (isAcp(who.agent) ? `<span class="stage-pick__none">${escape(t("Its own model"))}</span>` : button("model", "Model", model || t("Default"))) +
    (levels.length ? button("effort", "Effort", who.effort ? t(EFFORT_NAMES[who.effort] ?? who.effort) : t("Default")) : '<span class="stage-pick__none"></span>')
  );
}

/// Who a step ran on, once it began: nothing left to choose.
export const stageLine = (who) => {
  const parts = [agentName(who.agent), who.model, who.effort && t("effort {level}", { level: t(EFFORT_NAMES[who.effort] ?? who.effort).toLowerCase() })];
  return `${agentIcon(who.agent, 14)}<span>${escape(parts.filter(Boolean).join(", "))}</span>`;
};

export function stageMenu(menu, anchor) {
  const [scope, id, role, what] = menu.at.split("~");
  const who = stageOf({ scope, id, role });
  const set = (key, value) => `data-stage-set="${escape(`${key}~${value}`)}"`;
  let rows;
  if (what === "agent") {
    const accounts = who && !isAcp(who.agent) && !isProviderAccount(account(who)) ? accountOptions(engine(who)) : [];
    const none = scope !== "project" ? null : role === "review" ? ["The other agent", !who?.named] : role === "qa" ? ["No agent, only the commands", !who] : role === "build" ? null : ["As the build", !who?.named];
    rows = [
      none ? menuItem("", t(none[0]), 'data-stage-set="none~"', { on: none[1] }) + '<div class="menu__divider"></div>' : "",
      ...agentOptions({ chosen: who?.agent ?? "", providers: true }).map(([key, name, mark]) =>
        menuItem(mark, name, set("agent", key), { on: key === who?.agent && (scope !== "project" || role === "build" || !!who.named) }),
      ),
      accounts.length > 1 ? `<div class="menu__caption">${escape(t("Account"))}</div>` : "",
      ...(accounts.length > 1 ? accounts.map(([key, name]) => menuItem("person", name, set("profile_id", key), { on: key === account(who) })) : []),
    ];
  } else if (what === "model") {
    const models = state.models?.[`${engine(who)}:${account(who)}`];
    rows = [["", t("Default")], ...(models ?? []).map((item) => [item.id, item.name])].map(([key, name]) => menuItem("", name, set("model", key), { on: key === (who.model ?? "") }));
    if (!models) rows.push(`<div class="menu__empty">${escape(t("Loading models…"))}</div>`);
  } else {
    rows = [["", t("Default")], ...effortLevels(engine(who), account(who), who.model ?? "").map((level) => [level, t(EFFORT_NAMES[level] ?? level)])].map(([key, name]) =>
      menuItem("", name, set("effort", key), { on: key === (who.effort ?? "") }),
    );
  }
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored" role="menu" style="${anchor}">${rows.join("")}</div>
    </div>`;
}

/// Saves one choice. `reload` reads again what shows it.
export async function onClick(target, { reload, render }) {
  const { stageMenu: open, stageSet, stageReset } = target.dataset;
  if (open) {
    state.menu = { kind: "stage", at: open };
    render();
    return true;
  }
  if (!stageSet && !stageReset) return false;
  const [scope, id, role] = (stageReset ?? state.menu.at).split("~");
  let who = null;
  if (stageSet) {
    const at = stageSet.indexOf("~");
    const [key, value] = [stageSet.slice(0, at), stageSet.slice(at + 1)];
    const now = stageOf({ scope, id, role });
    if (key === "agent") who = value === now?.agent && now.named !== undefined ? now : { agent: value, profile_id: value === "deepseek" || isAcp(value) ? null : activeAccount(value) || null };
    else if (key !== "none") {
      who = { ...now, [key]: value || null };
      // Another account has its own list of models.
      if (key === "profile_id") Object.assign(who, { model: null, effort: null });
      if (key === "model" && who.effort && !effortLevels(engine(who), account(who), value).includes(who.effort)) who.effort = null;
    }
  }
  state.menu = null;
  await setStage(scope, id, role, who);
  await reload(scope);
  return true;
}

export const setStage = (scope, id, role, who) =>
  done("stage_agent_set", {
    projectId: scope === "project" ? id : null,
    taskId: scope === "task" ? id : null,
    role,
    who: who && { agent: who.agent, profile_id: who.profile_id ?? null, model: who.model ?? null, effort: who.effort ?? null },
  });
