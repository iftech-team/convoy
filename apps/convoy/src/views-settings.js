// The settings page. Like the macOS app it replaces the window rather than
// floating over it: a searchable list of sections on the left, one page per
// section, and every change saved the moment it is made.

import { catalog, storageNote } from "./integrations-catalog.js";
import { agentIcon, icons, maskIcon } from "./icons.js";
import { button, escape, hint, plural, shorten } from "./ui.js";
import { GLOSSARY, GLOSSARY_ORDER } from "./glossary.js";
import { activeAccount, state } from "./state.js";
import { acpAgents, agentOptions } from "./agents.js";
import { SHORTCUTS, SHORTCUT_GROUPS, label } from "./shortcuts.js";
import { LANGUAGES, languageChoice, t } from "./i18n.js";
import { ZOOMS, percent, uiZoom } from "./zoom.js";
import { chosenTheme, themeFor, themesOf } from "./themes.js";
import { MONO_FONTS, chosenMonoFont, customMonoFont, monoStack } from "./fonts.js";
import { ROLES, skillsSection } from "./views-skills.js";
import { pricesSection } from "./views-usage.js";
import { checklistCard, gettingStarted } from "./views-home.js";
import { otherHosts } from "./remote.js";
import { fleetEnabled } from "./views-fleet.js";

/// Ten sections, what is set most first. Each keeps the search words of the
/// older sections folded into it.
export const SECTIONS = [
  ["Get started", "check", ["setup", "check", "diagnostics", "doctor", "missing", "install", "path", "login", "gh", "git", "node", "problem", "first", "start", "macos"]],
  ["General", "sliders", ["keep awake", "sleep", "sidebar", "sort", "compact", "tabs", "tab", "vertical", "horizontal", "group", "вкладки", "notifications", "notify", "sound", "waiting", "finished", "done", "focus", "version", "update", "updates", "about", "версия", "обновление"]],
  ["Appearance", "paint", ["theme", "dark", "light", "system", "language", "russian", "english", "язык", "русский", "terminal", "font", "size", "scrollback", "lines"]],
  ["Agents", "sparkles", ["claude", "codex", "default agent", "chat", "terminal", "view", "yolo", "permissions", "skip", "review", "template", "brief", "hibernate", "idle", "sleep", "role", "roles", "planner", "builder", "qa", "documentation", "роль", "helpers", "messages", "sessions together", "помощники"]],
  ["Accounts", "person", ["account", "profile", "login", "sign in", "claude", "codex"]],
  ["Worktrees", "git", ["git", "branch", "worktree", "worktree default", "branch prefix", "new sessions", "setup", "shared", "location", "status", "changes", "clean", "space", "disk", "idle", "очистить", "место"]],
  ["Integrations", "link", ["linear", "jira", "atlassian", "peshbar", "notion", "issues", "import", "api key", "token", "mcp", "integrations"]],
  ["Remote access", "server", ["remote", "server", "phone", "mobile", "relay", "host", "pair", "pairing", "qr", "code", "device", "devices", "headless", "android", "сервер", "телефон", "удалённый", "удаленный", "доступ"]],
  ["Skills", "book", ["skill", "skills", "instructions", "system prompt", "template", "markdown", "навык"]],
  ["Commands & shortcuts", "keyboard", ["prompt", "command", "snippet", "quick", "keyboard", "keys", "bindings", "palette", "shortcuts"]],
  ["Usage & limits", "limits", ["usage", "limits", "codex", "claude", "quota", "status line", "price", "prices", "cost", "tokens", "model", "estimate", "dollars", "цены", "стоимость"]],
];

/// Where the older sections went, so links to them still land.
const SECTION_ALIASES = {
  Setup: "Get started",
  Terminal: "Appearance",
  Notifications: "General",
  Git: "Worktrees",
  "Quick Commands": "Commands & shortcuts",
  Shortcuts: "Commands & shortcuts",
  "AI Limits": "Usage & limits",
  "Usage prices": "Usage & limits",
};

/// A section's current name, from its own or an older one.
export const settingsSectionOf = (name) => SECTION_ALIASES[name] ?? name;

const AGENTS = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
];

const visibleSections = () => {
  const query = state.settingsQuery.trim().toLowerCase();
  if (!query) return SECTIONS;
  return SECTIONS.filter(
    ([name, , words]) =>
      name.toLowerCase().includes(query) ||
      t(name).toLowerCase().includes(query) ||
      words.some((word) => word.includes(query)),
  );
};

// ------------------------------------------------------------ building blocks

const groupBox = (title, rows, footer = "", term = "") => `
  <section class="pref-group">
    <h3 class="pref-group__title">${escape(title)}${term ? ` ${hint(term)}` : ""}</h3>
    <div class="pref-group__box">${rows}</div>
    ${footer ? `<p class="pref-group__footer">${escape(footer)}</p>` : ""}
  </section>`;

/// A row's title names its control: a lone field, or a set of buttons, that
/// carries no name of its own is labelled by it.
let rows = 0;
const named = (id, control) => {
  if (/aria-label/.test(control)) return control;
  const fields = control.match(/<(input|select|textarea)\b/g) ?? [];
  if (fields.length === 1) return control.replace(/<(input|select|textarea)\b/, `<$1 aria-labelledby="${id}"`);
  if (!fields.length && control.includes('class="segmented"'))
    return control.replace('class="segmented"', `class="segmented" role="group" aria-labelledby="${id}"`);
  return control;
};

