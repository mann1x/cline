# Plan: messaging gateway: manage and chat with Cerebriline sessions from Telegram, WhatsApp and others

Status: plan, 2026-11-29. Owner's decisions taken the same day (see *Decisions*). Nothing built.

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
- The hub runs in the background, behind a user setting (see *Background and
  auto-start* below). Closing every window keeps the bots up: they can still
  list history, start CLI-hosted sessions, and say that window-hosted
  sessions are offline.
- Version skew between windows (two Cerebriline builds open at once) is
  handled by the hub's protocol version and runtime build id. When an
  extension newer than the running hub connects, the hub is asked to drain and
  restart (`hub.drain`), and the connectors come back with their state files.

### Background and auto-start

Two settings on the Messaging tab, shared by every window and the CLI:

- **Keep messaging running in the background** (on by default once a
  connector is enabled). Off: the hub is started on demand and stops a few
  minutes after its last client leaves, as upstream's does.
- **Start automatically** (off by default). On: the hub starts with the
  machine, before anyone logs on, so the bots answer before VS Code is
  opened.

The hub as upstream launches it does not survive this as is. It runs with the
spawner's executable (`process.execPath`, which is `Code.exe` from VS Code)
and the daemon entry inside the extension's folder
(`hub/daemon/index.ts`, `resolveLaunchCommand`). Both paths change on every
update, and a process running from the extension folder blocks the
extension's reinstall on Windows (it has, here: a watcher inside the folder
did). So:

1. **Staging.** On activation, the extension (or the CLI) copies the hub
   bundle to `<cline data dir>/hub/<version>/` and records the runtime that
   can run it: the CLI's Node or Bun when installed, otherwise VS Code's
   Electron with `ELECTRON_RUN_AS_NODE=1` and its current path. The hub always
   runs from a staged copy, never from the extension folder.
2. **A stable launcher**, `<cline data dir>/hub/launch` (`.cmd` on Windows,
   `.sh` elsewhere), starts the newest staged version with its recorded
   runtime. If that runtime is gone (VS Code was updated and nothing has
   activated since), an on-demand hub just waits for the next activation,
   which restages and starts it. **The service cannot wait like that**: it
   starts at boot, and a VS Code update must not leave it down until someone
   opens VS Code. So installing the service also stages a **pinned Node
   runtime** of its own (`<cline data dir>/hub/runtime/node-<version>/`,
   downloaded once from nodejs.org and checked against its published SHA-256),
   and the service always runs on that, never on VS Code's Electron.
