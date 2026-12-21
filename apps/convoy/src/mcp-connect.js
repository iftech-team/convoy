// Convoy as an MCP server (convoy-core mcp): the sheet that tells another
// agent how to connect, the clients the person allowed, and the question
// asked when a new one calls.

import { attempt, call, state, toast } from "./state.js";
import { button, escape, modal } from "./ui.js";
import { t } from "./i18n.js";

/// Quoted for a POSIX shell.
const quote = (text) => (/^[\w./:-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

export function connectSnippets(program) {
  const json = JSON.stringify({ mcpServers: { convoy: { command: program, args: ["--mcp"] } } }, null, 2);
  return [
    ["Claude Code", `claude mcp add --scope user convoy -- ${quote(program)} --mcp`],
    ["Codex (~/.codex/config.toml)", `[mcp_servers.convoy]\ncommand = ${JSON.stringify(program)}\nargs = ["--mcp"]`],
    ["Any MCP client", json],
  ];
}

export function mcpDialog(dialog) {
  const view = dialog.view;
  const snippets = view
    ? connectSnippets(view.program)
        .map(
          ([name, text], index) => `
        <div class="mcp-snippet">
          <div class="mcp-snippet__head"><strong>${escape(t(name))}</strong>
            ${button({ label: t("Copy"), icon: "copy", kind: "quiet", action: "mcp-copy", data: { index } })}</div>
          <pre class="mcp-snippet__text">${escape(text)}</pre>
        </div>`,
        )
        .join("")
    : `<p class="modal__hint">${escape(t("Reading…"))}</p>`;
  const clients = view?.clients ?? { allowed: [], refused: [], waiting: [] };
  const rows = [
    ...clients.waiting.map((name) => [name, "waiting"]),
    ...clients.allowed.map((name) => [name, "allowed"]),
    ...clients.refused.map((name) => [name, "refused"]),
  ];
  const WORDS = { waiting: "Waiting for you", allowed: "Allowed", refused: "Refused" };
  const list = rows.length
    ? `<ul class="mcp-clients">${rows
        .map(
          ([name, kind]) => `<li class="mcp-clients__row">
            <span>${escape(name)}</span><span class="setting__hint">${escape(t(WORDS[kind]))}</span>
            <span class="section__spacer"></span>
            ${kind !== "allowed" ? button({ label: t("Allow"), kind: "quiet", action: "mcp-decide", data: { client: name, allow: "1" } }) : ""}
            ${kind !== "refused" ? button({ label: t("Refuse"), kind: "quiet", action: "mcp-decide", data: { client: name, allow: "" } }) : ""}
            ${button({ icon: "trash", kind: "quiet", title: t("Forget"), action: "mcp-forget", data: { client: name } })}
          </li>`,
        )
        .join("")}</ul>`
    : `<p class="modal__hint">${escape(t("No agent has connected yet."))}</p>`;
  return modal({
    title: t("Connect Convoy to another agent"),
    hint: t("Convoy becomes an MCP server: an agent outside it can list projects and sessions, start a session, write to one, add tasks and run the queue."),
    wide: true,
    body: `${snippets}
      <h4 class="pr-section">${escape(t("Agents"))}</h4>
      ${list}
      <p class="modal__hint">${escape(t("An agent's first call waits until you allow it here. Convoy must be running."))}</p>`,
    foot: button({ label: t("Close"), data: { dismiss: "1" } }),
  });
}

export function installMcp({ render, openModal }) {
  async function load(dialog) {
    const result = await attempt("mcp_status");
    if (state.dialog !== dialog) return;
    if (result.ok) dialog.view = result.value;
    else toast(result.error, "error");
    render();
  }

  function open() {
    const dialog = { kind: "mcp", view: null };
    openModal(dialog);
    load(dialog);
  }

  /// A client called for the first time: the person answers here.
  function ask(client) {
    if (state.dialog?.kind === "mcp") return load(state.dialog);
    if (state.dialog) {
      toast(t("{client} asks to use Convoy. Open “Connect Convoy to another agent” to allow it.", { client }));
      return;
    }
    openModal({ kind: "mcp-ask", client });
  }

  async function onClick(target) {
    const data = target.dataset ?? {};
    const dialog = state.dialog;
    if (data.action === "mcp-answer" && dialog?.kind === "mcp-ask") {
      await call("mcp_decide", { client: dialog.client, allow: data.allow === "1" });
      state.dialog = null;
      toast(data.allow === "1" ? t("{client} can use Convoy now.", { client: dialog.client }) : t("{client} was refused.", { client: dialog.client }));
      render();
      return true;
    }
    if (dialog?.kind !== "mcp" || !data.action?.startsWith("mcp-")) return false;
    if (data.action === "mcp-copy") {
      const [, text] = connectSnippets(dialog.view.program)[Number(data.index)];
      await navigator.clipboard.writeText(text).catch(() => {});
      toast(t("Copied"));
    } else if (data.action === "mcp-decide") {
      await call("mcp_decide", { client: data.client, allow: data.allow === "1" });
      await load(dialog);
    } else if (data.action === "mcp-forget") {
      await call("mcp_forget", { client: data.client });
      await load(dialog);
    }
    return true;
  }

  return { open, ask, onClick };
}

export function mcpAskDialog(dialog) {
  return modal({
    title: t("Allow {client} to use Convoy?", { client: dialog.client }),
    hint: t("An agent outside Convoy connected as an MCP client. Allowed, it can see your projects, sessions and tasks, start sessions, send them messages and run the queue."),
    body: "",
    foot: `${button({ label: t("Refuse"), action: "mcp-answer", data: { allow: "" } })}
      ${button({ label: t("Allow"), kind: "primary", action: "mcp-answer", data: { allow: "1" } })}`,
  });
}
