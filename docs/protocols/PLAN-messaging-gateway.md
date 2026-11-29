# Plan: messaging gateway: manage and chat with Cerebriline sessions from Telegram, WhatsApp and others

Status: proposal, 2026-11-29. Nothing built.

## The goal

From a phone, in Telegram first and then WhatsApp, Slack, Discord and the
rest:

- see every Cerebriline session on the machine: each VS Code window's, the
  CLI's, and later the standalone daemon's;
- pick one, read where it is, and talk to it: send a message, answer its
  question, approve or deny a tool call, stop it, switch Plan/Act, change the
  model;
- start a new session in a workspace;
- be told when something needs you (an approval, a question, a pipeline run
  that ended or failed, a task gate) or when a turn ends.

**Constraint from the owner:** several VS Code windows and the CLI share one
connection and one configuration, and that has to work without the user
noticing. A Telegram bot token allows one poller (`getUpdates` refuses a
second with 409 Conflict), and a WhatsApp Web session is one device. So there
is exactly **one gateway per machine**, and every Cerebriline instance goes
through it.

## What exists

### Hermes (NousResearch/hermes-agent, `/shared/dev/hermes-agent`; installed at `/usr/local/lib/hermes-agent`)

Hermes is a personal agent with one agent core behind a CLI, a TUI, an
Electron app and a **messaging gateway** with 21 platform adapters (Telegram,
Discord, Slack, WhatsApp both as a Baileys bridge and through the Cloud API,
Signal, Matrix, Teams, Google Chat, email, SMS, IRC, Mattermost, ntfy, LINE,
BlueBubbles and more). On this machine it runs with Telegram and a user
allowlist. What it offers, and what we take from it:

| Hermes | What it is | For Cerebriline |
| --- | --- | --- |
| `gateway/platforms/base.py` | One adapter contract: `connect`, `send`, `edit_message`, `send_exec_approval` (buttons), `send_clarify`, `send_typing`, images, voice, streaming drafts | The shape of our adapter layer. We already have one (Chat SDK, below); the contract tells us what it must cover. |
| `MessageEvent` + `SessionSource` | Normalized inbound message: text, media, reply-to, chat/thread/user ids | Same normalization; ours comes from Chat SDK's `Thread`/`Message`. |
| `build_session_key` | `platform:chat_type:chat_id[:thread][:user]`: DMs per chat, groups per user unless in a thread | How a chat maps to "its" session. We bind a chat to a **chosen** session rather than one per chat (below). |
| Slash commands (`/sessions`, `/resume`, `/new`, `/status`, `/model`, `/stop`, `/approve`, `/deny`, `/queue`, `/steer`, `/usage`, `/title`, `/history`, `/sethome`, `/platforms`, `/whoami`) | A command registry with a busy policy per command (some work mid-run, some only idle) | Our command set, mapped onto Cerebriline's verbs (table below). The busy policy matters: `/stop`, `/approve`, `/deny`, `/status` must pass while a turn runs. |
| Two message guards | While a turn runs, inbound text queues; control commands bypass the queue | Same rule. Cerebriline already queues mid-run messages by default. |
| Stream-is-the-message contract | One message per turn, edited as it grows; drafts are prefix-stable; the final is declared, not guessed; reconcile by edit | Our streaming rule, copied, because each invariant came from a duplicate-message incident. |
| `pairing.py`, `authz_mixin.py`, `slash_access.py` | DM pairing, user allowlists, admin-only commands | Our access model. |
| Background notifications | A finished background job wakes the conversation or posts a line | Pipeline run ends, task-board gates, agent reports. |
| Token locks (`acquire_scoped_lock`) | One adapter per credential per machine | Our singleton, done by the hub's lock instead. |
| Gateway survives the desktop app | `gateway run` is detached, so closing the app keeps the bots up | The hub is already detached the same way. |

We do **not** take Hermes's agent core, memory, skills or kanban:
Cerebriline has its own, and the gateway must drive Cerebriline sessions, not
host a second agent.

### Upstream Cline, already in our tree

This is most of the machinery, and it is why this is mainly an integration
project rather than a port:

- **The hub** (`sdk/packages/core/src/hub`, protocol in
  `sdk/packages/shared/src/hub.ts`): a detached local daemon, **one per
  machine** behind an OS-backed instance lock
  (`hub/discovery/instance-lock.ts`, under the Cline data dir), discovered or
  spawned by whoever needs it. Protocol v1 capabilities: `client.register`,
  `session.create|list|get|run|abort`, `schedule.*`, `task.*`,
  `settings.get|set`, `connector.start|stop|supervised`, `stream.replay`,
  approvals (`ApprovalRequestRecord`), and **capability requests addressed to
  a client** (`CapabilityRequestRecord` with `targetClientId`). Transports:
  native gRPC, browser WS, gRPC-web, peer hubs.
