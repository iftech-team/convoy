// What stands under a message being written: attach, the agent and its
// model, its effort, what it may do without asking. The chat's composer and
// the start page share the buttons and their menus; the start page is the
// composer of a session that does not exist yet (`state.start`, the same
// draft the New session window fills in).

import { accountOptions, EFFORT_NAMES, effortLevels } from "./dialogs.js";
import { agentIcon, appMark, icons } from "./icons.js";
import { agentName } from "./task-defaults.js";
import { agentOptions, deepseekProfile, fromKey, hasTerminal, isAcp, isProviderAccount, pickedAgent } from "./agents.js";
import { activeAccount, anySession, attempt, call, ensureModels, isRunning, lastChoice, state, toast } from "./state.js";
import { nextStep } from "./phase.js";
import { button, escape, menuItem } from "./ui.js";
import { chooseEffort, chooseModel, choosePermission, dropFiles, imageTray, insertDraft, modelChoice } from "./views-chat.js";
import { fitSkills } from "./skills.js";
import { listening } from "./voice.js";
import { runnable } from "./views-planning.js";
import { skillsFor } from "./views-skills.js";
import { t } from "./i18n.js";

/// The core's names for what an agent may do without asking.
export const PERMISSIONS = [
  ["default", "Ask", "Before commands and edits outside the project"],
  ["acceptEdits", "Edits without asking", "Commands still ask"],
  ["plan", "Plan only", "Reads the code and changes nothing"],
  ["auto", "Auto", "Decides by itself and stops only at what looks dangerous"],
  ["bypassPermissions", "Without asking", "Does everything itself, best in a worktree"],
];

/// What a session may do: its own choice, else what Settings say.
export const permissionOf = (who) =>
  who.permission_mode || (state.settings[`yolo_${who.agent}`] ? "bypassPermissions" : "default");

const opened = (at) => state.menu?.kind === "compose" && state.menu.at === at;

/// A quiet button of the composer. `at` is `what~id`: the menu it opens, for
/// a session, or for `new`, the one being started.
export const composeButton = (at, label, { icon = "", title = "", chevron = false } = {}) => `
  <button class="compose-button${label ? "" : " compose-button--icon"}" data-compose="${escape(at)}" aria-haspopup="menu" aria-expanded="${opened(at)}"
          ${title ? `title="${escape(title)}"` : ""} ${!label && title ? `aria-label="${escape(title)}"` : ""}>${icons[icon] ?? icon}${label ? `<span>${escape(label)}</span>` : ""}${chevron ? icons.chevronDown : ""}</button>`;

export const permissionButton = (id, who) =>
  isAcp(who.agent) ? "" : composeButton(`permission~${id}`, t(PERMISSIONS.find(([key]) => key === permissionOf(who))?.[1] ?? permissionOf(who)), { icon: "shield", title: t("What the agent may do without asking") });

// ------------------------------------------------------------- start page --

const engine = (draft) => pickedAgent(draft.agent, draft.account);
const branchOf = (draft) => draft.base || (draft.worktree ? draft.defaultBase : draft.current) || t("current branch");

