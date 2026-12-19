# Convoy Remote

Convoy Remote lets you drive Convoy from your phone, and run agents on a server
that keeps working when every client is closed. It is self-hosted: one server,
one owner.

```
 Hosts: where agents run             Server (relay)          Clients
 • Convoy desktop, remote access on  ⇄  convoy-server  ⇄     • Convoy for Android
 • Convoy on a server (headless)        WebSocket + HTTP      • Convoy desktop (server window)
```

- **A host** is a running Convoy app. Its agents, workspace and queue are the
  ones it already has; remote access adds nothing to them. A desktop turns it on
  under Settings → Remote access. On a server, the same app runs headless in a
  container (`apps/convoy/docker`) and is a host from the start.
- **A client** calls a host's commands and receives its events. The command set
  is the app's own: the same `invoke` names and arguments its window uses, and
  the same event names and payloads. A desktop window opened on a server host is
  therefore the whole app, not a reduced copy, and the phone speaks the same
  language.
- **The server** knows devices and routes messages. It keeps no sessions, no
  workspace and no output: a client that reconnects asks the host again
  (`session_snapshot`, `chat_history`).

Both modes are the same picture. Mode 1 (agents on the laptop) is a desktop
host plus the phone. Mode 2 (agents on the server) is a server host plus the
phone and any desktop.

## Devices and pairing

The server is configured with one secret, `CONVOY_SERVER_SECRET`. Every other
credential is a device token, issued once and stored hashed.

- `POST /api/bootstrap` `{secret, name, kind}` → `{device_id, token}`. Only on
  the server's own machine, see below.
- `POST /api/pair-codes` (Bearer token or secret), optionally `{host_only}` →
  `{code, expires_at, link, host_only}`. A one-time code, valid ten minutes. `link` is
  `convoy://pair?server=<url-encoded base URL>&code=<code>`, shown as a QR code.
- `POST /api/pair` `{code, name, kind}` → `{device_id, token}`.
- `GET /api/devices` (Bearer) →
  `[{id, name, kind, host_only, created_at, last_seen, online}]`.
- `DELETE /api/devices/{id}` (Bearer) → revokes the token and closes its socket.
- `GET /api/health` → `{ok: true, version}`.

`kind` is `desktop`, `server` or `phone`. Errors are `{error: "<message>"}` with
a 4xx/5xx status.

Where the text above says Bearer, the secret works too, so the owner can manage
devices without one (`convoy-server pair-code` does). The secret is taken only
on the server's own machine: from loopback, in a request no proxy handed on
(none of `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
`X-Real-IP`, `Forwarded`, `Via`). Anywhere else it is a wrong token.

A device either acts for the owner or only hosts. One that only hosts is a
device of kind `server`, or one paired with a `host_only` code whatever kind it
gave. Its token lies beside the agents it runs, so it is good for hosting
alone: `pair-codes` and `devices` answer it 403, and on the socket it is not a
client even if its `hello` says so: it calls no host and is sent no host's
events. `DELETE` answers
`{ok: true}`. A code is typed by hand, so it is matched case-insensitively. The
`link` base is `CONVOY_SERVER_PUBLIC_URL`, else the address the request came in
on (`X-Forwarded-Proto` and `X-Forwarded-Host` from a proxy, else `Host`).

## The socket

`GET /ws` with `Authorization: Bearer <token>` upgrades to a WebSocket of JSON
text frames. Each frame is one object with a `t` field. The server pings every
20 s; a peer silent for 60 s is dropped. One device holds one socket; a second
one replaces the first.

### Device → server

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `host?: {name, kind, version, platform}`, `client: bool`, `events?: "all" \| "notify"` | First frame. `host` makes this device a host; `client` lets it call hosts. |
| `subscribe` | `events: "all" \| "notify"` | A client in the background takes only `notify`. |
| `watch` | `host, terminals: [session id]` | Replaces the set of terminals whose `terminal:data` this client receives. Everything else is sent without asking. |
| `invoke` | `id: u64, host, cmd, args` | Calls `cmd` on `host`. Answered by `result` with the same `id`. |
| `result` | `id: string, ok, value?, error?` | A host's answer to an `invoke` it was given. |
| `event` | `name, payload` | A host's app event, as its own window gets it. |
| `notify` | `kind, session_id?, project_id?, title, body` | A host says a person should look: `waiting`, `done`, `automation`, `failed`. |

### Server → device

| `t` | Fields | Meaning |
|---|---|---|
| `welcome` | `device_id, server_version` | Answer to `hello`. |
| `hosts` | `hosts: [{id, name, kind, version, platform, online, last_seen}]` | To clients, on `hello` and on any change. |
| `invoke` | `id: string, from, cmd, args` | To a host. `id` is opaque; echo it in `result`. |
| `result` | `id: u64, ok, value?, error?` | To the client that called. |
| `event` | `host, name, payload` | To clients subscribed to `all`. `terminal:data` only for watched terminals. |
| `notify` | `host, kind, session_id?, project_id?, title, body, at` | To every client. |
| `error` | `message` | A frame that could not be handled. |

An `invoke` to a host that is offline, or that does not answer within 120 s, is
answered by the server with `ok: false` (`Host is offline`, `Host did not
answer`). If the host's socket closes with calls open, each gets `ok: false`
(`Host disconnected`); a client that leaves loses its pending answers.

A host that is also a client does not receive its own `event` and `notify`
frames. A `result` is accepted only from the host the call was sent to. Frames
the sender may not send (an `event` from a non-host, an event name outside the
list below) are answered with `error` and dropped. A device that stops reading
and lets its queue fill is disconnected; it reconnects and asks again.

Limits: a client has at most 256 calls open (more are answered `ok: false`,
`Too many calls in flight`) and watches at most 32 hosts, 64 terminals each; a
`watch` for a host the relay does not know is refused. A frame larger than 4 MiB
from a phone, or 16 MiB from any other device, closes its socket. A pairing code
belongs to whoever asked for it, and revoking that device voids it. After 10
wrong secrets, tokens or codes in a minute an address is answered `429`.

## What a host exposes

Every command its window can call, except the ones that act on the host's own
screen or machine rather than on its workspace (opening a file manager or a
browser there, the clipboard, keep-awake, quitting, installing an update, the
macOS import). Those answer `ok: false`.

Events forwarded: `session:changed`, `session:spawned`, `terminal:data`,
`terminal:exit`, `terminal:trouble`, `chat:event`, `automation:changed`,
`automation:finished`, `skills:changed`, `task:qa`, `task:qa-check`,
`task:sync`, `usage:updated`, `agent:state`, `queue:changed` and
`tasks:changed`.

`agent:state` is `{id, state}` with `state` one of `working`, `waiting`, `done`,
`idle`: the same state the host's sidebar shows. `remote_agent_states` returns
all of them as `{<session id>: state}`, for a client that has just connected.

The task queue runs in the host's window, so a client starts and stops it
through the host: `remote_queue_start {projectId}` and `remote_queue_stop
{projectId}`. `remote_queues` returns the project ids whose queue runs, and
`queue:changed` carries the same list, `{projects: [id]}`, whenever it changes.

`tasks:changed` is `{projectIds: [id]}`: the projects whose tasks changed, from
whatever changed them (a window, a device, the queue, a pipeline step, an import
from a tracker). It says where to look, not what changed: a client reads the
tasks again if it shows one of those projects.

## Running the server

See the [`convoy-server`](https://github.com/iftech-team/convoy-server) repository.
