# Convoy

The Convoy client: one design and one codebase across macOS, Windows and Linux.

## Why this and not the GTK client

The design is a web design: segmented controls, a single violet accent, thin
borders, cards with soft shadows. GTK and libadwaita have their own visual
language and fight attempts to leave it, and even a won fight only reaches
"nearly". More to the point, GTK cannot cover Windows, and neither can VTE —
the terminal widget the GTK client was built around.

What made the swap cheap is the rule the GTK client was built under:
`convoy-core` has no toolkit dependency. It moves here **unchanged**, with all
its tests and every behavioural invariant. Only the front end is new.

| | Kept | Replaced |
|---|---|---|
| Rules, storage, Git, providers, queue | `convoy-core`, 7,981 lines with tests | — |
| Window, dialogs, terminal widget | — | `convoy-gtk`, 7,891 lines |

## What it does

Everything the app does. Projects and discovery, sessions with resume and
recovery, models and accounts; reviews and feedback to the builder; Git
worktrees with shared files and a setup command; Files & Changes with four
views, side-by-side diffs, staging, hunk discard, commits, branches, remotes
and pull requests; specifications with approval and export; tasks as a list and
as a board, with a queue and publish modes; transcript import; usage limits;
the agent monitor, hibernation, keep-awake, notifications, the activity log and
a command palette.

The rules behind all of it are `convoy-core`, shared with the GTK client and
byte-compatible with what the earlier Electron and SwiftUI builds wrote.

## The terminal

`convoy-pty` is its own package and knows nothing about windows, workspaces or
tasks: it runs an agent in a pty, says what comes out, and says how it ended.
That is the same rule `convoy-core` was written under, one level down, and it
pays the same way — a test binary that links the web view cannot be loaded on
Windows at all, so ConPTY could not otherwise be tested where it runs.

`portable-pty` gives a real pty on Unix and ConPTY on Windows, and xterm.js
draws it — the same pairing VS Code uses. Output is pushed to the web view as events:
an agent emits thousands of lines a second and a poll would either lag or spin.

The exit rules run in the thread that reaps the child, not in the web view. A
clean exit hands the task to review — never to done, which stays a decision
somebody makes — and a failure or a stop pauses the queue. None of that should
depend on a window being able to answer.

The open question is still **input latency on Linux**, where the web view is
WebKitGTK rather than the Chromium-based WebView2 or WKWebView the other two
platforms get. Nobody has sat and typed at a running agent for long enough to
say.

## Windows

The same binary, built on `windows-2022` in CI: formatting, lints, the terminal
tests through ConPTY, the shared core's own tests, and an NSIS installer as an
artifact. Four things differ underneath, and each has a reason to exist rather
than a `cfg!` for its own sake:

- The agent is found by walking `PATH` for `claude.exe`, then for the standard
  npm package to run under `node` — the resolution the Electron build used,
  with a test asserting the argv is byte-identical.
- There are no process groups, so stopping walks the tree with `taskkill /T`
  and then `/T /F`, which keeps the two stages of a stop rather than making
  both of them fatal.
- Keeping the machine awake owns a thread of its own, because the request
  belongs to the thread that made it and a command runs on a pooled one.
- Every child process is spawned with `CREATE_NO_WINDOW`. Convoy has no console
  of its own, and there are a great many git calls.

## What it costs

Release build, one window, three session tabs, no agent running, measured with
`scripts/memory.sh`.

| | GTK client | This |
|---|---|---|
| Processes | 1 | 3 |
| RSS | 167 MB | 417 MB |
| Unique (PSS) | 65 MB | 137 MB |
| Artifact | 3.6 MB binary | 8.9 MB binary |

**A browser engine is not free.** This costs roughly twice the GTK client in
resident memory, and that is the price of the design, stated plainly. It stays
modest because the web view is the system's rather than a bundled copy of
Chromium.

Two caveats on the numbers. Both figures come from the same Xvfb setup, where
there is no GPU and both fall back to software rendering. And on Windows and macOS the web view is WebView2 and WKWebView,
which are not WebKitGTK — these numbers describe Linux only.

## Tasks and Linear/Jira/Peshbar import

The Tasks tab lists a project's tasks and imports them from Linear, Jira or Peshbar
(**Linear & Jira…** in the tab or in Settings). Linear connects with a personal
API key; Jira with an email and API token (Cloud), a personal access token
(Data Center) or a username and password (Server basic auth). Either can use
the agent's own MCP server instead, in which case Convoy stores nothing and the
task brief tells the agent to fetch the issue with its MCP tools.