export function startView() {
  const draft = state.start;
  if (!draft) return "";
  const target = state.projects.find((item) => item.id === draft.projectId);
  const terminal = draft.view === "terminal";
  const name = agentName(engine(draft));
  const own = hasTerminal(draft.agent);
  if (!isAcp(draft.agent)) ensureModels(draft.agent, draft.account ?? "");
  const levels = isAcp(draft.agent) ? [] : effortLevels(draft.agent, draft.account ?? "", draft.model ?? "");
  const model = state.models?.[`${draft.agent}:${draft.account ?? ""}`]?.find((item) => item.id === draft.model)?.name ?? draft.model;
  const effort = levels.includes(draft.effort) ? draft.effort : "";
  const view = (key, icon, label, off = "") =>
    `<button data-compose-set="view~${key}" aria-pressed="${draft.view === key}" ${off ? `disabled title="${escape(off)}"` : ""}>${icons[icon]}<span>${escape(label)}</span></button>`;
  const send = terminal ? t("Start in the terminal, Enter") : t("Send, Enter");
  return `
    <div class="start" data-scroll="start">
      <div class="start__hello">${appMark(56)}<h1>${escape(t("What are we doing today?"))}</h1></div>
      <div class="launch">
        <div class="launch__row">
          ${composeButton("project~new", target?.title ?? t("Choose a project"), { icon: "folder" })}
          ${composeButton("task~new", draft.task?.title ?? t("Task: none"), { icon: "list", title: t("The task the session works on") })}
          ${draft.task ? `<button class="compose-button compose-button--icon" data-compose-set="task~" title="${escape(t("No task"))}" aria-label="${escape(t("No task"))}">${icons.close}</button>` : ""}
          ${
            // A task brings its own branch and worktree.
            draft.repo && !draft.task
              ? `${composeButton("branch~new", branchOf(draft), { icon: "branch" })}
          <button class="compose-button" role="switch" aria-checked="${!!draft.worktree}" data-compose-set="worktree~"
                  title="${escape(t("The agent works in its own copy of the project and does not touch your files"))}">${icons[draft.worktree ? "checkCircle" : "folderGit"]}<span>${escape(draft.worktree ? t("Worktree: new") : t("Worktree: none"))}</span></button>`
              : ""
          }
          <div class="segmented launch__view" aria-label="${escape(t("Open in"))}">
            ${view("chat", "chat", t("Chat"))}
            ${view("terminal", "terminal", t("Terminal"), own ? "" : t("{agent} has no terminal of its own, it works only in the chat", { agent: name }))}
          </div>
        </div>
        <div class="composer">
          <div class="composer__tray" ${draft.images.length ? "" : "hidden"}>${imageTray(draft.images)}</div>
          <textarea class="composer__input" id="start-prompt" rows="1" aria-label="${escape(t("What should be done"))}"
                    placeholder="${escape(draft.task ? t("Anything to add to the task, may stay empty") : terminal ? t("First message to the agent, may stay empty") : t("Describe what should be done. / shows the commands"))}">${escape(draft.prompt)}</textarea>
          <div class="composer__bar">
            ${composeButton("attach~new", "", { icon: "plus", title: t("Attach") })}
            ${composeButton("agent~new", name, { icon: agentIcon(engine(draft), 16), chevron: true, title: t("Agent") })}
            ${isAcp(draft.agent) ? "" : composeButton("model~new", model || t("Default model"), { title: t("Model") })}
            ${levels.length ? composeButton("effort~new", t("Effort: {level}", { level: (effort ? t(EFFORT_NAMES[effort] ?? effort) : t("Default")).toLowerCase() })) : ""}
            <span class="composer__spacer"></span>
            ${permissionButton("new", draft)}
            <button class="compose-button compose-button--icon" data-action="dictate" data-field="start-prompt" aria-pressed="${listening(document.getElementById("start-prompt"))}" title="${escape(t("Dictate"))}" aria-label="${escape(t("Dictate"))}">${icons.mic}</button>
            <button class="composer__send" data-action="start-send" title="${escape(send)}" aria-label="${escape(send)}" ${draft.busy ? "disabled" : ""}>${icons.arrowUp}</button>
          </div>
        </div>
      </div>
    </div>`;
}

// ------------------------------------------------------------------ menus --

const caption = (text) => `<div class="menu__caption">${escape(text)}</div>`;
const rule = '<div class="menu__divider"></div>';
const set = (key, value = "") => `data-compose-set="${escape(`${key}~${value}`)}"`;
const none = (text) => `<div class="menu__empty">${escape(text)}</div>`;
const levelRows = (levels, value, key) =>
  [["", t("Default")], ...levels.map((level) => [level, t(EFFORT_NAMES[level] ?? level)])].map(([level, name]) => menuItem("", name, set(key, level), { on: level === value }));

function projectRows(draft) {
  let group;
  return state.projects.map((item) => {
    const head = item.group && item.group !== group ? caption(item.group) : "";
    group = item.group;
    return head + menuItem("folder", item.title, set("project", item.id), { on: item.id === draft.projectId });
  });
}