const row = (title, detail, control) => {
  const id = `pref-row-${++rows}`;
  return `
  <div class="pref-row">
    <div class="pref-row__text">
      <div class="pref-row__title" id="${id}">${escape(title)}</div>
      ${detail ? `<div class="pref-row__detail">${escape(detail)}</div>` : ""}
    </div>
    <div class="pref-row__control">${named(id, control)}</div>
  </div>`;
};

const segmented = (key, options, selected) => `
  <div class="segmented">
    ${options
      .map(
        ([value, text, mark = ""]) =>
          `<button data-pref-set="${key}" data-value="${escape(value)}"
                   aria-pressed="${value === selected}">${mark}${escape(text)}</button>`,
      )
      .join("")}
  </div>`;

const toggle = (key, on, text) =>
  `<button class="switch" data-pref-toggle="${escape(key)}" aria-pressed="${!!on}"
           aria-label="${escape(text)}"></button>`;

const number = (key, value, min, max, step = 1) =>
  `<input class="pref-number" type="number" data-pref-number="${key}"
          min="${min}" max="${max}" step="${step}" value="${escape(value)}" />`;

const text = (key, value, placeholder = "") =>
  `<input class="pref-text" data-pref-text="${key}" value="${escape(value ?? "")}"
          placeholder="${escape(placeholder)}" spellcheck="false" />`;

const select = (key, options, selected) =>
  `<select class="pref-select" data-pref-select="${key}">
     ${options.map(([value, name]) => `<option value="${escape(value)}"${value === selected ? " selected" : ""}>${escape(name)}</option>`).join("")}
   </select>`;

const area = (key, value, placeholder, rows = 4) =>
  `<div class="pref-block">
     <textarea class="pref-area" data-pref-text="${key}" rows="${rows}" spellcheck="false"
               placeholder="${escape(placeholder)}">${escape(value ?? "")}</textarea>
   </div>`;

const empty = (text) => `<div class="pref-empty">${escape(text)}</div>`;

// ---------------------------------------------------------------- sections

function setup() {
  const checks = state.diagnostics;
  const rows = !checks
    ? empty(t("Checking…"))
    : checks
        .map((check) =>
          row(
            check.name,
            check.found
              ? [check.version, check.path].filter(Boolean).join(" · ")
              : t("{purpose} Not found. {install}", { purpose: check.purpose, install: check.install }),
            check.found
              ? `<span class="pref-ok">${icons.check} ${escape(t("Found"))}</span>`
              : `<span class="pref-missing">${icons.warn} ${escape(t("Missing"))}</span>`,
          ),
        )
        .join("");
  return `
    ${gettingStarted().complete ? "" : checklistCard({ dismissible: false })}
    ${groupBox(
      t("Tools"),
      rows,
      t("Looked up through your login shell, so the PATH matches what an agent session sees. Sign in to Claude Code and Codex in their own terminals."),
    )}
    ${
      state.setupChecks?.length
        ? groupBox(
            t("Checks"),
            state.setupChecks
              .map((check) =>
                row(
                  check.title,
                  check.status === "ok" ? check.detail : [check.detail, check.fix].filter(Boolean).join(" "),
                  check.status === "ok"
                    ? `<span class="pref-ok">${icons.check} ${escape(t("OK"))}</span>`
                    : `<span class="pref-missing${check.status === "failed" ? " pref-missing--failed" : ""}">${icons.warn} ${escape(check.status === "failed" ? t("Problem") : t("Look at"))}</span>`,
                ),
              )
              .join(""),
            t("Logins are checked for the accounts new sessions start with."),
          )
        : ""
    }
    <div class="pref-actions">${button({ label: t("Check again"), icon: "refresh", action: "run-diagnostics" })}</div>
    ${state.macImport ? groupBox(
      t("macOS app"),
      row(
        t("Import from the macOS app"),
        t("{projects} and {sessions} to bring across.", {
          projects: plural(state.macImport.projects + state.macImport.projects_existing, "project"),
          sessions: plural(state.macImport.sessions, "session"),
        }),
        button({ label: t("Import…"), action: "macos-import" }),
      ),
      t("Projects, sessions, tasks, quick commands and saved terminal output. Run it again later to pick up what changed there."),
    ) : ""}
    <div id="glossary">
      ${groupBox(
        t("Words Convoy uses"),
        GLOSSARY_ORDER.map((term) => row(t(GLOSSARY[term][0]), t(GLOSSARY[term][1]), "")).join(""),
      )}
    </div>`;
}

