// The window's only way to the backend. In the app's own window it is Tauri's
// `invoke` and `listen`. In a window opened on another host (`?remote=<id>`)
// the same calls go to that host through the relay, so every view works
// unchanged on a server.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { emit as tauriEmit, emitTo, listen as tauriListen } from "@tauri-apps/api/event";
import { makeTransport } from "./transport-core.js";

const query = new URLSearchParams(globalThis.location?.search ?? "");
const transport = makeTransport({ host: query.get("remote"), tauriInvoke, tauriListen });

export const { isRemote, remoteHost, invoke, listen } = transport;
/// The host's name, as the window that opened this one knew it.
export const remoteName = query.get("name") ?? "";
/// This app's own events and commands, in either kind of window.
export { emitTo, tauriEmit as emitLocal, tauriInvoke as invokeLocal, tauriListen as listenLocal };