3. **A system service, not a logon task**, runs the launcher (see *The hub
   as a native service* below). The owner's ruling: running in the background
   or starting automatically must not depend on a user logging on, which rules
   out Task Scheduler at logon (upstream's app uses that) and LaunchAgents.
4. **Upgrades.** A client newer than the running hub stages its version and
   asks the hub to drain (`hub.drain`). The launcher brings up the new one,
   and the connectors resume from their state files. Old staged versions are
   pruned after the switch (the previous one is kept for a rollback).
5. **The standalone app (phase 5) uses the same service.** It does not
   install a second one.

### The hub as a native service

**What the service is for** (owner, 2026-11-29): it hosts the hub, and with
it the communications (the connectors and the session directory) **and,
once the standalone app exists, the unattended and scheduled agent runs**.
The hub already has the pieces for that last part: `schedule.*` (cron, with
`act`, `plan` and `yolo` modes), `run.enqueue` and its run queue, and
`cron.event.*`. So the service is the machine's agent runtime, not only a
message relay, and is designed for that from phase 1: it runs as the user,
it survives logoff and reboot, and it drains a running turn on stop.

When **Keep messaging running in the background** or **Start
automatically** is on, the hub runs as an OS service. The same service is the
host for the standalone app later, so whichever product enables it first
installs it, and the other finds it by name and protocol version and uses it.

**Windows: the `CerebrilineHub` service.**

- **The service host** is a small native executable,
  `cerebriline-hub-service.exe`, in Rust on the `windows-service` crate, and
  built on the same CI as the sandbox launchers (`sandbox-binaries.yml`,
  `sandbox/cerebriline-sandbox`). Node cannot answer the Service Control
  Manager itself. The host:
  - starts the launcher (the staged hub with its recorded runtime), and
    supervises it, restarting with backoff (the SCM recovery actions are set
    too, as a second line);
  - on stop or shutdown, asks the hub to drain (`hub.drain`) and waits for it
    up to a bound before ending it, so a running turn is saved, not cut;
  - reports status to the SCM, and writes to the Event Log and a log file in
    the data directory.
- **The service runs as LocalSystem, and runs the hub as the user, with no
  password** (decided after phase 0: a Microsoft-account sign-in could not be
  used as a service logon, and asking every user for a password is the wrong
  product). The host starts the hub with an **S4U logon** of the user (MSV1_0
  S4U through `LsaRegisterLogonProcess` and `LsaLogonUser`, batch logon),
  loads the user's profile (`LoadUserProfileW`, so `HKCU` is there), builds the
  user's environment (`CreateEnvironmentBlock`), and starts the launcher with
  `CreateProcessAsUserW`. This is what Task Scheduler's "do not store
  password" does, inside our own service. **No agent code runs as SYSTEM**:
  the LocalSystem part is the host alone, a few hundred lines.
  - **The token is filtered before use.** For an administrator, a batch
    logon gives the full elevated token. The host drops it to a standard user
    token (Administrators deny-only, medium integrity, the elevated
    privileges removed), so the hub and its tools run as the user would run
    them at the desktop.
  - **The host sets `HOME`** to the profile when the environment has none.
    MSYS git looks for its config there and found none under S4U.
  - **What an S4U token lacks:** network credentials, so Windows file shares
    fail (HTTP is unaffected). Per-user DPAPI secrets open while the user is
    logged on (Windows holds the keys), but most likely not at boot with
    nobody logged on. So the hub keeps the secrets it needs unattended in its
    own vault: a key held by the service (machine-scope DPAPI, file readable
    only by the user and the service), not the user's DPAPI.
- **Elevation is needed once per change of the service itself**: installing
  or removing it. That is one UAC prompt. Installation sets the
  service's permissions (its DACL) so that the user's account can start, stop
  and query it, and day-to-day control then needs no prompt: a client starting
  an on-demand hub, an upgrade restarting it.
- **Start type follows the two settings**:

  | Background | Start automatically | Service |
  | --- | --- | --- |
  | off | off | none: the hub is spawned on demand, as upstream's, and stops when its last client leaves |
  | on | off | installed, **Manual**: the first client starts it, and it keeps running after the last one leaves |
  | either | on | installed, **Automatic (Delayed Start)**: up at boot, before anyone logs on |

  Turning both off removes the service (one UAC prompt).
- **Upgrades without elevation.** The host executable lives in the data
  directory (`<cline data dir>\hub\service\`), where the user can write.
  This is safe because the service runs as that same user, so it grants
  nothing the user does not already have. An upgrade stops the service
  (drain), replaces the host or stages the new hub, and starts it, all
  allowed by the DACL.
- **Session 0.** A service has no desktop. The hub is headless, so this only
  matters for things that need one: desktop notifications stay with the VS
  Code windows and the app, and a local browser for the browser tools runs
  headless under the service.
- **Several products, one service.** A small registry of consumers in the
  data directory (the extension, the CLI, the app) decides removal. The
  service is removed only when the last consumer turns it off or is
  uninstalled.

**Linux:** a `systemd --user` unit plus `loginctl enable-linger <user>`, so it
starts at boot without a logon and without root. Where lingering is not
allowed, a system unit with `User=<user>` (sudo once).

**macOS:** a LaunchDaemon with `UserName` set to the user (admin once), not a
LaunchAgent, which would wait for a logon.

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
- **Tool approval is the user's setting.** Each connector has a policy, set
  by the user: `ask` (approvals come to the chat as buttons, the default),
  `auto` (the session's own auto-approve settings decide, as in VS Code), or
  `read-only` (no writes or commands from chat-driven turns). The owner's
  intent: chat is for **remote, autonomous** work, and approving from the
  chat is mostly for testing. So `ask` stays the safe default, but the
  approval UI is kept to the minimum (two buttons and a `Y`/`N` reply), and the
  effort goes into reporting what an autonomous run did.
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
- Spawn the hub from the VS Code extension on pandorum (Windows, Electron as
  the runtime) and from a staged copy, and check that a running hub no
  longer blocks `code --install-extension --force`.
- Prove the service model on pandorum with a stub host: a LocalSystem
  service starting a process as the user by S4U, with the user's profile
  (HKCU, DPAPI, the data dir) and Node runnable in session 0, and start/stop
  by the user without UAC after the DACL is set.
- Read the hub's session and approval paths end to end, and confirm that
  capability requests addressed to a client can carry the bridge (latency,
  reconnect, replay).
- **Exit:** a gap list, and a go/no-go on the bridge design.

### Phase 1: the hub owns messaging, Telegram end to end (about 2 weeks)

- Background and auto-start: staging, the launcher, the `CerebrilineHub`
  service and its Rust host (install with one UAC prompt, LocalSystem host
  starting the hub as the user by S4U with a filtered token, DACL for
  no-prompt control, drain on stop), the Linux unit with lingering,
  the macOS LaunchDaemon, and the upgrade hand-over.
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
  running connector, and closing any of them changes nothing. With **Start
  automatically** on, the bot answers after pandorum reboots **with nobody
  logged on**, and still does after an extension update. Stopping the
  service from `services.msc` saves a running turn before it ends.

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

- **WhatsApp, the unofficial way, as Hermes does it**: Baileys (WhatsApp Web)
  on your own number, linked by scanning a QR code once, with no Business
  account and no public URL. Hermes runs it as a separate Node bridge because
  it is written in Python. We are Node, so Baileys runs inside the connector
  as a Chat SDK adapter of our own, with its session files in the vault
  directory. It is unofficial: WhatsApp can break it or ban the number. The
  Messaging tab says so when it is enabled.
- **Discord**, then **Slack** (Chat SDK adapters exist: commands, buttons,
  threads).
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

## The host network (owner, 2026-11-30)

The hub is the backbone of the app, not only of the VS Code plugin. The
owner's requirements, as given:

- **A standalone installer**, separate from VS Code and the plugin, for
  Windows, macOS and Linux, that installs everything a host needs (the
  runtime included) and can be run **remotely** (over SSH), so a host runs
  Cerebriline autonomously.
- **A mesh of hosts** on the local network. Every host can talk with the
  owner through Telegram or the other connections; the owner can talk with
  every host.
- **Later, hosts talk to each other**: from the chat (Telegram) or from the
  plugin, ask a host to run a job, or ask the model to have another host
  run one.
- **Agents on the hosts**, on demand or scheduled.

What already carries this:

- The compiled CLI is self-contained (Bun is inside the binary), so "the
  runtime" ships as `cline` itself; no separate Node install is needed. The
  release attaches it per platform (`cerebriline-cli-<platform>-<arch>.tar.gz`
  with SHA-256 sums, `fork-release.yml`), the same archive the Messaging
  settings download.
- The service host (`CerebrilineHub`, Windows) and `cline hub service
  install` run the hub as the user at boot; the systemd unit and the macOS
  LaunchDaemon follow the same shape.
- The hub's scheduler (`schedule.*`, cron with act/plan/yolo modes) and run
  queue (`run.enqueue`) run agents on a host without a client attached.

What is new:

1. **The installer**: per platform, a script (`install.ps1`, `install.sh`)
   that downloads the release archive, checks it, stages it, and runs
   `cline hub service install --auto`; `cline host install <ssh-target>`
   runs the same on another machine over SSH. Providers and profiles are
   copied or pointed at a shared endpoint.
2. **Mesh membership**: each hub gets a host identity (a key pair) and
   pairs with the others (a pairing code, once); peers find each other on
   the LAN (mDNS) or by address, and talk hub to hub over an authenticated
   WebSocket. A `host.*` command family: list peers, their sessions,
   schedules, health.
3. **One chat, many hosts**: a Telegram bot can be polled by one process
   only (409, seen live 2026-11-29). How chat reaches the other hosts is an
   owner decision (below).
4. **Inter-host work**: a `host_run` tool and chat command that enqueue a
   job on a peer (`run.enqueue` over the mesh) and report back; permissions
   per peer (who may ask whom for what), because a job on a peer is code
   execution there.
5. **Scheduled and on-demand agents per host**, managed from the chat, the
   plugin, or the app, through the same `host.*` commands.

This becomes the phase after the Messaging tab (phase 1) and before the
session bridge (phase 2), since the bridge is one more client of it.

**Decided (owner, 2026-11-30):**

- **One bot, one gateway.** One host polls the bot and routes over the
  mesh: `/hosts` lists them, `/host <name>` binds the chat to a host, and
  replies carry the host's name.
- **The gateway fails over** (owner, same day: "if that node falls, another
  hub takes over"). Every hub that may be the gateway holds the bot token
  in its own vault (encrypted per host, shared at pairing). The gateway
  holds a lease it renews over the mesh; when the lease lapses (no renewal
  for a bound, say 30 s), the next hub in a configured priority order
  (then by host id) takes it and starts polling, and announces itself to
  the peers and in the chat. Telegram's own 409 is the safety net: a hub
  that sees two pollers steps aside to standby (the 409 watch today stops
  the connector; in the mesh it returns to standby instead). A chat bound
  to a host keeps its binding across a failover, since bindings live with
  the mesh, not with the gateway.
- **Direct links with pairing.** Hub to hub over an authenticated
  WebSocket; each host has a key pair and pairs once with a code; peers are
  found on the LAN by mDNS or by address (an overlay such as Tailscale works
  as a plain address).
- **Order:** the Messaging tab (CLI downloaded on enable, decided the same
  day), then the standalone installer with the tray app (below), then the
  mesh and inter-host jobs.

### Installer progress (2026-11-30)

`scripts/install.sh` (Linux, macOS) and `scripts/install.ps1` (Windows),
installed from the repo URL as xOllama and Ollama are
(`curl -fsSL https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.sh | sh`), and attached to every release:

- download the release archive and check it against the release's SHA-256
  list, or take `--archive`/`-Archive` (offline, with `--sha256`);
- unpack into `<prefix>/<version>`, point `current` at it (a symlink; a
  junction on Windows, no admin), and put `cline` on the PATH
  (`~/.local/bin/cline`; `current\bin` on the user PATH), `--no-path` to
  leave it alone;
- `--service [--auto]` runs `cline hub service install` (Windows today;
  systemd and launchd next).

Remote: `ssh host 'curl -fsSL https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.sh | sh -s -- --service'`,
or for Windows `ssh host "powershell -Command \"& ([scriptblock]::Create((irm …/install.ps1))) -Service\""`.
Tested from local archives: Linux (solidPC) and Windows (pandorum,
junction, reinstall over itself, wrong hash refused). Not tested: the
download path (needs a release carrying the archives).

Next: the systemd unit and LaunchDaemon behind `hub service install`,
`cline host install <ssh-target>`, then the tray app.

## Other hubs: the link (owner, 2026-12-02)

Owner's choices: **TLS with pairing** (not SSH tunnels), and **full scope**:
from a bot, `/sessions` lists the other hubs' conversations and VS Code
windows, `/use` joins one (approvals and questions included), and `/new`
can start one on another hub. Failover of the gateway stays for later.

**Identity.** Each hub makes, once, a self-signed ECDSA P-256 certificate
(`CN=cerebriline-hub`, SAN `DNS:cerebriline-hub`) and keeps it with its key
in `<data>/hub/mesh/`. Its SHA-256 fingerprint is the hub's id. No library:
a small DER writer and `crypto.sign`, since Windows hosts have no openssl.

**Listening.** Off by default. "Let other hubs connect" on the Hub card opens
a second listener (HTTPS + WebSocket, all interfaces, port 38117 unless set)
with that certificate. It accepts only paired hubs' tokens; the local
listener on 127.0.0.1 is unchanged. A peer's connection is a hub client like
any other, with `clientType: "hub-peer"` and the peer's name.

**Pairing, once.** On the hub to join, "Pair code" shows a code (8 digits,
10 minutes, single use, voided after 5 wrong tries). On the other hub, "Add
a hub" takes the address and the code:

1. It opens TLS without trust and reads the certificate (`fpB`).
2. `POST /mesh/pair` (pinned to that certificate) carries its name, its own
   certificate (`fpA`) and `HMAC(code, "pair-a" | fpB | fpA)`. A man in the
   middle shows another certificate, so the proof fails.
3. The hub checks the proof, stores the peer (name, certificate, token
   hash), and answers with a token and `HMAC(code, "pair-b" | fpA | fpB)`,
   which the asking hub checks before keeping anything.

Each side lists its peers on the Hub card with Remove; removing revokes the
token at once.

**Connecting.** `wss://<address>:<port>` with `tls: { ca: <peer cert>,
servername: "cerebriline-hub" }` (Bun ignores `checkServerIdentity`;
pinning by `ca` with a fixed name works by IP, tested 2026-12-02) and the
token in the `Authorization` header.

**In chat.** The gateway hub keeps one client per peer. `/sessions` adds the
peers' conversations and windows, each with its hub's name. `/use` binds the
thread to the peer and the session, and turns go through the peer client the
way window turns go through the bridge. `/new → Where` lists the peers too.
Replies carry the hub's name.

**A mesh, not pairs (owner, 2026-12-02, after the first pairing):** "the
pairing should be on the mesh, when a new member joins the others don't need
to be added one by one", and "if the host that paired is not available the
host must be able to communicate with the others". So:

- **A roster of members**, each a certificate, a name and the addresses it
  publishes (its own LAN addresses, and the one it was reached at). A new
  hub pairs once, with any member; that member adds it and answers with the
  whole roster.
- **Gossip.** Every member swaps rosters with the members it reaches, now
  and then and when something changes, and merges them. A newcomer is known
  everywhere without pairing again.
- **Direct links.** Any member reaches any other at the addresses in the
  roster; the one that introduced it is not in the path, so its being down
  changes nothing.
- **Identity by signature, not shared tokens.** A connecting member signs a
  challenge (the callee's fingerprint, a time, a nonce) with its certificate's
  key; the callee checks it against the roster. Its own certificate is
  pinned by the caller as before. Nothing secret travels in the gossip.
- **Removal is a tombstone** that gossips the same way, so a member that was
  offline drops the removed one when it comes back.

The per-pair token of the first version (steps 2 and 3 below) is replaced by
this; pairing itself (code bound to both certificates) stays.

**Built (2026-12-02).** `mesh/roster.ts`: signed `Authorization:
CerebrilineHub id,ts,nonce,sig` over `callee|caller|ts|nonce` (5 min window,
nonce cache), `mergeRoster` (newer `updatedAt` wins, tombstones too, the id
must be the record's key hash, this hub's own id never taken), and the
hub's own versioned record (`self.json`). `POST /mesh/roster` swaps rosters
(push-pull); pairing sends the joiner's record and answers with the roster.
The controller swaps every 60 s and 1.5 s after a change, tries each of a
member's addresses (the last that answered first), re-pins by key, and
keeps `address` / `lastSeenAt` locally. Connectors sign each connection
(`HubSessionClient` `peer.headers`). First-version Bearer tokens are still
accepted. A removed member is told so: its signature still verifies against the
tombstone, `/mesh/roster` answers 403 "removed", and its Hub card says it
was removed until it pairs again.

**Order:**
1. Identity and certificate.
2. Listener, pairing and peers on the Hub card.
3. Peer clients and `/sessions` `/use`.
4. `/new` on a peer.

## The hub manager: a tray app (owner, 2026-11-30)

With VS Code open, the plugin manages the hub (the Messaging tab). With VS
Code closed or not installed, a host still needs a way to run and look after
its hub. The owner asked for a supporting app, with a GUI and a CLI, as a
system tray application on Windows, Linux and macOS, to:

- start, stop and restart the hub and the background service; install and
  remove the service;
- show the status and work of the sessions (running turns, queue,
  schedules, connectors) and follow one live;
- troubleshoot: logs (hub, service, connectors), health, last errors,
  open the data folder;
- monitor: tray icon state (running / degraded / stopped), notifications
  on a failure or a question waiting for an answer;
- set options: connectors and their tokens, approvals, profile, autostart;
- pair hosts into the mesh (show and enter a pairing code; list peers and
  the gateway).

How it is built:

- **The CLI half is `cline hub …`** (exists: start, stop, status, service;
  grows: `hub sessions`, `hub logs`, `hub pair`, `hub peers`). The tray
  calls the same hub commands, never a second implementation.
- **The GUI half grows out of the desktop app (ol-59)**: a Tauri 2 shell
  with a Bun sidecar on `@cline/core`, already built for Windows. Tauri 2
  has a system tray on all three platforms. The tray app is that shell
  started with a tray and a small management window (status, sessions,
  logs, connectors, pairing); the full chat UI of the desktop app comes
  later on the same shell.
- It ships in the standalone installer and is started at logon (the hub
  itself runs as the service, so closing the tray does not stop it).
- Windows: the tray must run in the user's interactive session (a tray
  cannot start in session 0, as Ollama's own tray shows); the service host
  stays separate.

## Phase 0 findings (2026-11-29)

Run in the spool tree at `c266e9742b` (Cerebriline CLI 3.0.70, core
0.0.92), with an isolated hub on solidPC (`CEREBRILINE_DIR` pointed at a
spool folder) and checks on pandorum (Windows 10 22H2).

**Confirmed**

- **The session bridge needs no hub protocol change for requests.** A
  client registered as `cerebriline-vscode` published a session the hub had
  never seen (`client.update` metadata). A second client found it with
  `client.list` and sent `capability.request` (`session.send`) addressed to
  the first. The window received it, answered with `capability.respond`, and
  the requester had the payload about 1 ms later. Any client may open a
  capability request (`handlers/capability-handlers.ts`,
  `handleCapabilityRequest`), and an unfiltered subscriber receives requests
  for session ids the hub does not know (`hub-server-transport.ts`,
  `publish`). Only the target client may answer (`capability_wrong_client`).
- **The local hub is authenticated.** A client without the token in the
  discovery record (`locks/hub/production.json`, mode 0600) is refused at
  the WebSocket upgrade. The hub binds to 127.0.0.1.
- **One hub per machine** behind the OS instance lock
  (`production.json.instance.lock`), as designed.
- **Both Windows runtimes can run the hub.** The hub's SQLite is the
  runtime's built-in one (`node:sqlite`, or `bun:sqlite` under Bun).
  pandorum's system Node v26.11 and VS Code's Electron 43.8 (Node v24.22,
  `ELECTRON_RUN_AS_NODE=1`) both open it.
- **The extension and the hub read the same `providers.json`** (the shared
  data directory), so profiles and providers carry over to hub-run sessions.
- **pandorum's account** is a Microsoft account, local administrator. It
  could not be used as a service logon, which led to the S4U design (below).

**Gaps found, for phase 1 and 2**

1. **Progress does not reach the requester.** When a client opens the
   request, `handleCapabilityRequest` passes no `onProgress`, so the window's
   `capability.progress` frames are dropped. Streaming a turn to the chat
   needs a small change in our fork: forward progress to the requesting
   client as an event.
2. **The vsix has no hub daemon.** The extension runs local and never
   shipped `hub/daemon/entry`. Phase 1 adds the daemon bundle to the vsix
   (and staging copies it out).
3. **The daemon entry must be a file.** The bundled CLI (`dist/index.js`)
   spawns `./entry.js` next to itself, which the bundle never emits
   (`Module not found …/dist/entry.js`). Only the compiled Bun binary works,
   because it embeds the entry. The staged hub needs its entry emitted as a
   file.
4. **Hub-run sessions do not run what the plugin runs.** The providers are
   shared, but the extension's session setup (prompt templates, output
   budget, guards and the rest, in `cline-session-factory.ts`) is not applied
   by the CLI or the hub. This is the owner's ruling "an SDK session must run
   what the plugin runs" (ol-121), and it has to hold for unattended and
   scheduled runs too.
5. **The Chat SDK is behind**: 4.23 in our lockfile, 4.45 published.

**The service proof on pandorum (S4U)**

The first spike ran the service as the user's account with a password, and
could not be installed: the owner signs in with a Microsoft account, and that
logon did not work for a service. The second spike
(`cerebriline-hub-spike.exe` 0.0.2, Rust on `windows-service` and `windows`
0.58, cross-compiled on solidPC) runs as LocalSystem and starts its probe as
the user by S4U. Installed over SSH with no password:

| Check | Result |
| --- | --- |
| Account and session | `pandorum\manni`, session 0, not interactive |
| Profile and `HKCU` | loaded, readable |
| `~/.cerebriline\data`, `providers.json` | readable (the data dir is `.cerebriline` on pandorum, not `.cline`) |
| DPAPI (CurrentUser) | round trip, and a blob from the SSH session decrypted (owner logged on at the time) |
| Node v26.11 with `node:sqlite` | works |
| HTTP to xOllama on localhost | works (`0.40.19-xollama`) |
| `.ssh` | visible |
| git | found (MSYS git), but no config: `HOME` empty under S4U |
| Token | **elevated** (administrator, batch logon) |
| Stop and start from a basic-user token (`runas /trustlevel:0x20000`) | both work, no UAC; the stop reached the drain hook |

Still open: a reboot with nobody logged on (start type Automatic) to confirm
the boot start and what DPAPI does then. That needs the owner's go, because it
reboots pandorum. The spike stays installed, manual start, until then.
`uninstall-spike.ps1` removes it.

**Live Telegram run on pandorum (2026-11-29)**

Our CLI compiled for Windows (3.0.70, cross-compiled on solidPC), a hub
and the Telegram connector started outside the SSH job (WMI
`Win32_Process.Create`), an isolated data dir with the owner's real
`providers.json` (`CLINE_PROVIDER_SETTINGS_PATH`), the token only in the
environment, and a scratch workspace. The owner sent `/help`, `/whereami`
and a task to @cerebriline_bot.

- **A turn works end to end**: the connector started a hub session, the
  model planned, created `hello.txt`, read it back and ran `check_file`;
  Cerebriline's guards ran (the unchecked-edit reminder, the end-of-run
  nudge).
- **All three got answers** (`/help`, `/whereami`, the task), confirmed on
  the owner's phone. But **the turn's text segments are glued together with
  no separator**: "…create the file.Done — …", "…nothing to fix.The task is
  finished: …". The answer, the text after `check_file`, and the reply to
  the end-of-run nudge all ran into one paragraph. Delivery must keep the
  segments apart (a blank line, or one message each). An internal nudge's
  reply should be folded in or dropped, not presented as part of the answer.
- **No approval was asked**, though the session had `autoApproveTools:
  false`: an unlisted tool falls to the agent loop's default, auto-approve,
  and the hub sent no policy for `false`. **Fixed (e6689c672d):** `false`
  means "ask" in the hub; each connector takes the user's
  `--approvals ask|auto|read-only` (default `ask`). Retested live: the
  approval arrived in the chat and `Y` let the edit run.
- **Wrong profile and prompt**: `ollama` / `glm-5.3-flash:cloud` (the
  provider that last wrote providers.json, the escalation profile's) and
  upstream's generic system prompt. **Fixed (e6689c672d):** a connector runs
  what a VS Code window runs in that mode (the extension's provider and
  model, the live providers.json entry with the profile in force filling its
  gaps, the model's template); `--profile <name>` runs a saved profile
  through core's new `providerSettingsOverlay`. Retested live: the turn ran
  on xOllama / omnimerge-v6. The prompt was still generic, though: upstream
  saves the start request's prompt (and `autoApproveTools`) into a chat's
  binding at first contact, freezing every known chat on what it first met.
  **Fixed next:** the binding keeps a prompt only for a folder of the
  chat's own, tied to the model it was written for, and approvals only when
  `/yolo` set them.
- **The menu:** `/sessions`, `/use <n|id>`, `/new [folder]` (a background
  conversation hosted by the hub, no VS Code window), `/status`, registered
  as the bot's `/` menu. Retested live.
- **Security, in upstream code we replace:**
  - **The allowlist is a shell hook that fails open.**
    `authorizeConnectorEvent` returns `allow` when the hook cannot run or
    answers nothing parseable. On Windows the hook (`sh -lc 'jq … | grep …'`)
    cannot find `jq` in MSYS's login shell, so it denied the owner too, until
    `MSYS2_PATH_TYPE=inherit`. Phase 1: a built-in, fail-closed allowlist.
  - **`-k <token>` is saved in plain text**: `persistConnectorConnection`
    records the raw arguments in the connector store to reconnect. Phase 1:
    credentials never in arguments, only in the vault.
  - **Nothing checks which bot a token belongs to.** A token mix-up started
    our connector on the Hermes bot. The two pollers fought for 17 minutes,
    and Hermes recovered on its last of five conflict retries. **Fixed
    (e6689c672d):** the connector asks `getMe` every start and refuses a
    token for another bot. Still to do in phase 1: stop on a 409 rather than
    taking the token over.
- **SSH sessions on Windows kill their "detached" children** (job object),
  so starting a hub over SSH needs WMI or the service. The service makes
  this moot.

**Pending, needs the owner**

- **The reboot test** above, last.

## Phase 1 progress

Done (2026-11-29, live on pandorum's spike connector):

- **Authorization fails closed** (4745f9c6de): a hook that cannot run or
  answer denies. A built-in allowlist is checked in-process; Telegram's
  `--allowed-user-id id[,id…]` fills it (no more sh/jq/grep hook), and
  Telegram refuses to start with neither an allowlist nor a hook.
- **Replies keep their parts apart** (4745f9c6de): a blank line between a
  turn's assistant messages.
- **The token stays off command lines and saved arguments** (8ddbce3028):
  a connector declares its credential flag; `connect` strips it from what it
  saves or hands to the hub and stores it owner-only per instance, read back
  by a start without the flag. Checked live: no `cline.exe` command line on
  pandorum carries the token.

- **Approval buttons** (9414440a8d): Approve / Deny on Telegram's inline
  keyboard (Slack and Discord cards too); a stale button is refused; only an
  allowlisted account (or the chat's own participant, with a hook) answers.
- **A second poller steps the connector aside** (9414440a8d): a Telegram 409
  streak longer than 90 s stops it with a message, instead of fighting.
- **The vault** (71e256a51c): `<dataDir>/connectors/vault.json`, owner-only,
  one module in shared for the hub and the CLI. Upstream's connector store
  (SQLite, `connector.configure` from the hub) is the shared configuration:
  no separate `connectors.json`. Catalog fields can be marked `secret`
  (Telegram's token so far); configure sends them to the vault, never to the
  stored values or the arguments.

- **Questions as buttons** (8e9e61114a): Telegram serves the askQuestion
  executor as a hub client contribution; options come as buttons, a number
  or the user's own words answer too. The hub refuses a capability request
  aimed at a client that disconnected (a session outlives its connector).
  Typed approval answers are now authorized like the buttons.

- **Tested from a dev account** (2026-11-30): a second Telegram account
  driven by Telethon on solidPC (`tgdev send`, `click`, `read`) is on the
  allowlist, so each change is checked end to end before it is reported.
- **An answered card becomes its outcome** (5e710b4274): the approval or
  question card is edited to the prompt and "✅ Approved …" / "✅ Answered:
  …", which drops its buttons, instead of a second message under a card that
  kept them. Card text is escaped for the platform's markdown (3a6ddba073).
- **Ask mode asks only for what changes something** (3a6ddba073, owner
  2026-11-30): the readers, the question and the task board run unasked.
- **The vault is encrypted on Windows** (4b3eab588e): AES-256-GCM with a
  random key under machine-scope DPAPI (`vault.key`), so it opens at boot
  with nobody logged on. A plain vault is encrypted on first read; an
  unreadable one is set aside. Round trip checked on pandorum.
- **The service host** (`service/cerebriline-hub-service`, Rust): runs
  under the SCM as LocalSystem, logs the user on by S4U, runs the hub in
  the foreground (`cline.exe --cline-hub-daemon`) in a job object, restarts
  it with backoff (1 s doubling to 60 s, reset after 5 min up), and on stop
  runs `hub drain` and `hub stop` as the user before ending the job.
  `install --sid <sid> [--auto]` (elevated, once) sets LocalSystem, the
  user's start/stop/query ACE, delayed auto-start and SCM restart actions;
  `start`, `stop`, `status` work without elevation. Live on pandorum:
  started from a basic-user token, the hub ran as `PANDORUM\manni` in
  session 0 with a filtered token, brought the saved Telegram connector
  back as its own child, and a conversation from the dev account wrote a
  file owned by the user. A stop drained and ended everything in 5 s.

  What the live run taught (each now in the code):

  - A batch S4U logon has **no linked token**, so the host makes a
    restricted copy (Administrators deny-only, privileges removed, medium
    integrity). That copy kept the elevated token's **default DACL**
    (Administrators and SYSTEM), so a process could not open itself and
    died in loader init (`0xC0000142`). The host sets a default DACL of the
    user and SYSTEM. The hub also gets a window station and desktop of its
    own (`CerebrilineHub\Default`), as Task Scheduler gives its tasks.
  - The compiled CLI enters daemon mode on `CLINE_RUN_AS_HUB_DAEMON=1`, not
    on the flag, and spawns connectors only with `CLINE_CONNECTOR_CLI_LAUNCH`
    set. Both go in `hubEnv`, which reaches the hub but not the stop
    commands: in the shared `env`, each stop command booted as a second hub
    and refused.
  - Windows PowerShell 5.1 writes `service.json` with a byte order mark.

Gaps found on the way:

- `cline connect telegram` without `-k` should take the saved bot's token
  from the vault; today it needs `TELEGRAM_BOT_TOKEN` or `-k`.
- `connect --stop` turns the saved connection's autostart off, so a stop
  script that uses it leaves the next hub with nothing to reconnect.
- `hub drain` does not wait for running turns, so the stop drains and stops
  at once; waiting for idle needs a hub query (active runs) to poll.

- **`cline hub service install|uninstall|start|stop|status`** (40487fed65):
  install stops the service by name and any hub outside it, stages this
  CLI under `<dataDir>/hub/runtime/<version>/` and the host under
  `<dataDir>/hub/service/`, writes `service.json` (the shell's data-dir
  variables travel with it), and registers the service through one
  elevated step (`--auto` for boot). Live on pandorum: the service moved to
  the staged host, the hub and its Telegram connector run from the staged
  runtime, the bot answers. `/abort` also no longer posts an empty message
  or leaves live buttons (3017589c01).

- **The Windows CLI package carries the host** (993ec5550b, 696381d1af):
  `hub-service-binary.yml` builds it with MSVC and commits it into
  `apps/vscode/assets/hub-service/`; the CLI build copies it beside
  `cline.exe`. Installed on pandorum from the package: the service runs
  the CI-built host.

Next, in order:

1. The Messaging tab in VS Code Settings, with the extension running the
   same service install (its own staged runtime) from it.
2. The Linux unit (systemd --user with lingering) and the macOS
   LaunchDaemon.
3. **Last** (owner, 2026-11-30): the reboot test with the service
   Automatic and nobody logged on; it needs the owner's go to reboot
   pandorum. The phase 0 spike service (`CerebrilineHubSpike`, manual)
   stays installed for it, with `boot-connect.flag` and `probe.ps1` ready.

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

## Decisions (owner, 2026-11-29)

1. **The bridge first.** VS Code sessions stay in their windows and are
   published through `session.host`. Moving them into the hub is reconsidered
   in phase 5.
2. **WhatsApp the unofficial way, like Hermes**: Baileys on the owner's own
   number.
3. **Tool approval is the user's setting**, `ask` by default. Chat is meant
   for remote, autonomous work, so approval from the chat matters mostly for
   testing, and its UI stays minimal.
4. **The hub runs in the background behind a user option**, as a **native OS
   service** that does not depend on a logon (on Windows the `CerebrilineHub`
   service: a LocalSystem host that runs the hub as the user by S4U, with no
   password), shared later with the standalone app.
   Not a Task Scheduler task. See *The hub as a native service*.
5. **Platform order:** Telegram, WhatsApp, Discord, Slack, then the rest
   (Teams, SMS, Signal, Matrix).