function general(settings) {
  return `
    ${groupBox(
      t("Sidebar"),
      row(t("Sort projects by name"), t("Otherwise projects keep the order they were added in."), toggle("sort_projects", settings.sort_projects, t("Sort projects by name"))) +
        row(t("Compact rows"), t("Hides the branch and status line under projects and sessions."), toggle("compact_sidebar", settings.compact_sidebar !== false, t("Compact rows"))) +
        row(
          t("Sidebar side"),
          t("The side of the window the projects sidebar sits on."),
          segmented(
            "sidebar_side",
            [
              ["left", t("Left")],
              ["right", t("Right")],
            ],
            settings.sidebar_side === "right" ? "right" : "left",
          ),
        ) +
        row(
          t("Narrow sidebar"),
          t("Only the projects' icons, widening over the content while the pointer is on it."),
          toggle("sidebar_slim", state.sidebarSlim, t("Narrow sidebar")),
        ),
    )}
    ${groupBox(
      t("Tabs"),
      row(
        t("Tab layout"),
        t("A bar along the top, or a column beside the content."),
        segmented(
          "tab_layout",
          [
            ["horizontal", t("Top bar")],
            ["vertical", t("Vertical")],
          ],
          settings.tab_layout === "vertical" ? "vertical" : "horizontal",
        ),
      ) +
        (settings.tab_layout === "vertical"
          ? row(
              t("Column side"),
              t("Drag the column's edge to change its width."),
              segmented(
                "tab_side",
                [
                  ["left", t("Left")],
                  ["right", t("Right")],
                ],
                settings.tab_side === "right" ? "right" : "left",
              ),
            )
          : "") +
        row(
          t("Group tabs by project"),
          t("Each project's tabs sit under its name. Click the name to hide them."),
          toggle("tab_grouping", settings.tab_grouping !== false, t("Group tabs by project")),
        ) +
        (settings.tab_grouping !== false
          ? row(
              t("Fold other projects automatically"),
              t("Opening a tab of another project hides every other project's tabs."),
              toggle("tab_auto_fold", !!settings.tab_auto_fold, t("Fold other projects automatically")),
            )
          : ""),
    )}
    ${groupBox(
      t("Keep computer awake"),
      row(
        t("Mode"),
        t("Keeps the computer and the screen awake. Closing the lid still sleeps it."),
        segmented(
          "keep_awake",
          [
            ["always", t("Always")],
            ["sessions", t("While running")],
            ["off", t("Off")],
          ],
          settings.keep_awake,
        ),
      ),
      t("A running session may be waiting for input; keeping the computer awake lets it finish."),
    )}
    ${groupBox(
      t("Beta"),
      row(
        t("Fleet"),
        t("A Fleet tab in each project: every running agent on one screen, to answer and message without opening each."),
        toggle("fleet", fleetEnabled(), t("Fleet")),
      ),
      t("Kept in this window only. Turn it off and Convoy is as before."),
    )}
    ${notifications(settings)}
    ${about()}`;
}

/// The version, and the update the background check found, or a check now.
function about() {
  const update = state.update;
  const check = state.updateCheck ?? {};
  const detail = update
    ? t("Version {version} is downloaded. Restarting installs it and stops any running agents.", { version: update.version })
    : check.busy
      ? t("Checking…")
      : check.error
        ? t("Could not check: {error}", { error: check.error })
        : check.checked
          ? t("You have the latest version.")
          : t("Checked every few hours; a new version downloads in the background.");
  const control = update
    ? button({ label: state.updating ? t("Updating…") : t("Restart to update"), action: "update-restart", kind: "primary", disabled: !!state.updating })
    : button({ label: t("Check for updates"), icon: "refresh", action: "update-check", disabled: !!check.busy });
  return groupBox(
    "Convoy",
    row(t("Version"), "", `<span class="pref-muted">${escape(state.version)}</span>`) + row(t("Updates"), detail, control),
  );
}

function appearance(settings) {
  return groupBox(
    t("Theme"),
    row(
      t("Appearance"),
      t("System follows the desktop."),
      segmented(
        "theme",
        [
          ["system", t("System")],
          ["light", t("Light")],
          ["dark", t("Dark")],
        ],
        settings.theme,
      ),
    ) +
      row(t("Light theme"), t("The window and its terminals when it is light."), themeChoice("light")) +
      row(t("Dark theme"), t("The window and its terminals when it is dark."), themeChoice("dark")) +
      row(
        t("Interface zoom"),
        t("Everything in the window, as {in} and {out} change it outside a terminal. A terminal's own text size multiplies with it.", { in: label("mod+="), out: label("mod+-") }),
        select("ui_zoom", ZOOMS.map((value) => [String(value), percent(value)]), String(uiZoom())),
      ) +
      row(
        t("Language"),
        t("The window's language. System follows the desktop."),
        segmented("language", [["system", t("System")], ...LANGUAGES], languageChoice()),
      ),
  );
}

/// A strip of a theme's background with its foreground and six colours on
/// it, so the choice can be seen before it is made.
function themePreview(theme) {
  const { colors } = theme;
  const dots = [colors.foreground, colors.red, colors.green, colors.yellow, colors.blue, colors.magenta, colors.cyan]
    .map((color) => `<span class="term-theme__dot" style="background:${escape(color)}"></span>`)
    .join("");
  return `<span class="term-theme__preview" style="background:${escape(colors.background)}" aria-hidden="true">${dots}</span>`;
}

function themeChoice(kind) {
  const chosen = themeFor(kind, chosenTheme(kind));
  return `<div class="term-theme">${themePreview(chosen)}${select(
    `terminal_theme_${kind}`,
    themesOf(kind).map((theme) => [theme.id, theme.name]),
    chosen.id,
  )}</div>`;
}

/// The font's name drawn in itself, beside the choice; "Other installed
/// font" adds a field for the family's name.
function fontChoice() {
  const chosen = chosenMonoFont();
  const custom = customMonoFont();
  const sample = `<span class="font-sample" style="font-family:${escape(monoStack(chosen, custom))}">{ a => 0O1lI }</span>`;
  const field =
    chosen === "custom"
      ? `<input class="pref-text" data-mono-custom value="${escape(custom)}" placeholder="${escape(t("Font name, e.g. Iosevka"))}" spellcheck="false" />`
      : "";
  return `<div class="term-theme">${sample}${field}${select(
    "mono_font",
    MONO_FONTS.map((font) => [font.id, font.id === "system" || font.id === "custom" ? t(font.name) : font.name]),
    chosen,
  )}</div>`;
}