Choose one agent and model for the whole import or override them per issue,
then queue the tasks or run them at once. The same key from two different
sites is two issues; the same issue is never imported twice into a project.
Jira queries with symbolic operators (`project=PAY`) are sent as JQL; tick
**JQL** to send anything else verbatim.

Peshbar (the Peshbar Management task tracker) connects with a personal token
from its profile page (**API and MCP tokens**), against
`https://management-api.peshbar.com` unless another API URL is set. Search
takes text or a task key such as `MOB-42`; an empty search lists your own
open tasks. A Peshbar token connection also gives every Claude and Codex
session Convoy starts the Peshbar MCP server as `peshbar`, so the agent can read the
task, comment and move it between statuses. Claude gets an owner-only
`--mcp-config` file, and Codex gets `-c mcp_servers.peshbar.*` with the token in
`CONVOY_PESHBAR_TOKEN`. The token is never put on the command line
(`convoy-core::provider::mcp`).

Requests, parsing and import rules live in `convoy-core::integrations`.
Connections are saved in `integrations.json` beside `workspace.json`, created
owner-only (0600) — plain text, not an OS keychain.

## Sessions together

Every session Convoy starts knows the others of its project and its own place
in the work, unless Settings → Agents → *Sessions know about each other* is
off. There is nothing to choose per session (`convoy-core::peers`).

- **What it is told**: a short paragraph in its instructions, written afresh at
  each start — its part (builder, reviewer, QA…), its task, which steps check
  it next, and how the ones already done went.
- **Tools**: Convoy mounts itself as the `convoy` MCP server
  (`convoy --session-mcp`) in Claude Code, Codex and ACP chats: `where_am_i`,
  `list_sessions`, `read_session`, `message_session`, `request_review`,
  `start_helper`, `wait_for_helpers`, `create_task`. The server speaks for one
  session, with a secret made at each launch; it reaches that session's project
  only.
- **Artifacts from a chat**: Claude Code offers its artifact tools in a terminal
  only, never in the headless mode a chat runs in. `start_helper` with
  `terminal` starts a Claude helper in its own terminal, followed through its
  status hooks, and a Claude chat is told to publish through one. It needs a
  claude.ai login. A helper that asks for a permission is reported as
  `waiting`.
- **In a terminal** an ACP agent is given servers only where Convoy knows how
  (`acp_agents::hand_over`). opencode takes them in `OPENCODE_CONFIG_CONTENT`, run
  with `--standalone` because its shared background server would not see that,
  and is told its place by the `convoy` server. Antigravity takes them, and a
  rule with its place, as a plugin in a folder of Convoy's added with
  `--add-dir`. Any other ACP agent has all of this in chat only.
- **Messages** say which session sent them, and that an agent is speaking. A
  running agent gets one at once, but never while it waits for you, nor over a
  line you have half typed: a terminal gets Enter only once it has shown the
  text. A closed session gets it when it is next opened, or is opened for it
  when the sender asks. A session sends at most 12 in ten minutes.
- **Reviewers, QA and planners** read and write messages but start nothing.
  Helpers are one level deep, 4 at a time.
- A **supervisor**, chosen in the New session sheet, also follows every other
  project, runs queues and marks tasks done.

## The browser

The window icon in a session's bar opens a browser beside it. It is a Chrome (or
Chromium, or Edge) that runs without a window of its own, with its own profile
(`browser` in the data folder): `src/browser.js` draws the frames it sends over
its DevTools socket and passes the mouse and keyboard back. All sessions share
it, and it ends with Convoy. A tab can move to a window of its own
(`browser.html`, the same panel with one page) and comes back when that closes.

The camera puts a screenshot into the message being written to the session's
agent. The pointer picks an element, or an area by dragging, to comment on: the
comment goes there with the element's selector and a picture of the place. The
menu has the whole page as a picture, the console's errors, page sizes, colours
and zoom. Nothing is sent until you send the message.

The agents' tools are `chrome-devtools-mcp`, at a pinned version, with fixes put
in as Node loads it (`convoy-core/src/browser/server-fixes.mjs`): editing keys on
macOS, failed navigation reported as failed, a page's text kept inside its
quotes, geolocation, a size for one tab, downloads. `test/browser-agent.mjs`
checks them against a real Chrome; run it before raising the version.