- **Connectors** (`apps/cli/src/connectors`, about 18,000 lines with tests):
  Telegram, Slack, Discord, Google Chat, WhatsApp and Linear on the **Chat
  SDK** (`chat` and `@chat-adapter/*`, 4.23 in our lockfile, 4.45 published).
  Per-thread sessions through `HubSessionClient`, tool approval by `Y`/`N`,
  `/new` `/abort` `/cwd` `/tools` `/yolo` `/schedule`, thread bindings in a
  state file, delivery of scheduled runs, supervision by the hub. Started with
  `cline connect telegram -k …`.
- **The hub dashboard** (`apps/cline-hub`): a browser UI over the same hub
  (clients, sessions, streaming chat), with LAN or tunnel exposure behind a
  room secret.
- The Chat SDK also publishes adapters for Teams, Twilio (SMS), GitHub,
  Notion and X, plus Redis and Postgres state stores.

### The gap

**Cerebriline's VS Code extension does not use the hub.**
`apps/vscode/src/sdk/vscode-session-host.ts` creates
`ClineCore.create({ backendMode: "local" })`, so each window runs its
sessions inside its own extension host. The CLI runs `backendMode: "auto"`,
which prefers the hub. So today a connector can reach CLI sessions and
sessions it starts itself, but **none of the sessions open in VS Code**:
exactly the ones the owner wants to manage.

Smaller gaps:
- Upstream's connectors start one new session per chat thread. There is no
  `/sessions`, no attaching to an existing session, and no switching.
- Configuration is per `cline connect` command line plus state files. There
  is no shared, editable settings surface, and the VS Code side has none.
- WhatsApp upstream is the Cloud API: a Business number and a public webhook.
- Cerebriline's own verbs (Plan/Act, profiles, the task board, pipelines,
  the follow-up question with a recommended option, the time line, the
  context bar) are unknown to the connectors.

## Architecture

```
 Telegram ─┐                                     ┌─ VS Code window A (sessions s1, s2)  ── client "cerebriline-vscode", hosts its own sessions
 WhatsApp ─┼─ connectors (supervised by the hub) ┤
 Slack ────┘        │                            ├─ VS Code window B (session s3)
                    ▼                            ├─ CLI (sessions run in the hub)
             ┌────────────── hub ──────────────┐ └─ standalone daemon (later: is the hub's host)
             │ one per machine (instance lock) │
             │ session directory: hub-run +    │
             │   window-hosted sessions        │
             │ routing: command → owner        │
             │ config: connectors.json + vault │
             └─────────────────────────────────┘
```

### 1. The hub is the gateway, and the only owner of the connections

- Connectors run only as hub-supervised children (`connector.supervised`).
  One process per platform credential, so the 409 Conflict cannot happen
  whatever opens and closes. A window or the CLI asks the hub to start or
  stop a connector. It never runs one itself.
- Whoever comes first spawns the hub, detached, so it outlives the window that
  started it. Closing every window keeps the bots up: they can still list
  history, start CLI-hosted sessions, and say that window-hosted sessions are
  offline. A setting, **Stop messaging when the last window closes**, covers
  owners who do not want a background process.
- Version skew between windows (two Cerebriline builds open at once) is
  handled by the hub's protocol version and runtime build id. When an
  extension newer than the running hub connects, the hub is asked to drain and
  restart (`hub.drain`), and the connectors come back with their state files.

### 2. One configuration, edited from anywhere

- `<cline data dir>/messaging/connectors.json` holds each platform's
  settings: enabled, allowlist, default workspace, tool policy, notification
  chat. **Secrets** (bot tokens, app secrets) go to the OS keychain through
  the existing secret storage, or to a 0600 `secrets.json` on a headless host,
  and are never written in `connectors.json`.
- The hub owns the file and serves it through `settings.get`/`settings.set`.
  A new **Messaging** tab in VS Code Settings, and `cline connect` in the CLI,
  both edit through the hub, so every window sees the change. That is the
  same pattern as Cerebriline's existing cross-window settings sync.
- Changing a connector's settings restarts that connector only.

### 3. VS Code sessions become reachable: the session bridge

Each window registers with the hub as a client (`clientType:
"cerebriline-vscode"`) and offers a new capability, `session.host`:

- **Publish:** the window tells the hub about each of its sessions: id,
  title, workspace, model and profile, mode, running/phase (including
  "waiting for approval" or "asked a question" with the options), the last
  message, and the time line. The window streams their events too. The hub
  keeps them as window-hosted entries in its session directory, beside its own
  hub-run sessions.