function terminalSection(settings) {
  return groupBox(
    t("Terminal"),
    row(t("Font"), t("Terminals, diffs and code. JetBrains Mono, Fira Code, Cascadia Code and IBM Plex Mono ship with Convoy."), fontChoice()) +
      row(t("Font size"), t("10 to 24 points."), number("font_size", settings.font_size, 10, 24)) +
      row(t("Scrollback"), t("Lines kept per terminal, 1,000 to 50,000."), number("scrollback", settings.scrollback, 1000, 50000, 1000)),
    t("Applies to open terminals immediately. Claude Code draws some colours itself: if its prompt rows look dark in a light terminal, run /theme in Claude Code and pick a light theme."),
  );
}

/// Agents reached through the Agent Client Protocol: the ones Convoy knows,
/// the ones the user added, and a form to add another.
/// A settings row whose title carries the agent's icon.
const agentRow = (icon, title, detail, control) => `
  <div class="pref-row">
    <div class="pref-row__text">
      <div class="pref-row__title acp-row__title">${icon}<span>${escape(title)}</span></div>
      ${detail ? `<div class="pref-row__detail">${escape(detail)}</div>` : ""}
    </div>
    <div class="pref-row__control">${control}</div>
  </div>`;

/// What starts an agent, short: a downloaded program by its name only.
const commandLine = (agent) =>
  agent.binary ? t("Downloaded by Convoy") : [agent.command, ...(agent.args ?? [])].join(" ");

/// How a missing agent gets installed: from the registry, in Convoy, when
/// the registry has a build for this computer; its website otherwise.
function installControl(agent) {
  if (agent.installed) return "";
  const entry = agent.registry ? state.acpRegistry?.find((item) => item.id === agent.registry && item.kind) : null;
  if (entry) {
    return (state.acpInstalling ?? new Set()).has(entry.id)
      ? button({ label: t("Installing…"), disabled: true })
      : button({ label: t("Install"), kind: "primary", data: { "acp-registry-add": entry.id } });
  }
  return agent.installUrl ? button({ label: t("Website…"), kind: "quiet", data: { "acp-install": agent.installUrl } }) : "";
}

function acpSection() {
  const list = state.acpAgents;
  const rows = !list
    ? empty(t("Looking for agents…"))
    : acpAgents()
        .map((agent) => {
          const status = agent.installed ? t("Installed") : t("Not found");
          const controls = [
            agent.installed && agent.loginCommand ? button({ label: t("Sign in…"), data: { "acp-login": agent.key } }) : "",
            installControl(agent),
            agent.builtin
              ? ""
              : button({ icon: "trash", kind: "quiet", data: { "acp-remove": agent.id }, title: t("Remove this agent") }),
          ].join("");
          return agentRow(agentIcon(agent.key, 16), agent.name, `${status} · ${commandLine(agent)}${agent.terminal ? "" : ` · ${t("chat only")}`}`, controls);
        })
        .join("");
  const form = `
    <div class="pref-block pref-stack">
      <div class="pref-row__title">${escape(t("Add an agent"))}</div>
      <div class="pref-inline">
        <input id="acp-name" placeholder="${escape(t("Name, e.g. Kimi"))}" spellcheck="false" />
        <input id="acp-command" class="pref-text--wide" placeholder="${escape(t("Command that speaks ACP, e.g. kimi acp"))}" spellcheck="false" />
      </div>
      <div class="pref-inline">
        <input id="acp-tui" placeholder="${escape(t("Terminal command (optional)"))}" spellcheck="false" />
        <input id="acp-login" placeholder="${escape(t("Sign-in command (optional)"))}" spellcheck="false" />
      </div>
      <textarea id="acp-env" class="pref-area" rows="2" spellcheck="false"
                placeholder="${escape(t("Environment, one NAME=value per line (optional)"))}"></textarea>
      <div class="pref-inline pref-inline--flush">
        ${button({ label: t("Add agent"), action: "acp-add", kind: "primary" })}
        ${button({ label: t("Check again"), action: "acp-refresh", kind: "quiet" })}
      </div>
    </div>`;
  return groupBox(
    t("Other agents (ACP)"),
    rows + form,
    t("Any agent that speaks the Agent Client Protocol runs here as a chat: Antigravity, Gemini CLI, and opencode, which reaches DeepSeek, Kimi, Qwen and others through its own provider setup. Variables are kept in Convoy's settings file."),
    "acp",
  );
}

/// DeepSeek: Claude Code on DeepSeek's Anthropic-compatible API, with only
/// a key to give.
function deepseekSection() {
  const connected = (state.profiles ?? []).find((item) => item.provider === "deepseek");
  const keyInput = `<input id="deepseek-key" type="password" autocomplete="off" spellcheck="false"
                          placeholder="${escape(connected ? t("New API key") : t("API key, from platform.deepseek.com"))}" />`;
  const rows = connected
    ? agentRow(
        agentIcon("deepseek", 16),
        t("Connected"),
        t("New sessions can pick DeepSeek as their agent: Claude Code, running on DeepSeek's models."),
        `${keyInput}
         ${button({ label: t("Replace key"), action: "deepseek-save" })}
         ${button({ label: t("Disconnect"), kind: "quiet", action: "deepseek-remove" })}`,
      )
    : agentRow(agentIcon("deepseek", 16), t("Not connected"), t("Paste a DeepSeek API key to run Claude Code on DeepSeek."), `${keyInput}${button({ label: t("Connect"), kind: "primary", action: "deepseek-save" })}`);
  return groupBox(
    "DeepSeek",
    rows,
    t("Claude Code works as usual on DeepSeek: chat and terminal, tasks, reviews you start and automations. The key is kept in an owner-only file in Convoy's folder."),
  );
}

