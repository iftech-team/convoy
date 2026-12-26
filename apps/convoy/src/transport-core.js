// How the window reaches its backend: its own, or another host's through the
// relay (docs/remote.md). Kept free of the Tauri imports so the routing can be
// tested without a window.

/// Commands that stay on this machine even in a window opened on another host:
/// what the app does on its own (`remote_*`, the plugins), and the clipboard and
/// a dropped image, which are those of whoever is looking at this window.
export const LOCAL_COMMANDS = new Set(["clipboard_write", "image_read"]);

/// The host's own browser is no use to a person at another machine: these ask
/// the host for the link and open it here.
const OPENS_LINK = new Set(["issue_open", "task_pr_open"]);

/// The `remote_*` commands that are the host's: its agents' states and its queue.
const ON_HOST = new Set(["remote_agent_states", "remote_queues", "remote_queue_start", "remote_queue_stop"]);

export const staysLocal = (command) =>
  command.startsWith("plugin:") || LOCAL_COMMANDS.has(command) || (command.startsWith("remote_") && !ON_HOST.has(command));

/// `host` is the id of the host this window is for, or empty for the app's own.
export function makeTransport({ host, tauriInvoke, tauriListen }) {
  if (!host) return { isRemote: false, remoteHost: null, invoke: tauriInvoke, listen: tauriListen };

  const invoke = async (command, args) => {
    if (staysLocal(command)) return tauriInvoke(command, args);
    const value = await tauriInvoke("remote_invoke", { host, cmd: command, args: args ?? {} });
    if (OPENS_LINK.has(command) && typeof value === "string") {
      await tauriInvoke("plugin:opener|open_url", { url: value });
      return null;
    }
    return value;
  };

  // The host's events arrive wrapped, as `remote:event`; the app's own events
  // (a window closing, an update) are not this host's and never reach a handler.
  const listen = (name, handler) =>
    tauriListen("remote:event", ({ payload }) => {
      if (payload?.name === name) handler({ payload: payload.payload });
    });

  return { isRemote: true, remoteHost: host, invoke, listen };
}