- **Act:** a connector's command for one of these sessions becomes a
  capability request addressed to the owning window (`targetClientId`):
  `send` (a message, queued if a turn runs), `answer` (the follow-up
  question), `approve`/`deny`, `abort`, `mode`, `model`, `compact`. The
  window runs it through the same code path as its own webview, so a
  message from Telegram is exactly a message typed in the chat.
- **Ownership:** a session belongs to one host at a time. This is already
  Cerebriline's rule ("a conversation open in one window cannot be changed
  from another"), and the bridge only ever acts through the owner, so it
  adds no new conflict.
- **Closed window:** its sessions become offline in the directory, with
  their history readable. `/resume` on an offline session asks where it
  should run: an open window of the same workspace (which opens it, without
  a turn, as the Board's resume does), or the CLI/daemon host. It resumes
  there from the saved conversation.

This keeps everything Cerebriline does in the extension host (the editor,
diff views, terminals, MCP bridge, guards, change protocol) exactly where it
is. Moving VS Code sessions into the hub process is the long-term
alternative, and it is folded into phase 5 rather than done first (see
*Decisions*).

### 4. What a chat sees

- **A chat is bound to one session at a time.** `/sessions` lists them
  (window, workspace, title, state, last activity), `/use 3` binds, `/new
  [workspace]` starts one. On Telegram with topics on, each session can get a
  topic of its own (Hermes `/topic`).
- **Messages go to the bound session**, queued while it runs.
  `/steer` sends a mid-run message that the model reads after its next tool
  call, using Cerebriline's existing mid-run steering.
- **Questions and approvals arrive as buttons**: Telegram inline keyboard,
  Slack and Discord buttons, WhatsApp reply buttons where the API allows them,
  numbered replies elsewhere. The recommended option comes first and is
  marked, as in the panel. A text reply still works.
- **Output streams as one edited message per turn** (Hermes's contract):
  throttled edits, tool calls condensed to one line each
  (`✎ src/app.ts`, `▶ npm test`), the final answer, then a footer line with
  the time line and context use. Long output goes as a file. Images from
  `render_image` and the media tools go as photos.
- **Notifications** go to the home chat (`/sethome`): approvals and questions
  from any session, pipeline runs ending or failing (with the run's
  `wakeOn`), task gates waiting, a turn's end when the chat asked to follow
  it. Each one carries a button to bind to that session.
- **Voice in:** a voice note is transcribed with Cerebriline's speech-to-text
  endpoint, when one is set. **Photos in** are attached as images.

### Commands

| Command | Does | While running |
| --- | --- | --- |
| `/sessions` | List sessions on this machine | yes |
| `/use <n\|id>` | Bind this chat to a session | yes |
| `/new [workspace] [message]` | Start a session (CLI/daemon host, or a window of that workspace) | yes |
| `/resume <n>` | Resume an offline or history session; asks where | idle |
| `/status` | Bound session: workspace, model, mode, phase, time line, context | yes |
| `/stop` | Abort the turn | yes |
| `/approve` `/deny [why]` | Answer a pending tool approval | yes |
| `/steer <text>` | Mid-run message | yes |
| `/plan` `/act` | Switch mode | idle |
| `/model [name]`, `/profile [name]` | Show or change | idle |
| `/compact` | Compact the context | idle |
| `/history [n]` | Last n messages | yes |
| `/title <text>` | Rename | yes |
| `/board`, `/runs` | Task board summary; pipeline runs | yes |
| `/sethome`, `/whoami`, `/platforms`, `/help` | Gateway housekeeping | yes |

### 5. Access and safety

- **Nobody is served by default.** A platform starts with an empty allowlist
  and a **pairing** flow: the bot answers an unknown user with a code, and
  the owner confirms it in VS Code or the CLI (Hermes `pairing.py`).
- **Admin and user roles:** users can chat with bound sessions. Only admins
  can `/new`, `/resume`, `/model`, `/profile`, change tool policy, or bind
  a session in another workspace.
- **Tool policy per connector:** `ask` (approvals come to the chat, the
  default), `read-only` (no writes or commands from chat-driven turns), or
  `auto` (the session's own auto-approve settings). YOLO from a chat is off
  unless the connector's settings allow it.
- **Group chats** need the bot to be mentioned, and never receive approval
  buttons for a session bound from a private chat.
- **An audit log** of every command a chat sent, with who sent it, in the
  hub's log and in the session's own history ("from Telegram, @user").

## Phases

Each phase ends with something the owner can use on pandorum. Estimates are
rough and assume one developer.

### Phase 0: spike and audit (about 3 days)

- Run our CLI's `cline connect telegram` against a hub on pandorum with a
  Cerebriline profile (xOllama). Record what works, what breaks with our
  providers in hub mode, and what the Chat SDK update (4.23 → 4.45) changes.
- Read the hub's session and approval paths end to end, and confirm that
  capability requests addressed to a client can carry the bridge (latency,
  reconnect, replay).
- **Exit:** a gap list, and a go/no-go on the bridge design.

### Phase 1: the hub owns messaging, Telegram end to end (about 2 weeks)

- Connectors only as hub-supervised children. The shared `connectors.json`
  and secret vault. A Messaging tab in VS Code Settings (platform, token,
  allowlist with pairing, default workspace, tool policy, home chat). CLI
  parity through `cline connect`.
- The new command set on hub-run sessions (CLI-hosted and `/new`): sessions,
  bind, status, stop, approve/deny with buttons, the streaming contract, and
  notifications.
- **Exit:** from Telegram, start a session in a workspace, follow it, answer
  its question with a button, approve a command, stop it. Two VS Code windows
  and the CLI open at once all show the same Messaging settings and the same
  running connector, and closing any of them changes nothing.

### Phase 2: the session bridge for VS Code (about 2–3 weeks)

- `session.host` in the extension: publish sessions and events, and serve
  `send`, `answer`, `approve`/`deny`, `abort`, `mode`, `model` and `compact`
  through the webview's own code paths.
- Window-hosted sessions in the hub's directory. Offline handling and
  `/resume` with a choice of host.
- Messages from a chat appear in the VS Code chat as the user's own, marked
  with where they came from.
- **Exit:** a session started in VS Code on pandorum is listed in Telegram,
  bound, continued, and its approvals answered there. Closing the window marks
  it offline, and `/resume` reopens it in another window of that workspace.

### Phase 3: a better chat experience (about 2 weeks)

- Telegram topics per session. Images out, photos and voice in. Long output
  as files. The footer line. `/board` and `/runs`. Notifications for pipeline
  runs and task gates.
- **Exit:** a pipeline run started from the Board reports to Telegram when it
  fails, with a button that binds to its conversation.

### Phase 4: more platforms (about 1 week each)

- **Slack** and **Discord** (Chat SDK adapters exist: commands, buttons,
  threads).
- **WhatsApp**: either the Cloud API through the Chat SDK adapter (a Business
  number, and a public webhook through a tunnel), or a Baileys bridge
  (your own number through WhatsApp Web, no public URL, unofficial, and at
  some risk of a ban), or both (Hermes ships both).
- **Teams**, **SMS** (Twilio), then **Signal** and **Matrix** as our own
  adapters on the Chat SDK adapter interface, after Hermes's.
- **Exit per platform:** phase 1's checks pass on it.

### Phase 5: the standalone daemon (with the future app project)

- The standalone app (on upstream's app, running as a daemon, often on the
  same machine as the plugin) **is** the hub host. It runs sessions in the
  hub natively, as the CLI does today, and its sessions are in the same
  directory.
- **Hand-off:** "keep running after I close VS Code" moves a window-hosted
  session to the daemon, and opening it again in VS Code takes it back. This
  uses the same resume path as phase 2, so the bridge becomes the migration
  route rather than throwaway work.
- Decide then whether VS Code sessions should move into the hub process for
  good, with the window serving editor capabilities through capability
  requests. That is upstream's direction, and the larger change.

## Tests

- **Contract tests** on the gateway, independent of platform: one inbound
  message → one session send; control commands bypass a running turn; one
  edited message per turn (Hermes's four streaming invariants, each as a
  test); approval buttons resolve the right request even after a reconnect.
- **Bridge tests:** publish and act through a fake hub; ownership (a second
  window cannot act on the first's session); offline and resume.
- **Singleton:** two windows and the CLI start at once, and exactly one
  connector per credential runs. Kill the hub, and the next client respawns
  it and the connectors resume.
- **Live on pandorum per phase,** with a test bot and an allowlisted
  account.

## Decisions for the owner

1. **The bridge first, or VS Code sessions in the hub first?** Recommended:
   the bridge. It reaches today's sessions without moving the extension's
   runtime, and becomes the hand-off path in phase 5.
2. **WhatsApp: Cloud API, Baileys, or both?**
3. **Default tool policy for chat-driven turns:** `ask` (recommended) or
   `read-only`.
4. **Keep the hub running when the last window closes?** Recommended: yes,
   with the setting to turn it off.
5. **Platforms after Telegram, in order.** Proposed: WhatsApp, Slack, Discord,
   then the rest.