/// The ACP registry: every agent that can be added in one step, installed
/// for you when it is a download.
function registrySection() {
  const list = state.acpRegistry;
  const busy = state.acpInstalling ?? new Set();
  const rows = !list
    ? empty(t("Loading the agent registry…"))
    : list
        .map((agent) => {
          const label = agent.kind === "binary" ? t("Install") : t("Add");
          const control = busy.has(agent.id)
            ? button({ label: t("Installing…"), disabled: true })
            : !agent.kind
              ? `<span class="pref-row__detail">${escape(t("Not for this computer"))}</span>`
              : agent.added === agent.version
                ? button({ label: t("Added"), kind: "quiet", disabled: true })
                : agent.added
                  ? button({ label: t("Update"), data: { "acp-registry-add": agent.id } })
                  : button({ label, kind: "primary", data: { "acp-registry-add": agent.id } });
          const icon = maskIcon(agent.icon, 16) || agentIcon(`acp:${agent.id}`, 16);
          return agentRow(icon, agent.name, shorten(agent.description || agent.version, 120), control);
        })
        .join("");
  return groupBox(
    t("Agent registry"),
    `<div class="acp-registry">${rows}</div>`,
    t("Agents from the official ACP registry. Add runs them through npx or uvx, fetched on first use; Install downloads the program, checks it against the registry's checksum and keeps it in Convoy's folder."),
  );
}

function agents(settings) {
  return `
    ${groupBox(
      t("Default agent"),
      row(
        t("Agent"),
        t("Preselected for a new session and a new task. Reviews default to the other agent."),
        segmented(
          "default_agent",
          agentOptions({ chosen: settings.default_agent, providers: true }).map(([value, name]) => [value, name, agentIcon(value, 13)]),
          settings.default_agent,
        ),
      ) +
        row(
          t("Show sessions as a chat"),
          t("Adds a Chat view beside the agent's own terminal. Off, Claude Code and Codex always open in the terminal."),
          toggle("chat_view", !!settings.chat_view, t("Show sessions as a chat")),
        ) +
        (settings.chat_view
          ? row(
              t("New sessions open in"),
              t("Chat shows replies, tool calls, file changes and approvals as cards. Terminal runs the agent's own screen. Each session can switch later."),
              segmented(
                "default_view",
                [
                  ["chat", t("Chat")],
                  ["terminal", t("Terminal")],
                ],
                settings.default_view === "chat" ? "chat" : "terminal",
              ),
            )
          : ""),
    )}
    ${deepseekSection()}
    ${acpSection()}
    ${registrySection()}
    ${groupBox(
      t("Permissions"),
      row(t("Claude Code: skip permission prompts (Yolo)"), t("Launches with --dangerously-skip-permissions."), toggle("yolo_claude", settings.yolo_claude, "Claude Yolo")) +
        row(t("Codex: bypass approvals and sandbox (Yolo)"), t("Launches with --dangerously-bypass-approvals-and-sandbox."), toggle("yolo_codex", settings.yolo_codex, "Codex Yolo")) +
        row(
          t("Trust project folders automatically"),
          t("Marks the session folder, new worktrees included, as trusted in Claude's .claude.json and Codex's config.toml before launch, so agents never stop on the trust prompt."),
          toggle("auto_trust", settings.auto_trust !== false, t("Trust folders")),
        ),
      t("Yolo lets agents edit files and run commands without asking. Applies to sessions launched afterwards."),
      "yolo",
    )}
    ${groupBox(
      t("Browser"),
      row(
        t("Let agents use a browser"),
        t("Agents can open pages, click, type and take screenshots in the browser beside a session, where you can watch and take over. Sites you sign in to there are open to every agent."),
        toggle("agent_browser", !!settings.agent_browser, t("Let agents use a browser")),
      ),
      t("Needs Google Chrome and Node.js 22.15 or newer. Applies to sessions launched afterwards. In a terminal it reaches Claude Code, Codex, opencode and Antigravity; other agents have it in a chat."),
    )}
    ${groupBox(
      t("Roles"),
      ROLES.map(
        ([role, name, about]) => `
        <div class="pref-block pref-stack">
          <div class="pref-row__title">${escape(t(name))}</div>
          <div class="pref-row__detail">${escape(t(about))}</div>
          <textarea class="pref-area" data-pref-role="${role}" rows="4" spellcheck="false"
                    placeholder="${escape(settings.role_builtins?.[role] || t("No instructions"))}">${escape(
                      settings.role_instructions?.[role] ?? (role === "review" ? (settings.review_template ?? "") : ""),
                    )}</textarea>
        </div>`,
      ).join(""),
      t("Each role's instructions in every project, unless the project sets its own in Project settings → Roles. Empty uses the built-in text shown."),
    )}
    ${groupBox(
      t("Sessions together"),
      row(
        t("Sessions know about each other"),
        t("Each agent sees its project's other sessions, reads and writes to them, starts helpers, asks for a review, and knows what checks its task next and what the checks found."),
        toggle("connect_sessions", settings.connect_sessions !== false, t("Sessions know about each other")),
      ),
      t("Applies when a session next starts. Messages between agents use your plan like any other turn."),
      "helpers",
    )}
    ${groupBox(
      t("Hibernation"),
      row(
        t("Sleep finished Claude agents after"),
        t("Minutes after it reports a finished turn and sits idle. 0 keeps it running."),
        number("hibernate_minutes", settings.hibernate_minutes, 0, 1440, 5),
      ),
      t("Frees memory; opening a sleeping session resumes the same conversation. Closing a session's tab puts its agent to sleep once it finishes."),
      "sleep",
    )}
    ${groupBox(
      "Claude Code",
      row(
        t("Agent status hooks"),
        t("Shows working, waiting and done in the sidebar and tabs, and powers notifications and hibernation."),
        toggle("status_hooks", settings.status_hooks !== false, t("Status hooks")),
      ),
      t("Hooks are passed per session with --settings, so your global ~/.claude/settings.json is never modified."),
    )}
    ${groupBox(
      "Codex",
      row(t("Status detection"), "", `<span class="pref-muted">${escape(t("Process state only"))}</span>`),
      t("Codex has no hook API, so its sessions show running or stopped only."),
    )}`;
}

