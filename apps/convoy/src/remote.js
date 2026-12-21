// Convoy Remote in the window: the app's link to the relay, and the windows
// opened on other hosts (docs/remote.md). The link itself lives in the backend;
// this keeps what the views show and what the settings page does.

import { attempt, call, done, setAgentState, state, toast } from "./state.js";
import { isRemote, listen, listenLocal, remoteHost } from "./transport.js";
import { t } from "./i18n.js";
import * as terminal from "./terminal.js";

/// Whether this app lets other devices drive it. The cheap check before
/// telling the backend about a notification.
export const hosting = () => !isRemote && !!state.relay.status?.hostEnabled;

/// Another host the app could open, from the relay's list.
export const otherHosts = () => state.relay.hosts.filter((host) => host.id !== state.relay.status?.deviceId);

/// In a window on another host: whether that host answers now.
export const hostOnline = () =>
  state.relay.status?.state === "online" && !!state.relay.hosts.find((host) => host.id === remoteHost)?.online;

/// What a person should look at is told to the devices, whatever the window's
/// own notification settings say: a phone decides for itself.
export function tellDevices(kind, { sessionId = null, projectId = null, title, body }) {
  if (!hosting()) return;
  call("remote_notify", { kind, sessionId, projectId, title, body });
}

export function installRemote({ render, openModal, notifyHere, startQueue, stopQueue, reread }) {
  const relay = state.relay;
  Object.assign(relay, { devices: null, pair: null, busy: false, how: "code", error: "" });

  const refreshStatus = async () => {
    const status = await attempt("remote_status");
    if (status.ok) relay.status = status.value;
    const hosts = await attempt("remote_hosts");
    if (hosts.ok) relay.hosts = hosts.value ?? [];
  };

  /// Starts listening; in a window on another host, also takes in that host's
  /// agent states, which its own window reports.
  async function start() {
    await refreshStatus();
    // A host that comes back has lost nothing, but this window may have missed
    // what changed meanwhile.
    let wasOnline = false;
    const settle = () => {
      const online = hostOnline();
      if (isRemote && online && !wasOnline) resync().then(render);
      wasOnline = online;
    };
    await listenLocal("remote:status", ({ payload }) => {
      relay.status = payload;
      settle();
      render();
    });
    await listenLocal("remote:hosts", ({ payload }) => {
      relay.hosts = payload ?? [];
      settle();
      render();
    });
    if (isRemote) {
      wasOnline = hostOnline();
      await syncHost();
      await listen("agent:state", ({ payload }) => {
        setAgentState(payload.id, payload.state === "idle" ? null : payload.state);
        render();
      });
      await listen("queue:changed", ({ payload }) => {
        state.queues.mirror(payload.projects);
        render();
      });
    } else {
      // A device starts or stops a queue: the window does what its own button does.
      await listenLocal("remote:queue", ({ payload }) => (payload.start ? startQueue(payload.projectId) : stopQueue(payload.projectId)));
      // Another host's agent waits or finishes: a desktop notification, as the
      // notification settings allow.
      await listenLocal("remote:notify", ({ payload }) => notifyHere(payload));
    }
  }

  /// What the host's window knows and a window opened later has not heard: the
  /// agents' states and the running queues.
  async function syncHost() {
    const known = await attempt("remote_agent_states");
    if (known.ok) {
      state.agentState.clear();
      for (const [id, next] of Object.entries(known.value ?? {})) state.agentState.set(id, next);
    }
    const queues = await attempt("remote_queues");
    if (queues.ok) state.queues.mirror(queues.value ?? []);
  }

  /// The host is back after a break: this window missed events meanwhile, so
  /// it reads everything again, and tells the host which terminals to send.
  async function resync() {
    await syncHost();
    await reread();
    watching = "";
    watch();
  }

  /// A window on another host sends the terminals it shows to that host, so
  /// only their output crosses the network.
  let watching = "";
  function watch() {
    if (!isRemote) return;
    const shown = terminal.shownIds();
    const key = shown.join(",");
    if (key === watching) return;
    watching = key;
    call("remote_watch", { host: remoteHost, terminals: shown });
    // What the host has kept of a running terminal, until its own output arrives.
    for (const id of shown) {
      if (terminal.hasOutput(id) || !state.running.includes(id)) continue;
      call("session_output", { id }).then((text) => text && terminal.restore(id, text));
    }
  }

  // ---------------------------------------------------------- settings --

  const field = (id) => document.querySelector(`#${id}`)?.value.trim() ?? "";
  /// What was typed in the form survives its redraws, such as switching how to join.
  const keepDraft = () => {
    relay.draft = { url: field("relay-url"), name: field("relay-name") };
  };
  const failed = (error) => {
    relay.error = String(error);
    render();
  };

  function joinHow(how) {
    keepDraft();
    relay.how = how;
    render();
  }

  async function connect() {
    keepDraft();
    const serverUrl = field("relay-url");
    const secret = field("relay-secret");
    if (!serverUrl) return failed(t("Enter the server address."));
    if (!secret) return failed(relay.how === "code" ? t("Enter the pairing code.") : t("Enter the server's secret."));
    relay.busy = true;
    relay.error = "";
    render();
    const joined = await attempt("remote_connect", {
      serverUrl,
      name: field("relay-name"),
      code: relay.how === "code" ? secret : null,
      secret: relay.how === "secret" ? secret : null,
    });
    relay.busy = false;
    if (!joined.ok) return failed(joined.error);
    // The link comes up on its own and says so with remote:status.
    await refreshStatus();
    relay.devices = null;
    render();
    devices();
  }

  function forget() {
    openModal({
      kind: "confirm",
      title: t("Disconnect from the server?"),
      body: t("To connect again you will need a pairing code or the server secret."),
      confirmLabel: t("Disconnect"),
      danger: true,
      run: async () => {
        if (!(await done("remote_forget"))) return;
        Object.assign(relay, { devices: null, pair: null, hosts: [], error: "" });
        await refreshStatus();
      },
    });
  }

  async function setHost(enabled) {
    if (await done("remote_set_host", { enabled })) await refreshStatus();
    render();
  }

  async function devices() {
    if (!relay.status?.configured || relay.status.state === "signedOut") return;
    const listed = await attempt("remote_devices");
    relay.devices = listed.ok ? listed.value : null;
    relay.error = listed.ok ? "" : listed.error;
    render();
  }

  async function pair() {
    const made = await attempt("remote_pair_code");
    if (!made.ok) return failed(made.error);
    openModal({ kind: "remote-pair", ...made.value });
  }

  function revoke(id) {
    const device = relay.devices?.find((entry) => entry.id === id);
    openModal({
      kind: "confirm",
      title: t("Sign out {name}?", { name: device?.name ?? "" }),
      body: t("It will have to be paired again to connect."),
      confirmLabel: t("Sign out"),
      danger: true,
      run: async () => {
        if (await done("remote_device_revoke", { id })) await devices();
      },
    });
  }

  async function openHost(id) {
    await done("remote_open_host", { host: id });
  }

  /// A folder on the host, typed: the window has no picker for another machine's disk.
  function askPath(title, run) {
    openModal({ kind: "host-path", title, path: "", run });
    document.querySelector("#host-path")?.focus();
  }

  return { start, watch, joinHow, connect, forget, setHost, devices, pair, revoke, openHost, askPath, refreshStatus };
}