const MENUS = {
  task: (draft) => {
    if (!state.allTasks) return [none(t("Loading…"))];
    const waiting = state.projects
      .filter((item) => !draft.projectId || item.id === draft.projectId)
      .map((item) => [item, state.allTasks.filter((task) => task.project_id === item.id && runnable(task))])
      .filter(([, tasks]) => tasks.length);
    return [
      menuItem("", t("No task"), set("task"), { on: !draft.task }),
      rule,
      ...waiting.flatMap(([item, tasks]) => [
        draft.projectId ? "" : caption(item.title),
        ...tasks.map((task) => menuItem("", task.title, set("task", task.id), { on: task.id === draft.task?.id })),
      ]),
      waiting.length ? "" : none(t("No task waits to start here.")),
    ];
  },
  project: (draft) => [...projectRows(draft), state.projects.length ? rule : "", menuItem("folderPlus", t("Add a project…"), 'data-action="open-folder"')],
  branch: (draft) => [
    caption(draft.worktree ? t("Start from the branch") : t("Work on the branch")),
    ...draft.refs
      .filter((ref) => !ref.startsWith("tag:") && (draft.worktree || !ref.startsWith("origin/")))
      .map((ref) => menuItem("branch", ref, set("base", ref), { on: ref === branchOf(draft) })),
  ],
  agent: (draft) => {
    const accounts = isAcp(draft.agent) || isProviderAccount(draft.account) ? [] : accountOptions(draft.agent);
    return [
      ...agentOptions({ chosen: engine(draft), providers: true }).map(([key, name, mark]) =>
        menuItem(mark, name, set("agent", key), { on: key === engine(draft), end: key === "deepseek" ? t("through Claude Code") : "" }),
      ),
      accounts.length > 1 ? caption(t("Account")) : "",
      ...(accounts.length > 1 ? accounts.map(([key, name]) => menuItem("person", name, set("account", key), { on: key === (draft.account ?? "") })) : []),
      rule,
      menuItem("gear", t("Agents and accounts…"), 'data-settings-open="Agents"'),
    ];
  },
  model: (draft) => {
    const models = state.models?.[`${draft.agent}:${draft.account ?? ""}`];
    return [
      ...[["", t("Default")], ...(models ?? []).map((item) => [item.id, item.name])].map(([key, name]) => menuItem("", name, set("model", key), { on: key === (draft.model ?? "") })),
      models ? "" : none(t("Loading models…")),
    ];
  },
  effort: (draft) => levelRows(effortLevels(draft.agent, draft.account ?? "", draft.model ?? ""), draft.effort ?? "", "effort"),
  permission: (who) => PERMISSIONS.map(([key, name, note]) => menuItem("", t(name), set("permission", key), { on: key === permissionOf(who), note: t(note) })),
  /// A chat's model and effort, in one menu.
  chat: (item) => {
    const { models, fallback, model, efforts, effort } = modelChoice(item.id);
    return [
      caption(agentName(item.agent)),
      ...[["", t("Default"), fallback?.name ?? ""], ...models.map((entry) => [entry.id, entry.name, ""])].map(([key, name, end]) => menuItem("", name, set("model", key), { on: key === model, end })),
      efforts.length ? caption(t("Effort")) : "",
      ...(efforts.length ? levelRows(efforts, effort, "effort") : []),
    ];
  },
  attach: (who, id) => [
    menuItem("clip", t("A file or a screenshot"), set("file")),
    menuItem("doc", t("A project document"), `data-compose="docs~${escape(id)}"`),
    id !== "new"
      ? menuItem("sparkles", t("Skill"), `data-action="skills-menu" data-skills-session="${escape(id)}"`)
      : who.task
      ? ""
      : menuItem("sparkles", t("Skill"), 'data-compose="skills~new"', { end: who.skills?.length ? String(who.skills.length) : "" }),
    menuItem("bolt", t("Quick command"), 'data-action="quick-menu"', { end: "/" }),
    id === "new" && !who.task ? rule + menuItem("sliders", t("Name, notes and more…"), set("more")) : "",
  ],
  docs: (who) => {
    const docs = state.composeDocs;
    if (docs?.projectId !== (who.projectId ?? who.project_id)) return [none(t("Loading…"))];
    return docs.files.length ? docs.files.map((path) => menuItem("doc", path.split("/").pop(), set("doc", path), { note: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "" })) : [none(t("No documents in this project yet."))];
  },
  skills: (draft) => {
    const offered = skillsFor(draft.agent, draft.projectId);
    return offered.length ? offered.map((item) => menuItem("sparkles", item.name, set("skill", item.id), { on: !!draft.skills?.includes(item.id), note: item.description ?? "" })) : [none(t("No skills for this agent yet."))];
  },
};

const whoIs = (id) => (id === "new" ? state.start : anySession(id));

export function composeMenu(menu, anchor) {
  const [what, id] = menu.at.split("~");
  const who = whoIs(id);
  if (!who || !MENUS[what]) return "";
  return `
    <div class="scrim scrim--clear" data-dismiss="1">
      <div class="menu menu--anchored menu--compose" role="menu" data-scroll="compose-menu" style="${anchor}">${MENUS[what](who, id).join("")}</div>
    </div>`;
}

// ---------------------------------------------------------------- choices --

/// Puts text into the message being written, for a session or a new one.
export function insertText(id, text) {
  if (id !== "new") return insertDraft(id, text);
  const field = document.getElementById("start-prompt");
  const draft = state.start;
  // A lone "/" only opened the commands.
  const before = draft.prompt === "/" ? "" : draft.prompt;
  const at = before ? field?.selectionStart ?? before.length : 0;
  draft.prompt = before.slice(0, at) + text + before.slice(at);
}