/// A number of days set elsewhere is offered too, so it is not lost.
const idleChoices = (chosen) =>
  [...new Set([7, 14, 30, chosen])]
    .filter((days) => days > 0)
    .sort((a, b) => a - b)
    .map((days) => [String(days), plural(days, "day")])
    .concat([["0", t("Never")]]);

function git(settings) {
  return `
    ${groupBox(
      t("New sessions"),
      row(
        t("Run new sessions in a git worktree by default"),
        t("Each new session in a repository gets its own checkout on a new branch."),
        toggle("worktree_by_default", settings.worktree_by_default, t("Worktree by default")),
      ) +
        row(
          t("Branch prefix"),
          t("Prepended to generated branch names, e.g. feature → feature/fix-delivery-status."),
          text("branch_prefix", settings.branch_prefix, "convoy"),
        ),
      t("Worktrees live beside the workspace file, never inside your repository."),
    )}
    ${groupBox(
      t("Branch & changes"),
      row(t("Show branch and changed-file counts"), t("In the session bar, and under projects when rows are not compact."), toggle("git_status", settings.git_status !== false, t("Git status"))) +
        row(t("Refresh every"), t("Seconds; 0 refreshes only when you open a session or ask."), number("git_poll_seconds", settings.git_poll_seconds ?? 10, 0, 600, 5)),
      t("Read with optional locks disabled, so polling never races an agent's own git commands."),
    )}
    ${groupBox(
      t("Worktree setup hooks"),
      area("worktree_setup", settings.worktree_setup, "pnpm install", 3),
      t("Runs once in every new worktree before the agent starts, after you confirm it. A project's own command runs after this one."),
    )}
    ${groupBox(
      t("Worktree shared paths"),
      area("worktree_shared", settings.worktree_shared, t("One path per line, e.g. .env"), 3),
      t("Gitignored paths brought into every new worktree from the primary checkout, one per line. Existing files are never replaced."),
    )}
    ${groupBox(
      t("Worktrees"),
      row(
        t("Location"),
        state.worktrees ?? "",
        button({ label: t("Show"), icon: "folder", action: "reveal-worktrees" }),
      ) +
        row(
          t("Remove unused worktrees after"),
          t("The branch is kept, and resuming the session brings the worktree back."),
          select("worktree_idle_days", idleChoices(settings.worktree_idle_days ?? 14), String(settings.worktree_idle_days ?? 14)),
        ) +
        row(
          t("Free the space now"),
          t("Lists every worktree with its size. You choose which ones go."),
          button({ label: t("Clean up…"), icon: "trash", action: "cleanup-open" }),
        ),
      t("Finished work goes by itself three days after it was last used. Convoy removes only worktrees it created, never your project's folder, and keeps any with uncommitted files."),
    )}`;
}

/// Default and None everywhere; macOS also names its system sounds.
const SOUNDS = () => [
  ["default", t("Default")],
  ["none", t("None")],
  ...(/mac/i.test(navigator.platform)
    ? ["Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink"].map((name) => [name, name])
    : []),
];

function notifications(settings) {
  const off = !settings.notifications;
  const muted = (control) => (off ? control.replace("<button", "<button disabled") : control);
  return groupBox(
    t("Agent notifications"),
    row(t("Enable notifications"), "", toggle("notifications", settings.notifications, t("Enable notifications"))) +
      row(t("When an agent needs input or permission"), "", muted(toggle("notify_waiting", settings.notify_waiting !== false, t("Waiting")))) +
      row(t("When an agent finishes"), "", muted(toggle("notify_done", settings.notify_done !== false, t("Done")))) +
      row(t("Also notify while Convoy is in front"), t("The session you are looking at always stays quiet."), muted(toggle("notify_when_focused", settings.notify_when_focused, t("When focused")))) +
      row(t("Sound"), "", off ? select("notification_sound", SOUNDS(), settings.notification_sound ?? "default").replace("<select", "<select disabled") : select("notification_sound", SOUNDS(), settings.notification_sound ?? "default")),
    t("Your system may ask for permission the first time."),
  );
}

function limits(settings) {
  const reading = state.limits ?? {};
  const summary = (entry) =>
    entry?.windows?.length
      ? entry.windows.map((window) => `${Math.round(window.percent)}%`).join(" · ")
      : entry?.note ?? t("Not read yet");
  return `
    ${groupBox(
      "Claude",
      row(
        t("Claude limits integration"),
        t("Adds a usage status line to new Claude sessions so limits appear in Usage limits."),
        toggle("claude_usage", settings.claude_usage, t("Claude limits integration")),
      ) + row(t("Current"), summary(reading.claude), ""),
      t("Shows after the next response in a Claude session started from Convoy. Needs a recent Claude Code and an eligible subscription."),
    )}
    ${groupBox(
      "Codex",
      row(t("Current"), summary(reading.codex), button({ label: reading.loading ? t("Reading…") : t("Refresh"), action: "limits-refresh", disabled: !!reading.loading })),
      t("Read from your installed Codex login. Convoy never copies account tokens."),
    )}`;
}