A QA session is not asked about the browser on sites of this computer
(`localhost`, `*.localhost`, `*.test`). For any other site its agent calls
`allow_site`, which is asked about, once a site.

Settings → Agents → Browser lets the agents drive the same pages. Every session
launched afterwards gets an MCP server, `convoy-browser`: this binary run as
`--browser <profile> <session>`, which starts a pinned `chrome-devtools-mcp` through `npx`
(`convoy-core::browser`). An ACP agent gets it in chat, and opencode and
Antigravity in a terminal too (see Sessions together).

While an agent works in it, your clicks and typing are off, until a minute after
its last call or the end of its turn. "Stop" over the page gives you control and stops every
agent until you give it back. An agent decides the same with the tool
`browser_control`: it hands the browser over for a sign-in or a CAPTCHA, takes
it back, or lets you both in. It cannot take back what you took yourself
(`convoy-core::browser::control`).

While that Chrome runs, any program of yours can drive it through its local
port, so keep important accounts out of it. Chrome says it is headless, and a
site may refuse to sign you in for that. File pickers do not work in the panel
yet. Downloads go to your Downloads folder.

## Remote access

Settings → Remote access joins the app to a Convoy Remote server
(`docs/remote.md`) with a pairing code or the server's secret.

- **As a host**, the app answers the commands other devices send it — a phone,
  or a window on another computer — by running them through the handler its own
  window uses, so every command the window has is available without being
  written twice (`src-tauri/src/remote.rs`). What acts on the host's own
  machine is refused: quitting, updating, the clipboard, keep-awake, opening a
  file manager or a browser, the macOS import, and every `remote_*` command
  except `remote_agent_states` (a device must not reconfigure the host through
  it). `issue_open` and `task_pr_open` return the link instead, and the window
  that asked opens it where the person is.
  `attachment_save` keeps a file a message names: one a phone attaches, or a
  picture dropped on a new terminal session (`attachments/new/`). It
  is written to `attachments/<session>/` in Convoy's data folder (10 MB at
  most, never over another file), and the message names its path.
- **As a client**, "Open" on a server (or the palette's *Open server…*) opens a
  window with `?remote=<host>`. `src/transport.js` sends its `invoke` and
  `listen` to that host; the window runs none of the drivers (monitor,
  pipeline, task import, keep-awake), which are the host's own window's.
  The task queue is the host window's state, so such a window starts and
  stops it there (`remote_queue_start`, `remote_queue_stop`) and shows it from
  `queue:changed`.
- **Headless**: `convoy --headless` (or `CONVOY_HEADLESS=1`) is a host of kind
  `server`: no update check, no question on closing. With `CONVOY_REMOTE_URL`
  (`http://relay:8787`) it joins and hosts from its first start, using one of:
  `CONVOY_REMOTE_CODE` (a one-time pairing code from the relay's
  `convoy-server pair-code --host --plain`, so a used one left in the environment is
  harmless; the way to join from a container), `CONVOY_REMOTE_TOKEN` (a device
  token; beats a saved one), or `CONVOY_REMOTE_SECRET` (the relay's own secret,
  to get a token; the relay takes it only from its own machine, so this is for
  a host that runs beside the relay and outside a container). A host of kind
  `server` only hosts: the relay lets it call no other host. `CONVOY_REMOTE_NAME` names it. A server that is not up yet is asked
  again with a growing pause (a timeout or too many requests too); a refused
  code is logged and not retried. A host the server signed out joins afresh with
  the secret, or with a code it has not used yet.
  All `CONVOY_REMOTE_*` are removed from the process's environment at start,
  so agents and the commands they run never inherit them.
  it. It still opens a window, on a virtual display (Xvfb): the drivers are
  that window's timers.

The link is kept in `remote.json` in the app's config folder, readable by its
owner only.

## Run it

```sh
npm install
npm run tauri dev
```

Needs `webkit2gtk-4.1`, `libsoup-3.0` and a Rust toolchain. It reads the real
`${XDG_CONFIG_HOME:-~/.config}/Convoy Desktop Preview/workspace.json`, the same
schema-3 file the GTK build uses. **Do not run both against it at once** — each writes the whole document.

## Design system

The tokens, components and rules the interface is built from are in
[DESIGN.md](DESIGN.md). `npm run test:unit` fails when a stylesheet types a
size, space, corner, colour or timing by hand.

## Look at it without a display

```sh
./scripts/shot.sh /tmp/convoy.png
```

Starts Xvfb, seeds a throwaway workspace, runs the app and photographs it.