/// Files picked or dropped: pictures go with the message, the rest as paths
/// for the agent to read. A picture is read now: a screenshot dragged from its
/// thumbnail is a temporary file.
export async function attachPaths(id, paths, typed) {
  if (id !== "new") return dropFiles(id, paths, typed);
  const draft = state.start;
  const read = await Promise.all(paths.map((path) => attempt("image_read", { path })));
  const images = read.map(({ value }, at) => value && { ...value, name: paths[at].split(/[\\/]/).pop() });
  draft.images.push(...images.filter(Boolean));
  const rest = paths.filter((_, at) => !images[at]);
  if (rest.length) insertText("new", typed(rest));
}

const PREFER = "convoy.startView";
export const preferredView = () => {
  try {
    return localStorage.getItem(PREFER) === "chat" ? "chat" : "terminal";
  } catch {
    return "terminal";
  }
};

async function setNew(key, value, { pickFiles, setProject, more }) {
  const draft = state.start;
  switch (key) {
    case "project":
      return setProject(value);
    case "task": {
      const task = state.allTasks?.find((item) => item.id === value);
      draft.task = task;
      if (!task) return;
      if (task.project_id !== draft.projectId) await setProject(task.project_id);
      // Whoever the task's next step names; choosing another changes the step.
      const who = task.stages?.[nextStep(task)] ?? { agent: task.agent };
      const { agent, account } = fromKey(who.agent, () => who.profile_id ?? "");
      Object.assign(draft, { agent, account, model: who.model ?? "", effort: who.effort ?? "" });
      if (!hasTerminal(agent)) draft.view = "chat";
      return;
    }
    case "base":
      draft.base = value;
      return;
    case "worktree":
      draft.worktree = !draft.worktree;
      draft.base = "";
      return;
    case "view":
      draft.view = value;
      try {
        localStorage.setItem(PREFER, value);
      } catch {
        /* not remembered */
      }
      return;
    case "agent": {
      const { agent, account } = fromKey(value, activeAccount);
      Object.assign(draft, { agent, account }, account && account === deepseekProfile()?.id ? { model: "", effort: "" } : lastChoice(agent));
      fitSkills(draft, agent, draft.projectId);
      if (!hasTerminal(agent)) draft.view = "chat";
      return;
    }
    case "account":
      Object.assign(draft, { account: value, model: "", effort: "" });
      return;
    case "permission":
      draft.permission_mode = value;
      return;
    case "skill":
      draft.skillsTouched = true;
      draft.skills = draft.skills?.includes(value) ? draft.skills.filter((id) => id !== value) : [...(draft.skills ?? []), value];
      return;
    case "file":
      return pickFiles("new");
    case "more":
      return more();
    default:
      draft[key] = value;
  }
}

/// `host` is what the window does for it: pick files, point the draft at a
/// project, read the tasks, show the rest of the draft.
export async function onClick(target, { render, ...host }) {
  const { compose, composeSet, chatUnattach } = target.dataset;
  if (chatUnattach !== undefined && target.closest(".launch")) {
    state.start.images.splice(Number(chatUnattach), 1);
    render();
    return true;
  }
  if (compose) {
    state.menu = state.menu?.at === compose ? null : { kind: "compose", at: compose };
    render();
    const [what, id] = compose.split("~");
    if (what === "task") {
      await host.loadTasks();
      render();
    }
    if (what === "docs") {
      const projectId = whoIs(id)?.projectId ?? whoIs(id)?.project_id;
      const files = projectId ? await call("docs_list", { projectId }) : [];
      state.composeDocs = { projectId, files: files ?? [] };
      render();
    }
    return true;
  }
  if (!composeSet) return false;
  const at = composeSet.indexOf("~");
  const [key, value] = [composeSet.slice(0, at), composeSet.slice(at + 1)];
  const id = state.menu?.kind === "compose" ? state.menu.at.split("~")[1] : "new";
  // Skills are picked several at once.
  if (key !== "skill") state.menu = null;
  if (key === "doc") insertText(id, `@${value} `);
  else if (id === "new") await setNew(key, value, host);
  else if (key === "file") await host.pickFiles(id);
  else if (key === "model") chooseModel(id, value);
  else if (key === "effort") chooseEffort(id, value);
  else if (key === "permission") {
    const item = anySession(id);
    if ((await choosePermission(id, value)) && isRunning(id) && (item?.agent !== "claude" || value === "bypassPermissions")) toast(t("Applies when the session starts next."));
  }
  render();
  return true;
}