const ACCOUNT_AGENTS = AGENTS;

function accounts() {
  const profiles = state.profiles ?? [];
  if (!ACCOUNT_AGENTS.some(([agent]) => agent === state.profileAgent)) state.profileAgent = "claude";
  const using = (agent, id) =>
    activeAccount(agent) === id
      ? `<span class="pref-ok">${icons.check} ${escape(t("Active"))}</span>`
      : button({ label: t("Use"), data: { "use-account": `${agent}:${id}` } });
  const perAgent = ACCOUNT_AGENTS.map(([agent, name]) => {
    // A provider's account (DeepSeek) is set up in Agents, with its key.
    const own = profiles.filter((profile) => profile.agent === agent && !profile.provider);
    const rows =
      row(t("System login"), t("Your normal login in a terminal. Convoy never changes it."), using(agent, "")) +
      own
        .map((profile) =>
          row(
            profile.label,
            profile.sessions ? plural(profile.sessions, "session") : t("Not in use yet"),
            `${using(agent, profile.id)}
             ${button({ label: t("Log in…"), data: { "login-account": profile.id } })}
             ${button({
               icon: "trash",
               kind: "quiet",
               data: { "remove-profile": profile.id },
               disabled: profile.sessions > 0,
               title: profile.sessions ? t("Bound to saved sessions") : t("Remove this account"),
             })}`,
          ),
        )
        .join("");
    return groupBox(
      name,
      rows,
      agent === "claude"
        ? t("Each account is its own CLAUDE_CONFIG_DIR, so sign-ins stay separate. The active one is what new sessions start with; the New Session sheet can pick another.")
        : t("Each account is its own CODEX_HOME. The active one is what new sessions start with."),
    );
  }).join("");
  return `
    ${perAgent}
    ${groupBox(
      t("Add account"),
      `<div class="pref-inline">
         ${segmented(
           "profile_agent",
           ACCOUNT_AGENTS.map(([value, text]) => [value, text, agentIcon(value, 13)]),
           state.profileAgent,
         )}
         <input id="pref-profile-label" placeholder="${escape(t("Label, e.g. work"))}" spellcheck="false" />
         ${button({ label: t("Add & log in"), action: "page-add-profile", kind: "primary" })}
       </div>`,
      t("Adding an account opens its login in a terminal."),
    )}`;
}

function integrations() {
  return `
    <section class="pref-group">
      <h3 class="pref-group__title">${escape(t("Services"))}</h3>
      ${catalog(state.integrations ?? [], (id) => state.projects.find((item) => item.id === id)?.title)}
      <p class="pref-group__footer">${escape(t("Import tasks from a project's Tasks tab; link a project to a workspace in its settings."))}
        ${storageNote()}</p>
    </section>`;
}

function quickCommands() {
  const commands = state.quickCommands ?? [];
  const rows = commands.length
    ? commands
        .map((command) =>
          row(
            command.title,
            `${shorten(command.text, 90)}${command.submit ? ` · ${t("sends Enter")}` : ""}`,
            button({ icon: "trash", kind: "quiet", data: { "remove-command": command.id }, title: t("Remove") }),
          ),
        )
        .join("")
    : empty(t("None yet."));
  return `
    ${groupBox(
      t("Commands"),
      rows,
      t("Saved text you can send into a running agent from the ⚡ menu. Global ones appear in every project."),
    )}
    <div class="pref-actions">${button({ label: t("Add command…"), icon: "plus", action: "manage-commands" })}</div>`;
}

function shortcuts(settings) {
  const fallback = (action) => SHORTCUTS.find(([name]) => name === action)?.[1] ?? "";
  return (
    SHORTCUT_GROUPS.map((group) =>
      groupBox(
        t(group),
        SHORTCUTS.filter(([, , , owner]) => owner === group)
          .map(([action, , what]) => {
            const saved = settings.shortcuts?.[action];
            const custom = saved !== undefined && saved !== fallback(action);
            const shown = saved === "" ? t("None") : label(saved || fallback(action));
            return row(
              t(what),
              "",
              `<button class="button shortcut${state.capturing === action ? " shortcut--listening" : ""}${saved === "" ? " shortcut--unbound" : ""}"
                       data-capture="${action}">
                 ${state.capturing === action ? escape(t("Press a key… (⌫ for none)")) : escape(shown)}
               </button>
               ${custom ? button({ icon: "refresh", kind: "quiet", title: t("Back to the default"), data: { "shortcut-reset": action } }) : ""}`,
            );
          })
          .join(""),
      ),
    ).join("") +
    `<p class="pref-group__footer">${escape(t("Click a shortcut, then press the new keys. Backspace leaves it unbound; Escape cancels. A key already in use is refused and named."))} ${button({ label: t("Restore defaults"), action: "reset-shortcuts", kind: "quiet" })}</p>`
  );
}

const LINK_STATES = {
  off: "Not connected",
  connecting: "Connecting…",
  online: "Online",
  offline: "Offline, trying again",
  signedOut: "Signed out",
};

const dot = (online) => `<span class="relay-dot${online ? " relay-dot--on" : ""}" aria-hidden="true"></span>`;

