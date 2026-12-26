// A window with one page of the browser in it (browser.html), opened from the
// panel. Closing it puts the page back among the panel's tabs.

import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { installBrowser } from "./browser.js";
import { loadSettings } from "./state.js";

/// Convoy's own window has the session, so it takes what is shared.
const asked = new Map();
let shares = 0;
// Only what is sent to this window: every one counts its own.
await getCurrentWindow().listen("browser:shared", ({ payload }) => asked.get(payload.id)?.(payload.refused));
async function share(what) {
  const id = ++shares;
  const answer = new Promise((resolve) => asked.set(id, resolve));
  await emitTo("main", "browser:share", { id, what, from: getCurrentWindow().label });
  answer.then(() => asked.delete(id));
  return answer;
}

await loadSettings();
installBrowser({ only: new URLSearchParams(location.search).get("page"), share }).mount();