function remoteAccess() {
  const relay = state.relay;
  const status = relay.status;
  const error = relay.error
    ? `<div class="pref-row"><div class="pref-row__text"><div class="pref-row__detail pref-row__detail--error" role="alert">${escape(relay.error)}</div></div></div>`
    : "";
  if (!status?.configured) {
    const secret = relay.how === "secret";
    return groupBox(
      t("Server"),
      row(t("Server address"), t("Where Convoy Server runs, for example https://convoy.example.com."), `<input id="relay-url" class="pref-text pref-text--wide" type="url" inputmode="url" placeholder="https://" value="${escape(relay.draft?.url ?? "")}" spellcheck="false" />`) +
        row(t("Join with"), "", `<div class="segmented">
          <button data-relay-how="code" aria-pressed="${!secret}">${escape(t("By code"))}</button>
          <button data-relay-how="secret" aria-pressed="${secret}">${escape(t("By secret"))}</button>
        </div>`) +
        row(secret ? t("Server secret") : t("Pairing code"), secret ? t("The secret the server was started with.") : t("Made on a device that is already connected."), `<input id="relay-secret" class="pref-text" type="password" autocomplete="off" spellcheck="false" />`) +
        row(t("This device's name"), "", `<input id="relay-name" class="pref-text" placeholder="${escape(t("This computer"))}" value="${escape(relay.draft?.name ?? "")}" spellcheck="false" />`) +
        row("", "", button({ label: relay.busy ? t("Connecting…") : t("Connect"), action: "relay-connect", kind: "primary", disabled: relay.busy })) +
        error,
      t("Remote access lets a phone, or a window on another computer, work with the agents on this one. It stays between you and your own server."),
    );
  }
  const link = status.state;
  // A server that no longer knows this device lists nothing for it: the
  // status line says what to do.
  const signedOut = link === "signedOut";
  const server = groupBox(
    t("Server"),
    row(status.serverUrl, [t(LINK_STATES[link] ?? link), status.error && t(status.error)].filter(Boolean).join(" · "), `${dot(link === "online")}${button({ label: t("Disconnect"), action: "relay-forget" })}`) +
      row(
        t("Allow control from other devices"),
        t("Your phone and other computers can start, answer and stop agents on this one while Convoy is open."),
        `<button class="switch" data-relay-host="${status.hostEnabled ? "off" : "on"}" aria-pressed="${status.hostEnabled}" aria-label="${escape(t("Allow control from other devices"))}"></button>`,
      ) +
      (signedOut ? "" : error),
  );
  if (signedOut) return server;
  const known = relay.devices;
  const devices = groupBox(
    t("Devices"),
    (known ?? []).length
      ? known
          .map((device) =>
            row(
              device.name + (device.id === status.deviceId ? ` · ${t("this device")}` : ""),
              `${device.kind}${device.online ? ` · ${t("online")}` : ""}`,
              `${dot(device.online)}${device.id === status.deviceId ? "" : button({ label: t("Sign out"), data: { "relay-revoke": device.id } })}`,
            ),
          )
          .join("")
      : empty(known ? t("No devices yet.") : t("Loading…")),
    "",
  ).replace("</section>", `<div class="relay-actions">${button({ label: t("Add a phone"), action: "relay-pair", icon: "plus" })}</div></section>`);
  const others = otherHosts();
  const hosts = others.length
    ? groupBox(
        t("Servers"),
        others
          .map((host) =>
            row(host.name, `${host.kind} · ${host.platform}${host.online ? "" : ` · ${t("offline")}`}`, `${dot(host.online)}${button({ label: t("Open"), data: { "relay-open": host.id }, disabled: !host.online })}`),
          )
          .join(""),
        t("A server opens in its own window and works like this one."),
      )
    : "";
  return server + hosts + devices;
}

const PAGES = {
  "Get started": setup,
  General: general,
  Appearance: (settings) => appearance(settings) + terminalSection(settings),
  Agents: agents,
  Accounts: accounts,
  Worktrees: git,
  Integrations: integrations,
  "Remote access": remoteAccess,
  Skills: skillsSection,
  "Commands & shortcuts": (settings) => quickCommands(settings) + shortcuts(settings),
  "Usage & limits": (settings) => limits(settings) + pricesSection(settings),
};

export function settingsPage() {
  const sections = visibleSections();
  const current = PAGES[settingsSectionOf(state.settingsSection)] ? settingsSectionOf(state.settingsSection) : "General";
  const version = state.version ? `Convoy ${escape(state.version)}` : "Convoy";
  return `
    <div class="prefs">
      <aside class="prefs__nav">
        <button class="prefs__back" data-action="close-settings">${icons.back} ${escape(t("Back to app"))}</button>
        <div class="sidebar__search prefs__search">
          ${icons.search}
          <input id="settings-search" type="search" placeholder="${escape(t("Search settings"))}"
                 value="${escape(state.settingsQuery)}" spellcheck="false" />
        </div>
        <nav class="prefs__list" data-scroll="settings-nav">
          ${
            sections.length
              ? sections
                  .map(
                    ([name, icon]) => `
            <button class="prefs__item" data-settings-section="${escape(name)}"
                    aria-current="${name === current}">
              ${icons[icon] ?? ""}<span>${escape(t(name))}</span>
            </button>`,
                  )
                  .join("")
              : `<div class="sidebar__none">${escape(t("No matching settings"))}</div>`
          }
        </nav>
        <div class="prefs__foot" title="${escape(state.storage)}">${version}<br />${escape(shorten(state.storage, 34))}</div>
      </aside>
      <div class="prefs__page" data-scroll="settings">
        <div class="prefs__content">
          <h1 class="prefs__title">${escape(t(current))}</h1>
          ${PAGES[current](state.settings)}
        </div>
      </div>
    </div>`;
}
