# Changelog

Releases of **Cerebriline**, a fork of [Cline](https://github.com/cline/cline)
built for local and small models.

Upstream Cline's own changelog is a separate document and is not reproduced here.

## [4.100.317] — 2026-11-30

### New

- **Messaging settings.** A new Messaging tab in Settings sets up the
  Telegram bot: its token (kept in the encrypted connector vault, shown only
  as "saved"), who may talk to it (one or more Telegram user IDs, separated
  by commas), and Start, Stop and Restart. The settings live in the hub, so
  every window and the CLI see the same ones. Turning messaging on downloads
  the Cerebriline CLI built for this version once, checked against the
  release's SHA-256 list. On Windows the same tab installs the background
  service, so the bot keeps running with no window open, from boot if you
  ask (installing asks once for administrator rights).
- **Messaging: the hub and each bot have their own status and controls.**
  A Hub panel at the top shows a coloured light (green running, blue
  working with the number of turns, orange starting or stopping, red
  stopped after an error, gray not running) and Start, Stop and Restart
  for the hub. Two switches show their state: "Run as a Windows service"
  and "Start at boot"; changing either asks for administrator rights. Each
  bot shows its own light (running, restarting, gave up with the reason,
  stopped) with Start, Restart and Stop bot. Only the apps you set up get a
  card; the others are under "Set up another app".
- **An agent's "Runs on" list filters as you type**, like the profile list
  in API Configuration: every word typed has to appear in the profile's
  name, in any order. Arrow keys and Enter pick; "The session's own model"
  stays at the top.
- **Install Cerebriline on a host without VS Code.** One line installs the
  CLI and its hub, checked against the release's SHA-256 list, also over
  ssh on a remote host:
  `curl -fsSL https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.sh | sh`
  on Linux and macOS, `irm https://raw.githubusercontent.com/mann1x/cline/main/scripts/install.ps1 | iex`
  on Windows. `--service` (`-Service`) also installs the hub as a Windows
  service; the Linux and macOS services follow.
- **The hub as a Windows service.** `cline hub service install [--auto]`
  registers `CerebrilineHub`: the hub runs as you, with no window open,
  from boot if asked, restarted when it fails, and stopped by letting its
  turns finish. `start`, `stop`, `restart`, `status [--json]` and
  `autostart on|off` manage it; only installing, removing and the boot
  setting ask for administrator rights.
- **The release carries the CLI.** Each release now attaches the CLI for
  Windows, macOS and Linux (`cerebriline-cli-<platform>-<arch>.tar.gz`) with
  a SHA-256 list, the archives the Messaging tab downloads.

### Telegram

- **Approvals and questions in the chat.** A tool that changes something
  asks with Approve and Deny buttons; the model's questions arrive with
  their options as buttons (one per row), or answer them in your own words.
  An answered card turns into its outcome, so no stale buttons are left.
  In ask mode reading, the question and the task board run without asking.
- **Runs your model and your approvals.** The bot uses the extension's
  Act model and the approval mode you choose (`--approvals
  ask|auto|read-only`, default ask), not whatever provider wrote last.
- **Safer by default.** Telegram refuses to start without an allowlist
  (`--allowed-user-id`, several IDs separated by commas) or a hook, and an
  authorization hook that fails now denies. The bot token is kept out of
  command lines and saved arguments, in a credential vault that is
  encrypted on Windows. A second program polling the same bot is detected
  and the bot steps aside instead of fighting it.
- **Fixed:** a chat kept the prompt and approvals it first met; `/abort`
  posted an empty message and left live buttons.

### Fixes

- **Restarting a bot from the Messaging tab no longer kills it.** The
  restart started the bot with no arguments, so Telegram refused to start
  without its allowed user IDs, five times, and the hub gave up. A start or
  restart without arguments now uses the bot's saved ones, and a start you
  ask for is a fresh try after the hub gave up.
- **A bot made with `cline connect` shows as set up and running** in the
  Messaging tab (it showed "not set up" while it ran), and saving its
  settings keeps the token it already has.

- **The first line of a thinking block is readable.** The fade at the top of
  a scrolling thinking block covered the first visible line, all of it with
  a small font, and while the model streams that line is always there. The
  block now starts a little lower and the fade is shorter, so the fade's
  solid part falls on empty space.

## [4.100.316] — 2026-11-29

### Fixes

- **awk names the blocks a program leaves open.** A program that ended with
  a `{` still open was refused with "Expected `}` in the program", which says
  neither how many nor where, and a model sent nearly the same program twice
  more. The refusal now lists each open block with the text that opens it and
  its column, and the `}` to add: "The program ends with 2 `{` still open:
  `{` at column 1 and `if(NR==95){` (its `{` at column 12). Add `}}` at the
  end, or close each where its block ends."
- **sed reads a model's note after a command as text.** A script with the
  model's own reasoning pasted after `s/…/…/` (`line 90 only? no — …`) was
  refused as "`l` (unambiguous printing) is not supported", the first letter
  of "line" read as a command. A word where a command should be is now
  quoted back: "After `s/…/…/` comes `line 90 only? …`, which is not a sed
  command. Separate commands with `;` or a newline, and start a comment with
  `#`." A single letter is still named as the command it is.
- **Settings show a rebuilt model's own values.** The sampling fields' grey
  values (what the model sets) were read once and kept until the next
  conversation started, so a model rebuilt under the same name kept showing
  its old Modelfile: `repeat_last_n 128` and `repeat_penalty 1.043` added to
  a model on xOllama still showed as unset and 1. The panel now reads the
  model afresh each time it asks.

## [4.100.315] — 2026-11-29

### Features

- **Remote terminals: the model works on Open Terminal machines through
  Open WebUI.** Tick **Use remote terminals** on the Model tab, then on the
  new **Remote terminals** tab enter your Open WebUI address, an Open WebUI
  API key and the machines, each with a name and what it is for. The model
  gets `remote_run`, `remote_read` and `remote_write` and picks the machine by
  name ("run the benchmark on bench-app"). They ask for approval under the
  same auto-approve settings as running commands, reading and editing here,
  and Plan mode holds back their writes. Each conversation works in a folder
  of its own on each machine, with `HOME` pointed at it, so two
  conversations can share a machine. A deleted conversation's folders are
  removed after 7 days (configurable). No second model is involved: Open
  WebUI only forwards the requests. See "Open Terminal" in the docs for
  setting up one or several machines.
- **Remote terminals find your machines by themselves.** With the Open
  WebUI address and key entered, every machine Open WebUI lets you use is
  listed and offered, under its Open WebUI name; the tab can rename,
  describe or hide one. A machine added in Open WebUI later appears without
  touching the tab. The model can also name a machine by part of its ID.
- **Copy files to and from a remote terminal.** `remote_copy` moves a file
  or a whole folder, binaries included, between the local workspace and a
  machine without the contents passing through the conversation. Uploads
  leave out `.git` and `node_modules`; downloads never replace local files
  unless asked.
- **Watch the model on a remote terminal.** Each machine the model uses
  gets a read-only tab in VS Code's Terminal panel ("bench-app (remote)")
  showing every command, its output as it runs and how it ended, plus a
  line for each read, write and copy. It opens without taking focus.
- **Remote terminals: images, prompts, servers.** `remote_read` shows
  images on the machine to models that can see them, lists the
  conversation's running commands, reports the machine's cores, memory and
  free disk (also said once on first use), lists listening ports and
  fetches pages from them. `remote_run` can type into a running command to
  answer its prompt, and stopping a command now also works after a VS Code
  reload.
- **Remote terminals: browser, desktop, port forward.** Two opt-in tools
  (tick them in the Remote terminals tab): `remote_browser`, a Chrome tab
  on the terminal that the model reads and clicks in, and `remote_desktop`,
  the account's Linux desktop there, where programs the model starts open
  and it clicks and types. `remote_read` can also forward a terminal's port
  to `127.0.0.1` on your computer, so the local browser can open a web app
  running there. Starting a server with `remote_run` now returns at once
  when started as the tool suggests.
- **Screenshots no longer set off compactions.** An image counted its base64
  as text in the context estimate: two desktop screenshots made a 51k-token
  request look like 915k, and GLM compacted three times in twelve minutes,
  each one 4-5 minutes of council output. An image now counts about 1,340
  tokens, what glm-5.3-flash:cloud was measured to charge for a 1280×800
  screenshot.
- **Run a pipeline from the Board.** An approved pipeline now has a
  **Run** button: it asks for the pipeline's inputs (the defaults filled
  in), confirms, starts the run in the conversation on screen and opens it,
  where Retry, Skip, Re-run from here and Stop work as before. A
  conversation reopened from history is resumed for it without a model
  turn, and so it is for Retry, Skip, Re-run and Stop on one of its runs
  (they used to ask you to send a message first). Before, only the model
  could start a run.
- **A pipeline run wakes an idle conversation when it ends.** A run that
  finishes or fails while its conversation is idle now gives the model a
  turn with the outcome, so it can carry on the plan or deal with the
  failure; an info row in the chat says why it woke, the turn shows as
  working from the start, and a message you type meanwhile is queued as
  during any turn. A pipeline with
  `"wakeOn": "failure"` wakes it only when a run fails, and a successful run
  is told with your next message. Tests, steps of another pipeline, and runs
  you stopped never wake it. The model is also told now how a run without a
  task on the board ended: before, it heard nothing.
- **Make a task plan asks where the tasks go.** After the plan's name it
  asks: this conversation's board (a conversation reopened from history is
  resumed for it, without a turn), a draft, or only saving the plan. The
  tasks go on the board you pick (Add or Replace when it has tasks already)
  and the Board shows it. Before, the plan was only saved as a file, with a
  notice that was easy to miss.
- **Board: a pipeline's own settings in the inspector.** With no step
  picked, the inspector edits the pipeline itself: name, description, when
  a run wakes the conversation, the pipeline to run on failure, and how many
  steps run at once (the failure pipeline is picked from the workspace's
  other pipelines). A new name renames the file when you save (after a
  confirm that names any pipeline still pointing at the old name); its
  versions move along. Before, these were only in the JSON, and a new name
  was refused.
- **Pipelines refuse fields nothing reads.** A field in the wrong place
  (`wakeOn` inside a step) or misspelled (`wakeon`, `deafult`) used to be
  ignored; the check now names it and says where it belongs, so the Board
  shows it as a problem before Save. A file that does not validate can be
  fixed in the Definition tab's JSON editor, which opens on its text.
- **Board rail: Boards and Pipelines tabs.** The rail has a pinned
  Boards | Pipelines strip: boards scroll on their own, and pipelines and
  their runs are together under the other tab, each list keeping its
  scroll. It follows what you open.
- **No double model load after a settings change.** The reasoning-replay
  probe, the first request to reach the model after a settings change, sent
  no `num_ctx`, so Ollama/xOllama loaded the model at its Modelfile's size
  (131072) and the turn loaded it back at the configured one (128000): ~10 s
  each on pandorum. The probe now asks for the turn's own `num_ctx`.
- **`sed` and `awk` take what models write.** From the 169 refused calls in
  the stored pandorum sessions (of 952): a `)` or `\)` with no partner in a
  pattern is the character itself (`s/}}\);};/x/` was "unmatched paren");
  `sed` groups commands (`30,40{s/a/b/;p}`); a script sent in quotes, or as a
  whole `sed -n -E '...' file` command line, is taken as the script (a
  redirect or `-i` without `in_place: true` is refused with the reason);
  `awk` has user-defined functions and `return`, reads `'{'` as a string,
  and drops the closing quote and file name a command line leaves after the
  program. Better refusals: `getline` anywhere names itself; an unterminated
  `s///` names its own line; `continue` outside a loop says so instead of
  nothing; a call to an undefined function lists the built-ins. A runaway
  `awk` loop is stopped after 10 seconds (one stored program never ends,
  and would have hung the extension host).
- **Time line in the task header.** Beside the close button:
  last turn / working / waiting / total (`45m / 1h43m / 2h02m / 3h45m`;
  seconds under a minute, days past one). A turn is one run, from your
  message until it stops: answers, approvals and automatic continues stay
  inside it. Working is the runs' time without the waits on you; waiting is
  a run waiting on your approval or answer (an idle conversation counts
  nothing). Hover explains
  each. Kept with the conversation and carried on after a resume; it moves
  while it runs, redrawn every 10 seconds.
- **Board: dropdowns follow the theme.** The board picker the Board shows
  when it is narrow, and its other dropdowns, were drawn white on a dark
  theme.
- **Browser: click and type by element ref.** `open`, `click` and
  `type` now list the page's buttons, links, fields and headings, each
  clickable one with a ref (`@e3`), and `click`/`type` take a `ref`
  instead of a coordinate: the element is scrolled into view and clicked at
  its centre, so a model that misreads a screenshot no longer misses. GLM's
  coordinate clicks landed on the page body; its ref clicks on the remote
  browser never missed. A new `snapshot` action lists the elements alone.
  VS Code's integrated browser has no refs and keeps coordinates.
- **Browser page size is a setting again, 1280×800 by default.** Its
  settings page had been removed upstream, so the size could not be
  changed. Features now has a **Browser page size** dropdown (Large Desktop
  1280×800, Small Desktop 900×600, Tablet, Mobile), applied the next time
  the browser starts. New installs start at 1280×800; an install that has
  900×600 stored keeps it until you pick another.
- **The CLI's browser uses the viewport from the browser settings.** It
  always opened at 900×600; it now reads the size chosen in the extension
  (e.g. 1280×800), shared through `globalState.json`.
- **`remote_write` without a path says so.** It used to report the conversation folder as "File not found", and GLM concluded relative paths were broken.
- **Requests carry the latest screenshots, not all of them.** Tool
  screenshots older than the latest 4 to 7 are left out of each request
  (dropped four at a time, so the server's prompt cache is broken rarely)
  with a line saying a screenshot was there. The chat and the saved
  conversation keep every image, and images you attach are never dropped.
- **Remote desktop screenshots are JPEG.** Taken on the terminal at about
  0.1 MB instead of a 0.9-2.1 MB PNG; the PNG is kept where the terminal
  cannot make one. The pointer position is read from the desktop before each
  batch, so a click where another run left the pointer no longer hangs.
- **Remote servers: started so they can be forwarded.** `remote_run` now
  tells the model to run a server in the foreground with a short timeout
  (it keeps running) rather than detaching it, which hid it from `ports`
  and `forward`. The loop guard no longer calls a remote call "unchanged"
  after a remote command that could have changed its answer, and leaves
  repeated remote commands, screenshots and browser steps alone.
- **Browser screenshots state their size.** Models that see a resized image
  can scale their clicks; GLM's landed 11% off before.
- **Remote terminals: your own shell there.** "Cerebriline: Open a Shell on
  a Remote Terminal" opens a terminal tab you type into, on a remote
  terminal, in the account the model uses and, if you pick one, in a
  conversation's folder. It signs in to Open WebUI once in your browser and
  keeps the connection alive by itself. The read-only tab that shows the
  model's commands stays as it is.

- **Skills: start every conversation with a skill.** The play button on a
  skill in the Skills tab adds it to the first message of each new
  conversation, as if you had typed `/skill-name`. An optional one-line
  message under it starts the conversation by itself when you open a new
  chat with **+**.

### Fixes

- **Generation speed for Ollama cloud models.** The task header shows the
  average tok/s beside the token totals again for cloud models. Ollama
  cloud reports token counts but no generation time, so the speed is now
  measured from the streaming time after the first token; the request
  details mark it as measured by Cerebriline. Local models keep the
  engine's own timing.
- **Profiles: switching between Ollama and xOllama, or opencoti and
  llama.cpp, keeps what the panel shows.** Each provider keeps its own
  settings, and switching provider only changed the provider: the panel then
  showed whatever the new provider last held, usually another profile's
  server, model and context window, and **Update** saved that under the
  profile you were editing. Within these two pairs the switch now carries the
  base URL, model, context window, sampler, reasoning and the rest across.
  Settings only one side has stay where they are (PolyKV, notices, parallel
  sessions). Switching to any other provider works as before.
- **Profiles: Update asks before it changes where a profile points.** After a
  provider switch, if the server or model is no longer the one the profile
  had, **Update** shows the provider, URL and model before and after, and
  saves only when you confirm.
- **Profiles: undo the last Update.** A profile keeps the version its last
  Update replaced. Right-click it in the profile list and choose **Restore
  version of _date_**. The version being replaced is kept too, so restoring
  can be undone the same way.

### SDK

- **`@cerebriline/ui` on npm, with each release.** The React theme and agent
  UI components the extension's webview is built from (upstream's
  `@cline/ui`) are packed and published beside `@cerebriline/sdk` at the
  release's version, with upstream's adoption guide. Its tool-activity
  summaries now load under Node's own module loader as well as in bundlers.
- **`@cerebriline/taskboard`: the task board and pipelines on their own.**
  The task graph (`task_plan`, `task_update`, `task_view`, gates, saved
  plans, team boards) and pipelines (the engine, the `pipeline` tool, files,
  approvals and runs) are now a package of their own that depends only on
  `@cerebriline/shared`, with `attachTaskBoard()` to give any agent loop the
  board: its rules, tools, per-turn notes, completion guard and the panel's
  controls. `@cerebriline/core` uses it and re-exports everything it exported
  before, so nothing changes for code written against core.
- **The Board tab's backend is in `@cerebriline/taskboard` too.**
  `createBoardBackend()` answers everything the Board tab asks (pipelines:
  validate, save, approve, reject, new, from a board, as a plan; boards:
  edit, add, delete, load, export, drafts, copy, Memory; run actions) and
  collects what it draws, asking the person through the host's own pickers
  and dialogs. The tab's messages are `@cerebriline/taskboard/protocol`, with
  no Node code, for a browser UI. The VS Code Board tab now runs on it.
- **The Board tab itself is in `@cerebriline/ui`.**
  `@cerebriline/ui/components/board-viewer` is the whole tab (the canvas,
  inspector, step form, plan, versions, runs, run monitor, activity and
  report) as a React component that talks to its host over a transport you
  give it; `windowMessageTransport()` covers a host that answers with
  `window.postMessage`. Inside VS Code it keeps the editor theme's colours;
  elsewhere it takes `@cerebriline/ui`'s theme tokens, and every colour can
  be set through a `--bv-*` variable. The VS Code Board tab renders this
  component. The task-graph snapshot and its parser are in the protocol too
  (`readBoardSnapshot()`), so the chat's task panel and the tab read a board
  the same way.
- **`sessionBoardSlots()` and a guide for embedding the board.** One call in
  `@cerebriline/taskboard` gives the Board tab every board it lists from your
  conversations' attached boards: the open conversation's (the person's edits
  reach the model), three drafts and saved boards kept as files in the
  workspace, and the past conversations' boards from their logs. The new
  guide, [Embedding the task board](https://github.com/mann1x/cline/blob/main/docs/sdk/guides/embedding-the-task-board.mdx),
  walks through giving your own agent loop the board, the Board tab's server
  side, and its React side. A whole example is in
  `apps/examples/taskboard-web`: an agent on `@cerebriline/agents` with the
  board, pipelines and the Board tab in a web page over one WebSocket,
  including the backend's questions asked in the page.

## [4.100.313] — 2026-11-27

### Fixes

- **Pipelines: the model is told how to approve a pipeline in the app you're
  using.** When the model ran a pipeline nobody had approved, the refusal
  named the CLI's `/pipelines` command first and VS Code's board viewer
  second, so a model in VS Code told you to use a `/pipelines` command that
  doesn't exist there. Now VS Code names **Approve** on the Board tab and the
  command palette's **Cerebriline: Approve Pipeline**, and the CLI names
  `/pipelines approve <name>`.

## [4.100.312] — 2026-11-27

### Documentation

- **New guides: [Task board](https://github.com/mann1x/cline/blob/main/docs/features/task-board.mdx),
  [Board tab](https://github.com/mann1x/cline/blob/main/docs/features/board-tab.mdx) and
  [Pipelines](https://github.com/mann1x/cline/blob/main/docs/features/pipelines.mdx).**
  The task board: how the model plans and works through it, statuses,
  dependencies, every gate, links, what you can change, saved plans and
  teammates. The Board tab: boards, drafts, copying, Memory, load and export,
  editing tasks and pipelines, approving the model's changes, and acting on
  runs. Pipelines: the format, every step type with its fields and output,
  expressions and functions, failures and recovery, testing, the `pipeline`
  tool, and examples of what to ask the model to create, change, run, follow
  and recover pipelines, with six example pipelines (each checked by the
  validator and run through the engine).
- **The extension's README** (the Details tab) and the repository README
  describe the task board, the Board tab and pipelines.

### Agents

- **`/agent`, one command to hand work to an agent.** `/agent reviewer
  inspect the source code of the game` runs the `reviewer` agent the way
  `/delegate` does. `/agent reviewer /review-website` gives it a skill to
  run, and is refused before anything runs if that agent's file does not
  allow the skill (before, the agent got the skill name as text, could not
  load it, and nothing said why). `/agent launch an agent to inspect the
  game`, or `/agent /review-website ...` with no agent named, goes to the
  model as a request to hand the work to an agent, and the model picks one.
  While you type, the first word offers agents and then skills, and the
  second word (after an agent) offers only the skills that agent may load.
  The menu closes when nothing matches, so ordinary words go through as
  the task. In the extension and the CLI.
- **The `/` menu showing agents and skills together no longer highlights
  the wrong row.** Both sections counted from the same row.
- **`/agent` completes again.** Picking `/agent` from the `/` menu now
  opens the agent list at once, and completing an agent's name opens its
  skills at once. Before, both menus stayed shut until you typed another
  character: putting the cursor back after a pick was taken for leaving the
  box, and that closed them. When an agent's skill menu is empty it says
  why: the agent loads only certain skills (and names them), the agent does
  not exist, or no skill matches.

### Task board

- **The Board tab lists every board, and copies between them.** Its left
  column now has Boards: this conversation's, three drafts, the board of each
  of the workspace's ten newest conversations, and the boards saved in
  Memory. Pick one to see it. This conversation's board and the drafts are
  changed in place; the others are shown as they are, and can be copied.
  "Copy to…" puts a board's tasks on this conversation or a draft, and asks
  Add or Replace when that board has tasks; Replace on this conversation
  waits until the model stops working, Add works any time, and the model is
  told what changed either way. "Save to Memory" keeps any board for later,
  and a board saved there can be deleted. Each draft can start the next new
  conversation. A board made in an
  earlier conversation is never lost: it is under Recent conversations.
- **Copying or loading a board keeps every dependency.** The copy lists
  each task after the tasks it waits on, so a check planned before its fixes
  still waits for them. A pipeline run's own task (`▶ manic_miner #1`) is not
  copied as work to do.
- **The Board tab's reply closes with ×**, and a long one (a copy lists
  every task) scrolls within a few lines instead of taking half the tab.
- **A task can wait on more than other tasks.** `task_update` and
  `task_plan` take `gate`: what the task waits on besides its dependencies.
  `human:<what you must decide>` opens when you answer a question that names
  the task, or the gate, or when it is the only one waiting. `timer:+30m`
  (or a time) opens when the time passes. `commit:<sha>@<branch>` opens when
  the branch contains the commit. `run:<agent>` opens when that agent's run
  ends, and `command:<id>` when a background command exits. `gh-pr:` and
  `gh-run:` open when a pull request is merged or a GitHub run succeeds; they
  are checked when the board is looked at, through `gh`. An active task given
  a gate waits, so the next task can start. When a gate opens, the model is
  told, with what became ready. A gate that can no longer open (the run
  failed, the PR was closed) is said once and stays until it is removed.
- **Links between tasks.** `link` takes "discovered-from T3", "related T4",
  "caused-by T2", "supersedes T3" and "duplicate-of T3", as well as URLs,
  commits and files. "supersedes" cancels the old task and moves what waited
  on it to the new one; "duplicate-of" cancels the duplicate the same way.
- **One agent's task is not taken by another.** A teammate that starts a task
  holds it; another agent's change to it is refused while the holder's run
  is going, unless it sends `force: true`, which is noted on the task. A
  claim ends with its run. Your own changes from the panel are never
  refused.
- **Teammates work the same board.** With agent teams on, `team_task`
  reads and writes the conversation's task board instead of a list of its
  own: a task a teammate creates or claims is a `T<n>` in `task_view` and in
  the task panel, and a task planned with `task_plan` can be claimed with
  `team_task`. A teammate's run starts by being told the tasks it holds or
  may claim, and is asked once, before it ends, to complete or block what
  it still holds; if it does neither, the task goes back on the board and
  the lead is told. When a close makes a teammate's task ready, the
  teammate gets a mailbox message. The lead is told when a plan's first
  tasks can run side by side, and, while waiting on runs, which ready tasks
  nobody holds. A delegated agent's answer opens `run:<name>` gates; an
  agent started in the background opens them when its report arrives.
- **Saved plans (task templates).** A plan worth repeating is a JSON file
  in `.cerebriline/task-templates/` in the workspace (versioned with it) or
  in your home folder. `{{name}}` in it is filled when it is used. The model
  puts one on the board with `task_plan {"template": "release", "vars":
  {...}}`, and the field is offered only when a template exists, so a
  workspace without any pays nothing for it. From the task panel you can
  start from a saved plan, or save the current board as one (cancelled
  tasks, run ids, timers and commits are left out; `human:` gates are
  kept).
- **When a run looks stuck on a task, the model is told which task.** The
  struggle detector's message now names the active task and asks for what
  failed to be noted on it, and for the task to be split or given a
  `human:` gate.
- **A `task_progress` checklist a model sends out of habit is no longer
  read.** No model had sent one since 4.100.292: none in the phase 3 test,
  and none in six days of logs.
- **`task_view mermaid`** returns the board as a Mermaid flowchart: subtasks
  inside their parent, dependencies and links as edges, gates as their own
  nodes. The task panel's Graph tab draws the same chart.
- **More in the task panel.** A task shows what it waits on, with
  **Resolve** to open a gate yourself and **Remove** to drop one; its links,
  with a task link opening that task; its files, which open in the editor;
  and **Show where it was planned**, which scrolls the chat to the call that
  created it (for tasks planned from this version on).
- **`/tasks` in the CLI** prints the conversation's task board.
- **A plan says what each task needs, not the order of the list.** The
  board's rules, `task_plan` and the plan-first asks said to give `depends`
  "for the order", and models chained independent steps one after another.
  `depends` is now asked for only where a task needs another finished first,
  so independent tasks show as ready side by side.
- **With agent teams on, a plan can give tasks to teammates, and they start
  by themselves.** Each task in `task_plan` can name a teammate in `to`. As
  soon as what the task depends on is done, the teammate starts it in the
  background, with the task, how it is checked and what the tasks before it
  came to. The lead is told when it starts and when it closes, with its
  outcome. A teammate takes one such task at a time; one that does not exist
  yet starts its tasks once it is spawned. In tests, a model told in the tool
  to hand tasks out did so in 1 run of 10: the choice is now made once, in
  the plan, and the task graph does the scheduling. Nothing starts in Plan
  mode.
- **`/tasks` and `/pipelines` in the CLI's command palette** (Option+J and
  Option+E).

- **The Board tab does what the model can do to a task.** Pick a task:
  Start, Done, Cancel or Reopen it and Delete it from the top of the
  inspector; edit its description; set its priority or put it off for
  later; add the tasks it waits for (type an id or title and pick it) or
  remove one; add steps under it; add a gate, with what a gate can wait on
  offered as you type, and Resolve or Remove a gate. On the canvas, drag
  from one task to another to make the second wait on the first, and
  delete an edge to drop that dependency (or the gate it comes from).
- **Load and Export a board.** Load… adds tasks to the board shown (the
  open conversation's, or the draft) from a board saved in Memory, a saved
  plan, or a file; the draft asks whether to add them or replace its tasks.
  They come in as a fresh plan: order, steps, priority, acceptance, and
  the `human:` and use-pipeline gates. Export… writes the board to a JSON
  file that Load reads back.
- **You can delete a task.** Only you can; the model still cancels. A task
  goes with its steps, the tasks after it stop waiting on it, and the model
  is told. A task a running teammate or pipeline run holds is refused until
  that run ends.

### Pipelines

- **Pipelines are no longer marked preview.** The switch is Settings >
  Features > **Pipelines**, still off by default.

- **"+ New" starts a pipeline from a copy of another.** It offers "Empty" or
  "A copy of …" for each saved pipeline, with its steps and whether it is
  approved. The copy gets the name you give it and keeps its source's
  approval: a copy of an approved pipeline is approved, a copy of one
  waiting for approval waits too.

- **Open Board: the board, your pipelines and their runs in an editor tab.**
  Run **Cerebriline: Open Board**, press **Open board** under the task
  panel, or use the button in a pipeline file's title bar. The tab draws the
  conversation's task board, or a pipeline, as cards in columns left to
  right, with its dependencies, gates and branches; a run's cards show how
  each node did, and the edges show which branch it took. Click a card for
  its details: a node's fields, output and journal, or a task's acceptance,
  gates and notes. A run also has a Run monitor (a timeline per node),
  Activity (its journal) and a Report to copy or save as Markdown. The tab
  follows the files as runs progress.
- **Edit a pipeline in the Board tab.** Add a step from the palette above
  the canvas (click it, or drag it onto the canvas), wire steps by dragging
  from one card's handle to another (a branch has one handle per outcome),
  and delete a step or a wire with Delete. Pick a step to edit it as JSON in
  the inspector, or edit the whole pipeline in the Definition tab. Edits
  stay a draft, checked as you go, with the problems listed above the
  canvas. **Save** writes the file and approves it as your version.
  **Discard** drops the draft. If the file changed while you were editing,
  the save is refused rather than overwriting the change.
- **Approve or reject what the model proposed, against what you approved.**
  When the model has changed a pipeline, the bar above the canvas says so.
  **Changes** shows the change line by line against the approved version,
  and lists the versions kept. **Approve** approves the version on screen.
  **Reject** puts the approved version back in the file, and the model is
  told if it sends the rejected version again. Versions are kept under
  `.cerebriline/pipelines/versions/`.
- **A board as a pipeline, and a pipeline as a plan.** **Save as a
  pipeline** on the conversation's board turns each task into an agent step.
  An acceptance item that is just a command (`` `bun test` passes ``)
  becomes a check after the task, and a `human:` gate becomes a wait before
  it. You read the pipeline and approve it before it runs. **Save as task
  template** on a pipeline does the opposite: its steps become a saved plan
  that the model works through itself (`task_plan {"template": …}`), with
  checks as acceptance items, approvals as gates, and the pipeline's inputs
  as the plan's variables.
- **Change a task from the Board tab.** Pick a task's card to start it,
  close or cancel it, rename it, add an acceptance item, a gate or a note,
  or tick its acceptance items, as in the task panel.

- **Workflows the model writes and runs in the background.** Turn on
  Settings > Features > Pipelines (off by default) and the model gets a
  `pipeline` tool. It writes a pipeline as a file under
  `.cerebriline/pipelines/`: steps that call tools or run commands, set
  values, branch (`if`, `switch`), merge, loop over a list, wait for a time,
  a commit, a PR check or another task, ask you to approve, or run a check.
  Steps can also hand a task to a sub-agent or a configured agent (reading
  its answer as JSON if asked), fan work out to a swarm, call a web
  endpoint, or run another pipeline. Steps run in parallel where they do not
  depend on each other.
- **Nothing runs until you approve it.** A saved file is a proposal.
  Approve it in the Board tab, or run **Cerebriline: Approve Pipeline**
  from the command palette and approve the file it opens. Any later change
  to the file needs approving again. The model cannot approve its own pipeline. Each command
  and tool inside a run is still asked for under your auto-approve
  settings, as if the model had called it directly.
- **Runs live on the task board.** A run holds its task until it ends and
  the model is told when it does. An approval step shows as a gate on that
  task: **Resolve** approves and removing the gate rejects. A run is
  journalled under `.cerebriline/pipeline-runs/`. A run cut off by a reload
  is picked up when its conversation is opened again. A stopped or failed
  run can be resumed (`pipeline resume`) from where it was, or run again
  from one step (`pipeline rerun`), reusing what the steps before it
  produced.
- **When a step fails.** A step can be retried (`retry`, with a growing
  wait), let the run go on with the error as its result, or send the error
  down a branch of its own (`onError`). A pipeline can name another to run
  when it fails (`onFailure`), given what failed. A web request asks you
  first, every time, unless all tools are auto-approved.
- **The model can wait for a run without `sleep`.** `pipeline wait` returns
  when the run ends (or after a timeout, 10 minutes by default). Before,
  a model whose remaining work waited on a run had only the shell to wait
  with, and slept for a minute at a time.
- **`pipeline test`** runs a pipeline without approval but refuses any step
  with a side effect, such as a push, a write, an agent or a web request,
  unless that step is pinned to a stand-in result. Waits open at once, and
  `until` stops the test after a chosen step.
- **Per model.** Each provider's Tools section has a `pipeline` switch (on
  by default) for models that cannot handle pipelines. It shows as off, with
  the reason, while the feature is off.
- **CLI:** `--pipelines` or `CLINE_PIPELINES=1` turns it on, and
  `/pipelines` lists pipelines, approves one (`/pipelines approve <name>`)
  and lists runs (`/pipelines runs`).
- **Retry, Skip, Re-run and Stop from the Board tab.** Pick a step of a run
  in the inspector. A step that failed can be retried (the run resumes and
  the step runs again) or skipped (it counts as done, what it was given goes
  on to the next steps, and the run resumes; a step that picks a branch,
  such as an `if`, is not skipped). Any step of a finished run can be re-run
  from: a new run starts that reuses what came before that step, and the
  Board tab moves to it. A run that is going can be stopped. Each asks you
  first, acts through the conversation that started the run (open it if it
  is not the current one), and the model is told what you did.
- **Open Board** is a button in the chat's title bar, so the Board tab opens
  without a task panel to start from.
- **Start from your own board.** With no conversation open (a new chat),
  the Board tab is a draft board: add tasks with **Add task**, then set
  each one up from its inspector (acceptance, gates, a pipeline to use).
  **Start a conversation with this board** hands it to the next conversation
  you start: the model is told it is your plan and works from it. The draft
  stays until a conversation takes it, across reloads, or until you discard
  it. With a conversation open, **Add task** adds to its board.
- **New pipeline** (**+ New** beside Pipelines) asks for a name and saves
  a one-step pipeline as yours, ready to edit in the Board tab.
- **A task can be done by a pipeline.** In the Board tab, pick a task and
  choose **Use pipeline**. The task is not held back by it: when the model
  starts the task (or it starts on its own after the task before it), the
  model is told to run that pipeline for it. Once the run starts the task
  waits on it, and comes back to the model when the run ends. The model can
  give a task a pipeline the same way, with the gate
  `use-pipeline:<name>`. A run started without naming a task goes to the
  one task that uses that pipeline, when there is exactly one.
- Pipelines suit cloud models or a 27B-class local model; a small model
  writes them poorly.
- **A form for each pipeline step, with help on hover and completion.** Pick
  a step on an editable pipeline: the inspector shows its type's settings
  as labelled fields (the JSON stays one tab away). Hover a label for what
  it does. Tool, agent, pipeline and gate fields offer what exists as you
  type (the conversation's tools by name, the configured agents, the
  workspace's pipelines, what a gate can wait on); "After" offers the other
  steps and the outputs of branching ones (`check.true`); and inside
  `{{ … }}` the field completes `$vars.<input>`, `$node.<step>.stdout` and
  the rest, and the functions, each with what it means. Apply says what is
  missing or not JSON instead of applying.
- **A run no longer adds a task of its own to the board.** A run for a task
  (one that uses the pipeline, or named with `task`) acts on that task: its
  approvals and waits ask there, and the task moves on when the run ends. A
  run with no task puts a task on the board only while it waits for your
  approval or answer, and takes it off when it ends. Every run is still
  listed under Runs in the Board tab. Before, every run added a `▶ Name #N`
  task that stayed, and a run for a task made two.

### Settings

- **Maximum terminals (default 5).** Cerebriline closed terminals it could
  not use, but a command that keeps running, such as a dev server or a
  watcher, holds its terminal until it exits, so terminal windows could
  still pile up over a long session (#56). Settings > Terminal > Maximum
  terminals now caps how many a window holds; 0 turns the limit off. At the
  limit, Cerebriline closes its least recently used idle terminal to open a
  new one. When every terminal is busy, it runs the command as a background
  process with no terminal, and the result says that it did. It never
  stops a running command to make room. Terminals that Cerebriline stopped
  following but left open (an ssh session, a command you took over) count
  towards the limit.

### Fixes

- **A resumed conversation shows its task board again.** The board was
  saved with the conversation and the model got it back on resume
  (`task_view` listed it), but the task panel and the Board tab said "No
  board yet": a reopened conversation is rebuilt from its transcript, which
  does not hold the panel's board, and a resumed session did not announce
  the board it reloaded. Both now show it, from the moment the conversation
  opens.
- **"Save as task template" is "Make a task plan…", and refuses an empty
  one.** It turns a pipeline's working steps into a task plan for a board
  (Load… → A saved plan), and a pipeline of only checks (manic_miner's one
  check) was saved as a plan with no tasks. It now says why there is nothing
  to make tasks of.
- **`/delegate` and `/agent` say when no agent is set up.** With no agent
  file in the workspace's `.cline/agents` or your `~/.cerebriline/agents`,
  their menus showed nothing at all, which looked like completion was
  broken. They now say no agent is set up and that you can create one under
  Customize → Agents (or ask the model to). `/agent` still lists the skills
  under that line, and an `/agent` name that is not an agent says so too.
  Escape closes the message.
- **An agent you add works in the open conversation, without a reload.**
  `/agent` and `/delegate` read the agents from when the conversation's
  session started. So the first agent made in Customize → Agents with a
  conversation open was not offered, and `/agent Reviewer /` offered no
  skills, until the window was reloaded. They now read the agent files each
  time, so an agent you add or edit is offered and runs at once. The model's
  own list of agents still updates in the next conversation: it is part of
  every request, and changing it mid-conversation would make the model read
  the whole conversation again.
- **A running agent's transcript is saved as it works (#118).** An agent's
  transcript was written only when it ended, so a report taken while it
  worked showed it running with no messages (Chris's `docker-deploy`, at its
  18th turn), and a window closed under it lost everything it had done. It
  is now written after its turns, at most every few seconds, and its end
  writes the final one.
- **An agent on another Ollama model now gets that model's context window
  (#118).** When a configured agent, a spawned agent or a teammate named a
  different model on the same Ollama provider as the session, it inherited
  the session's model list, which says nothing about that model. Ollama
  was still sent a window (the model's declared `num_ctx`, its published
  window for a cloud model, or 32,768), but the agent itself saw no window
  at all. Its output was left uncapped and compaction never fired, so the
  conversation grew past what the model could hold. The agent now records
  the same window it sends, after asking Ollama for the model's declared
  one first.
- **`task_done` sent as a tool of its own now closes the task (#118).**
  `task_done` is a field on `editor`, `apply_patch`, `run_commands` and
  `check_file`, but a model sometimes called it as a tool, and the call
  was rejected as unavailable. `task_update` now answers to that name. The
  tool list offered to the model is unchanged.
- **`task_update` no longer drops fields sent beside `updates` (#118).** A
  model sent `{status: "done", task_done: "T1: …", updates: [{id: "T1"}]}`.
  The `status` and the `task_done` text outside the list were dropped, and
  the reply said there was nothing to change. Fields beside a single
  update now go into it, and a field set inside the update wins. Beside
  several updates, the reply names the stray fields and asks for them
  inside the right update. `task_done` on `task_update` closes the task it
  names, with its text as the outcome. If it names no task, the reply asks
  for the id.
- **A failed compaction summary now logs its reason.** The extension's
  log keeps only the message text, so "Compaction summarizer call failed"
  never said why. The attempt number and the error are now in the message.
- **A long line no longer blocks every edit through it.** `read_files`
  shows at most 2,000 characters of a line, and the editor refuses an edit
  that would overwrite characters the model was never shown, so that a
  model retyping a long line cannot silently lose its end. But every read
  cut the line in the same place, and the refusal offered only a column
  edit or `old_text`, neither of which fits a rewrite of a whole block.
  In one session a model rewrote lines 29-768 of a file, re-read the file
  in chunks, and was refused four times over one 3,745-character line.
  Now a line read by itself (`start_line` and `end_line` both its number)
  is shown whole, up to 20,000 characters, and the read that cut the line
  names that read. Naming it was not enough: in a later session a model
  was refused three times over one 3,672-character line and never read it
  by itself. So the editor's refusal now carries the part of the line the
  model has not seen, and that part counts as read: sending the same edit
  again goes through. A refusal carries at most 20,000 characters across
  the lines it names. A line longer than that is still cut, and the
  message says to grep for the rest.
- **When one edit fixes a file's brackets, the scan now says so first, and
  it finds the right one more often.** After an edit leaves a script that
  does not parse, Cerebriline scans the brackets and offers an edit that the
  parser has checked. When that edit makes the whole script parse, the
  scan's first line now says so and gives the exact `editor` call. In one
  session a model quoted the error on either side of that offer twice,
  missed the offer, and broke a correct line by hand. The search also used
  to look only three lines above where the parser stopped. When the parser
  stops on a closing `}` that lines up with the line that opened its block,
  the spare one is somewhere inside the block, so every line of the block
  is now searched, and deleting that well-placed `}` is offered last. In
  the same session the scan had offered deleting the `}` that ended
  `function update()`. The script would have parsed, with six lines of
  `update` left outside it.
- **An `editor` call that asks for a revision now points to
  `restore_file`.** A model that sent `editor` with `revision: "original"`
  to put a file back was told only that `text` was missing, and its run
  ended there. The refusal now says that `editor` takes no revision, and
  that `restore_file` with that revision puts the file back (or
  `read_files` with it, to look first).

## [4.100.298] — 2026-11-25

### Fixes

- **A Cerebriline panel that does not load now says why, and offers the
  fix.** "Error loading webview … Could not register service worker:
  InvalidStateError: The document is in an invalid state" comes from VS
  Code's own webview cache (the `Service Worker` folder in VS Code's user
  data folder), which can go bad after an update. Cerebriline was never told
  about it; the panel just stayed empty. When the panel has sent nothing 25
  seconds after it was opened, Cerebriline now writes that to its log and
  offers **Clear Cache and Restart VS Code** or **Reload Window**. Clearing
  closes every VS Code window (unsaved files are asked about as usual),
  deletes that folder once VS Code has exited, and starts VS Code again;
  VS Code rebuilds the cache by itself, and the next start writes what was
  done to the Cerebriline log. If the clearing script cannot be started,
  VS Code stays open and says so. The same fix is in the command palette as
  **Cerebriline: Clear VS Code's Webview Cache and Restart**.

## [4.100.297] — 2026-11-24

### Fixes

- **The model list fills in when a server that was down comes back.** On an
  opencoti, llama.cpp or other OpenAI-compatible provider whose server was
  not running when Settings opened, Model ID stayed a plain text field after
  the server came up, even with the status dot green; switching to another
  tab and back was the only way to get the model dropdown. The list is now
  asked for again when the status dot answers ready (pressing the dot fills
  it at once), and every 15 seconds while it is empty and the panel is
  visible; when that finds the server back, the dot turns green by itself.
- **No more "check the file" after the file was just checked.** At the end of
  a run the harness could ask, twice, for `check_file` on a file the model
  had just checked. One earlier edit had named the file with doubled
  backslashes (`c:\Users\\manni\\…`), which Windows opens as the same file
  but the reminder kept as a different one, so no check of the plain path
  ever cleared it. Repeated separators now count as one.
- **The profile list opens at the loaded profile.** With many API
  configuration profiles, the picker opened at the top and the ticked one had
  to be scrolled to every time. It now opens with the loaded profile
  highlighted in the middle of the list, and the arrow keys move from there.

## [4.100.296] — 2026-11-22

### An xOllama server with several Ollama Cloud accounts is used to its size

- **The automatic cap follows the server's account pool.** An xOllama build
  with several ollama.com accounts (`cloud_accounts_v1`) serves cloud models
  through all of them, some at the same time. Cerebriline capped cloud
  requests by the plan of the account the server is signed in as (3 at once
  on Pro), so against a server with three Pro accounts taking requests it
  stopped at 3 while the server could serve 9. On such a server the cap is
  now the server's own count of what it can serve right now, read from
  `/api/xollama/cloud` (`parallel_now`), shared by every session, agent and
  side call using that server. It is read again every minute, and at once
  after a 402 or 429, so an account that runs out lowers the cap for the
  next request. Delegated agents get the same number, and a profile's
  **Parallel sessions** can still only lower it.
- **When no account can take requests** (each has reached its usage limit
  or is signed out), a request is no longer held on this side: it goes to
  the server, whose answer says so and, after a usage limit, when the first
  account is back; the agents log says the same.
- Checked live against an xOllama server with a real Ollama Cloud account:
  the cap came from the pool, a lowered pool was followed within a minute
  without a restart, and a signed-out pool's error reached the user at once.
- The Ollama provider, and an xOllama without the feature or without a pool,
  keep the per-account cap as before. When the server has a local API key,
  the pool is read with it.

## [4.100.295] — 2026-11-22

### Find a skill from the chat box

- **`/skill` followed by words finds a skill.** Start a message with `/skill`
  and type words from the skill's name or description: the menu above the
  chat box lists the enabled skills that have every word, in any order and
  any case, with their descriptions. The arrows move through it, and Enter
  or Tab (or a click) replaces `/skill …` with the skill's command, for
  example `/docker-compose-deploy `, ready for the request. With nothing
  matching it says so, and Enter does nothing rather than send a `/skill`
  no skill answers to. Escape closes it. It works the way `/delegate`
  offers agents.
- **Skills are in the `/` menu.** Typing `/` lists the enabled skills under
  **Skills**, after the other commands, and a skill matches anywhere in its
  name: `/deploy` finds `docker-compose-deploy`. A skill typed in full is
  highlighted as a command, like a workflow.
- A skill switched off on the Skills tab is not offered by either. What
  happens on sending is unchanged: the message keeps the typed
  `/<skill-name>`, and the model loads that skill with its skills tool.

## [4.100.294] — 2026-11-22

### Find a skill or a profile in a long list, and rename a profile in place

- **The Skills tab has a filter** ([#116](https://github.com/mann1x/cline/issues/116)).
  Type part of a skill's name or description and every group shows only the
  skills that match, every word in any order and any case. A collapsed group
  with a match opens by itself, a group with none drops out, the group
  heading says how many of its skills match, and Escape or the clear button
  brings the full list back.
- **The API configuration profile picker filters as you type.** It is a text
  field now instead of a dropdown: it shows the loaded profile, and clicking
  it opens the full list with that name selected, so typing replaces it and
  narrows the list. The arrows move through it, Enter loads the highlighted
  profile (or the only one left), and the loaded profile has a check mark.
  Picking a profile over unsaved changes still asks first, as before.
- **Rename a profile from its right-click menu.** Right-click the picker, or
  any profile in its open list, for **Rename…**, **Copy name** and
  **Delete…**; the context-menu key and Shift+F10 open the same menu.
  Renaming used to take "Save as…" under the new name and a Delete of the old
  one. Every tab that has the profile loaded keeps it loaded under the new
  name, and so do the Memory panel's query expansion and the Library's image
  profile when they use it. A name another profile already has is refused.
  Agents name a profile in their own files, which a rename does not edit; the
  rename row lists any agent that names the old profile so it can be updated
  on the Agents tab.

## [4.100.293] — 2026-11-22

### The browser tool: pick the browser, and it starts when Chrome does not

- **Test a page in another browser.** The `browser` tool has a new
  `list_browsers` action. It lists the browsers this machine can open a page
  in: Chrome, Microsoft Edge, Brave, Firefox and Chromium, wherever each is
  installed (Brave's per-user install on Windows included), plus VS Code's
  integrated browser when it is available. `open` takes an optional
  `browser` with one of those ids, so the same page can be checked in Chrome,
  then in Firefox, then in Edge. Naming a different browser than the open one
  closes it and starts the one named. Each result names the browser that
  rendered it. Firefox is driven over WebDriver BiDi with the same console,
  error, screenshot and click reporting as the others. A browser named that
  is not installed is an error that lists the installed ones; nothing else is
  started in its place.
- **A Chrome update no longer breaks the browser tool.** Chrome stages an
  update while it is closed and installs it the next time it starts, then
  restarts itself. When the browser tool was that next start, the process it
  launched exited at once and the tool reported "Failed to launch the browser
  process!" (seen twice in one day on a machine where Chrome is never opened).
  The tool now checks for this: if the browser installed an update during the
  start, it starts it again. If an update is waiting and could not be
  installed, you are told how to finish it: close every window of that
  browser, including one running in the background, and start it again.
  Started from VS Code, Edge restarts itself on every start even with no
  update, and failed the same way; the tool now attaches to the restarted
  browser instead of reporting a failure, for any Chromium browser that does
  this. This covers every browser on the list, and the CLI as well as the
  extension.
- **The other installed browsers are the fallback.** When Chrome (or the
  browser set in the browser settings) does not start, the tool tries Edge,
  then Brave, then Firefox. The bundled Chromium is downloaded only when no
  browser at all is installed; before, it was downloaded whenever Chrome was
  missing, even with Edge on the machine.
- **VS Code's integrated browser is the last fallback**, and can be asked for
  by name (`vscode`). It is the browser built into VS Code 1.110 and later,
  the one VS Code's own agent uses, and it needs `chat.agent.enabled` and
  `workbench.browser.enableChatTools` (both on by default). Screenshots,
  clicks at a point, typing and scrolling work there. Console errors,
  warnings, uncaught page errors and failed requests are reported, but plain
  `console.log` lines are not. VS Code asks before it opens a page or clicks,
  unless you allow those tools in **Chat: Manage Tool Approval**. The page
  opens in an editor tab, which stays open after the tool closes the browser.
- **You are told, the model is not.** Every step down (retry, another
  browser, VS Code's browser) is a warning notification for you, or a line on
  stderr in the CLI. The model gets the page it asked for as before.

## [4.100.292] — 2026-11-21

### The task graph replaces the checklist

- **The task board is on for everyone, and the checklist is gone.** The
  checklist added an optional `task_progress` parameter to every tool, a
  `task_progress` tool, a reminder every six calls and a close-out guard. The
  parameter alone cost about 2,320 prompt tokens on every request (phase 0,
  15 tools, qwen3.6 27b), whether or not the model used it. All of that is removed, along with the Task
  Checklist and Task Graph (preview) switches in Settings → Features and the
  checklist panel under the context window. The task graph (`task_plan`,
  `task_update`, `task_view`, and `task_done` on the calls that finish work)
  is now the only plan, with its board under the context window.
- **Old conversations keep their plan.** A conversation from before the graph
  is resumed with its last checklist imported onto the board, as before.
  Its old checklist rows are no longer drawn.
- **A model that still sends `task_progress` loses nothing.** A model trained
  on the old shape, or a custom template that still asks for it, may keep
  sending the field. It is advertised nowhere, but it is read off the call:
  an item whose title matches a task updates it (a ticked box closes it, an
  unticked one never reopens a closed task), and any other item becomes a new
  task. The model is told once to use the board instead, and every send is
  counted in the log (`[task-graph] habitual task_progress send #N`), so we
  can tell when the reader is no longer needed.
- **CLI:** `--task-progress` and `--task-progress-interval` are removed.
  `--task-graph` is still accepted and changes nothing, since the graph is
  always on. In the SDK, `taskGraph.enabled: false` still turns it off for a
  host that wants no board; the `taskProgress` session option is removed.
- **Templates:** the `# tool: task_progress` section is removed from every
  shipped template. The template sync now also removes sections for tools
  that no longer exist, in `default.md` and the family templates alike.

### Fixes

- **Requests to Ollama Cloud now respect your plan's concurrency, across the
  whole account** (issue #115). An ollama.com plan runs a fixed number of
  requests at once: 3 on pay-as-you-go and Pro, 10 on Max and Team. Requests
  past that wait in Ollama's queue, and once the queue is full they are
  rejected. Nothing capped how many we sent, so a lead that spawned several
  subagents on a cloud model could leave them waiting or retrying, and the turn
  never finished. Now every cloud-model request through an Ollama or xOllama
  provider takes one of the account's slots and gives it back when its response
  ends. The account is read from the server's sign-in, so the lead, every
  subagent, the expert and side calls such as compaction share one count, even
  across several Ollama and xOllama servers signed in as the same account. A
  request past the allowance waits in Cerebriline, where it can be cancelled,
  and the log says so. The number of subagents allowed at once on a cloud
  model also follows the plan: a profile's parallel-session count can lower it
  but never raise it, and with none set the plan decides instead of 1. Local
  models, servers that are not signed in, and plans this build does not know
  keep the previous behaviour. Each VS Code window counts on its own.

- **Gemma 4 on an opencoti (llamafile) server failed every request with the
  task graph on**: HTTP 500 "map: filter-mapping not implemented", before
  anything was generated. `task_update` declared its `check` and `uncheck`
  items as `type: ["integer", "string"]`; Gemma 4's canonical chat template
  renders a list type in that one place with `map('upper')`, which the
  server's template engine does not implement. They are declared with
  `anyOf` now, which renders, and a test walks every built-in and task-graph
  tool schema so the shape cannot come back. In 4.100.289 to 4.100.291, with
  the task graph preview on; the Ollama provider was not affected (it renders
  Gemma 4 with its own renderer). Found and narrowed down by the backup_models
  session.
- **The same shape from any other tool, MCP servers included, is rewritten on
  its way into a request.** A tool schema can come from an MCP server, which
  is not ours to edit, and one with a list type on an array's items would hit
  the same 500. Every request now carries each tool's schema with that list
  said as `anyOf`, which means the same thing. Whether a schema needs it is
  known from the schema itself: one check per tool, cached, and a schema
  without the shape goes out exactly as it was. A rewrite is logged once per
  tool ("Tool schema for <name>: list types on array items rewritten as
  anyOf"), so a server that sends the shape shows up in the log.

### Plan mode

- **Plan mode no longer pushes the model into acting.** On pandorum
  (gemma4-26b-agentic) a plan-mode run presented its plan and asked "Please let
  me know if you approve this plan", and two act-mode nudges answered it: the
  task board's "close these tasks, or do them now", and "you described the
  next step instead of taking it; emit the tool call now". The only call left
  that moved forward was `switch_to_act_mode`, and the model switched itself
  and started editing. In plan mode now:
  - a run that has looked at something and ends without a tool call is asked
    once to put the choice to the user, with `ask_question` where it has it:
    switch to act mode and carry out the plan, discuss it further, or stop
    there and wait for instructions, and not to call `switch_to_act_mode`
    until the user has chosen;
  - the "you described the next step" nudge stands down;
  - the task board asks for the plan with nothing started, and never asks to
    start, update or close tasks; the run ends on the plan, its tasks open
    for act mode.
- **A plan worth approving.** The next run on pandorum asked properly, but the
  plan was two lines ("Fix syntax error … line 90", "Verify"), and on the way
  the model tried to edit with `sed`. Three things led there:
  - `task_plan` started the first task itself, and "T1 is active now
    (started for you)" was answered with "Okay, I'm starting T1. I will use
    sed". In plan mode nothing is started now, by `start` or on its own, and
    the result says to present the plan and ask the user once it is complete.
  - The board asked for a plan at the 4th call, while the model was still
    unsure of the cause, so the plan was written from a guess. In plan mode
    there is no call-count ask; a run that has looked around and is ending
    with an empty board is asked once to put the plan there, or to keep
    looking if the cause is not found yet.
  - Nothing said what a plan has to contain. The plan-mode instructions (every
    model) now have a section on it: the cause found first; one step per
    change, naming the file and place, what changes into what, and why that
    removes the cause; how each step is checked, ending with the check for the
    whole request; and what is still uncertain. The task board's plan-mode
    start note and the plan-mode `task_plan` description say the same.
- **"Let me know …" is no longer read as an announced action.** It is a
  question to the user, and it was what set off the "you described the next
  step" nudge in that run (it applied in act mode too).
- The Gemma template no longer says not to offer "Switch to Act mode" as a
  question option; it now says that is how plan mode asks how to proceed.

### Task graph

- **The board's rules are in the system prompt.** On pandorum
  (gemma4-26b-agentic) a run ignored the start note and both plan asks, and
  worked 53 calls with no board; its reasoning never once mentioned the plan.
  Everything the board said came as a note on a tool result or a run-start
  note, and no template had a word about it (the checklist's `task_progress`
  section went with the checklist). With the task graph on, the system prompt
  now ends with a short "Task board" section, whatever template built the
  rest: plan before the first change in one `task_plan` call, close a task with
  `task_done` on the call that finishes it, change the plan when the work
  turns out different, and no plan for a request that only needs an answer.
  In plan mode it says the plan goes on the board and nothing is started.

- **The model is told to plan before its first change, at the start.** Every
  plan nudge came after a tool call, and on pandorum gemma4-26b-agentic had
  the fix by its 4th call: in 3 of 4 runs it edited at call 4 or 5 and never
  planned, reading the asks that came with or after the edit as background.
  A conversation with no board now starts with one note, right after the
  system prompt: it keeps a task board, a request that changes files gets its
  plan in one `task_plan` call before the first change, and a task is closed
  with `task_done` on the call that finishes it. A request that changes no
  file needs no plan. Said once per session, about 80 tokens.

- **A new nudge for a plan that has fallen behind the work.** Nothing asked
  for the plan to be kept current while the model debugged: on pandorum
  (gemma4-26b-agentic) the run that planned kept "T1 Rewrite Level class"
  active while the game check failed with a new `ReferenceError` and the model
  read and searched for six calls, because the existing nudges count only file
  changes and passing checks. Now, while a task is active and untouched, a
  command that reports a failure after changes under that task (a nonzero
  exit, an error line, or a check that prints `"ok": false`), or eight calls
  with no board change, brings one note naming the task and the failure: add
  the new problem with `task_plan` or note on the task where it stands, or
  carry on if it is still the same work. Said at most twice per task, the
  second time differently, within the usual three-call spacing; a note or
  any other change to the task starts the count again.

### Prompt templates

- **The shipped templates can no longer go stale.** `default.md` (the verbatim
  record of every tool description) was refreshed only when someone ran a
  script by hand, and that script and its guard test each kept their own list
  of tools, so a tool the runtime adds elsewhere never got a section: the task
  graph's three tools had none in any template. The package build now runs the
  sync and the bundle generator, the test suite runs the same check, and the
  tool list is built from the factories. A tool new to the code gets a section
  in every template on its own: its text in `default.md`, `{{DEFAULT}}` in the
  family templates. Nothing changes for any model today: the three tools
  reached every model with their built-in text before, and still do.

## [4.100.291] — 2026-11-21

### Task graph (preview, off by default)

- **The first file change without a plan is always followed by the ask to
  write one.** The plan nudge comes at most once every three tool calls, and
  that kept quiet the one moment it matters most: on pandorum, gemma4-26b was
  asked for a plan at its 4th call, edited at its 5th, and the "you just
  changed a file and this task has no plan" ask, held back by the spacing,
  never came while the fix went on. The first change of a conversation with
  no plan now gets it at once; it still counts as one of the two asks for
  that situation.

## [4.100.290] — 2026-11-21

### Task graph (preview, off by default)

- **The task panel can change the board.** Open a task to start it, mark it
  done (with what was done, optional), cancel it (with the reason), or reopen
  a closed one; click an acceptance item to tick or untick it; "+ Add task"
  adds one. Each change is recorded as yours (`by: user` in the board's log)
  and the model is told what changed: with the next tool results when it is
  working, or with your next message when it is waiting. It is told once, and
  it does not have to ask. The board can be changed while its conversation is
  running or waiting for you; a conversation reopened from history gets its
  board back with the next message.
- **Save a board to Memory, and start from it later.** With Memory on, the
  task panel's "Save to memory…" saves the board into a memory you pick: the
  open tasks in full, the closed ones with their outcome, a header naming the
  conversation and the time. The Memory panel lists it as a task board, with
  "Use in a new conversation": the next conversation you start begins with
  that board, task ids kept, each task marked as coming from the saved board.
  No tool is involved: the board is filled before the first request, and the
  model is told with that request, right after the system prompt, that the
  conversation starts from a board you saved (which one, its title and when)
  and shown the board. "Keep it updated" (when
  saving, or in the Memory panel) rewrites the saved board a moment after
  each change in a conversation working from it; two conversations working
  from one board each update it, and it records which wrote last.
  "Save to memory…" also works on a conversation reopened from history
  before you send it a message: the board is read from the conversation's own
  log.
- **A saved board is not a note for the model.** Recall, the model's own
  listing and forgetting, merging similar notes and exporting a memory to a
  file all leave saved boards out; only you save, use or forget one.

### Tests

- The tool selection test expected the costs from before `sed` was
  re-measured at 686 tokens and the editor's description was rewritten
  (1,987); it now expects 8.5k of 10.5k, and 686 of 2.7k for the write group.

## [4.100.289] — 2026-11-21

### Editor

- **The editor's body argument is now `text` (was `new_text`).** Gemma 4's
  chat template sorts a tool's arguments by name, so v9-agentic writes every
  call alphabetically (2,280 of 2,314 editor calls), and `start_line`,
  `old_text` and `path` came after `new_text`, behind the long text, where
  they got lost. On pandorum (4.100.277–288) `start_line` was missing from 7%
  of short edits and 18% of edits over 200 lines: 195 calls refused and 1.95M
  characters regenerated. Every argument sorts before `text`, so the long
  text now comes last. `new_text` is still accepted, and older conversations
  and their edit cards read as before.
- **One rule for where an edit goes.** The description gives four forms: lines
  (`start_line` and `end_line`, always both, no `old_text`), text (`old_text`,
  no line numbers), insert
  (`insert_line`), and create (`text` alone, for a missing file). An `end_line`
  past the end of the file means "through the end". The editor still accepts
  `start_line` alone as one line, and `text` alone on a file read in full as
  a rewrite.
- **Large range replacements are refused only when the text is much shorter
  than the range.** Replacing more than 60 lines and half the file without
  `old_text` used to be refused outright. 85% of those refusals carried text
  about the size of the range, and 63 of 86 landed the same rewrite on the
  next call, so the refusal cost a full regeneration and prevented nothing.
  It now applies only when the text is under a quarter of the range's lines.
  The message says how many lines would be dropped.
- Every built-in template's editor section is updated to match.

### Prompt templates

- **`restore_file` and `task_progress` have a section in every built-in
  template.** Both tools reached the model with their built-in description,
  whichever template was in use, because the runtime adds them outside the
  tool list the templates were checked against. automaticum found it by
  comparing the tools a session offers with the template's sections (13 tools
  offered, 11 with a section). Each built-in template now has a section for
  both: `default.md` with the description itself, the family templates with
  `{{DEFAULT}}`, as for most of their tools. A test now builds the tools from
  the same functions a session's tools come from, with every option on, and
  fails when any of them has no section in a template. Mutation-checked: with
  the two tools taken out of the test's list it fails, naming `task_progress`.
- **The `sed` description no longer uses line 90 as its example.** The note
  added in 4.100.286, that `90p` without `quiet` prints the whole file with
  line 90 twice, named the line the manic_miner benchmark breaks. A test
  exists to keep benchmark details out of what the model reads, and it was
  failing on the three templates that carried the sentence. The example is now
  line 12. The note shown after a real run still names the actual lines.
- **The tool selection list shows `sed` at its real cost, 686 tokens** (was
  637). The 4.100.286 note made the description longer and the recorded cost
  was not updated; the test that compares the two had been failing since.

### Task graph (preview, off by default)

- **A task graph can replace the checklist.** Settings → Features → "Task
  Graph (preview)", or `--task-graph` / `CLINE_TASK_GRAPH=1` on the CLI. The
  model plans with three tools: `task_plan` (several tasks in one call, with
  dependencies and acceptance; `#2` names the second task of the same call),
  `task_update` (start, finish with an outcome, cancel, tick acceptance,
  change dependencies) and `task_view` (the board, one task, the dependency
  layers, what is blocked). A task cannot start while a task it depends on is
  open, and a subtask waits on what its parent waits on.
- **A plan sent as broken JSON is refused, with where it breaks.** Models
  sometimes send the list as a string of JSON; one that does not parse (seen
  live: an acceptance item closed with `']"`) is answered with the parser's
  message and the text around the break, and nothing is created. Repairing it
  was tried and read the first task's fields as acceptance items.
- **Nothing is added to the other tools.** With the graph on, no tool carries
  the `task_progress` parameter and there is no `task_progress` tool. Measured
  on qwen3.6 27B: that parameter cost 2,320 prompt tokens on every request
  (+18% on a first request of 12,785), on 15 tools.
- **Fewer round trips.** Every `task_update` was a request of its own, and in
  the phase 1 A/B that took a run's total input from 504k to 741–799k tokens
  (+47 to +59%) for the same score. Two changes cut it. After a plan, or after
  a close with nothing else under way, the next ready task starts by itself
  (29 of 101 updates did only that). And the edit and command tools
  (`editor`, `apply_patch`, `run_commands`, `check_file`) take an optional
  `task_done`, as "T3: what was done and how it was checked": the task closes
  with that outcome, its acceptance ticked, only if the call succeeds; a
  failed call says the task was not closed. The field costs a few dozen tokens
  on those four tools, against 2,320 for the checklist on every tool.
  `task_done` can close several tasks ("T2, T3: …", "T2-T5: …"), and is
  read with the quotes some models wrap it in: 24 of 55 values in the re-run
  came as `"T1: …"`, were refused as naming no task, and were then closed
  again with a `task_update` each. A `task_update` that closes a task as done
  ticks its acceptance too, unless it ticks or unticks items itself; the
  "unticked acceptance" reply it used to give was followed by a request that
  only ticked after 1 in 4 to 1 in 3 closes. A task closed with a
  `task_update` right after a successful edit or command that could have
  carried `task_done` gets one hint, once per conversation, with that reply:
  put `task_done` on the call that finishes the work next time. Measured
  without the hint, requests spent on the board alone fell from 7.8 a run to
  2.8 and a run's median input from 693k to 491k tokens (checklist: 438k),
  scoring 109 of 110.
- **Close-out, pointed at the graph.** A run ending with active or ready tasks is asked twice,
  differently, to close them with an outcome or say why they stay open. There
  is no timed reminder. After a compaction the board is shown to the model
  again.
- **Nudges at the moment they are due, not on a timer.** No plan by the
  fourth call or the first file change: asked for, with the call to make (a
  run that only answers a question is told it can carry on). A change while
  tasks exist and none is active: the ready task it may belong to. Three
  changes under the active task without updating it: close it with what was
  checked, or say where it stands. A test or build passing while a task is
  active: close it with `task_done` on the next call. A close that unblocks
  work: what is ready. Each situation is said at
  most twice, the second time differently, and never more than once every
  three tool calls.
- **The board lives beside the conversation** (`<session>.tasks.jsonl`), one
  event per change, each tied to the tool call that made it. Resuming keeps
  it; a conversation cut back to an earlier message drops what was planned
  after the cut; a fork rebuilds it from the copied history; a conversation
  from before the graph imports its last checklist.
- **The task panel shows the board, read-only:** progress and blocked count,
  the active task, a tree with each task's status (blocked ones say what they
  wait on), details on click, and a Graph tab with the dependency layers.
  Editing from the panel comes later.

## [4.100.288] — 2026-11-20

### Prompt templates

- **Delete your own templates from Settings.** Each global or workspace
  template in **Settings → Features → Prompt Templates** now has a trash
  button. It asks Yes/No before deleting anything. When the file was a copy
  overriding a built-in template (pressing **Edit** on a built-in makes such
  a copy), the prompt says the built-in applies again once it is deleted.
  Until now such a copy had to be found and deleted by hand, and it went on
  overriding every later improvement to the built-in. On one test machine, a
  `qwen.md` copied in September was missing the 20 tools added since.
  Built-in templates cannot be deleted. The extension also refuses any path
  that is not a `.md` file directly inside the global or the workspace
  template directory, including one reached through a symbolic link.

- **Switch a prompt template off.** Each template in **Settings → Features →
  Prompt Templates** now has an **On** checkbox, except `default`, which every
  other template is layered on. Untick it and the models that template
  claimed fall back to the next template that claims them, and in the end to
  `default`. The switch works by name: turning `qwen` off covers the built-in
  `qwen` and any copy of it in your global or workspace templates. To get a
  built-in back from under your own copy, delete the copy with the trash
  button instead.

  The setting lives in Cerebriline's global settings rather than VS Code's,
  so the CLI and anything built on the SDK leave out the same templates. It
  applies from the next task; a running one keeps the template it started
  with. **Generate** follows it too: a template you switched off is no longer
  the starting point for a new one.

### Tool calls

- **A swallowed `start_line` is caught again, also when the text runs into a
  list.** Some Gemma 4 fine-tunes close `new_text` with a backtick, and the
  server's repair then folds every argument written after it into the end of
  the text. 4.100.279 refuses that call and tells the model which arguments
  were lost. It missed a variant where the text stops just inside the next
  argument, as in `` `,start_line:90,task_progress:[' ``. The editor then
  answered that the call had no `start_line`, and the model, which had written
  one, resent the same call four times. Once, `end_line` was lost as well and
  the call read as a replacement of the whole file; only the read check
  stopped it. The refusal now covers this form too and names the argument the
  text stopped inside. Across 19,590 archived editor calls this adds 46
  refusals, all of them broken calls, and keeps every earlier one.

- **`sed` says why a line came out twice.** Without `quiet`, sed prints every
  line of the file, and a `p` command prints its lines once more. So `90p`
  answers with the whole file and line 90 twice, exactly as the system `sed`
  does. Models write `90p` to look at one line, and with nothing to explain
  the double, one read it as a duplicate line in the file and rewrote a whole
  class to remove it. That's five sessions in the archive, every one of them
  `90p`. The output is unchanged, and the result now carries a note: which
  lines appear twice, that the file has them once, and to use
  `quiet: true` (`sed -n`) or `read_files` to see only those lines. The tool's
  description says the same up front.

- **A `sed`, `grep` or `awk` card shows its command line.** It was folded into
  a closed box under the file name, so a card showed the result but not the
  script that made it, nor whether `-n` was set. The card now shows the
  command as it would be typed, flags included: `sed -n 90p`, `sed -i -E …`.

- **A read card shows the lines that were read.** A model sometimes writes
  `end_line` beside the file list instead of on the file:
  `{end_line: 490, files: [{path, start_line: 460}]}`. The tool reads 460-490,
  but the card said "lines 460+", as if it had read to the end of the file.
  So when the editor then refused an edit of 460-522, because 491-522 had
  never been read, the refusal looked wrong while it was right. The card now
  reads the call with the tool's own parser.

- **An edit no longer throws away what the model has read.** An edit that
  changed a file's line count used to drop every earlier read of that file,
  even of lines far from the edit, so the next edit anywhere was refused until
  the model read again. That was 579 refusals across the session archive: the
  largest single cause of "read before editing" retries. Reads now move with
  the lines. Reads above the edit stay, reads below it shift by the change in
  length, and the lines the model just wrote count as read. `sed -i` and
  `apply_patch` move reads the same way but don't credit the lines they wrote,
  since the model never saw their result. A write from a command or from
  outside the session still drops the reads, because nothing records where it
  changed the file.

- **A refusal for unread lines says which lines were read.** When the reads
  reached only part of an edit, the refusal blamed "an edit that changed the
  file's length", even when there had been none. It now names the lines the
  reads cover, for example "your reads cover only lines 460-490 of the lines
  460-522 you edit", so the model reads just the gap.

### Settings

- **opencoti and llama.cpp show the values a blank sampling field leaves in
  force.** The fields under **Advanced** used to read "model default" on these
  providers, while Ollama's form showed the model's own values. Cerebriline
  now reads the server's `/props` and shows, in grey, what it applies to a
  request that leaves the field out: temperature 0.8, top_k 64, top_p 0.95
  and so on, after the server's start flags and the model's own metadata. A
  random seed reads "random". A server without `/props` (vLLM, a hosted API)
  is not asked, and its fields keep reading "model default".
- **The Advanced header is as easy to see as Model Configuration.** It had
  been a small caption beneath a section header twice its size. It now uses
  the same size, weight and colour, with the same space above and below.

### Chat

- **The timing line names the server that answered.** Under each request,
  the line ended with "llama.cpp" for an opencoti reply and "Ollama" for an
  xOllama one: it named the format the timings arrived in rather than the
  server. It now says "opencoti" and "xOllama", and so does "reported by …"
  in the expanded rows. A generic OpenAI-compatible server still reads
  "llama.cpp". Reopened tasks get the same label, because the request rows
  rebuilt from history now carry the provider and model that answered.

## [4.100.283] — 2026-11-14

### Security

- **OpenTelemetry updated past the baggage advisory.** `@opentelemetry/core`
  below 2.8.0 parses an incoming W3C `baggage` header with no limit on its
  size or number of entries (GHSA-8988-4f7v-96qf, "Unbounded memory
  allocation in W3C Baggage propagation"). The extension bundled four copies
  of it, three of them on the old 1.x line that its own telemetry still used,
  and the SDK packages on npm pulled in 2.6.1. Both now use the 2.12.0 line:
  one copy for the whole tree, which counts entries and total size while it
  parses. The extension's telemetry moved from the 1.x API to 2.x with it.
- **`@ai-sdk/provider-utils` 5.0.0 is gone** (GHSA-866g-f22w-33x8,
  "Uncontrolled Resource Consumption"). It came in through Langfuse's AI SDK
  integration, which pinned an old `@ai-sdk/otel`; that integration now
  matches the other Langfuse packages at 5.10.1 and uses the one already in
  the tree.

### Telemetry

- **OTLP headers now reach a gRPC collector.** With the protocol set to
  `grpc`, the OTLP headers set in Cerebriline's telemetry settings or in
  `CLINE_OTEL_EXPORTER_OTLP_HEADERS` (an authorization header, for example)
  were dropped by the exporter with only a warning in its own log, so a
  collector that required them refused the exports. They are now sent as
  gRPC metadata, which is what OTLP headers mean over gRPC; where the
  standard `OTEL_EXPORTER_OTLP_HEADERS` sets the same header, the configured
  one wins and it is not sent twice. HTTP exporters sent them already and
  are unchanged.

## [4.100.282] — 2026-11-14

### Chat panel

- **Thinking with code in it fits the panel again.** A thinking block that
  quoted a long line of code, a fenced block or a numbered listing, took
  that line's width as its own, so every paragraph in it, not only the code,
  ran off the right edge of the panel and could not be read. The block now
  stays as wide as the panel: prose wraps, and only the code scrolls
  sideways inside its own box.

### Tools

- **The editor says when an edit gave a JavaScript class a second method of
  a name it already had.** A model meaning to rewrite one method sent the
  edit to the line above, which held another: that method was gone, the
  class now had two of the one it meant, and JavaScript runs only the last
  of them, so the rewrite never ran. Nothing reported it, since it is valid
  JavaScript. The edit result now names both lines and which one runs.
  It is a note, never a refusal, and it only states what it has proved:
  the engine itself confirms both are methods of the same class, the line
  is one this call wrote, and the lines it replaced did not hold the name.
  When any of that cannot be proved it says nothing. Replayed over 7,853
  edits from past sessions it spoke 33 times, and TypeScript's own parser
  confirmed every one. JavaScript files and the scripts in HTML pages only:
  TypeScript and Python already report this themselves.
- **A call whose string was closed with a backtick is now refused for
  what it is.** Gemma 4 models sometimes close a string argument with a
  backtick instead of its delimiter. Ollama's parser then closes the string
  at the end of the call, so `start_line: 337`, which the model did write,
  arrived as the last characters of `new_text`. The editor said, truthfully,
  that the call had no `start_line`; the model, which had written one, sent
  the same call again, five times in a row. Such a call is now refused before
  it runs, with the tail quoted and the argument it swallowed named. Across
  past sessions this shape is 104 of 19,023 editor calls, and before the
  editor refused an `end_line` without a `start_line`, 21 of them replaced a
  whole file with one line. Checked against all 19,023: every refusal is one
  of those calls.
- **An edit that quotes text the file holds is no longer refused for want
  of a read.** The read check exists to make sure an edit is not built on
  text the model has not seen; an `old_text` that is in the file right now
  shows it has. Such an edit now goes through even when the file was never
  read, or changed since it was read, and the replacement still changes only
  the text it matched. A line-range edit, which carries no text to prove
  anything, still needs the read.
- **Reading a file's original counts as reading it when nothing has changed
  it.** A model that read `revision: "original"` before editing anything was
  shown the file exactly as it stood, and its next edit was refused as "not
  read in this session". It then read the same way again and was refused
  again. A revision identical to the file on disk is now read as the file and
  counts; the refusal no longer says "not read" when a different revision was.
- **The panel no longer shows a loop warning the model was not given.**
  A repeated call that succeeds gets no warning, by design, but the panel
  still said "warning it to change approach", for example for the full read
  straight after `restore_file`, which that tool's own result asks for. The
  notice now appears only when the warning reaches the model, and the same
  goes for the "last warning" before a run is stopped.
- **A repeated call that succeeds is no longer counted as a mistake, but
  an edit going round in circles still is.** The loop guard judges a repeat
  before it runs, and until now a "last warning" recorded a mistake, and the
  next repeat stopped the run, before the result came back, even when that
  call then worked. Both now wait for the result. A repeat that fails is
  treated as before, and one that succeeds records nothing and stops nothing.
  The exception is an edit that lands on the same text with the same result
  for the third time: something keeps putting that text back, a restore or
  another edit undoing it, and the edit goes back on top. That edit is warned
  on its third, fourth and fifth landing, given a last warning on the sixth
  and stopped on the seventh, as before. An edit whose result differs, even
  slightly, is progress and is not counted. Replayed over 3,762 past
  sessions: 44 reach a third identical landing and 12 a sixth, and every one
  is an edit undone in between or a write that changed nothing. The warning
  text no longer makes the next identical answer look new: it was counted as
  part of the answer, which broke the very cycle it was warning about.
- **A line edit after `restore_file` is no longer refused for lines the model
  read.** The model read lines 150 to the end, made an edit, restored the file
  to the version it had read, and its next edit of lines 159-166 was refused
  as "either it was never read, or an earlier edit changed the file's length".
  Neither was true. When the file is byte-for-byte what it was when those
  lines were read, the reads count again. Lines it never read are still
  refused, and so is any file that is not identical.
- **The repeat warning counts the failure it is attached to.** It said a call
  "has now failed 1 time" on the second identical failure.
- **Every tool's row shows what the tool answered.** Rows for `check_file`,
  `run_check`, `ask_lsp`, `grep`, `sed`, `awk`, `browser`, `restore_file`,
  the Library tools and the rest named the tool and the file and nothing of
  the result, so there was no way to see what the model saw before its next
  move. Like an edit's card, such a row now carries a collapsed **Result**
  line with the first line of the answer and its length: what a check
  found, the matches a search found, what a command printed. Expand it to
  read the whole answer, or copy it. A failed call says **Failed** in red,
  with the tool's own words. It is kept when the task is reopened. Only
  text is shown: a screenshot or a generated image is left out rather than
  printed as code, and answers over 20,000 characters are shortened on the
  row. Rows that already show their content (edits, reads, file lists, web
  results, agents, MCP tools) are unchanged.

## [4.100.277] — 2026-11-12

### opencoti

- **Booking off no longer shrinks the conversation until it cannot run.**
  With "Book a context window" off, opencoti books each request its own
  peak (the prompt minus the shared prefix, plus the reply's room) and
  reports that peak in its window header. Cerebriline took it as the window
  the conversation had been granted, and sized the next request's reply
  room and the compaction point against it. Because the peak leaves out the
  shared prefix, every turn's "window" came out about one prefix smaller
  than the last: 262,144, then 96,461, 69,895, 44,289, 17,772 tokens in
  five turns. The context bar then read "Granted 22.5k of 128.0k", replies
  were capped at a few thousand tokens, and compaction kept trying to fit a
  38k conversation into 22.5k. Without a booking, only the configured
  window counts now. The same applies to an agent running outside its
  pool without a window of its own.
- **A conversation from 4.100.276 does not bring that figure back.**
  Reopening one no longer restores a recorded "grant" that answered no
  request for a window. With booking on, such a figure would have become
  the exact window the conversation asks for.

### Tools

- **`transform_image` works again in the released builds.** The page that
  resizes, crops or converts an image ran a copy of the planning function
  and then called it by its source name. The minified builds rename the
  function, so the page threw "planTransform is not defined", nothing was
  drawn, and every call reported a valid image as "could not be read".
  Icon files (`.ico`, `.icns`) went through the same page. The function is
  now bound to its name in the page, and a test runs the page's script as
  a minified build leaves it.

### SDK and CLI

- **One copy of the language-server, diagnostics and Chrome host code, in
  `@cerebriline/core`.** A host without VS Code (the CLI, automaticum's
  runner) can now take all of it from the SDK instead of keeping its own:
  - `createLspHost`: the language servers behind `ask_lsp`, `check_file`
    and the post-edit report, with injectable server specs (command,
    arguments, languages, settings, environment, install probe). Defaults
    cover TypeScript/JavaScript, HTML, CSS/SCSS/Less, JSON, Python, shell,
    Go, Rust, C/C++ (clangd, without a background index) and C#
    (csharp-ls).
  - `createDiagnosticsCheckFileTool` and `createEditorDiagnosticsHooks`:
    the extension's `check_file` and its "problems this edit introduced"
    report, reading diagnostics from any source. The extension now runs
    these same functions.
  - `createChromeBrowserDriver` and `createChromeRenderDriver`: Chrome for
    `browser`, `render_image` and `transform_image`, with the Chrome path,
    its arguments and the Mermaid script given by the host.
- **The CLI's language-server client was wrong in four ways, now fixed:**
  - It took the server's own requests for answers to its requests. They
    went unanswered, and one that shared an id with a pending request
    resolved that request with nothing.
  - Asked for settings, it answered nothing. The CSS validator then
    crashed, and since the HTML server checks a page's `<style>` through
    it, a page whose script did not parse reported no problems at all.
    Servers now get the settings VS Code gives them.
  - A file that changed was opened a second time instead of being sent as
    a change. Servers ignore a second open, so after an edit they answered
    about the old text.
  - It found a symbol by its first mention in the text, while the extension
    looks for its declaration first. The same `ask_lsp` question could
    land on a different line on each host. Both now look for the
    declaration first.
- **The CLI's browser reports a page the way the extension does.** It uses
  the same headless mode, user agent and waits, and the same console text
  for an error or a timeout.
- **The HTML language server's missing TypeScript libraries are reported.**
  vscode-langservers-extracted 4.10.0 looks for them one folder too deep,
  so without them a page's script is checked without types. The server's
  status now says so, and `repairHtmlServerTypescript` links them in when
  asked.

### Dependencies

- simple-git 3.36.0 → 4.0.2. 3.36.0 has open advisories, including a
  critical one that let a git configuration run commands.
- zod → 4.6.7, for an advisory where validating an oversized collection
  could exhaust memory.
- `dify-ai-provider` is now an optional add-on to `@cerebriline/llms`. It
  pulled in an old undici with about twenty advisories for every install,
  whether or not Dify was used. To use the Dify provider from the SDK,
  install `dify-ai-provider` alongside it. The extension still includes it.

## [4.100.276] — 2026-11-08

### Agent tools

- **A failed edit no longer withdraws a reminder another edit earned.** When
  two parallel edits to the same file ran and one failed, the failed one
  withdrew the "you just changed this file" reminder by matching its text,
  and the edit that did land had queued the same words. The reminder now
  remembers which calls queued it, and is withdrawn only when none of them
  landed.
- **Memory no longer refuses a correction as a duplicate.** A new note was
  compared with the existing ones by the letters they share, so "the build
  cache is enabled" and "the build cache is not enabled" counted as nearly
  the same, and the correction was not kept. Two notes that differ in a
  negation are never duplicates now, neither when a note is remembered nor
  when notes are merged. When a note is refused, the reply says the match is
  of wording, not of meaning.
- **QA credentials:** values printed hex-encoded are masked too, joining
  as written, URL-encoded, JSON-escaped and base64. The tool description no
  longer says the values are "never shown". It says which forms are masked,
  and that a value a command splits, re-cases or otherwise transforms is not
  recognised.

### Agents and the Library

- **The agent status no longer promises a compaction.** An agent at its KV
  compaction threshold was shown as "it compacts on its own at its next
  turn". The figure is the last server reading, and the agent's own check
  decides on a fresh one at its next turn, so the line now says it compacts
  then if the server's figure still says so.
- **The Library's problem check says what it checked.** With nothing found
  it answered "Nothing is wrong with the Library." It now says no known
  problem was found, and that it checked sources, files, indexing and
  shelves, not whether the books' content is right.

## [4.100.275] — 2026-11-08

### Agent tools

- **The bracket scan no longer offers an edit the parser has not accepted.**
  The scan appended to editor, `check_file`, browser and command results
  offered a ready-made `editor` call labelled "checked", but "checked" only
  meant a bracket count balanced afterwards. On a real page it told the model
  to delete a class's own, correct closing brace, while the real spare brace
  two lines above dropped out of the report and the parse error stayed. Every
  offered edit is now applied in memory and parsed. It is offered only when
  the script then parses, or the parser stops later than before. The line the
  parser stops on always leads the report, as the parser's own answer. A count
  line after that point is marked as possibly correct code. TypeScript, CSS,
  JSONC and module scripts, which nothing here parses, get no edit.
- **A valid ES module is no longer reported as a syntax error.** The syntax
  check parsed every `.js` file as a classic script. It called `import` /
  `export`, top-level `await` and a `#!` line errors, and `ask_lsp`, the
  browser tool and the page check repeated that. Module code is now reported
  as not checked rather than as broken.
- **The command-output banner** no longer says that the checker's report is
  "the measurement" and that a count of the model's own is wrong. It says
  which part is the parser's answer and which part is a bracket count.

### Change protocol

- **A rollback no longer deletes a file that existed before the
  transaction.** Files too large or too many for the snapshot to hold were
  taken for files the transaction had created. If the transaction shrank one
  under the size limit, or deleted other files so it fit under the file cap,
  the rollback deleted it. Such files are now left alone, and the verdict
  names any it could not put back instead of saying every file is back as it
  was.
- **The built-in page check runs pages the way a browser does.** It failed
  working games:
  - a game started from `window.onload`, a `load` listener or
    `DOMContentLoaded`;
  - a game whose loop is `setInterval`;
  - a page with a JSON or template `<script>` block.
  A page made of ES modules, which the check cannot run, is now reported as
  "nothing was verified" rather than as a page that did not run.
- **A failed check is said to have measured an unparseable file only when a
  parser refused it.** It used to say so whenever the bracket count found
  something, including about TypeScript and about files that ran.
- **`restore_file` counts repeated no-op restores per file, and only while
  nothing has written to the file.** After three no-op restores of any files,
  a fourth was told "your edits are not landing" and that the file had not
  changed in between. That could be false about a file whose edit had landed
  and been undone.

### Loop guard

- **A repeated call is judged afresh once a file it names has changed.** A
  call that kept failing was told "the arguments have not changed, so neither
  will the result", and the run could be stopped on it. That held even after
  a shell command, a rollback or the user had changed the file so the call
  would now work.
- **`restore_file` with `last` steps back past a restore** instead of undoing
  it, and outside a transaction it no longer promises a rollback.

### Editor and apply_patch

- **A range edit whose `old_text` is one line of the range** no longer
  duplicates the rest of the range or calls the line numbers stale, and a
  fragment anchor no longer splices a multi-line edit into the middle of a
  line.
- **`apply_patch` no longer matches a hunk by similarity.** A hunk whose
  context was wrong deleted a real line and reported "fuzz factor 1000"; a
  removed line must now match, and every path is checked before anything is
  written. A partial write says which files were written.
- **Edits are only allowed on lines the model was shown.** A grep with no
  match, or a read-only sed or awk, recorded a read of the whole file.
- The duplication guard no longer refuses a fix that adds missing closing
  braces, and the first-difference hint names the line that differs.

### Reading, searching, commands

- **`read_files` counts lines the way every other tool does** (a lone CR does
  not end one), decodes UTF-16 with a byte-order mark, refuses binary files,
  notes invalid UTF-8, and no longer says "shown in full" when a line was cut.
- **`search_codebase`** reports ripgrep's errors and timeouts instead of
  falling back silently to a narrow search, gives columns in characters, and
  its description says matching ignores case.
- **`grep` and `sed`** follow GNU's rules: `$HOME` in a basic pattern, `-w
  @Override`, a range whose end is before its start, `0,/re/`, `a\` with
  indentation and `\U`/`\L` in replacements. "No match" names what was not
  searched (missing paths, binaries, skipped directories, symlinks).
- **`awk`** formats `%g`, `%e` and `%x` like C, compares strings and numbers as
  POSIX says, honours `RS=""`, and accepts `print ($1 > 2)`.
- **`run_commands`** keeps the output of a command that timed out, stops it,
  runs pipelines with `pipefail`, and reports changed files after a failed
  command too. A deletion is reported as a deletion; a `touch` that left the
  content alone is not reported. Under PowerShell a native exit code is kept.
  A detached command's later writes are reported at the end of its log.
- **The plan-mode guard** catches `\rm`, `eval`, `exec`, `sudo -u`, `>|`,
  here-docs and nested shells, and no longer refuses commands that write only
  to `/tmp` or `/dev`, `git clean -n` or `--dry-run`.
- **A timed-out `editor`, `apply_patch` or in-place `sed` call** says it may
  have written its changes, instead of "failed".

### Documents and the web

- **`list_files`** lists excluded directories and symlinks (with their
  targets) instead of hiding them, and a pattern that names an excluded
  directory searches it.
- **`fetch_web_content`** decodes entities once and in full, keeps `<pre>`,
  decodes by the page's charset, does not show a PDF or an image as text,
  tells a cancel from a timeout, and no longer claims to have applied the
  prompt: the page's text comes back with it.
- **`extract_document`**: a scan inside a form object or drawn as tiles is
  recognized; a captioned photo is not said to have "no text layer"; a
  password-protected .docx/.xlsx/.pptx asks for its password; PPT and XLS
  honour a slide or sheet range; ebook contents give each entry's chapter; a
  JPEG 2000 is named as one; a killed reader is not called out of memory
  unless it says so; a pipe or a permission error is not "No file".

### Agents, sdd, jev and the rest

- **sdd**: a failed acceptance check, however it is spelled, keeps the slice
  open; a check that needs a person leaves its requirements active; task
  evidence that reports failures does not close the task.
- **jev** says when it read only part of a long context.
- **Delegated agents**: exit 127 is the environment's only when the check's
  own program was not found; the round summary counts failed and unrun
  checks; a transport timeout is an error, not a cancel; a quota refusal is
  not "queued, wait"; a long compaction is not called progress.
- **task_progress** reads numbered and `*` checklists, and awk or a sed
  preview no longer count as file changes.
- **Model routing**: only OpenAI's own models trade `editor` for
  `apply_patch` (not GPTQ quantisations or gpt-oss), and descriptions that
  name `editor` say when it is not offered.
- **Media tools** tell a timeout, a cancel, a file that could not be saved
  and an unreachable endpoint apart.
- **QA credentials** are masked when printed URL-encoded, JSON-escaped, in
  base64 or inside an HTTP Basic header.

## [4.100.274] — 2026-11-05

### Agent tools

- **`sed`, `awk`, `grep` and `search_codebase` no longer read a binary or a
  very large file whole.** They read each file into memory in one piece and
  never looked first, so an agent that ran `sed` with `1,10p` on a 150 MB
  compiled program ran the process out of memory and ended the session. They
  now check the file first: one larger than 100 MB (the limit `read_files`
  already had) or one that is binary is refused with a tool error saying why
  and what to use instead. `sed` and `awk` report it for that file and still
  run the others; `grep` names a file that is too large and passes a binary by
  as before; `search_codebase` skips both.

## [4.100.273] — 2026-11-04

### Start-up

- **A start-up that fails or stalls now says so in the Cerebriline view.**
  Until the extension finished starting, VS Code showed the view as a blank
  panel with a spinner, and kept showing it if start-up threw or never
  finished, with no error anywhere in sight (#112). The view now says
  "starting" at once; after 20 seconds it names the step it is waiting on, and
  if start-up fails it shows the error. Both show where the logs are and a
  **Reload Window** button.

### MCP sign-in

- **An MCP server signed in with the wrong account can now be changed.**
  Authenticate was answered by the stored sign-in whenever it still worked, so
  no browser opened, and a browser that did open signed in again with
  whichever account it already had a session for. The only way out was to
  wait about a day for the sign-in to expire. Each OAuth server now has
  **Use another account**, which forgets the sign-in and asks the provider to
  let you choose the account, and **Sign out**, which also asks the server to
  revoke it where the server supports that. Both are under **Account** in the
  server's settings and next to **Authenticate** when sign-in fails. The CLI's
  `cline mcp` has both as well.

## [4.100.272] — 2026-11-01

### Sound effects

- **`generate_sound_effect` makes a sound from a description and saves it in
  the workspace:** a button click, a notification, a game event. It is set up
  under **Offer sound effects** on the Audio tab, needs a model made for this
  (`mannix/stable-audio:3-small-sfx-q8_0` on xOllama), and works in the plugin
  and the CLI (`soundEffects` in a `--media-config` file). Leave its endpoint
  empty to use the text-to-speech server. It needs xOllama v0.40.13-xollama.1 or later, or opencoti; older servers refuse it.

### Media tools on a busy server

- **A media request waiting its turn on xOllama is no longer abandoned.**
  xOllama can hold a request in its queue for 10 minutes, but images, image
  edits and icons gave up after 3 and speech after 5, and reported that they
  were stopped. Each tool now allows for that wait on top of its working time,
  so a stuck server can also take that much longer to fail. The stop button
  still ends a call at once.

## [4.100.271] — 2026-11-01

### Media, embedding and scraping endpoints

- **Pasting a full route into a Base URL now works.** The settings say
  Cerebriline calls `POST <endpoint>/audio/speech`, so
  `http://host:22434/v1/audio/speech` is a natural thing to paste, and it
  failed: the route was added a second time, and the check on the server read
  under it, so a working server showed as "not answering". The route is now
  taken off for images, image edits, speech, transcription, video, embeddings,
  reranking and scraping, with or without the `/v1`.
- **A typed `host:port` works for the media tools.** Without `http://` the
  settings could find the server and the tool's own request still failed.
- **A server that answers is no longer called "not answering".** An address
  that replies but isn't a media endpoint now says so and suggests the server's
  address, and a rejected API key says to check the key. The tool is still
  offered in both cases.

## [4.100.270] — 2026-10-31

### Delegating to an agent

- **`/delegate` and `/delegate-background` complete the agent's name, in the
  plugin and the CLI.** After the command, a menu lists your agents with their
  descriptions and narrows as you type; Tab or Enter fills in the name and the
  task goes after it. It also works before the first message of a chat, from
  the agent files a new session would load. In the CLI, choosing `/delegate`
  from the command list now puts it in the input and opens this menu, instead
  of only printing how to use it.

## [4.100.269] — 2026-10-29

### Stopping a task

- **Stopping a task before an Ollama model has answered once stops it at
  once.** The first time a task uses a model, Cerebriline asks the server a
  few short questions before the first turn: the model's settings
  (`/api/show`), and whether it gives back earlier thinking (two tiny
  `/api/chat` calls; opencoti's `/apply-template`). The stop did not reach
  them, so a busy or stuck server that took those calls and never answered
  kept the task running with no way out: the stop was accepted and nothing
  happened, from the plugin and from the SDK alike. They now end when the
  task is stopped, and a question cut short is asked again next time rather
  than remembered as "no answer". When several tasks are waiting on the same
  question, stopping one leaves the others waiting; the request is withdrawn
  from the server once nobody is waiting on it.
- **A stuck server no longer holds a task's start.** The model's settings,
  the account and catalog reads and xOllama's feature check now give up after
  30 seconds and carry on with the defaults, as they already did for a server
  that is down.

## [4.100.268] — 2026-10-29

### Stopping a task

- **Stopping a task while thinking is being condensed stops it at once.**
  When a turn's thinking reaches its budget, Cerebriline asks the model for a
  note that replaces it, and when a turn is cut off at the output limit it
  asks for a note and a retrospective of the reasoning it is discarding.
  Those requests did not hear the stop: the task kept running until they
  finished, which could take several minutes, and a run stopped from the SDK
  never ended as cancelled. The same was true of a compaction's summary,
  retrospective and review requests. All of them now end when the task is
  stopped.
- **A note interrupted by a stop is written again on the next run.** It used
  to be kept as "nothing to say", so the reasoning was never condensed, even
  after the task was resumed.
- **A note that starts repeating itself stops early.** A small model asked to
  condense its reasoning can fall into writing the same line over and over;
  that note was always thrown away, but only after it had run to its whole
  output limit (51,000 tokens in eight minutes, measured). It now stops as
  soon as it repeats itself, or once it passes the length it would be cut to.

## [4.100.267] — 2026-10-25

### Remote development

- **A provider URL on `localhost` warns when Cerebriline runs on a remote
  host.** Under Remote-SSH, WSL or a dev container the extension, and every
  request it makes, runs on the remote machine, so the default Ollama, xOllama
  and LM Studio URL reaches a server on that machine and not on your computer.
  The base URL field now says so, names the remote, and for Remote-SSH gives
  the `RemoteForward` line that makes a server on your computer reachable.
- **An SSH FS folder can be reopened with Remote-SSH.** SSH FS serves the
  remote files to VS Code on your computer, where Cerebriline's tools also
  run, so they could not read, edit or run anything on the host. Opening such
  a folder now offers **Reopen with Remote-SSH**: Cerebriline reads the
  folder's SSH FS config the way SSH FS does, builds the matching OpenSSH
  host entry (a hop becomes `ProxyJump`), shows it, adds it to your SSH config
  file once you agree, and opens the same path with Remote-SSH. Also in the
  Command Palette: **Cerebriline: Reopen SSH FS Folder with Remote-SSH**.
- **A folder that is not on this computer's disk is no longer the
  workspace.** An SSH FS folder `ssh://box/home/dev/project` was handed to the
  tools as the local path `/home/dev/project` (`C:\home\dev\project` on
  Windows): reads and edits failed, or landed in a local folder that happened
  to have that path. Only folders on the local disk count as workspace roots
  now; a window with none runs tasks in the shared chat workspace.
- **New page: Remote Development.** What runs where under Remote-SSH and SSH
  FS, how to set up Remote-SSH, what to do about `localhost`, and what the SSH
  FS bridge carries over.

### Editing tools

- **Appending to a file is no longer refused after the file was read.** An
  append is an insert at the line after the last one, which is what the
  editor's own error tells the model to send, but the read-before-editing
  check asked for a read covering that line, and a line that does not exist
  cannot be read. A one-line file read in full was refused twice before the
  model gave up and replaced the line instead. The check now asks for the
  last line, the one the text lands after.
- **`sed` in place accepts an address range that runs past the end of the
  file.** A script such as `2,99d` on a three-line file asked for a read of
  lines 2-99 and refused every attempt, whatever was read. Like the editor, it
  now asks only for the lines the file has.

## [4.100.266] — 2026-10-25

### Ollama cloud usage

- **Cloud limits show what is used, with a bar each, as ollama.com does.** The
  task header read "Cloud: session 23.1% left · weekly 78.2% left", which was
  easy to take for the share used, so the two limits looked swapped against
  the ollama.com settings page. The header and the Ollama and xOllama settings
  now show a bar for the session limit and one for the weekly limit, filling
  as they are used, with "76.9% used" on the right. The settings also give
  when each one resets; in the header that is in the tooltip.
- **The bars in the task header can be turned off.** "Show cloud usage in
  the task header", in the Ollama and xOllama settings, is on by default.
  Turned off, the header shows no cloud usage; the settings still do.

### SDK

- **A host's `onReasoningLoopLimitReached` reaches the agent.** Core built the
  agent's reasoning-loop decision only from escalation, so a host's own
  decision was never asked and the streak always ended the run. Core's session
  config now declares it and passes it through, after the escalation offer
  when there is one, as the consecutive-mistake hook does, and a hub client
  can contribute it (`reasoning_loop_limit.decide`). With no hook the run
  still ends at the limit. The `reasoning_loop` notice now carries
  `maxConsecutiveTrips` beside `consecutiveTrips`.

## [4.100.265] — 2026-10-24

### Memory and the Library

- **A message with the word "memory" no longer recalls every note.** Each note
  was indexed with its internal name, `memory:<hash>`, as if it were a file
  name, so every note held the word "memory" and any search with it matched
  them all. Notes kept before this version are indexed again the first time
  Memory opens.
- **With a reranker set, automatic recall attaches only notes it scores high.**
  The reranker's score passed every note, because the relevance threshold
  defaults to 0, so the five best notes went with every message. A reranked
  note is now attached when it scores 0.5 or more, or when it is close by
  meaning or shares two meaningful words with the message, as without a
  reranker.
- **A recall that cannot run says so.** When Memory cannot be searched, the
  task shows "Memory unreachable, the message went without notes: <reason>",
  once per task for each reason. Until now it read the same as Memory having
  nothing to say. When the search ran by keyword alone because LanceDB is not
  installed, recall and `search_library` say that too.
- **Recalled notes take at most 4% of the model's window.** Five notes of up to
  4000 characters each could take a fifth of a 32k window. The best note is
  always given, cut to fit if it has to be, with its id to recall it whole;
  the task notice says how many more did not fit.
- **A note a compaction folded away is recalled again when it comes up.** A
  task was given each note once, and a note summarised away by a compaction
  never came back that task. Notes still in the conversation word for word are
  not given twice.
- **The same note with other spacing or capitals is kept once, and noting it
  again with new tags adds the tags.** Notes that differ only that way are
  merged when Memory opens: the oldest keeps its id, with the tags of all of
  them.
- **A note's id no longer changes.** A note noted again under other chunk
  settings was replaced under a new id, and `m<id>` references to it stopped
  working.
- **A re-pulled embedding model is noticed, and every collection catches up.**
  Adding a book embedded only that book; the rest stayed without vectors for a
  new model until something was added to each. Now the rest follows in the
  background. The model is also checked by the vector it gives for a fixed
  text, so a model re-pulled under the same name and size, whose vectors no
  longer compare with the stored ones, has its old vectors dropped and
  everything embedded again.
- Two embedding runs at once, such as a book added while an import is still
  embedding, no longer write a document's vectors twice or fail on a LanceDB
  commit conflict.
- **Notes say what they are and where they stand.** A note is a fact, a
  decision (with the reason it was taken) or a preference, and it can name the
  places in the code it is about, as `path` or `path:line`. The model keeps
  notes as *noted*. Only you can confirm one or mark it outdated, and either
  takes a reason, which the model is shown with the note. Each recalled note carries a line telling the model what to do with
  it. A confirmed decision is not reopened unless something contradicts its
  reason. A noted fact is checked before it is relied on. An outdated note is
  not attached again.
- **A notes browser in Settings → Memory.** The Notes button beside each
  memory lists its notes by status, with evidence and earlier wording. From
  there you can Confirm… a note, mark it Outdated…, put it Back to noted or
  Forget it, and Merge near-duplicates into the oldest note. The merge also
  runs on its own, once an hour while Memory is on. A confirmed note is
  never merged into one that is not.
- **A changed note is revised in place.** It keeps its id, the earlier wording
  is kept with it, and its status goes back to noted. A note id is never given
  to another note, even after the note is forgotten.
- **A note that says nearly the same as one already kept is refused**, naming
  the note it repeats, so the model revises that one instead of keeping a
  second copy.
- **Recall ranks by use as well as by match.** A note given lately counts a
  little more. One given at every message, whatever was asked, counts less.
- **Notes about the files a task is working on come up with it.** Up to three
  notes whose places match the files the task has read or edited are
  attached, even when the message does not mention them. They are matched by
  place, never by words alone.
- **A note's places are checked when it is given.** When the line it named
  has moved, changed or gone, or the path matches more than one file, the
  note says so.
- **Facts can expire.** A new setting, "Facts expire after (days)", is off by
  default. Past it, a noted fact is distilled with the others that expired
  into one note tagged `distilled`, and the originals are removed only after
  that note is written. Confirmed notes, decisions and preferences never
  expire. The distilling model is the profile picked for Memory.

### Compaction

- **A compaction summary no longer narrates steps that were never taken.**
  A writer whose part of the conversation ended mid-task could carry on in the
  present tense, citing calls past the end of the record. claude-hooks measured
  citations up to #174 against 55 calls with qwen3.6 27B. Such an attempt is
  now asked again with the numbers it invented. What is still left after the
  last attempt, or that a reviewer brought back, is cut clause by clause:
  never past the previous citation and never across a paragraph. Until now
  only the bad number was dropped, and the invented sentence stayed.
- **The writer reads each tool call with its number.** The conversation it
  summarises now shows `#7 read_files(...)`, the same number the call has in
  the record, so the writer cites a call by reading its number instead of
  counting calls down the page.
- **A summary no longer states details of files nothing opened.** On a first
  compaction, writers and reviewers filled in the task's module tables for
  files that had only been listed, with every field invented (1 right in 98,
  in claude-hooks' measurement). A summary line whose every file is one that
  no call showed is now cut. The files are named in one "Not yet read" note
  at the end, so a list of what is still to read survives as names. A
  listing does not count as having read a file. A file the user's own
  requests name is never cut, and fenced code is left alone. The set of files
  seen is carried from one compaction to the next.

### Tools

- **`check_file` names the end of a file in the file's own count.** For an
  unclosed bracket the language server reports where the parser gave up,
  which is the end of the file. It numbers that as the empty line after the
  last line break, a line no other tool counts. A page that `read_files`
  called 136 lines long got `Line 137, column 1: '}' expected`. The model
  took the line that did not exist for a check of an old copy, and stopped
  trusting the check. Such a position now reads as "the end of the file
  (after line 136, its last…)". For a page it adds the line of the script's
  `</script>`.
- **A column edit whose `old_text` is not at those columns is no longer
  applied.** The editor replaced the columns it was given and ignored
  `old_text`. Asked to delete a `}` at a column that held the `l` of `else`,
  it deleted the `l` and reported success. Now, when `old_text` occurs once
  on the lines named, the edit goes there and the result says so. Otherwise
  it is refused, naming what the columns hold and every column where
  `old_text` does occur.
- The `check_file` description in the SDK and in every prompt template now
  matches the plugin's. It was missing the sentence on finding a bracket by
  the text before it rather than by its column.
- **An edit that sends its own `old_text` back as `new_text` is told so.**
  A small model retyping a long minified line copies it unchanged, with the
  change it meant left out. The refusal used to say that the call was not
  landing where it thought and to try columns, though it was landing exactly
  there. It now says the change was never written into `new_text`. On a long
  line it shows how to send only the characters that change, with the line
  they are on.
- **An edit card shows which characters really change.** On the added
  lines of an edit card, characters the new text shares with the old are
  yellow, and only what is actually new stays green. Removed lines stay all
  red. An edit that sends the old text back unchanged shows its added line
  solid yellow, not green.
- **An edit card says whether the edit was applied.** A refused edit came
  back as a result carrying an error, not as a tool failure, so it drew the
  same "wants to edit this file" card as one that landed. Once the editor
  has answered, the card now reads "edited this file" or "edit was refused",
  in red when refused. It carries the editor's answer: Result, or Refused
  with the editor's own words, such as where `old_text` diverged from the
  file. It shows its first line and expands to the whole answer. The same
  goes for the cards of new and deleted files, and for tasks reopened from
  history.
- **A landed edit clears the repeat guard's verdicts on that file.** A call
  refused as a no-op, or failed, used to stay on its countdown even after
  other edits changed the same file, so a call that had become right could
  still be warned or stopped. Now an edit that lands on a file clears those
  verdicts for every call on that file. A call that keeps getting the same
  answer is still stopped as before, which is what catches a model
  restoring the file and reapplying the same edit over and over.
- **An edit right after `restore_file` is no longer refused as unread.**
  A restore erased the record that the file had been read, so the next
  edit, even one matched on text, was refused with "has not been read in
  this session". Now a restore only marks the old line numbers stale. An
  edit by line still asks for a fresh read, and says why. An edit matched
  on text goes through. The same applies after a transaction rollback and
  after an expert's edits.
- **Running a command again is never flagged as a repeat.** The repeat guard
  warned when a model ran the same command twice. It flagged a task's own
  check, such as a game launcher re-run after each edit, and told the model
  to change approach when it was doing what it should. A command's answer
  depends on the files, not on its arguments, so `run_commands` is no longer
  counted at all. It still breaks another call's run of repeats.
- **The delimiter scan suggests the missing bracket, not a move.** When a
  line was one `}` short and a spare `}` sat further down the file, the scan
  suggested moving a `)` instead of adding the `}`. That only balanced by
  using up the spare, and left the code still broken. Now a fix that
  balances the line's own count comes first, and the spare is reported
  separately.

## [4.100.264] — 2026-10-23

### Providers

- **Your ollama.com cloud usage, in the Ollama and xOllama settings.** Under the
  model picker, a "Cloud usage" block shows:
  - how much of the plan is left: on a legacy plan, the session and weekly
    limits with the time until each resets; on a current plan, the included
    balance against the allowance;
  - any purchased credit;
  - the number of requests in the last 24 hours, 7 days and 30 days, with
    their cost when the plan reports it.

  The server reads all of this from ollama.com with its own signed-in account,
  so it needs Ollama or xOllama 0.40.6 or later. Older servers, servers that
  are not signed in, and servers with cloud features turned off each say so.
- **The task header shows how much of the cloud allowance is left.** For a
  cloud model on Ollama or xOllama, one line under the token totals reads, for
  example, "Cloud: session 99.9% left · weekly 68.3% left". It turns to the
  warning colour under 10%. At zero it reads "Cloud session limit reached ·
  resets in 1h 52m", with any purchased credit beside it. Until now the header
  could only say the limit was reached after a request had been refused for it.
- ollama.com allows 10 balance reads a minute per account, across all your
  devices. The extension reads the balance and the 24-hour usage at most once a
  minute per server, and the 7-day and 30-day usage every five minutes,
  however many panels are open. A rate-limited read keeps the last numbers and
  waits as long as ollama.com asks.

## [4.100.263] — 2026-10-23

### Agents

- **The delimiter scan now says it covers the whole file, and quotes each
  bracket it names.** A report said "the `(` at column 30 is still open". The
  model counted the line by hand, reached a different `(` at column 5, found it
  balanced and decided the scan was counting some other line. Reports now start
  "Delimiter scan of the whole file, read from line 1". Each bracket comes with
  the text just before it, for example "the `(` at column 26 that follows
  `…s.dc.forEach`", so it can be found by searching. A crossing whose two ends
  are on one line says "both on line N". One that spans two lines names both
  lines. `check_file`'s description says the same.

## [4.100.262] — 2026-10-23

### Agents

- **On llama-server and opencoti, prior reasoning now survives the harness's
  own nudges.** Reminders such as "your last message contained no tool calls"
  are sent as user messages. Gemma-4's official template keeps reasoning only
  after the last user message, and so does Qwen 3.6's, so each nudge dropped
  the reasoning written before it. Where the template has the
  `preserve_thinking` switch, it is now sent with `chat_template_kwargs`, and
  the reasoning is kept. "Prior reasoning: Last" still sends one block, so the
  prompt does not grow. The same check that decides "Automatic" measures
  whether the template needs the switch, and it is sent only where it changes
  what the template renders.

## [4.100.261] — 2026-10-23

### Agents

- **"Prior reasoning: Automatic" now sends Gemma-4 its reasoning in the
  template's own format.** The check that decides what to send asked the
  server with the reasoning placed before a second user message. Google's
  official Gemma-4 template keeps reasoning only after the last user message,
  so it was measured as dropping reasoning it actually keeps. The check now
  asks with the layout an agent run sends: the reasoning on a tool call, then
  the tool's result. Gemma-4 is now sent its latest reasoning in the reasoning
  field, and the template writes it as its own thinking block, in the right
  place.
- **Reasoning is no longer folded into a message that calls a tool.** On a
  template that really drops the reasoning field, the latest reasoning used to
  be written into the assistant's text as `<think>…</think>`. Gemma-4's
  template puts that text after the tool's result and closes the turn there,
  so the next turn started without its header. A message that calls a tool now
  carries no folded-in reasoning. A message that only answers still does.
- **"Save model requests" now saves the answer too.** Beside each saved request
  there is now a `.response.json` with the response exactly as the model
  streamed it back, its reasoning included. A request alone was not the whole
  turn. The model's answer only showed up in the next request, after the
  history had been reshaped: older reasoning dropped, and the latest sometimes
  moved into the reply text. A response that was cut off is saved with what
  arrived and `complete: false`. A request that got no answer is saved with
  the error.
- On plain Ollama, saved requests are now filed under their conversation
  instead of `no-session`.

### SDK

- **`saveModelRequests` on `ClineCore.create`** does what the plugin's "Save
  model requests" setting does, with the same files in the same layout:
  `<dataDir>/logs/requests/<session>/<time>-<n>.json` and
  `<time>-<n>.response.json`. Pass `true`, or `{ dir, responses }`. It is off
  by default, as in the plugin. `applyModelRequestCapture` switches it while
  running. `createModelRequestWriter` is the writer itself, for a host that
  wants the same layout somewhere else.
- A writer installed with `Llms.setModelRequestCapture` can ask for each
  request's response by returning a function, which receives
  `CapturedModelResponse` (`status`, the raw `body`, `complete`, `error`).
  Headers are never saved.

## [4.100.260] — 2026-10-23

### SDK

- **An SDK session now runs the way the plugin's does when a host leaves a
  setting out.** The extension always sends its own values. Every other host,
  including the CLI's unset fields and any program built on
  `@cerebriline/sdk`, got what the SDK did on its own. In several places that
  was not what the plugin runs:
  - Auto-compaction, checkpoints and the task checklist are on unless a host
    turns them off. Before this they were off unless a host turned them on.
  - On Ollama and xOllama, the SDK asks the model about itself before it sizes
    the session, as the plugin does. The window the model declares now sets the
    output cap, the thinking allowance and the compaction trigger. Until now
    these were sized without it, while the first request already used it.
  - Whether a local model reads images and calls tools now comes from what
    Ollama reports, so a text-only model is no longer sent screenshots.
  - An xOllama council compacts its own conversation, so client-side
    compaction stands down for one on every host, not only in the plugin.
  - opencoti gets the same system turn from every host, so its shared prompt
    cache is reused across sessions.
  - `resolveSessionPromptTemplate` asks Ollama or xOllama which family a local
    model belongs to, and picks that family's template, as the plugin does.

- **"Prior reasoning: Automatic" now works on opencoti and llama-server.** The
  check that decides how much earlier reasoning to send back posted to
  `/v1/apply-template`, where the server has no such route. So Automatic never
  measured anything, and every earlier reasoning block was dropped. This
  affected the plugin as well as the SDK. The check now goes to the server's
  root, and it runs before the session starts.
  - A llama-server behind the "OpenAI compatible" provider is checked too.
  - An endpoint that is not llama-server keeps what it did before.
  - The result is reported to the host as `reasoningHistory` in
    `onConfigResolved`: what was sent, by which route, and whether it was
    measured, set by hand, or left at the provider's default.

### CLI

- On xOllama the CLI now picks a local model's family template, as it already
  did on Ollama.

## [4.100.259] — 2026-10-23

### Agents

- **Every guard says when it acts, in the chat and on the event stream.**
  Loop detection, which catches a model sending the same tool call over and
  over, gave its warnings inside the tool result and stopped the run through
  the mistake count, so neither the chat nor an SDK client could tell a loop
  from any other run that ended early. It now posts a status line for each
  step: the first warning, the last warning, and the stop. A request to check
  edited files before finishing, a reminder about open checklist items and a
  reminder about delegated work that is still running each post one too.

  For SDK clients, each of these is a status notice (`type: "notice"`,
  `noticeType: "status"`) with `metadata.kind` naming the guard (`loop_detection`, `edit_verification`,
  `checklist_close_out`, `team_obligation`) and `metadata.phase` saying what it
  did (`soft`, `hard` and `stopped` for loop detection, `nudge` for the
  others). A cut loop keeps the kind `reasoning_loop` and now says in
  `metadata.cause` whether the reasoning, the reply or a tool call's arguments
  looped, and a removed block of repeated reasoning says in
  `metadata.nudged` whether the model was also asked to change approach.

## [4.100.258] — 2026-10-23

### Agents

- **A `/delegate` that cannot run says why.** When `/delegate` or
  `/delegate-background` was refused, because no agent has that name, no
  conversation is open yet, a turn is still running, or sub-agents are off,
  the chat showed nothing. It now shows the reason as an error message; for an
  unknown name that includes the agents there are. In a new chat the command
  used to go to the model as the first message; it is now refused, saying a
  conversation is needed first.

## [4.100.257] — 2026-10-22

### Library

- **Import adds books, and lists the files it can take.** The Library
  panel's **Import…** opened only `.gz` files, and read whatever it was given
  as a Library export: an EPUB given to it failed with
  `incorrect header check`. The dialog now lists every type a book is read
  from, and the export's `.gz`, first, then all files, and several can be
  picked at once. A Library export is imported as before; any other file
  becomes a book, titled from the file, on the shelf that is open or on
  **Unsorted / Imported**. A book that looks like one already there is left
  out, with the reason.

## [4.100.256] — 2026-10-22

### Agents

- **A run no longer inherits another run's refused edits.** The editor
  counts how many times the same no-op edit has been refused, and past
  four it stops explaining and tells the model to stop sending it. The
  count was kept for the whole VS Code window, so a rerun of a task was
  told on its first refusal "This is attempt 6, and every one has been
  refused" and got the stop message meant for a model that had really
  repeated itself. It now counts within one conversation.
- **A switch to act mode applies only to the conversation that asked.** A
  run that queued the switch and ended before it went idle could rebuild
  the next run into act mode and continue it as if the user had approved
  a plan.
- **A turn cut off at the output limit recovers faster on xOllama.** The
  notes written for its retry are asked of the conversation with tools
  turned off, and xOllama does not turn them off: the model could spend the
  whole allowance writing a tool call and leave the note empty. Cerebriline
  now stops that request as soon as a call begins and writes the note in a
  request of its own.
- **A loop is caught in the reply and in a tool call, not only in the
  thinking.** The guard that stops a model repeating itself read only its
  reasoning. A model that looped while writing its reply, or the arguments
  of a call, ran on to the output limit; one editor call ran for some 81,000
  tokens and was thrown away unfinished. The reply and each call are now
  watched as they stream: a looping call is stopped before anything runs,
  and the model is asked to make it again with only what it needs. The
  guard also catches a long passage written out three times in a row, which
  it used to miss in the thinking too. Text quoted from the conversation is
  not counted as a repeat.
- **A council session leaves the lead's reads as it read them.** With a
  council model set, a file read the model has since read again is meant to
  stay in the history unchanged, because the council reviews that history.
  Only the session's agents were held to it; the lead's older reads were
  still replaced by a note that a newer read exists.
- **What a loop guard cuts is kept, so you can check it.** When the guard
  cut a looping thought, reply or tool call, the text was thrown away and the
  conversation kept only a short note, so there was no way to tell whether it
  really was looping. Each cut is now saved whole in the session's folder, in
  `<session>.cuts.jsonl`, with what the guard saw.
- **A call that writes the same thing over and over is cut.** One `editor`
  call wrote the same script out thirteen times, 265,000 characters over
  twelve minutes, with each copy a few lines different from the last. The loop
  guard looks for a block repeated exactly, so it never fired. A call is now
  also cut once most of what it writes are lines it has already written twice.
  Checked against every stored call of 2,000 characters or more, about 3,900
  of them: it cuts the two that looped and nothing else. A call that arrives
  all at once, from a provider that does not stream its progress, is now
  checked before it runs.
- **A call cut off at the output limit is not run.** When a reply reaches the
  output limit while a call is still being written, xOllama closes the call,
  and the half-written call used to run as if it were complete. It is now
  sent back to the model as cut off, with a request to do the work in smaller
  pieces. Calls the reply had already finished still run.
- **A call dropped at the output limit is named in the retry.** When xOllama
  drops a call the model had not finished, the reply arrives with no call in
  it, and the model was told only that its reply was too long. It now hears
  which tool it was calling, how much of the call it had written, that the
  call did not run, and that a large edit should be split into smaller ones.
  What it had written is kept in `<session>.cuts.jsonl`, with the other cut
  text, and is not sent back to the model.
- **An agent's cuts are kept too.** The text a loop guard cut was kept for
  the main conversation only. Each agent's cuts are now kept beside its own
  transcript, in `<agent>.cuts.jsonl` in the session's folder.
- **An agent is no longer told someone else changed the file it is
  editing.** An agent working in its own copy of the workspace was refused
  edits it had every right to make, with "something outside this session
  wrote to it": 35 times in one nine-agent run. After its first edit, a
  `grep` or a command that only read the file compared the wrong copy of it.
  Both now check the agent's own copy, and a command that does change that
  copy is reported as having changed it.
- **A condensed thought is written from what the tools really did.** When a
  turn's thinking runs out of budget, it is replaced by a short note, and a
  note written in a request of its own saw only that reasoning. Reasoning
  rarely names the file it is about, and the call that would have was usually
  the part the budget cut, so the note made up what it lacked: one, in a task
  on `manic_miner.html`, was about a `game.js` that does not exist. The
  request now carries the record of the task's tool calls and what each
  returned, the same record a compaction keeps.
- **A model whose thinking was cut is told so.** It used to be told only that
  its turn had no tool call. It now hears that its thinking was cut for
  repeating itself and is asked to make its next call. A cut no longer uses up
  the reminders a model gets for turns that call nothing.
- **An empty message no longer waits in the queue.** A follow-up with no
  text and nothing attached, sent while a run was going, joined the queue as
  an empty row, and would have started a turn with nothing to answer. It is
  now dropped.

### Compaction

- **The compaction row shows the size it compacted.** After a reply of about
  92,000 tokens, the row read "138.2k → about 23.2k". 138.2k was the size
  before that reply, and the conversation was really about 231,000 tokens.
  Both figures were too small. The row now includes the last reply, and both
  ends of the arrow are measured the same way.
- **A compaction's review requests are smaller and no longer wait on each
  other.** The full conversation sent to the summary and to the two reviewers
  included every tool call's text in full, even edits that were refused:
  about 570,000 characters per request in one run. A call's long text is now
  shortened to its start and its end. And when two reviewers cannot both fit
  in the model's context window, they now run one after the other. Sent
  together, each waited for room the other was using, and the compaction took
  ten minutes.
- **A compaction runs once where it ran twice.** The size of a compaction
  summary was counted with the notes stored beside it, which are never sent
  to the model and are about twice the summary's own size. A compaction that
  kept the latest messages was then judged too big and run again without
  them: four minutes of a run on pandorum went to the first pass, which was
  thrown away. A summary is now counted as the model receives it.
- **A compaction reads tool results the way the model did.** In a
  conversation that gets its tool results as text, the summary, its reviewers
  and the retrospective still saw them as JSON, a form the model never read.
  They now see the text. The retrospective would also have marked every
  failed call as having worked once it saw text; it now says which calls
  failed and why.

### Tools

- **A command left running in the background is reported with its ending.**
  A command that outlived its call was marked finished before its last line,
  the one that says how it ended, had reached its log. Whatever read the log
  at that moment saw it end without saying how. The mark now comes after the
  log is written.
- **An edit's diff shows what changed, not what moved.** An edit that added
  a line near the top of a range moved every line under it, and the diff
  showed each of them removed and written again. One edit that added a line
  and fixed two was shown as ten lines rewritten, seven of them unchanged,
  and the model took four broken lines it had left alone for lines it had
  fixed. The diff now shows only the lines that differ, says how many
  unchanged lines lie between them, and counts the identical lines the same
  way. The chat's edit card draws each changed run as its own block, and no
  longer draws an insertion with a blank line removed or a deletion with a
  blank line added.
- **The bracket check offers its fix instead of ordering it.** When a line's
  brackets do not balance, the check counts them and suggests an edit that
  balances them. It used to call that edit "the edit" and say a bracket "is
  closed by" another, but several different edits balance the same line, and
  which one is right depends on which block was meant to close. The counts are
  still stated as fact; the fix is now offered as one that balances the line,
  with a reminder to check that it closes the block meant.
- **A file checked by a path without its drive counts as checked on
  Windows.** A model that edited `game.html` and then checked
  `/ws/game.html` was still reminded to check it: the two were kept as
  different files. They are now the same file.
- **A check says which version of the file it read.** A model that had
  edited a file several times and was then told of an error it thought it had
  fixed took the check to be reading an old cached copy, and spent turns on
  it. A check of a file this session has changed now says whether what is on
  disk is the model's latest change, an earlier revision (and which), or
  something none of the session's tools wrote. And when the editor's own copy
  of the file differs from the disk, because it has unsaved changes or has not
  yet loaded a write, the check waits a moment for it and, if it still
  differs, says the editor's errors may be for that copy.
- **An edit that names only where it ends is refused.** An edit with an
  `end_line` but no `start_line` replaced the whole file: one replaced all
  292 lines of a game with the 23 it meant for a few of them. It is now
  refused and the file is left as it was.
- **A restore that did not happen no longer says it did.** When
  `restore_file` found nothing to put back, the chat still said the file had
  been put back. It now says it did not, and why.
- **Tool results are sent as text.** A tool's result has always reached
  the model as JSON, so a file it read arrived with its line breaks as
  `\n`, its quotes escaped and its backslashes doubled, and a model copying
  a line out of it could write the escapes into the edit. Results are now
  sent as text by default: the call on one line, then what came back as it
  reads, laid out the way a compaction summary already records it. The
  **Tool Results** setting (and `--tool-result-format` on the CLI) still
  offers JSON. The choice is made when a conversation starts and kept for
  it: a conversation you resume keeps the format it began with, and one
  from an earlier version stays on JSON.
- **A read's range is kept when it is written beside the file list.** A
  model that asked for lines 80 to 120 with `end_line` next to the list,
  not inside the file's entry, got line 80 to the end of the file; a
  `line_numbers: false` written there was ignored the same way. Both now
  apply to every file in the list that does not set its own.
- **A failing command no longer has its program checked.** When a command
  fails, the checker is run on the files it names. For
  `run_game.exe manic_miner.html` that included the executable, and each
  failure came back with a note that a 99 MB program had no problems
  reported. Binary files are now left out.
- **A refused edit says what actually happened.** A model that sent three
  differently written edits, each leaving line 90 as it already was, was
  told it had sent "this identical edit" three times; it now hears that
  three edits have left that part of the file unchanged. And a model that
  had read a file, changed its length and read part of it again was told,
  on an edit to lines it had not re-read, that the file "has not been read
  in this session". It is now told that no read since the last change
  covers those lines.
- **An edit names its file before its text.** The editor's file argument
  is now `file_path`, not `path`. Gemma 4 writes a call's arguments in
  alphabetical order, the order its template shows earlier calls in, and
  `path` came after `new_text`: an edit cut off in a long text, or closed
  once the text was written, never said which file it was for, and was
  refused. `file_path` comes before `new_text`. A call that still says
  `path` works as before.

### Prompts

- **No example the model is shown comes from a test it might be given.**
  The examples in the reasoning-condensation and compaction prompts, the
  editor's description and the file-search tool's were taken from a game
  repair task: its file name, the line its parse error sits on, the column
  of the missing bracket, the collision it gets wrong. A model given that
  task was being handed hints about it. They now come from an unrelated
  task, and a test fails if one comes back.
- **Tool descriptions say what comes back in words.** Every tool description,
  and every model family's template, told the model that a result is a
  `{query, result, success, error?}` object and that `success: false` means
  the call failed. With results now sent as text, a model never sees those
  fields, and it was being taught to look for them. The descriptions now say
  what each result is named by, what it holds, and that a failed one says why,
  which is true in either format. Each family's tool sections were rewritten by
  a model of that family, and a test fails if the old wording comes back. One
  family's template also said a command that exits with an error "has not
  failed"; it has, and the template now says so.
- **MiniMax M3.1 Flash has its own template.** Written by the model itself,
  it is chosen for `minimax-m3.1-flash` and leaves every other MiniMax on the
  existing one.
- **A condensed thought knows what was asked.** When a turn runs out of
  thinking budget and its reasoning is condensed in a request of its own,
  that request now quotes what you typed. It used to see the reasoning
  alone, and a note written from reasoning that never named the file took
  the file name from the prompt's example.

### Library

- **Importing a file that is not a Library export says so.** The Library's
  Import reads the `.library.tar.gz` that Export writes. Given a gzipped
  ebook, it read the book's text as an archive and tried to make a folder
  named after its first line, and on Windows failed with an unreadable
  `ENOENT` full of binary characters. It now says the file is not an export
  and that a book is added by asking the librarian in a chat.
- **A gzipped book can be added.** A book kept as `.fb2.gz`, `.epub.gz` or
  any other readable format gzipped, and text kept as `.md.gz` or `.txt.gz`,
  is now read as the file inside it: by the librarian when it adds a book or a
  folder of them, and by `extract_document`.

### Ollama

- **A rebuilt model is read again for every session.** What a model
  declares (its window, temperature and think-budget message) was read
  once per VS Code window. A model re-created under the same tag kept the
  old values until the window was reloaded; each session now asks the
  server.
- **The context size you set is asked for with booking off.** With "Book a
  context window" off, xOllama is meant to be asked for the size you set on
  every turn. The size never reached the request, so xOllama was asked for
  nothing and gave each turn only its prompt plus the room for a reply:
  113,707 tokens of a 192,000 setting. It is now asked for. An agent's share
  of the window, set on the Agents tab, was lost the same way and now
  reaches the server too.
- **A conversation on xOllama no longer loads its model twice.** Before the
  first turn of a model, Cerebriline sends two short test requests to learn
  whether the server puts earlier thinking back into the prompt. They reached
  the model first and had it loaded at the server's default size, and the
  first turn then loaded it again at the size you set: about 19 seconds
  before the first reply. They now ask for the size the turn will, so the
  model is loaded once. Two conversations started close together also sent a
  pair each; they now share one.
- **A reply's length is limited by the window the server gave.** When
  xOllama gives a conversation a smaller window than the one set, the
  compaction already worked to it, but the limit on a reply's length was
  still worked out from the size set. A conversation given 113,707 of
  128,000 tokens was allowed a 43,000-token reply on top of 75,800 tokens
  of conversation, more than its window holds. The limit now comes from
  the window given.

## [4.100.255] — 2026-10-19

### Agents

- **No more back and forth over `check_file` at the end of a run.** A model
  that had finished was asked to check files it had already checked, and
  files it had deleted.
  - A command that fails already runs the checker on the file it names, and
    that now counts as checking it.
  - Files that are no longer on disk are left out of the reminder, and
    `check_file` now says a missing file is missing instead of calling it
    clean.
  - The reminder is marked as coming from Cerebriline. Models answered it as
    if you had asked ("The user is asking me to run check_file").
- **A finished report is no longer quoted back as a promise.** "This lets the
  player…" was read as "let's", and the reply was nudged as if the model had
  announced work and stopped. The nudge also no longer says "for the second
  turn running" when it is the first.

### Compaction

- **Summaries cite the right tool calls in small windows.** The numbered
  list of calls the summary writer cites against was cut to the ledger's
  budget, which at a 32k window dropped the oldest calls of the stretch
  being summarised and renumbered the rest. Summaries then cited by
  counting, and the calls placed under their sentences were the wrong ones.
  The list now holds every call of the stretch; long inputs are shortened
  to keep it small. What is carried to the next summary is unchanged.

### History

- **Adding a tag no longer crashes the extension.** Saving a tag or a
  favourite reloaded the whole history by opening every conversation's
  messages, and on a large history the extension ran out of memory. Tags
  added while it was stuck were lost. It now reloads the list from the
  saved summaries only.
- **The home list shows a conversation's error count**, as the full
  history already did.

## [4.100.254] — 2026-10-19

### Settings

- **Notice wording and the copy bar moved to the provider settings.** They
  are part of how a model handles notices, so they are now set per provider,
  in the Notices section below the switch that turns notices on, with Load
  default and Reset, and only shown while notices are on. They are gone from
  Settings > Features. Wording set there in 4.100.253 is not carried over:
  set it again on each provider that uses it.

### Fixes

- **`repeat_last_n` keeps -1 on Ollama and opencoti.** The field accepted -1
  and showed no error, but the value was never saved, and a -1 saved earlier
  was dropped as soon as any other sampling field was changed. It is now
  saved and sent. Upstream llama.cpp still refuses -1, as before, because
  that server rejects it.
- **Sampling fields save what they accept.** An integer field such as
  `top_k` or `seed` took a decimal with no error and saved it cut to a whole
  number; it now says the value must be a whole number. On llama.cpp, a
  `n_keep` below -1, or a `repeat_last_n`, `n_keep` or `num_predict` above
  2,147,483,647, made the server refuse every request; the panel now refuses
  them instead.

### Agents

- **Edits to a line you just wrote are no longer refused.** After the model
  added text to the end of a line it had read, the editor still treated the
  added characters as unseen and refused further edits reaching them, as
  "past what you have seen".
- **No "you just changed" note after a refused edit.** A refused edit was
  followed by a note saying the file had been changed.

- **Harness notes no longer read as you speaking.** The task checklist and
  the reminders Cerebriline adds while a model works (an edit with no
  checklist, a repeated passage, a cut-off tool call) were sent as user
  messages. Models took them as instructions from you, and on Gemma 4 each
  one also wiped the model's earlier reasoning from the prompt, so it kept
  starting over with "The user wants to …". They now arrive with the tool
  result they follow.
- **The editor's "retyped N characters" hint points at the right line.** It
  appeared after any long edit that left brackets unbalanced, usually naming
  a fix for some other line, and its "the call above" read as the model's
  own edit. It now appears only when the edit touched the line the bracket
  check has a one-character fix for, and names that line and the call.

## [4.100.253] — 2026-10-18

### Settings

- **A status dot beside the API Provider label.** Grey until checked, green
  when the provider's endpoint answers with the URL and key you set, red when
  it does not answer, refuses the key, or no longer has the selected model.
  Hover it to see what was asked and what came back; click it to check again.
  It also checks when the settings open, when you switch provider or load a
  profile, and a moment after you change the provider's settings or model.
  - The check reads the provider's model list and never sends a prompt, so it
    costs no tokens and does not load a model on Ollama, xOllama or opencoti.
  - The model is looked up on Ollama, xOllama, OpenAI Compatible servers,
    opencoti, LM Studio and LiteLLM, which list exactly the names they serve;
    when it is missing, the tooltip names what the server has. A llama.cpp
    server with one model loaded answers to any name, so a different name
    there is not marked red. Cloud APIs (Anthropic, OpenRouter, Gemini and
    others) accept names their lists leave out, so their model is not checked.
  - Providers that have no such list to ask (Bedrock, Vertex, Claude Code, the
    ChatGPT subscription, the Cline account) stay grey, and the tooltip says
    so. They are checked by their first request, as before.
  - The Vision and agent tabs show no dot: they keep settings of their own,
    and the check reads the main ones.
  - It is not checked while a conversation on that provider is running: the
    conversation's own requests already show whether it answers. The dot
    keeps its last answer, and the tooltip says it was not checked.
- **Save model requests.** A new switch in Settings > General. When it is on,
  every request sent to the model is saved exactly as sent, one file each,
  under `logs/requests/<conversation>/` in Cerebriline's data folder
  (`~/.cerebriline/data` unless you moved it). It is for replaying a turn that went
  wrong, such as garbled text at the start of a reply, to tell the model's
  own output from a server fault. Off by default.
  - Only the request body is saved. Headers are not, so no API key or token
    is written. The body does hold the whole conversation, including the
    contents of files the model read.
  - Files are never deleted. Each one holds the whole prompt, so a long
    conversation can fill hundreds of MB. Turn it off once you have the turn.
  - On Ollama and xOllama it applies from the next request; on other
    providers, from the next conversation.

### xOllama

- **The context size you set is the window you get, or the most the server
  has.** With "Book a context window" off, a 256,000 setting ran on about
  113,000: nothing was asked, and the server sized each request from the
  prompt and the output cap. Now a size you set is always asked for. The
  server grants it in full, or the largest window it has free, as long as the
  conversation still fits. It is no longer all or nothing.
  - "Never go below" still sets the smallest window you accept. It is now
    shown on xOllama whether or not booking is on, because it applies to any
    size asked.
  - With no size set, "Book a context window" books the model's own window,
    also in full or the most the server has. Off, the server sizes each
    request as before.
  - With booking on, the window is held for the conversation and freed when
    you close it. With booking off, each request gets its own window, freed
    as soon as the request ends, on xOllama v0.40.4-xollama.2 or later (the
    opencoti c13 r3 pin); an older xOllama holds it until the conversation is
    closed.
- **A task runs on the context size the panel shows.** A size typed into the
  panel reached the panel and the compaction marker, but a task read the
  size saved in the profile, and kept using it until the profile was saved
  again: a panel reading 128,000 ran a task at 256,000. The panel's setting
  now wins, and the profile fills in only what the panel leaves unset.
  - A conversation that already holds a window asks again when the size
    set has changed since. A window the server granted smaller than asked
    is still kept.
  - Done and Update now wait for the context size to be saved before they
    close or save the profile.
- **A background request no longer costs the conversation its cache.** A
  note that condenses capped reasoning, or a summary, used to ask for a
  window of its own beside the conversation. When the conversation held its
  whole window, the conversation was closed to make room, and its next turn
  re-read the whole prompt (57,865 tokens in one run). Now such a request
  runs inside the conversation's own window while the conversation is idle,
  and nothing is closed.

### opencoti

- **A tool call the server can't read no longer ends the turn with an
  error.** When a model wrote a tool call with arguments the server couldn't
  parse (for example a Windows path written with single backslashes), the
  stream ended with an error and the call's text was lost. With an opencoti
  server that supports it, the server now sends the call's text instead, and
  Cerebriline tells the model its call could not be read, so it can write it
  again. The half-written call is dropped, so it isn't counted twice.

### Chat

- **An edit to a line range shows the line it changes.** When the model
  edited part of a line, such as removing one `}` at a given column, the
  card read "Cerebriline wants to edit this file (LINE 90):" with nothing
  under it. An edit that added text showed only the added text. The card
  now shows the line as it stands and as the edit leaves it, so you can see
  what is removed and what is around it. The header names the column, for
  example "LINE 90, COLUMN 382". Files over 4 MB keep the old card. This
  now also covers the cards that still came up empty: a column edit that
  also names the text it removes, a deletion of matched text, and an insert
  at a column, which showed only the inserted text.
- **Reasoning that looped and was removed now shows a line in the chat.**
  When a turn's thinking repeated one passage over and over, it was taken
  out of the conversation and replaced by a short note, but the only sign
  was that note at the end of the thinking block. The chat now gets a line
  like the other guards, for example "the reasoning repeated one passage 181
  times — removed from the conversation". When the model is also asked to
  try a different approach (once per stretch of looping), the line says so.

### Reading files

- **A new task no longer inherits the last task's reads.** What the model had
  read was remembered for as long as the window was open, across tasks. A
  file put back between two runs was then reported on the new task's first
  read as "changed since you last looked at it… something outside this
  session wrote to it", and edits could be accepted for lines the new task
  had never read. Each task now starts having read nothing.
- **Asking for a file's original before any edit shows the file.** With no
  change in progress, `revision: "original"` on a file nothing had written
  answered "This transaction created that file", about a file the model had
  just read, and the model went round on it. It now shows the file as it
  stands, and says that nothing has written it yet.
- **Putting a file back no longer reads as someone else's change.** After
  the model restored a file with `restore_file`, its next read said the file
  had "changed since you last looked at it… something outside this session
  wrote to it". It now reads as the model's own change, as an edit does.
- **A patch the model applied no longer reads as someone else's change.**
  After `apply_patch`, the next read said the file had "changed since you
  last looked at it… something outside this session wrote to it", and the
  next edit was refused in the same words. A patch is now recorded as the
  model's own write, the same way an edit is. When the patch moved lines,
  an edit aimed at the old line numbers is still refused, now with the real
  reason: the file's length changed.
- **The bracket check's fix stays on the line it names.** On a long line,
  the check could suggest moving a bracket "to column 393" of a 388-column
  line, a place that does not exist. It also never tried the end of the
  line, which on that line was the actual fix. Both are fixed: a suggested
  column is always on the line, and the end of the line is tried.
- **Columns on line 1 of a file with a byte-order mark match the editor.**
  Files saved "UTF-8 with BOM", common on Windows, start with an invisible
  mark. VS Code does not count it; the tools did, so every column on line 1
  was off by one from what the editor and the error list showed, and an
  edit at the column a diagnostic named landed one character early. A
  patch's context on line 1 also failed to match. The tools now leave the
  mark out, as VS Code does, and keep it in the file when they write.
- **A task opened from History starts having read nothing.** Only "New
  Task" cleared what the last task had read, so opening a task from History
  kept the previous task's reads, with the same false "changed since you last
  looked" on its first read.

### Editing files

- **Another program's change to a file is no longer slipped past the
  model.** When a file changed outside the session after the model read it,
  `grep` and `apply_patch` recorded the file as freshly seen, and the next
  edit went through on lines the model had never looked at. `grep` now says
  the file changed and asks for a fresh read; `apply_patch` refuses the
  whole patch, before writing any file of it.
- **A file created or moved by a patch can be edited straight away.** After
  `apply_patch` added a file, the next edit was refused with "has not been
  read in this session", about a file the model had just written. A moved
  file now counts as read as far as its source was. A move onto a file the
  model had read no longer lets an edit land on the moved-in lines it never
  saw.
- **A file the editor creates is protected like one it read.** Another
  program's change to a file the model had just created went unnoticed, and
  the next edit landed on it.
- **A discarded attempt no longer reads as someone else's change.** When the
  change protocol put files back after a failed attempt, the next read said
  "something outside this session wrote to it".
- **`$` matches at the end of a line in Windows files.** `grep`, `sed` and
  `awk` kept the carriage return at the end of each line of a CRLF file, so
  a pattern ending in `$` found nothing, `awk` counted one character too
  many, and `sed` wrote lines it added with Unix endings. The bracket check
  also suggested a column one past the end of the line on these files, which
  the editor then refused.
- **A column edit never cuts an emoji in two.** An emoji and some other
  characters take two columns. An edit between the two halves corrupted the
  character; it is now refused, naming the columns on either side. Text
  inserted at a column takes the file's line endings.
- **The editor will not overwrite what a read cut off.** `read_files` shows
  a line only up to 2,000 characters, but an edit could reach past that
  point, and replacing the whole line erased the part never shown. Those
  edits are now refused, with the way to make them: a column inside the part
  shown, or an edit by text. An edit inside the part shown moves that limit
  with the text, so a deletion cannot bring unseen characters into reach,
  and a line shortened to what the model has seen is no longer limited.
  The same goes for `grep`, which prints 400 characters around a match on a
  long line: an edit by column outside those characters is refused. A line
  that `read_files` showed in full stays editable after a `grep` of it, and
  reading the line with `read_files` lifts the limit.
- **Trying a proposed check no longer blocks the next edit.** The change
  protocol runs a proposed check against the files as they were, then puts
  the edits back. The files ended as they were, but the next edit was
  refused as "changed since you last read it". Another program's change made
  before the check is still caught.
- **An empty file that was read can be edited.** Reading an empty file
  recorded nothing, so every edit of it was refused as unread, however often
  the model read it.

### Capped thinking

- **The note that replaces a capped think is longer, and written as the
  thinking it replaces.** When a turn's thinking ran to its budget, the next
  request carried a short note in its place, about 450 tokens for a think of
  45,000. On some models that note sent the next turn round in a loop. The
  note is now asked for in the first person and the present continuous ("I'm
  reading `game.js` around line 274…"), the same voice as the replay
  compaction. It is given 1,000 to 2,000 tokens, about a tenth of the think,
  so it can carry every call the turn made with what came back, what the
  turn settled and what it ruled out. It is shorter only when the window has
  no room for that much.
  - The same applies to the note written for a reply cut off at the output
    limit.
  - If you saved your own Capped Thinking Prompt (Settings > Features), it is
    kept as you wrote it. The length is still asked for alongside it. "Load
    default" fills in the new prompt.

### Plan mode

- **Switching to act mode when already there no longer ends the run.** If
  the mode had already been switched to act when the model called "switch to
  act mode", the call answered as if it had worked, and the run stopped with
  nothing switched. The call now reports that it is already in act mode, and
  the model carries on. The extension and the CLI now share one version of
  the tool.

### Generation notices

- **Notices work with opencoti's new notice lines.** opencoti and xOllama
  can write a short line into the model's output as its thinking or answer
  room runs out, so the model wraps up instead of being cut off. The line is
  now a plain sentence in the model's own voice, such as "I'm writing the
  conclusion now.", and the server says exactly which line it wrote.
  Cerebriline hides that line from the chat and keeps it in the
  conversation, as before. Lines from servers that still use the
  `<engine_status>` form are hidden too; they used to show in the chat.
  - When you reopen a conversation, a line that matches one of the server's
    built-in notice lines, or one of yours, is hidden. Only a whole line is
    matched, never part of a sentence.
- **Choose what the notices say.** Settings > Features > Generation Notice
  Wording has one box for the thinking notices and one for the answer
  notices. Write one line per step, in step order. Line 1 is the first step
  (60% by default), and a blank line keeps the server's own line.
  `{words}` is replaced with the words left, `{left}` with the tokens left
  and `{total}` with the phase's budget. "Load default" fills in the
  server's lines to start from. It applies from the next request, on servers
  with the new notice lines; older servers use their own.
- **A copy bar for each phase.** Some models now and then write a notice
  line out again, word for word, sometimes many times over. With the Copy
  bar switch on for thinking or for the answer, the server stops the model
  repeating a notice line in that phase, and the model writes a short line
  of its own instead. The thinking switch is on by default, as that is
  where the repeats happen; the answer switch is off. They take effect
  from the next request, and only on servers that offer the bar (opencoti r5
  and later).

## [4.100.252] — 2026-10-14

### Agents

- **No "you just changed this file" after an edit that was refused.** When an
  edit was turned down (for example "Read before editing … The file was not
  modified") and the task had no checklist, the next message told the model it
  had just changed that file. It is now said only about an edit that went
  through.
- **Copying repetitive data is no longer taken for a reasoning loop.** A model
  asked to embed a sound read the file as base64 and copied it into its
  thinking; the file's own padding is one character hundreds of times, and
  the loop guard cut the turn. The guard now checks what the model was given:
  repetition that is already there, at least as long, is the model restating
  what it read. Once the model writes more of it than the source holds, the
  guard cuts as before. Replayed over 88,000 recorded thinking blocks, this
  removes the four wrong cuts found and changes no other.

### Ollama and xOllama

- **Reasoning effort and thinking budget are two settings.** The thinking
  dropdown used to send its choice as the model's thinking level, which on the
  fork's server also capped the thinking. They are now separate:
  - **Thinking budget** is the existing dropdown, renamed. It is the cap,
    sent as `think_budget`: Minimal to Max as a share of the reply, or Custom
    as a token count.
  - **Reasoning effort** is new. It is the model's own thinking level, sent
    as `think` and passed to its template. It lists only the levels the
    selected model states (for example low / medium / xhigh on qwen3.8). It is
    hidden for models that are only on or off. It does not cap anything.
- **Saved profiles keep working without a re-save.** The budget is read from
  where the old dropdown stored it. A profile saved before this release has
  no reasoning effort and uses Default, so it sends `think: true` with the
  same budget as before. On a current xOllama or the fork's Ollama, that
  gives the same cap the profile had.
- **On stock Ollama, pick gpt-oss's level again.** Stock Ollama has no
  `think_budget`. There, the old dropdown's choice reached gpt-oss as its
  level. If you relied on that, choose the level under Reasoning effort; the
  budget dropdown does nothing on stock Ollama.

### llama.cpp and opencoti

- **The thinking budget no longer sets the model's level, and "High" no
  longer fails.** On a llama.cpp server, Cerebriline also sent the budget's
  word as `reasoning_effort`. llama.cpp passes that to the model's chat
  template. On a template that lists only xhigh / medium / low, "High"
  failed every turn with a server error, and "Low" changed the model's level
  as well as the budget. The budget is now sent only as
  `reasoning_budget_tokens`.
- **Reasoning effort, from the model's own template.** The llama.cpp and
  opencoti panels have a Reasoning effort dropdown. It lists the levels the
  loaded model's chat template states, read from the server's `/props`, and
  is sent as `reasoning_effort`. It is hidden when the template names no
  level. opencoti honours it from c13.
- **A server that does not answer is named as the reason.** When the server's
  `/props` cannot be read, the panel now says the levels are not known yet,
  instead of leaving the Reasoning effort dropdown out with no reason. A
  level already chosen is kept, and is not flagged as unsupported until the
  template has actually been read.
- **"Default" means no budget.** With thinking on and the budget left at
  Default, the generic OpenAI-compatible provider used to send a Medium
  budget and `reasoning_effort: medium`. It now sends neither, as the panel
  already said.
- **Servers that publish no chat template get no level.** vLLM and hosted APIs
  behind the generic OpenAI-compatible provider have no `/props`, so the
  Reasoning effort dropdown is not shown there and no `reasoning_effort` is
  sent. Before, the budget word reached them as one.

### Generation notices (opencoti and xOllama)

- **New: Generation notices.** opencoti and xOllama profiles have a
  Generation notices switch, off by default. When it is on and the server
  supports notices, the server writes one short line into the model's own
  output as the model nears the end of its thinking or answer room, so it can
  wrap up instead of being cut off. Each phase takes up to four steps, as a
  percent of its room. The default is 60, 70, 80 and 90.
- **A message you send mid-run is announced.** A message queued or steered
  while the model works makes the server plant a line saying one is waiting.
  The message's text is not sent with it.
- **The line is hidden from the chat and kept everywhere else.** It stays in
  the conversation sent back to the server: removing it would make the server
  re-read the answer from that point on every turn.
- **Only the conversation's own turns ask for notices.** Compaction
  summaries, titles, commit messages and calls made for another conversation
  never do.
- **Servers without notices are not affected.** The setting is ignored on a
  server that does not report the capability. opencoti plans notices for its
  c13 build; until a server reports them, nothing changes.

## [4.100.251] — 2026-10-13

### SDK

- **The npm packages now carry the fork's own fixes to two libraries.** The
  SDK changes the Ollama library and the EPUB library it uses, and those
  changes lived only in this repository. An installed `@cerebriline/sdk` got
  the unchanged libraries from npm instead. Both are now built into the
  packages. What that fixes for anyone using the SDK from npm:
  - **Thinking effort on Ollama and xOllama.** Every level was sent as a plain
    "think", so the server used the model's own budget whatever was asked.
    `high` is now sent as `high`.
  - **Sampler settings the Ollama library does not know**, such as a presence
    penalty of 0 or a thinking budget, were dropped from the request. They are
    sent.
  - **EPUB files whose package files use namespace prefixes** could not be
    read.
- **A fresh install works.** The packages asked for any zod 4 from 4.3.6 up,
  npm chose a newer one than the SDK was built with, and the first session
  with tools failed with "Cannot read properties of undefined (reading
  'push')". The packages now name the exact zod version they were built with.
- The release's own install test now runs a session against a stand-in server
  and reads the request, so a package that loads but sends the wrong thing is
  caught before it is published.

The extension and the CLI were never affected: they are built inside the
repository, with the changed libraries.

## [4.100.250] — 2026-10-13

### SDK

- **A session reports what it was built with.** `onConfigResolved` on the
  session configuration is called before the first request with the context
  window, the output cap, thinking, the sampler, the provider and session
  settings (secrets removed) and the system prompt as it will be sent. It also
  lists which provider fields came from a profile stored on disk and not from
  the caller. Throwing from it stops the session from starting. The result of
  starting a session carries the same report.
- **A session can ignore the stored provider profile.**
  `storedProviderSettings: "ignore"` builds it from the configuration passed
  in and nothing else, so one run cannot inherit a sampler, a window or a base
  URL from another.
- **`contextWindow` on the session configuration** sets the lead's window,
  including the `num_ctx` sent to a server that takes one.
- **`dataDir` on `ClineCore.create`** puts everything the process stores under
  one directory.

These are for programs that drive Cerebriline through `@cerebriline/sdk`, such
as a test harness. Nothing changes in the extension or the CLI.

## [4.100.249] — 2026-10-12

### Images

- **`render_image`: the model draws screens and diagrams by writing them.**
  Asked for "rendered images showing the workflow of the application", a model
  used the image generator and got dashboards with garbled labels. An image
  model cannot write a word. The new tool takes HTML and CSS, SVG or a Mermaid
  diagram that the model writes and renders it in a headless Chrome, so every
  label is the text that was typed. The picture is exactly as large as what was
  drawn unless a size is asked for; `width`, `height`, `scale` and `crop` set
  it. Relative links resolve from the workspace, so a screen can use the
  project's own stylesheet. A diagram can be saved as `.svg`. It needs no image
  endpoint and no model, and answers to the browser's approval box.
- **`transform_image`: resize, crop and convert.** One side or both (with
  `inside`, `cover`, `pad` or `stretch`), a crop in pixels, and the format from
  the file name: `.png`, `.jpg`, `.webp`, `.ico`, `.icns`. The source is never
  changed. No shell command and no installed program is needed.
- **`generate_icon`: proposals to choose from, then every icon file.** With a
  prompt it draws several candidates and shows them on one numbered sheet; the
  model asks you which one. With the chosen one it writes `.ico`, `.icns`, a
  1024 pixel PNG and the PNG sizes a page and a phone ask for. An image you
  already have can be turned into an icon the same way. Offered when an image
  endpoint is set on the Images tab.
- **`generate_image` no longer offers itself for mockups**, and says to write
  anything with words in it as HTML, SVG or Mermaid instead.

### Skills

- **Three built-in skills for media, turned on by default:** `media-images`,
  `media-audio` and `media-video`. A model had to be told that it could
  generate images at all. The skills say which tool fits which job, how to make
  a picture of a screen from the application's own markup, when a README wants
  a Mermaid block and when a rendered file, and where each tool is switched on
  when it is missing. Turn one off in the Skills tab.

### Agents

- **The agent's live output no longer blanks between steps.** When an agent
  started a new step, the Inspect view was cleared at once and showed "Nothing
  generated yet" until the model answered. The previous step now stays on
  screen until the new one produces its first text.

## [4.100.248] — 2026-10-12

### Compaction on local servers

- **Compaction starts while the summary still fits.** On Ollama, xOllama,
  llama.cpp and opencoti the summary is written as the conversation's next
  turn, which reuses what the server already holds. It only fits if the
  conversation, the summary and one more turn are inside the window. The
  trigger waited for 90% of the window, by which point the summary no longer
  fit: it was refused, the fallback released the conversation's window, and
  the next turn read the whole prompt again. The trigger now leaves that room,
  so on these servers compaction starts somewhat earlier than 90%.
- **A summary that cannot fit is not attempted.** The check before it starts
  now counts what the last turn added and the summary's own output.
- **A summary request the server says is too large is not sent again.** It was
  retried twice unchanged.
- **No more refused request at the start of every xOllama session.** A small
  probe sent when a session opens was booked too small and answered with an
  error before being sent again.
- **A background request no longer waits minutes behind its own
  conversation on xOllama.** When the conversation held its whole window, the
  note written after the thinking budget is spent (and any other background
  request) waited for the server's idle timeout, up to five minutes, with
  "waiting for room" notices. The conversation's idle window is now released
  at once to make room, and the next turn re-reads the prompt.
- **The "waiting for room" notice says when a request gave up.** It used to
  say the request "was sent" after a wait that had in fact been cut short.
- **Compaction no longer runs twice when the recent messages are too large to
  keep.** It compacted keeping them, found the result still over the limit,
  threw it away and compacted again without them: about two and a half minutes
  instead of one on a local model. Their size is known before the first pass,
  so the pass that cannot fit is not run. The "recent messages were not kept"
  notice still appears.

- **A tool call whose `intent` turns into the model's reasoning is cut.** A
  model that stops using its thinking can write it into the `intent` of a
  call instead; one such call ran to 82,000 characters, could not be read and
  cost almost six minutes. A call whose `intent` passes 2,000 characters is
  now stopped while it is being written, and the model is told to make the
  call again with a one-sentence `intent`. It is one rule for every model and
  for agents. If the same call is stopped twice in a row, the third attempt
  is let through.
- **"Cut runaway tool calls" is a switch in Features, on by default.** Turn
  it off to check whether it is the cause of something odd; a change applies
  from the next task.
- **xOllama shows a tool call while it is being written.** With an xOllama
  that supports tool-call progress, a turn spent writing one long call
  reports progress instead of minutes of silence, and the cut above can act.
  Stock Ollama sends a call only when it is complete, so the cut has nothing
  to read there.
- **A cut response now stops the server.** When Cerebriline cut a response
  mid-stream (a runaway tool call, or reasoning going round in a loop), the
  server went on generating the abandoned reply to its end, beside the request
  that replaced it. The request is now closed at the cut: the server stops
  within a second and the next request picks up where the conversation was.
  In a test on xOllama the same task took 37 seconds where it took 65.
- **A turn cut at the output limit no longer evicts the conversation.** The
  note written from a discarded turn's thinking was a separate request; on
  xOllama it had no room beside the conversation's reserved window, so the
  conversation was released and the next turn read the whole prompt again.
  The note is now asked of the conversation itself, as one more turn that is
  not kept, whenever it fits what is left of the window.
- **A run no longer ends on "admission rejected" while an agent is working.**
  On a server with room for one conversation, an agent holds that room while
  it works. If the main conversation was woken in the meantime, the server
  refused its turn and the run ended there, with the agent's work unread. The
  main conversation now waits for room and retries, as agents already did.
- **An agent no longer waits five minutes to start on a one-window xOllama
  server.** The main conversation kept its whole window reserved while it did
  nothing but wait for the agent, so the agent's first turn was refused until
  the server's idle timeout. A refused turn now takes the window of an idle
  session of the same conversation: the waiting main conversation gives way
  to its agent, and a finished or stopped agent gives way to the main
  conversation. A session that is generating is never interrupted. The
  session that gave way reads its prompt again on its next turn.
- **A compaction no longer releases its own conversation on xOllama.** The
  retrospective step was a separate request with no room beside the
  conversation's reserved window, so the conversation was released mid-way and
  a notice said so. It now runs as part of the conversation when it fits,
  including when the review council is on (it used to run after the session
  had been handed back, so the notice still appeared at every compaction).
- **The compaction row shows what the server counted.** The figure after the
  arrow was an estimate and could disagree with the context bar (a row said
  39.9k where the next request measured 28.3k). It now reads "about" until the
  next request has run, then shows that request's count.
- **Clearer wording when a background request has no room.** The notice said
  "96000 booked, 0 free", which read as tokens in use. It now says the
  conversation keeps its whole window reserved while idle.
- **The log shows how an unreadable tool call began and ended.**
- **The log says what the model was shown of its earlier thinking.** One line
  per run states what Reasoning replay resolved to and what decided it (your
  setting, the server probe and its figures, or the default for an endpoint
  that was not probed).

### Messages typed while the model is working

- **A message typed while the model is working waits in the queue again.** It
  is read when the model has finished what it is doing. It used to cut in at
  the model's next step, every time.
- **Ctrl+Enter sends a message now.** The model reads it at its next step
  instead of when it has finished (Cmd+Enter on a Mac; Ctrl+click on the send
  button does the same).
- **A queued message has a "send now" button.** The arrow on its row in the
  queue does for a waiting message what Ctrl+Enter does at send time.
- **A removed thinking loop can be checked in the log.** When repeated
  reasoning is removed from a turn, the log now records how many times the
  passage appeared, where in the turn its copies sat, and the passage itself
  (`[reasoning-loop]` in the extension log). It used to record only the size.
- **An agent's live output no longer shows each tool call twice on xOllama.**
  The call appeared as the model wrote it and then again as JSON. Empty
  "tool call" entries that cut the thinking into fragments are gone too.
- **No more false "doesn't support images" warning on Ollama and xOllama.**
  A model the server lists as able to read images (for example
  `deepseek-v4.1-flash:cloud`) was flagged as unable to once it appeared in
  the server's model list. The chat box now asks the server.

## [4.100.247] — 2026-10-11

### Several VS Code windows at once

- **Settings no longer revert.** Every window kept its own copy of the
  settings from the moment it opened and wrote the whole copy back on any
  change, undoing what the other windows had changed in between. A window now
  writes only the setting it changed.
- **A change shows up in the other windows** within about a second, without a
  reload. Two things stay with the window they were made in: the Plan/Act
  mode, and a message being typed.
- **A conversation belongs to one window.** A conversation that is open in one
  window cannot be opened, continued or deleted from another; the other window
  says where it is open. "Delete all" leaves it alone too. It is free again as
  soon as the first window starts a new task, opens another conversation or
  closes. A window that crashed stops holding its conversation by itself.
- Conversations in different windows run in parallel as before. On a local
  model they still share one GPU: a second conversation may wait for space the
  first is using.

### The chat in its own window

- **Undock Chat** (the new button in the Cerebriline title bar, or the command
  of that name) moves the chat out of the sidebar into a window of its own,
  for a second monitor or a small screen. The conversation carries on.
- While it is undocked, files and diffs the chat opens go to the main window,
  not on top of the chat. The window's title bar has the sidebar's buttons
  (new task, history, settings) and **Dock Chat**.
- **Dock Chat**, the button left in the sidebar, or closing the window brings
  the chat back.

### Browser automation with Playwright

- **MCP Servers > Add Local** has presets. **Playwright** fills in Microsoft's
  Playwright MCP server (`npx @playwright/mcp@latest`): the model gets a real
  browser it can open pages in, click, fill forms and read.
- A new built-in skill, `browser-automation`, teaches the model to use it.
  Like the other built-in skills it ships turned off: switch it on in the
  Skills tab.

### Synced with upstream Cline 4.1.23

This release brings in 375 upstream commits. What you will notice:

- **A message sent while the model is answering now interrupts it.** The
  response in flight stops, what it had written stays in the conversation, and
  the model answers your message next. Before, the message waited for the turn
  to end.
- **A failed provider request is retried** when the provider reports a
  temporary error, instead of ending the turn.
- **Imported conversations compact** like native ones.
- **Settings links open the right place**: a link to a setting now opens its
  tab and scrolls to the control.
- **The CLI starts faster**: it loads its core on first use.
- **Yolo mode has a rewritten prompt**, and the instruction to finish with
  `submit_and_exit` is firmer.
- With reasoning turned off, more providers are now told so explicitly.

Kept as they were in Cerebriline: the 32,000-token default output cap, the
compaction trigger and its summary floor, two request retries per call, and
the task-progress checklist, which upstream removed.

### Fewer turns lost to broken calls, loops and a stale checklist

From a review of a day of v9-agentic runs:

- **A tool call the model wrote wrongly no longer poisons the conversation.**
  When a gemma-family model closes a string the wrong way, the call cannot be
  read and nothing runs. Cerebriline now recognises this, tells the model
  exactly what was wrong, and keeps the broken call out of the conversation.
  Before, the model was told it had "called nothing" and often wrote the same
  broken call again.
- **A second broken call no longer ends the run.** The model used to be asked
  to rewrite a broken call once per run; a second one, even a different one,
  ended the run with nothing done. It is now asked again whenever the broken
  call differs from the last one it was asked about. Writing the very same
  broken call twice in a row still ends the run.
- **A compaction is no longer thrown away one turn later.** When a turn of
  long thinking had been shortened to a note just before the conversation was
  compacted, the next request sent the whole uncompacted conversation again
  and compacted a second time. Seen as two compactions within a minute or
  two of each other. The saved compaction is now matched against the
  conversation as stored, so it stays in force.
- **Recovering from a reply cut off by the output limit no longer discards
  the latest work.** When that recovery had to trim the conversation a second
  time, it kept what the first trim had kept and dropped everything newer,
  so the model was sent the same conversation again and started over from a
  file it had already changed. Newer messages are now kept ahead of older
  ones.
- **That recovery now leaves room for the retried reply.** It used to trim
  the conversation only down to the point where compaction starts, nine
  tenths of the window, so the retried turn was often cut off again. It now
  trims to half of the space left after the system prompt and tools.
- **The summary written during that recovery is kept.** When the summary
  plus the recent turns came back too large, the whole summary was thrown
  away after several model calls. The recent turns are now shortened instead.
- **Agents go to the server their own tab names.** With the session on
  xOllama on one machine and the Agents tab on xOllama on another, agents
  were sent to the session's machine and failed with "model not found".
  The same applies to the Escalation tab.
- **The thinking checkbox no longer switches itself off.** Loading a saved
  configuration that says nothing about thinking, after one that had it on,
  used to store "thinking off" on the tab, and agents then ran without
  thinking. The box now stores only what you click. If a tab was affected,
  tick "Enable thinking" on it once and save the configuration again.
- **An Agents or Escalation tab says when it follows the session.** A tab
  that does not set thinking runs with the session's setting, and now says so
  under the checkbox.
- **`create_agent` says which argument is missing.** Called without a
  description it used to answer "Cannot read properties of undefined".
- **Reasoning that repeats itself is removed at once.** A turn that loops on
  one passage keeps a one-line note in place of the repeated text, so the next
  request does not carry it.
- **Compaction leaves such a turn out** when it is the last thing in the
  conversation.
- **The task checklist is kept up to date.** Changing a file while the
  checklist is missing, or says everything is done, now prompts the model to
  add the step it is working on. Checklist reminders also reach the model
  during a run now; before, they were dropped on most tools.
- **The editor asks for `path` and the other short arguments before the
  text**, which makes a long edit less likely to arrive without them.
- **After compaction the model's own assessment of the work is carried as
  its own thinking**, in plain prose, on a turn of its own. It mentions
  replies lost to the output limit, thinking that ran out of budget and loops,
  with the advice to work in smaller steps.
- **Answering a message you send mid-run no longer draws a "make a tool
  call" prompt.** The model is told only that its answer was passed on and
  that the work it was doing is still open.

### The panel no longer runs out of memory on a long conversation

On a long conversation the Cerebriline panel could turn grey while the task carried on behind it. The panel's own process had run out of memory: while a model was streaming, the whole conversation was re-sent to the panel up to twenty times a second, and past a couple of thousand rows the panel needed longer to take each copy in than the time between them. The copies it had not reached yet piled up until it died.

- While a model is streaming, the whole conversation is now sent once a second. Each token still arrives straight away as its own small message.
- The panel takes a copy of the conversation in one pass, and rows that did not change are not redrawn.
- The panel now tells the extension when it has taken a copy in, and the extension holds the next one until then (or for two seconds at most).
- A message that is still being written is sent to the panel at most every 50 milliseconds instead of once per token.
- If the panel stops answering for thirty seconds while a task is running, the extension log now says so, and says again when it comes back. Before, a dead panel left no trace in the log.

Measured on a conversation of 4,000 rows at 60 tokens per second: the panel's memory stays near 100 MB. Before the fix it stopped responding within seconds on 2,000 rows and grew by several gigabytes in a minute and a half.

## [4.100.246] — 2026-10-10

### Code search by meaning: agents and the CLI

- **Agents** the lead starts are now offered `search_codebase`'s `semantic`
  mode in a folder that is indexed. The index is the lead's; the lines of a
  passage are given as they are in the agent's own copy of the folder.
- **CLI**: `--code-index` (or `CLINE_CODE_INDEX=1`) turns the mode on for the
  folder the run is in. It needs `CLINE_EMBEDDING_BASE_URL` and
  `CLINE_EMBEDDING_MODEL`, and downloads LanceDB into the data folder the first
  time.

### xOllama: no more silent five-minute pauses

- On xOllama a run could go silent for about five minutes after a turn whose
  thinking hit its budget, or around a compaction. The note or summary written
  then is a request of its own, and it was refused for space the conversation
  itself was holding while idle; it only got through when the engine's
  five-minute idle timer released the conversation.
- Background requests (thinking notes, compaction summaries, titles, commit
  messages, generated prompts) now ask for exactly the space they need and
  get an answer at once.
- If the only thing in the way of a conversation's own note or summary is
  that conversation's idle window, the window is released straight away and
  the request runs. The next turn re-reads its prompt once, as it already did
  after the pause. The chat says so in a status row.
- In every other case nothing is released. The request waits as before, and
  the chat now shows a row when it starts waiting and when it is sent.
- Starting a new conversation right after closing one no longer waits five
  minutes with the model already loaded. Closing a conversation now gives
  its window back to xOllama at once; before, it stayed booked until the
  engine's idle timer ran out.

### Web scraping for any task

- **Settings > Features > Web scraping** (was "Web scraping for the
  librarian") has a new tick, **Only for the librarian**, on by default: as
  before, only the librarian scrapes, to make books.
- Untick it and every task is offered a `web_scrape` tool, with or without
  the Library: search the web, list a site's pages, read a page, and
  **crawl** a site into a folder of the workspace.
- A crawl saves the site itself, unaltered: each page as the site served it
  and as the browser rendered it, every stylesheet, script, picture and font
  the pages use, and a markdown reading of each page, with an `index.md`
  listing it all. Use it for a site you want reworked or used as the source
  of new pages. Ask for "text only" to keep just the markdown, as notes.
- How much a site crawl may fetch is yours to set under Features: files
  (2,000), largest file (25 MB) and total (300 MB).
- The files go to disk, not into the model's context. The tool says whether
  the whole site was read or which linked pages were left out.
- When a crawl stops at one of your limits, the model is told first and asked
  to tell you: which limit, how much was left out, and the setting that
  raises it. The limits count the whole folder, so a resume does not get past
  them until you raise them.
- A crawl can be continued. Ask to resume it and only the pages not yet read
  and the files not yet fetched are downloaded; what is in the folder stays.
- "Allow web scraping" in the API configuration is still needed, and the page
  and depth limits under Features still cap every crawl.
- CLI: `--web-scrape` (or `CLINE_WEB_SCRAPE=1`).

### Fewer "are you finished?" reminders

- A task that answered the end-of-run reminder by checking its work and then
  said it was done in one short sentence was asked again, sometimes twice.
  That sentence now ends the run.
- A task that did its work and then said it was complete is no longer asked
  whether it is finished. Neither is one that reports having stopped at a
  limit you set. Every other reply that calls nothing is asked as before,
  including a status with work still to do.
- The reminder no longer reads as an order to keep going when a task stopped
  at something only you can change, such as a limit you set.
- A reply opening "I have completed ..." counts as saying the work is
  complete, as "... is complete" already did.
- When the checklist has unticked items at the end of a run, only the
  checklist reminder is sent. The general reminder used to arrive with it
  and ask for a one-sentence answer, which left the boxes unticked and
  brought the checklist reminder back.

### Searching files with very long lines

- A file search for text that sits on a very long line, as in a minified
  script, answered "No match" although the text was there. It now shows the
  part of the line around the match and says where in the line it is.
- A codebase search printed such lines from their start, so the match was
  often outside what was shown and one search could fill the whole reply.
  Long lines are now cut around the match.
- A codebase search could show the lines before a match under the previous
  file's result, and left out the matching line itself. Both are fixed.
- A file search called with a list of patterns instead of one pattern was
  refused. One entry is now taken as the pattern, and several as
  alternatives, as literal texts too.

### Message history

- What you have typed in the message box and not sent is still there after
  the window reloads or the panel is closed and reopened.
- Ctrl+Up and Ctrl+Down in the message box walk through the messages you
  sent before. Ctrl+Down past the newest gives back what you were typing.
  On macOS the keys are Cmd+Up and Cmd+Down; in a box that holds text,
  Cmd+Up first moves the caret to the start, as in any text box.
- Settings > General > Message history switches this on or off and sets how
  many messages are kept (50 by default, 500 at most). Switching it off
  deletes what was kept.

## [4.100.245] — 2026-10-09

### Commands whose end VS Code never reports

VS Code has open faults where a command sent to the terminal finishes but the
extension is never told: for some multi-line commands and `( ... )` subshells
the end signal is lost, and for some no output is delivered at all
(microsoft/vscode#250764, #316556, #324392). The command sat "running" until
the five-minute limit while the terminal was back at its prompt.

Three cases now end on their own:

- The end marker was read but the stream stayed open: the command finishes two
  seconds later, with its exit code.
- Output arrived, nothing reported the end, and the shell's own prompt has been
  the last thing printed for ten seconds: the command is treated as finished,
  and the result says the exit code is unknown. This applies to Windows prompts
  (`PS C:\path>`, `C:\path>`).
- The command started and nothing else arrived: the result says the output was
  not delivered, gives the terminal's visible contents, and suggests sending the
  command on one line or from a file.

A command the shell never started is still reported as such; the two are told
apart by whether VS Code saw the command start.

### Code search by meaning

The model can now find code by describing it. In a folder you opt in,
`search_codebase` gains a `semantic` mode: the query is a question in plain
words ("where is a user's password checked") and the answer is the passages
that best match, each with its file and lines. It is for when the model does
not know what a thing is called; regex search and `ask_lsp` are still what it
uses when it does.

- **Off by default, on per folder**: Settings > Library > *Index the code of
  this folder*. Building the index sends every source file of the folder to the
  embedding model set in the API configuration.
- Files `.gitignore` leaves out are left out, and so are binaries, lockfiles,
  generated files and anything over 256 KB.
- The index is brought up to date when a task starts and with **Update now**;
  only changed files are read and embedded again.
- In a folder that is not indexed the tool is unchanged.
- Not yet offered to agents started by the lead, and not in the CLI.

## [4.100.244] — 2026-10-09

### Check for updates, by hand and while the window stays open

The About tab in Settings has a **Check for updates** button. It asks GitHub
for the latest release at once and answers with a notification: a newer version
with Install, or that you are on the latest.

The automatic check also runs while a window stays open. It used to run once,
twenty seconds after the extension started, so a window left open for days
never heard of a release published after it started. It now looks again every
hour and asks GitHub at most once a day, as before.

### An error count on each conversation

The history list shows how many errors a conversation had, as a red label on
its row: failed tool calls, failed requests and stopped runs. It makes the run
that went wrong findable without opening each one. The count starts with this
version; earlier conversations show no label.

The report collector (`tools/Collect-CerebrilineReport.ps1`, version 1.2.0)
shows the same count as an `errors` column in its session picker and writes it
to `environment.json`. A session recorded before the count existed shows `-`.

### An unfinished shell command is reported, not waited on

When a command has an unclosed quote or bracket, PowerShell does not run it:
it stops at its continuation prompt (`>>`) and waits for the rest. The tool
used to wait with it for five minutes and then say the command was still
running, and the terminal stayed occupied for the rest of the session.

Such a command is now reported after a few seconds as not run, with the reason
and a note on PowerShell quoting, and the pending input is cancelled so the
terminal stays usable. Reading the terminal's contents as a fallback is limited
to five seconds, and the log records how a command ended whenever the shell did
not report its end.

## [4.100.243] — 2026-10-09

### Scrolling a page is no longer stopped as a loop

Reading a long page in the browser is the same call sent again and again:
`scroll_down`, with nothing else in it. The loop guard counted those as
identical calls, on the premise that the same arguments give the same result,
and stopped the run at the seventh. For a scroll the premise is false: each
one shows the next part of the page.

`scroll_down` and `scroll_up` are no longer counted by that rule. The answer is
still compared, so a scroll that keeps showing the same screen, at the end of
the page, is still warned about.

### A refused `spawn_agent` call says why

`spawn_agent` is not offered when the session's endpoint serves one request at
a time, which is what an empty "parallel sessions" field means on most
providers. A model that called it anyway was told only that the tool was
unavailable, with a list of every other tool, and usually sent the same call
again.

The refusal now gives the reason, names the configured agents that can be used
instead, says that calling it again will be refused the same way, and says the
user can change it by raising the profile's parallel sessions.

## [4.100.242] — 2026-10-07

### Documents are read in a process of their own

Reading a book used to happen inside the session's own process, which in VS
Code is the extension host that every installed extension shares. A long
scanned PDF is hundreds of megabytes of decoding and text recognition, and when
that process ran out of memory the whole host went down: the conversation
stopped, and every other extension restarted with it.

Each document is now read in a separate process, started for that one file and
gone when it has answered. This covers `library_check`, `library_add` and
`extract_document`, for every format, in the extension and the CLI.

- A reader that runs out of memory, or stops for any other reason, is one file
  that was not read. The call's report names the file, the page it stopped on
  and why, and goes on with the rest. The session is not affected.
- Progress, cancelling, and the vision model reading scanned pages all work as
  before.
- At most two documents are read at once, however many a single turn asks for.
- The log says, for each file, how long the read took and how much memory it
  needed at its peak.
- A book's pictures stay on disk from the moment they are read until they are
  filed, and are filed one at a time. Before, every picture of every book in a
  `library_add` call was held in the session's memory until the call ended:
  396 MB for one 769-page book. Filing that book now peaks at 311 MB in all.
- Pictures left behind by a session that ended mid-import are cleared on a
  later import.

Where a reader process cannot be started, the document is read in the session's
own process as before, and the log says so.

### EPUBs that would not open

About one EPUB in twenty-five failed to open with "Cannot read properties of
undefined (reading 'navMap')" or "(reading 'metadata')": in one import, 21 of 35
books. The files were fine. Their package files write each element with a
namespace prefix (`<opf:package>`, `<ncx:navMap>`, `<ns0:package>`,
`<odfc:container>`), which is valid and which the EPUB parser did not
understand. They now open, as do books with an empty table of contents or an
empty guide, a chapter listed in the reading order but missing from the book,
or a link to a stylesheet the book does not carry.

Measured on a shelf of 7,157 EPUBs, each opened and every chapter loaded
with the old parser and the new one: 512 books that failed now open, and no
book that opened before fails now. The 37 that still fail are damaged (cut
short, not a ZIP archive, broken XML) or encrypted, and each says so.

### The import report stays

When `library_check`, `library_add` or another call that shows live progress
ends, its row now keeps what it came to: a **Report** line under the call,
collapsed to its first line, that opens to the whole report and has a copy
button. Before, the progress lines went with the call and the row was left
with nothing but the file names, so a run with many failures could not be
reviewed.

### Export what you tick, and delete with a Yes

In **Settings > Library**, the **Export** button on every section, shelf and
book is gone. Each has a box to tick instead, and the boxes mix: some books
from one shelf, a whole shelf from another section and a whole section can go
into one file. A section or shelf partly ticked shows a partly filled box.
**Export all…** is now **Export…**: with nothing ticked it writes the whole
Library, with something ticked only that, and the line under it says which.

**Delete** is a trash-bin button, which leaves the row more room for the
title, and it asks a question with **Yes** and **No** before anything moves:
"Move "Godot Tilemaps" to the trash? It is kept there 30 days." Removing a
shelf or section says how many books go to the trash with it.

### The checklist reads lists without boxes

A model that kept its checklist as a plain list, `["Inventory the books",
"Import Data & AI", "Report"]`, had it read as nothing: no checklist at the
top of the task, and the `task_progress` tool answering "No checklist sent"
to every list it was given. Each entry is now an item, open unless it starts
with `[x]`, and the same goes for the list sent as the text of an array, or
as plain lines with no boxes. Nothing is ticked from the wording: "Data & AI:
done" stays open until the model ticks it.

The reminder of the checklist, written to the model every few calls, no
longer shows at the end of a tool's **Report**. It used to end every third
import report with "Task progress (0/0 done)".

### Files up to 1 GB are read, and the limit is a setting

The Document Reader refused any file over 200 MB, a limit from when books
were read inside the extension itself. Each file is read in a process of its
own now, so the limit is 1 GB, and **Largest file to read** sets it: in the
Document Reader's options and in **Settings > Library**, one setting shown in
both. A file over it is refused by name, and the message says where to change
it.

Measured on the largest books of a real shelf: a 228 MB EPUB read in 3 s with
812 MB of memory at its peak, a 411 MB scanned PDF in 80 s with 2.6 GB. Two
files are read at once, so lower the limit on a machine with little memory.

### Related documents are no longer taken for versions

The Library's duplicate check took documents that share much of their text
for versions of one another. A folder of AMD's processor manuals showed why
that is wrong: the references for two different processors share 77% of
their text, because whole register chapters are reused, more than two
revisions of one revision guide do (68%). Every pair was reported as
"probably another version", and the model stopped to ask.

A document with pages is now also known by its running heads, the line
printed on most of its pages ("56683 Rev 1.04 - Nov 2021 Revision Guide for
AMD Family 19h Models 00h-0Fh"). When their identifying part differs, the
documents are different, however much text they share, and nothing is
reported. Between revisions only the revision and the date change, so those
are still found. A shared title with almost no text in common no longer
counts either: every volume of the AMD64 programmer's manual carries the
title of the whole set.

On that folder of 61 manuals, the pairs reported went from every processor
reference against every other to the ones that matter: the same file twice,
revisions of one document, and parts of one volume.

## [4.100.241] — 2026-10-06

### Built-in skills

Cerebriline now ships with skills of its own. They appear in the Skills tab
under **Built-in Skills** with nothing to install, in the extension, the CLI and
the SDK alike.

Sixteen to start with: the fifteen below, and the librarian, described under
The Library.

For deploying and running:

- **mandatory-qa-prompt-and-issue-resolution** (Chris) asks, after a change to
  code or configuration, whether to run QA on it, runs a QA plan fitted to the
  change and reports, then asks whether to fix what it found.
- **docker-compose-deploy** (Chris) deploys the open project to local Docker
  from its compose file or its Dockerfile, and verifies the deployment. Its
  commands now work in bash as well as PowerShell, and its reachability check
  waits for the app to come up.
- **build-project** builds the open project the way the repo defines, and its
  Docker image when it has one.
- **run-project** starts the open project, waits until it answers and opens it
  in the browser.

The last three refer to each other and are meant to be turned on together.

For test-driven development:

- **tdd-wizard** starts a project or a feature test-first. It learns about the
  project, takes your specification or writes one with you through questions
  about goals and scope, develops the test cases with you, then generates,
  validates and writes the tests. At the end it offers to carry on with the
  next phases or to leave them to you.
- **tdd-gen** writes the implementation that makes existing tests pass, without
  changing the tests.
- **tdd-test** runs the project's tests the way the repo defines and reports
  the failures.
- **tdd-coverage** measures coverage and proposes a test for each gap.

The TDD set follows the workflow in Duke Harewood's article
"[Test-Driven Development with Claude Code: Practical Guide](https://aiskill.market/blog/tdd-with-claude-code)"; each skill credits it.

For spec-driven development, after [Get Shit Done (GSD 2)](https://getshitdone.help/):

- **sdd-wizard** is the way in. It reads the project's planning files, says
  where the work stands and runs the next step, one at a time or, when asked,
  on its own until the milestone is done or something needs you.
- **sdd-discuss** turns an idea into an agreed specification: it reflects your
  vision back, reads the code, asks in short rounds, and writes the brief and
  the numbered requirements for you to approve.
- **sdd-plan** cuts a milestone into slices that can each be demonstrated,
  riskiest first, and a slice into small tasks that each name their files,
  their steps and the command that proves them.
- **sdd-execute** does one task, verifies it and writes down the evidence.
- **sdd-verify** closes a slice, writes and runs its acceptance script,
  reassesses the rest of the roadmap, and at the end audits the milestone
  against what was promised.
- **sdd-quick** is for a small change that needs none of that, and
  **sdd-status** reports where things stand.

The plan is kept in a database in your project (`.sdd/sdd.db`), and turning on
any of the seven gives the model one tool, `sdd`, to work it. The model asks
what the next step is and is given the one that is due, with the task's steps,
its files and the command that proves it. A step out of turn is refused with
the reason: no roadmap before you approved the requirements, no task marked
done without the output of its verification, no slice closed on a failed
acceptance check. A small model no longer has to keep its place by reading and
ticking files. The markdown beside the database is written from it after every
change, for you to read and review; the work continues in a new chat. With Subagents on, each task runs in an agent with a
fresh context and its changes are checked before they are adopted; with
Teammates on as well, independent slices can run side by side. In a git
repository a slice can be built in its own worktree and merged when it is
verified, so your working copy is untouched until then.

In the Skills tab, **Built-in Skills** and **Global Skills** now open one at a
time: opening one closes the other, and a closed list says how many skills it
holds and how many are on.

All ship turned off: turn on the ones you want. A built-in skill can be
switched on and off and opened to read, but not edited or deleted, since an
update replaces it. The switch is kept in your settings and survives updates.
To change what one does, create your own skill with the same name; yours
replaces it.

### The Library

A place for what you want the model to be able to look things up in: ebooks,
manuals, papers, notes and web pages. Turn it on under **Settings > Library**,
a panel of its own beside Features and Terminal.

It is arranged like a library: **sections**, **shelves** in each section, and
**books** on the shelves. A book keeps the original files it was made from
(named by their sha256), the text read out of them, their pictures with a
description of each, and a short description of the book itself. The Library
is in Cerebriline's data folder and is the same in every workspace.

The model always has `search_library`, which returns the passages that best
answer a question, each with the book and chapter it is from, and
`list_library`, which shows the shelves and what a book was made from.

**The librarian.** Tick **Let the model act as librarian** and ask: *"act as a
librarian, catalogue these ebooks and add them to the Library"*. The model
reads each file, works out its title, authors and edition, writes a
description, and puts it on the shelf it belongs on, making a shelf or section
only when none fits. It is a built-in skill with its own tools: checking,
adding, reorganising, exporting and importing.

**Duplicates and other editions.** Before a file is added it is compared with
what is there: the same file, the same ISBN, the same title, and how much of
the text is the same. That last one needs no model and recognises the same
book as a PDF and as an EPUB. A duplicate is skipped. For another edition or
translation the librarian adds nothing and asks you whether to keep both or
replace the old one.

**Pictures.** A book's pictures are taken out and kept with it, and described
by a vision model so a figure can be found by what it shows. The Library panel
picks a saved profile for that (a cheap, fast model that reads images); with
none picked it is the Vision tab's model, and with none there the model of
the conversation when it reads images.

**The trash.** Nothing the model deletes is gone: books, the books of a deleted
shelf or section, and sources taken out of a book stay in a trash for 30 days,
where the model or you can put them back. Only you can empty it, in Settings.

**Books from the web.** *"Create a book on GitHub recipes for Godot
development, call it Godot-Github"*: the librarian searches, chooses the
links, reads the pages and makes the book. The book keeps the query and the
links, so *"is there anything new for Godot-Github?"* reads them again and
lists what is new or changed, and the same book is not made twice. This uses a
[Firecrawl](https://github.com/firecrawl/firecrawl) endpoint, set under
**Settings > Features > Web scraping for the librarian**, and needs **Allow
web scraping** ticked in the API configuration as well. Without both, the web
tools are never offered.

**The shelves in Settings.** The Library panel shows sections, shelves and
books, and does by hand everything the librarian does: make, rename, move,
delete, restore, and look at what a book was made from.

**Export and import.** The whole Library, a section, a shelf or one book, as
one file holding the books' own files, text, pictures and descriptions.
Vectors are not in it; they are made again where it is imported.

It works on keyword search alone, with nothing to download and no model to
configure.

The Library and Memory panels each show a **Search engine** box: what is
stored, whether LanceDB is downloaded and working and which version, the
embedding model in use, and how much of what is stored has vectors. It has a
**Download LanceDB** button; enabling the Library or Memory alone downloads
nothing.

To search by meaning as well, tick **Use an embedding model** in the API
configuration and name the model on the new **Embedding** tab: on the session's
own provider, or on any endpoint that serves the OpenAI embeddings API (Ollama,
opencoti, llama.cpp, LM Studio, hosted services). The same tab takes an
optional **reranking model**, which reads the best passages against the
question and puts them in order.

The embedding model is picked from the server's own list: an Ollama or xOllama
shows only its embedding models. **Check the embedding model** and **Check the
reranking model** each make one real request and show what came back, so you
know whether the session's provider embeds before relying on it.

Changing the embedding model starts a new set of vectors and keeps the old one,
so search keeps working and going back costs nothing. The panels show how many
documents or notes still have no vectors for the model now set, with **Embed
now** to fill them and a list of the sets on disk, each with its size and a
delete.

The first time the box is ticked, Cerebriline downloads LanceDB, where the
vectors are kept: 200 to 390 MB depending on the platform, once, with every
file checked against a known checksum. It is not available on Intel Macs, where
the Library stays on keywords.

The panel holds how documents are split (passage size, overlap, at headings
first) and how they are searched (hybrid search, the balance between meaning
and keywords, how many passages are kept, the relevance threshold). The
defaults are a starting point and will be tuned.

A damaged EPUB is reported as damaged at once. A file cut short while it was
copied, downloaded or unpacked used to hold `extract_document` for its full
ten minutes, and the librarian for longer, with nothing shown.

Pictures can be described after a book is added. A book added with no vision
model set kept its pictures with only their captions, and the one way to get
descriptions was to add the whole book again. The librarian can now describe
the pictures of a book that is already in the Library: they are shown to the
vision model from the book's folder, and the descriptions go beside the
pictures in its text, after the caption. It works a batch at a time and goes
on where it stopped.

An import shows what it is doing. While the librarian checks or adds files,
its row lists every file: waiting, where it is (`page 312 of 769, recognizing
text, 705 pictures`), done, or failed with the reason, and **NOT MOVING** with
the time when a file has stopped. **Cancel import** on that row ends the call
as a failure, and the model gets the full report and asks you how to go on.

Making a book from web pages, and checking or updating one, does the same
with a line per link: pages read so far while a site is crawled, and each
page under it that could not be read.

Every check and every add ends with a report for the model: each file, and
under it every page or picture that was left out, with the reason. Nothing is
left out silently.

A book added to the Library is read whole: every scanned page goes through
text recognition, where it used to stop after forty.

Checking books against the Library reads their text only, since a check
compares text. It used to take every picture out as well and keep it: an 88 MB
scanned book took over six minutes and more than a gigabyte.

In the CLI: `--library` to search, `--librarian` to run it.

Not yet: adding files from the panel itself (it imports an exported file), and
checking web books for news on a schedule.

### Memory

Notes the model keeps from one task to the next, so what it worked out once is
not worked out again: a decision and its reason, how the project is built and
tested, a convention, something you said you prefer. Turn it on under
**Settings > Memory**, a panel of its own beside Library.

The model gets three tools: `remember` keeps a note, `recall` returns the notes
that best match a question, and `forget` removes one that no longer holds.
Notes are kept in Cerebriline's data folder, not in your repository.

There can be any number of memories: **Main**, which every workspace starts on,
and whichever others you make. The panel lists them all, whichever workspace is
open, and for the open workspace you tick the memories its tasks may **recall**
from (any number) and pick the one new notes are **stored** in. The model
cannot reach a memory you did not tick. A workspace with no memory of its own
is offered one, named after its folder, and a new memory is ticked for recall
where it was made. A memory can be renamed, deleted, exported to a file and
imported again, here or on another machine.

Notes are found by keyword, and by meaning as well once an embedding model is
named on the **Embedding** tab, which Memory shares with the Library.

Memory is also searched for you: with every message you send, the notes that
are about it are put beside the message for the model, and a line in the chat
says which. A note is attached only when something says it is about the
message (two meaningful words in common, closeness by meaning with an
embedding model, or the reranker's score), and a task is given each note once.

**Expand the question first (HyDE)** finds the notes that share a message's
meaning and none of its words. A second model writes the short note that would
answer your message, grounded on the notes already found, and Memory is
searched again with it. Pick that model in the Memory panel from the profiles
saved in the API configuration: a cheap, fast cloud model is the usual choice.
The approach is HyDE (Gao et al., 2022), in the order of work
[claude-hooks](https://github.com/mann1x/claude-hooks) uses.

In the CLI, `--memory` offers the same tools and the automatic recall.

### Fixes

The context bar shows the window the model will run with. On Ollama and
xOllama it showed the catalog's number (128k for a model the catalog does not
know) on a new session and on a reopened one, until the first request replaced
it with the configured one. Sessions were never run at the wrong size: only the
bar was.

The extension can be reinstalled while VS Code is running, on Windows. Since
the built-in skills arrived, installing the version that was already running
failed with "Please restart VS Code before reinstalling": the skills folder
inside the extension was being watched for changes, and Windows will not
replace a folder that has anything inside it held open. Updating to a newer
version was not affected, since that goes into a folder of its own.

The Library's and Memory's databases are closed when the extension shuts
down. They were left open until the process ended. They are kept in the data
folder, not in the extension's, and are written so that a crash or a forced
update loses at most the change in progress.

A model named on the Vision tab, or in a saved profile, is sent to the server
that tab or profile names. With the session on one xOllama server and the
Vision tab on another, the picture describer asked the session's server for
the vision model and was told it was not found; every picture came back
without a description.

Only models that read images are offered for describing pictures. On the
Vision tab, the Ollama and xOllama model list leaves out the models the server
reports as having no vision capability, and says how many it left out. In the
Library panel, the list of profiles leaves out the ones whose model reports
none. A model already chosen that cannot read images is kept in view with a
warning. The server is the one asked (Ollama, xOllama, llama.cpp and
opencoti report it); a model nothing is known about stays on the list.

The model of the conversation describes a book's pictures when it reads
images and no other model is set for it. A second model was asked for even
when the first could do the job: a session on a vision-capable model, with no
profile picked in the Library panel and nothing on the Vision tab, kept every
picture without a description and said no vision model was set.

## [4.100.240] — 2026-10-05

### The chat keeps following on every monitor

On some screens the chat stopped following the newest message by itself: at the
end of a turn the view stayed where it was and **Jump to present** had to be
clicked every time, with nobody having scrolled. It showed on one monitor and
not on another of the same machine.

Any upward move of the view was taken for the reader scrolling away, including
moves the reader did not make. The chat now stops following
only when there is a hand on it: dragging the scrollbar, the mouse wheel, a
scrolling key or a touch. A move with no hand on it is undone and the chat
keeps following.

## [4.100.239] — 2026-10-05

The first public release since 4.100.118. Builds 4.100.119 to 4.100.238 were
test builds and were never published, so everything they carried is collected
here, grouped by what it changes for you. The major features:

- **Agents on every machine you have.** Delegated agents run in parallel across
  several nodes, from one queue, and survive a server restart. The lead manages
  its rounds while you keep talking to it.
- **Swarms.** Many agents share one snapshot of the lead's context on an
  opencoti engine and return one merged report. `count: "max"` runs as many as
  the servers will take.
- **A sandbox for every delegated agent.** Each works in a private copy of your
  workspace, and its changes come back to the lead as revisions.
- **Jev.** An outside scoring model gives a confidence score before the model
  acts on a guess, ranks the options of its questions to you, and scores the
  complexity of an escalation.
- **The Compaction Council.** Every summary is reviewed against the
  conversation before it replaces it.
- **xOllama**, an Ollama-API provider for council chat.
- **Media tools.** Image generation and editing, speech-to-text,
  text-to-speech and video generation, each from an endpoint you name or from
  the session's own opencoti or xOllama server.
- **The Document Reader.** PDFs, Office files and ebooks read into Markdown,
  with OCR for scanned pages.
- **Write confinement.** A delegated agent's commands can read the machine and
  write only its workspace copy and the temp folder.
- **Jev on your own server.** The Jev tab takes any endpoint that speaks
  TypeSafe's Jev API, including Ollama 0.35's `/v1/systemone`.

Everything about agents, swarms and teammates, with example prompts, is in the
new guide, `docs/features/agents.mdx`.

### Agents run on your nodes, in parallel

- **The Agents tab holds nodes.** A row of node tabs sits above the provider
  form. Node1 is the tab as it always was, so nothing needs migrating. **+**
  adds a node, the bin removes one, and each node has its own provider, model,
  profile and a **priority**. Priority 1 is the highest. Agents go to the free
  nodes of the best priority available, taking turns between nodes of equal
  priority, and use a lower priority only when nothing above it has room.
- **One queue for every node.** Agents wait in one queue, oldest first. When
  every node is busy the next agent waits instead of failing. A capped node
  takes the next agent as soon as one of its own finishes. A PolyKV opencoti
  node with no count takes a new agent once the engine has started generating
  for the previous one, so it can no longer take the whole round up front while
  another node sits idle. The same holds with no nodes at all: against a PolyKV
  server, one agent at a time asks to be admitted and the rest wait their turn,
  instead of every agent of a swarm asking at once. Anywhere else (elastic
  slots without pools, llama.cpp, Ollama with parallel sessions) agents start
  together.
- **A node that can't run the agent steps aside.** A node that can't be
  reached, answers 502/504 from a gateway with nothing behind it, or lacks the
  model leaves the rotation for a cool-off, and the agent goes to the next node
  with room. A refused agent returns to the front of the queue. An agent a
  node refuses after it has started moves to another node with room, by
  priority, carrying its transcript, instead of waiting on the node that said
  no. An agent that
  failed after it had started is never re-run elsewhere, because that would
  repeat its edits.
- **Use PolyKV agents as Priority 0.** Off by default. It appears in the Agents
  tab when your main model is on an opencoti server with pools confirmed. When
  it's on, up to 8 agents run as sub-pools of your own session, ahead of every
  node. An agent starts there only while a quarter of your window stays free
  for the conversation. Beyond that it overflows to the nodes.
- **A node's own settings reach its agents.** Thinking, sampler, output budget
  and PolyKV switches set on the Agents tab or a node are now what its agents
  run with. Before this, every delegated agent ran with the lead's settings. A
  tab that sets none of these still follows the session.
- **Agents model**, in Features: a single model id for all delegated agents,
  used instead of the session's model. Leave it empty to keep them on the
  session's model.
- **Several agents run at once.** Tool calls sent in one message now run
  concurrently (8 at a time by default) instead of one after another.
  Delegation skips that limit and waits where its own node or engine says to.
  A request for forty agents no longer runs eight at a time.
- **In the CLI**, `--agent-node model=…,url=…,priority=…,capacity=…` is
  repeatable and gives a run more than one endpoint.
- **Seed and temperature per agent.** `spawn_agent` (single, batch and swarm
  entries), `team_spawn_teammate` and the configured
  `subagent_<name>` tools take an optional `temperature` and `seed`. They
  override the agent's model sampler for that spawn; leave them out and nothing
  changes. A seed that covers several agents is offset per agent (`count: 3,
  seed: 7` runs 7, 8, 9) so they don't sample identically. The seed reaches
  Ollama, opencoti and OpenAI-compatible servers (llama.cpp, LM Studio);
  hosted APIs take the temperature only. A teammate keeps its values when restored.
  `seed: "random"` gives each agent its own seed, and `temperature: "random"`
  or `temperature_range` (a percentage, 2 by default) draws each agent's
  temperature around its model's own or around the number given.
- **Agent window** (opencoti nodes). A slider per node sets how much of the
  node's window each agent asks for, between the minimum a session needs
  (system prompt, tool schemas and one turn's output) and the whole window.
  Every provider warns when a node's window is below that minimum.

### One call for the whole fan-out

- **`spawn_agent` takes a list.** `agents: [{name, task, type?, count?}]`
  starts several agents in one call. `count` repeats an entry, so "15 of each
  of five kinds" is one call with five entries. `type` names an agent defined
  in `.cline/agents`, which then runs with its own role and model.
- **Shared context is stated once.** `knowledge` holds the files and notes
  several agents need, and `instructions` holds the role shared by every agent
  of one kind. On a PolyKV node they are loaded once for all the agents that
  share them.
- **Every report reaches the lead.** Each finished agent writes a summary of at
  most 1,000 characters. The lead gets a result that always fits, names every
  agent with its status, and marks each failure as *infra* (worth running
  again) or *task*. Full reports are read with `read_agent_report(name)`, a
  page at a time.
- **An agent's question goes to the lead, not to you.** A question now ends
  that agent's run and becomes its report. The lead decides whether to answer
  it, run the agent again, or ask you. Before, one agent's question held the
  whole round until you answered it.
- **You can talk to the lead while its agents run.** A round of several agents
  runs in the background by default, so the lead stays free. When it is
  waiting on its agents (`await_agents`, or a spawn told to wait), your message
  wakes it: the round carries on in the background and the lead reads you at
  once. It can reply, pass a message to some or all of its agents
  (`message_agents`), or stop them (`stop_agents`).
- **Identical calls in one message count once.** A fan-out of identical agents
  no longer trips the repeated-call guard.
- **Delegated agents get `check_file`, `ask_lsp` and `list_files`.** Their
  instructions named `check_file`, but until now they didn't have it.

- **A random temperature stays near the model's own.** `"random"` draws
  within 2% of the model's temperature (0.98 to 1.02 at 1.0).
  `temperature_range` widens it, up to 10%.
- **Several entries with no `count`** are named in the result ("5 entries, no
  `count` on any: one agent each"), so a lead that meant to send a `count`
  sees that it did not.
- **A thinking-only turn is asked again.** An agent whose turn held only
  thinking, with its tool call written inside the thinking, used to end with
  nothing to report. It is now asked again.

### Swarms

A swarm is many agents working from what the lead already knows, returning one
answer. Use it when the parts don't depend on each other and you want one
result: searching a repository several ways, checking many files, trying
several approaches.

- **Start one with `spawn_agent` and `merge: true`.** With a single `task`,
  `count` says how many agents run it. With `agents`, each entry is a part of
  the work. Asking for "as many agents as possible" is `count: "max"`.
- **The workers share the lead's context without paying for it.** At the end
  of the lead's turn its live context is snapshotted on the opencoti engine
  into a pool, straight from the session's own cache, and every worker attaches
  to it. No worker prefills the conversation again, and none needs `knowledge`
  about what the lead already knows. A worker rerun later shares its round's
  prefix too.
- **One merged report.** Each worker writes a structured digest, and a reducer
  that starts from the same snapshot merges them into one block for the lead.
  With one worker the digest is passed straight through. Workers' transcripts
  are discarded. A worker that failed, or spent its whole budget thinking and
  answered nothing, is still in the report with what it did say, never
  silently missing. The report names the revisions the workers handed back.
- **The round grows while it runs.** `count: "max"` isn't sized once. The
  swarm starts workers while the engine will take them, and asks again as
  workers finish, so a round that starts on a busy server widens as it frees.
- **Swarms run on any node.** They are offered when the main connection, the
  Agents tab or any node has **Allow swarms** on in its PolyKV section and its
  engine confirms pools. Otherwise the tool's swarm mode is left out of the
  request entirely. Workers go to swarm-capable nodes first and still run on
  plain nodes as ordinary agents.
- **Your configured agents can swarm.** An `agents` entry with a `type` keeps
  that agent's role and tools in the swarm, so "15 of each of five reviewers,
  merged" is one call. An agent pinned to its own model is refused by name,
  with the advice to send it without `merge`.
- **Workers are visible and stoppable.** Each gets a row and a tag in the
  working-agents strip, with its node, state, tools and tokens. A failed one
  says why. **Stop all** stops queued workers before they start.
- **Workers fit on the engine.** On a PolyKV node each worker joins the node's
  pool tree instead of booking a full window. A full owner window sends a
  refused worker to the owner with the most room, the admission floor you set
  is applied, and each worker closes its session as it ends, so a finished
  swarm gives its memory back at once.
- **Workers work in the sandbox** like every delegated agent, and their
  questions go to the lead, not to you.

### Watching and steering agents

- **A strip of the agents working right now** sits above the conversation. Each
  agent is a tag with a clock while it's queued and a spinner while it runs. It
  scrolls, so fifty agents don't push the chat off screen.
- **Open an agent to see what it's doing:** its node, provider and model,
  what it is doing now, tool count, speed (`~23 tok/s`), the tokens it holds,
  the last lines it wrote, and a log of placements, waits, refusals and
  warnings. On opencoti the row shows the server's phase: *Queued on the
  server*, *Prefilling 20,481 / 41,533*, *Generating*.
- **The row says what the agent is doing, not "thinking".** *Waiting for the
  model*, *writing*, *writing editor call*, *compacting its context*, or the
  tool it runs. "Thinking" means the model is actually streaming reasoning,
  so a node with thinking off no longer shows it.
- **A tool call being written is work.** A model that answers in tool calls
  streams no text, so an agent writing a long `editor` call used to show no
  output and go idle. The row now shows *Writing editor call: 12,345
  characters* with its speed, on opencoti and other OpenAI-compatible servers.
- **A silence says what it is.** Through a prefill, a server queue, a silent
  generation or a compaction the row shows how long it has lasted, without
  `idle` and without a warning. *No activity for Ns* (after 30 s) is kept for a
  silence nothing explains: no tokens, no tool call, no change of phase.
- **Stop, Restart, Stop all.** Stop ends one agent and keeps the others'
  reports. Restart starts an agent again from its task, in the same place in
  the round, which helps with one that is stuck or looping. **Stop all** asks
  first.
- **Rows finish when their own agent does**, not when the slowest one in the
  round finishes. A queued agent reads as queued, and so does one waiting on
  the server (for room, after a refusal, or through an outage), including after
  the chat is redrawn. Its row says what it is waiting for.
- **Rows count compactions beside tool calls:** "7 tools called · 3
  compactions". The tooltip splits them by cause (the agent's own threshold, KV
  pressure on the server, overflow recovery, manual). Teammates are counted too,
  per task and over their life.
- **Configured agents get the full row**, named for what they are
  (`js-syntactic`, not `subagent_js_syntactic`), with the node shown by its tab
  name (`Node2`).
- **Warnings mean something again.** A queued turn is an info line, not
  a warning. The ⚠ on a chip clears once the agent makes progress. A missing
  model and a server outage are still warnings.
- **Smaller fixes.** An agent's window no longer counts its cached prefix
  twice (it read "107,452 of 65,536 tokens in use"). "Show less" collapses a
  long sub-agent prompt. A price of
  `$0.00` is no longer shown. The task header's connection count opens into
  each provider and model, its role, and what it spent.

- **Inspect.** A button beside an agent's Output shows what its model is
  generating as it generates it: thinking, answer text and each tool call's
  arguments, for the current step.
- **Token figures say what was cached.** An agent's input is every prompt it
  sent, summed over its turns, so it grows fast and most of it is served from
  the server's cache. Reports, `agents_status` and the agent's row now read
  "N in (X cached, Y of it from the pool, Z fresh) / M out". The pool part is
  what a PolyKV pool shared with other agents. Compaction calls are counted,
  and totals survive a requeue or a restart.
- **Output split.** Every request's output is split into thinking, answer text
  and tool-call arguments, in the usage events and in the CLI's run result.
- **Failed calls are counted.** `agents_status` and the long-running note show
  how many of an agent's tool calls failed, for example "22 of 95 tool calls
  failed".
- **Stops are graceful.** `stop_agents`, the row's **Stop** and **Stop all**
  let the agent finish its turn and write a report of its partial work.
  `immediate: true`, or **Stop now**, ends it at once.
- **A message is never left waiting behind a round.** A message sent while the
  lead is about to wait on its agents ends that wait, and it is read first.
- **Notes that ask nothing do not interrupt.** A note that agents are only
  queued by the server no longer ends the lead's wait. It is read with
  whatever ends the wait next, and names who is still queued then.
- **After two hours with nowhere to run**, the lead is told again and asked to
  ask you or take the tasks back. Nothing is stopped.
- **A background round's rows keep updating** after the lead's own run ends,
  and **Stop all** works on them.
- **A round's report says each thing once.** A model every agent ran on is
  named once, a repeated text reads "same as <name>", and the chat shows the
  round as one line ("15 agents, 3 completed, 12 cancelled") with the full
  note behind a toggle.

### Agents that survive a server restart

- **Agents retry and never fail on infrastructure.** When the server restarts
  or the connection drops, an agent waits for the server's `/health` (backing
  off up to 30 s) and runs the failed turn again. There is no retry limit, and
  Stop always wins. A response the client cannot read, such as one a crashing
  server sends half-formed, is waited out the same way; it used to end the
  agent as failed. A full server no longer ends an agent either. The turn
  waits in the queue and retries, backing off up to 60 s.
- **An admitted agent keeps its place.** Compacting an agent no longer ends
  its session on the engine, so its next turn continues at once instead of
  queueing for admission as if it were new. Before this, agents that had run
  for hundreds of turns were held back for minutes after each compaction.
- **A full server reads as a queue.** Agents' rows, the lead's reports and
  `agents_status` say "queued" and "retry 3", and the engine's "admission
  rejected" is quoted as "admission queued". A model told its agents were
  "refused 13x" concluded the server was broken.
- **The lead hears about a stuck agent.** After about 10 minutes of trouble,
  the lead gets one status message per agent and can message it, stop it, or
  carry on.
- **Pools are restart-safe.** The server's boot id is checked on every
  response. After a restart, pools are rebuilt instead of being addressed by
  ids the new process never issued, for both the lead and its agents.
- **The worker struggle supervisor** watches every delegated agent, not only
  swarm workers. An agent that keeps running out its thinking budget is nudged
  once to commit its answer. If it keeps doing so it is held for the lead
  rather than ended (see below). Replayed against two 75-agent swarms, it
  caught the one real loop and none of the 121 agents that went on to answer.
- **A tool call the server couldn't parse is asked for again.** It no longer
  kills the agent. When opencoti says which argument a value ran into, the
  retry tells the model that.
- **A broken stream is retried, not blamed on the task.** A chunk the SDK can't
  read, a batch the engine failed to decode and an engine eviction are
  transport faults: the turn is sent again, backing off. The round report says
  which node failed and whether it was answering.

### The lead manages its rounds

- **Every delegation is a round the lead can come back to.** Each agent has an
  id, its original task, role, sampler and cap, where it ran, its state and why
  it stopped. The record is kept beside the session, so a reload brings it
  back. A round the session's end cut short is recorded as interrupted and the
  lead is told which agents were lost.
- **`agents_status`** tells the lead what each agent is doing and why: every
  round and node at a glance, or one agent's state, node, window, speed,
  iterations against its cap, check result and recent output. It also says:
  - **what each agent is doing, and for how long**: prefilling, generating,
    thinking, running a tool, compacting, or condensing capped thinking.
    Several of these produce no output, so a silent agent is no longer taken
    for a stuck one;
  - **its own KV cells**, against its node's compaction threshold (0.85
    unless the node sets it);
  - **its place in the placement queue**, with a rough wait;
  - **its pace, and an ETA to its cap** with a reliability rating;
  - **each node's throughput**: over the last five minutes and over its
    history, on any provider. When the two disagree the ETA is marked low.
- **The lead's controls:** `requeue_agent` (move it to another node, carrying
  its transcript), `restart_agent` (start again from its task, with new
  instructions if given), `resume_agent`, `retry_failed`, `message_agents`,
  `compact_agents` and `stop_agents`, in the lead's own turn as well as in a
  side turn.
- **`compact_agents` frees KV cells without killing anyone.** The named agents
  compact at their next turn and carry on. `stop_agents` is now described to
  the lead as a last resort. The PolyKV server frees cells itself, and an
  agent's throughput drops to zero for minutes while it compacts.
- **The lead is told how the system works.** The spawn tools now explain that:
  - every agent edits its own sandboxed copy, so parallel edits to one file
    are safe;
  - nothing merges on its own, and the lead is the one who reviews and applies
    the agents' revisions;
  - the check is deterministic and judges one agent's copy, and a call-level
    check reaches every agent of the call, so review-only agents should get
    none.

  In a 50-agent test run, the lead had told every agent not to touch a file
  and never applied a revision.
- **Background rounds report on their own.** A round the lead did not wait for
  (several agents by default, `wait: false` on any spawn or configured agent)
  is delivered when it settles. `await_agents` waits for rounds on purpose. The
  lead can't finish its task while a round is still out.
- **A check per agent, and no cap from the lead.** The lead can no longer cap
  an agent's turns: `max_iterations` is gone from every spawn tool and from
  `team_run_task`, and a value the model sends anyway is ignored. A configured
  agent whose file sets `maxIterations` still stops at it. Instead, the lead is
  told every 60 iterations which agents are still running, and nothing is
  stopped. In a test run the lead set a cap of 25 on every agent and then
  reported the caps as a fault. `check: {command, expect}` is run at each attempt
  to finish, inside the agent's sandbox, over its copy. A failing check shows
  the agent the output and it keeps working. Where no sandbox can run it, the
  check isn't run on your machine and the report says so.
- **An agent that hits its iteration cap, loops, or struggles waits for the
  lead** instead of ending. Its transcript and overlay are kept, and the lead
  is told why it stopped. The lead picks `resume_agent` (with more turns and
  new instructions) or `restart_agent`, or stops it with its work kept. While
  the lead can answer, the agent keeps its engine session, so on opencoti it
  resumes on its own cache and is not held back by the admission floor as a
  new session.
- **One `resume_agent` call resumes several agents,** or every waiting agent
  when none is named. Without `extra_iterations`, each agent gets its spawn
  cap again: 60, then 120, then 180.
- **An agent is told to wrap up a few turns before its cap.** If the lead stops
  one at its cap, it gets one last turn to write its report, instead of handing
  back the preamble of its last tool call.
- **The harness's notes read as notes.** Everything the harness tells the model
  starts with `[SYSTEM MESSAGE]`, is short, and merges with the next one of its
  kind. The queue shows them as Cerebriline's, not as messages you typed, and
  Cancel drops them instead of running them. A note about agents waiting at
  their cap is rewritten when the lead reads it: agents it has resumed since
  are left out, and the note is dropped when none is still waiting.
- **Agents stay out of the lead's chat.** A background agent's text, tools and
  failure notices no longer appear in the lead's conversation.
- Polling tools (`agents_status`, `await_agents` and the team listings) no
  longer trip the repeated-call guard.
- **The loop guard names the call.** An agent it stops is reported with the
  call it kept sending, for example `` `editor` {path: "a.html", …} ``.
- **A cancelled agent still has a report**, holding its latest message, marked
  as partial findings, and a count of the tools it called.
- **Each report shows the sampler an agent ran with**, marking a drawn value:
  `seed 1234 (random) temp 0.77 (random, ±30% of 0.7)`.
- **Same-named agents are renamed**, `review-1`, `review-2`, …, and the lead is
  told, instead of five agents answering to one name.
- **A `count` the lead put on the call is reported as ignored** on a batch; it
  applies only to a swarm with one task. `count` on an entry is how to run
  several of one kind.

### Teammates

- **Teammates is its own setting, off by default** (Features in VS Code,
  `--teammates` in the CLI). The eighteen `team_*` tools cost about 2,800
  tokens on every request, and few sessions use them. A `/team` prompt still
  turns them on for its run.
- **A teammate takes one task at a time.** Its queued runs wait for the one
  it is on. `team_cancel_run` stops a running task. A shut-down teammate's
  queued work is cancelled and it takes no new tasks.
- **Answers are bounded like agent reports:** whole when short, otherwise the
  opening plus the full report through `read_agent_report`.
- **The lead's controls and the row's stop reach a teammate's task**, as they
  do a sub-agent's.
- **A teammate gets the task board, the mailbox and the mission log**, not the
  lead's tools. That's about 1.7k tokens less per teammate request, and a
  teammate can no longer cancel the lead's runs.
- A teammate keeps the Agents tab's connection when the session's changes. A
  removed teammate stays removed after a reload. A teammate's events stay out
  of the lead's chat. The team's saved state is written on a change of state,
  not on every streamed token.

### Every delegated agent works in a sandbox

- **Copy-on-write isolation for every delegated agent:** `spawn_agent` agents,
  swarm workers, teammates and configured agents. An agent reads through to
  your workspace, but its writes, deletes and renames stay in a private overlay.
  When it finishes (a teammate: when each task finishes), every changed file
  comes back to the lead as a revision attributed to that agent, which the lead
  inspects with `read_files revision:"#N"` and adopts with `restore_file`.
  Nothing is applied behind your back. Two agents working at once never see each
  other's writes. The overlay needs no native code, so it is always on, on
  every platform.
- **Agents can run commands** (Features, off by default). An agent's shell runs
  through a native launcher that points the whole command tree at the agent's
  copy, so a build, a test run or a script edits the overlay and never your
  files:

| OS | architectures | how the agent's commands are isolated |
|---|---|---|
| Linux | x64, arm64 | **L1:** a user namespace with overlayfs mounted over the workspace |
| Linux | x64 | **L2:** ptrace path rewriting, used automatically where user namespaces are blocked (AppArmor) or overlayfs can't mount |
| macOS | Apple Silicon, Intel | **M1:** an APFS `clonefile` copy of the workspace |
| Windows | x64 | **W1:** Microsoft Detours injection that redirects file access into the overlay |

  One Rust binary picks the backend at runtime. All six launchers are built on
  native CI runners for each OS and architecture, verified there, and ship inside
  the `.vsix`; the CLI copies the ones for its target. Where no launcher covers
  your platform an agent gets no shell, never an unsandboxed one.
- On macOS, a path that a command builds while it runs (such as a `$WS/x`
  expansion) isn't redirected. Only the working directory and workspace paths
  passed as arguments are.
- `/delegate` and background delegations run in the sandbox too.
- **A lead that can delegate reaches its agents' work with Checkpoints off.**
  `read_files revision` and `restore_file` stay available for the agents'
  revisions.
- Deleting a conversation also removes its agents' overlays and transcripts.
- **Write confinement.** With **Agents can run commands** on, an agent's
  commands may read the whole machine and write only its copy of the workspace
  and the temp folder. It is on by default, with one switch on the model tab
  for every agent provider. Two agents in an earlier run had changed the
  user's `PATH` and copied a 104 MB program into the profile to get a check
  to pass, and reported "no file changes". It needs no setup and no
  administrator rights: a read-only mount namespace on Linux (path checks
  under ptrace where namespaces are blocked), a `sandbox-exec` profile on
  macOS, and a Low integrity token on Windows.
- **The lead can be confined too.** Off by default, because package managers
  and git write outside the workspace. When on, the lead's commands write the
  workspace in place and nothing else.
- **A Windows escape is closed.** A command that wrote a file by a relative
  path (`echo x> file`) wrote the real workspace, not the agent's copy.
- **Agent revisions read correctly.** An agent's version of a file is listed
  as held, not as the file on disk. `read_files` takes a `revision` written on
  a single file entry. A command that only reads a file no longer records a
  revision.
- **A check whose program the shell cannot find** is reported as the
  environment's fault, not as the agent's work failing.

### Media tools: images, audio, video

Five tools reach a media server that speaks OpenAI's media routes. Each is
offered only when it has somewhere to go. Guide:
`docs/features/media-endpoints.mdx`.

- **`generate_image` and `edit_image`.** Editing is new: it changes an image
  already in the workspace by instruction and saves the result as a new file.
  It takes reference images and an optional mask. The Images tab can send
  edits to their own endpoint or model.
- **`transcribe_audio`** turns an audio file into text, subtitles (`srt`,
  `vtt`) or timed segments, and can translate to English.
  **`synthesize_speech`** turns text into an audio file. The Audio tab holds
  one endpoint for each, with a default voice and format. The voice list is
  read from the engine on opencoti and xOllama.
- **`generate_video`** turns a description, or an image in the workspace, into
  a clip. A clip is a job on the server: the chat row shows its queue position
  and progress, the tool waits up to 60 minutes, and stopping the task deletes
  the job so nothing keeps rendering.
- **One rule for where a tool goes.** With the tab's box ticked, a session on
  an opencoti or xOllama server that serves that kind of media uses that
  server, with no URL typed twice. Otherwise the tab's own endpoint is used.
  With neither, the tool is not offered. A typed endpoint that is down is
  still offered, because these servers may be started on request; the
  "Use an endpoint for …" box is the off switch.
- **A busy engine is waited out.** A `503` with `Retry-After` is retried for
  up to 30 minutes, and the row says what it is waiting for.
- **Files are named from the bytes that come back.** Asking for `mp3` from an
  engine that only encodes WAV gives a `.wav` file, and the reply says so.
- **In the CLI:** `--media-provider` offers every tool the session's opencoti
  or xOllama serves, and `--media-config <file>` names the endpoints.

### The Document Reader

`extract_document` converts documents to Markdown or text and writes their
pictures out as image files. It is off by default: Settings > Features >
**Document Reader**, or `--documents` in the CLI. Guide:
`docs/features/document-reader.mdx`.

- **What it reads:** PDF (encrypted too, with the password), Word, PowerPoint
  and Excel in both the current and the 97-2003 formats, OpenDocument, RTF,
  CSV, HTML, and ebooks (EPUB, MOBI/AZW, AZW3, FB2, with DRM detected and
  reported).
- **Scanned pages are read.** Tesseract runs on your machine with English
  bundled and other languages downloaded once. With a vision endpoint
  configured, the vision model transcribes each page instead. Recognized text
  is marked as such, and a page that could not be read says why.
- **Pictures can be described** by the vision model. The description becomes
  the picture's alt text.
- **`read_files` no longer returns a document's bytes.** It names what the
  file is and points to the tool, or to the setting when the tool is off.

### Jev: a confidence score before acting

Models guess, and a guess looks just like knowledge. Jev, TypeSafe's scoring
model, answers typed questions with a probability and a confidence. It scores
instead of arguing, so it can check the working model without agreeing with it.

- **Turn it on with *Use Jev for confidence*,** under the image-generation
  box. The **Jev** tab holds the API key, the model, a **Confidence floor**
  (0.6), a **High-stakes floor** for questions the model marks as costly to get
  wrong (0.85), and a timeout. Nothing is sent to Jev until the box is ticked
  and a key is stored.
- **A `jev` tool.** When the model is unsure it understood your request,
  whether a fact is supported, or which approach to take, it asks Jev up to ten
  yes/no, choice or score questions with the context that matters. It acts on
  an answer at or above your floor. Below it, the model verifies or asks you.
  A short rule in the system prompt says when to call it, and it is there only
  when the tool is.
- **Questions to you come scored.** Before a question from the model reaches
  you, Jev ranks its options against what you have said. The option you're
  likeliest to pick is marked recommended when Jev is confident, each option
  shows its score, and options under 5% are left out, never leaving fewer than
  two. You can still type any answer. A question waits at most 6 seconds for
  scores, then goes out without them. Escalation approvals are never touched.
- **Escalations carry a complexity score.** When the model escalates, Jev's
  complexity score for the task and its reading of whether the run is stuck go
  into the assessment you approve from and the expert reads. Next to the
  model's own account and the harness's counts, a disagreement between the
  story and the numbers is itself shown.
- Both of the last two are switches on the Jev tab, on by default once Jev is.
- **Jev on your own server.** The Jev tab has a **Typesafe's Jev API
  endpoint** field. Empty keeps TypeSafe with its key and model. A URL
  switches to that server, with a model and a key of its own, so TypeSafe's key
  is only ever sent to TypeSafe. The model field is a picker: TypeSafe's
  models, or on Ollama the models whose capabilities include `decision`.
- **Ollama 0.35's `/v1/systemone`** speaks the same API with local decision
  models, and xOllama carries the same code. The server root, its `/v1` or the
  full path all work. No key is needed. The state sent is fitted to Ollama's
  64 KiB body limit and to the model's loaded context window: when Ollama
  answers that the prompt is too long, the state is cut, the call is sent
  again and the size is remembered. A missing model is named with the command
  to pull it. Checked live against xOllama with `nimble`, `tev1` and
  `tev1:0.8b`.

### opencoti and PolyKV

- **Conversations share their prompt.** On opencoti, the per-session parts of
  the system prompt (date, working directory, IDE, workspace rules, mode) now
  travel as a turn of their own. The system prompt and tool schemas, about a
  third of the window, are then held once for every conversation on the
  server, across VS Code windows and the CLI. A new conversation books its
  window minus the shared part.
- **Each agent is its own engine session**, attached to a tree of pools
  (system prompt and tools, then shared knowledge, then role, then task). 50
  agents fit in one 262k window where 49 of 51 used to be cut off. A full owner
  window is a queue, and a refused agent moves to the owner with the most room.
  Sessions and windows are released as soon as their agents end.
- **Book a context window.** An optional PolyKV setting, with **Never go
  below** as a floor. A reopened conversation asks for exactly the window it
  was opened with. If the server can't grant it, a **Can't resume** card offers
  Retry or View history instead of silently truncating the conversation. The
  context bar ends at the granted window, and compaction sizes against it.
- **Liveness.** Streams opt into the server's heartbeat. A server that goes
  silent for 35 s is treated as down and the turn is retried when it comes
  back. An error the server reports inside an opened stream becomes a normal
  HTTP error again. The throughput floor you set is now actually sent to the
  engine.
- **Admission refusals wait instead of ending the turn.** A `429` from the
  admission gate is waited out using the server's `Retry-After`.
- **Pools actually share now.** Pool release, unpin and the post-compaction
  re-root were wrong on the wire, and pools were built from a different token
  stream than the requests that attach to them. All of these are fixed. A
  request that shares less of its pool than it should is reported on the agent
  and in the log.
- **The status strip** shows the server's KV ledger, per-session windows, the
  sliding-window ring and the admission floors in force. Reads from the panel
  are bounded, so a server endpoint that never finishes its reply no longer
  hangs the panel.
- **Compaction runs as a continuation of the session** (PolyKV setting
  *Continuation compaction*, on by default). The summary writer is the
  session's next turn, and the council's reviewers attach to the session's own
  cache instead of prefilling the transcript again. Without pools the calls
  still run as plain continuations.
- **An idle owner is not a server restart.** The engine releases an owner that
  finished no request for five minutes, and its pools with it. That used to
  read as a restart and rebuilt every agent's pools on the server. Now only
  that owner's agents are re-placed, and owners that still have agents are kept
  from lapsing. Nor is a pool listing that a busy server didn't answer in time:
  while the boot id is unchanged, nothing is rebuilt. An owner that is given up
  on while the server keeps running is closed as soon as none of its agents has
  a turn running on it, so its cells go to the new owners at once instead of
  after the engine's idle timeout.
- **A pool the engine has no room for is asked for again.** opencoti b137
  answers a pool it has no KV cells for with a 503. A swarm then releases the
  pools its owner holds for nobody and builds again, and the lead's own pools
  are asked for again after five seconds instead of being given up on until
  the server restarts.
- **Agents fill the room owners actually have.** An owner used to reserve a
  whole agent window for every agent on it, so 1M cells placed 16 agents while
  the owners sat a third full and 34 agents waited over an hour. An owner now
  takes another agent when the engine's latest reading shows room for that
  agent's first turn. An agent that later outgrows its owner grows it, moves,
  or waits.
- **Owners book for the agents waiting, where the engine resizes live.** On
  an opencoti that grows and shrinks a busy owner while its agents run (b157
  and later), an owner is opened for the agents waiting to be placed on it
  and grows as more arrive, instead of booking the engine's maximum up front.
- **A full owner is grown once, not hammered.** A worker refused because its
  owner is full grows the owner from the engine's own cell count and is sent
  again after the refusal's `Retry-After`. A stale remembered window used to
  answer every refusal with an immediate resend.
- **The lead knows which bookings are its own.** `agents_status` says how many
  of the server's bookings are this conversation's swarm owners, with their
  cells booked and in use, so the lead no longer reports its own owners as
  other people's sessions.
- **Agents give room back under KV pressure.** When the server reports global
  KV pressure, running agents compact and shrink their windows toward their
  floor, and grow back when it clears. A resize on a busy session waits for its
  idle moment. An engine eviction is treated as an engine bug: retried, logged
  with the session and what it held, and counted on the agent's row and in the
  round report.
- A session's root pool is rendered with its requests' thinking fields, so it
  matches them (Gemma-4's `<|think|>` flag). The engine's owners go back when
  the conversation ends, and a rerun swarm worker shares its round's prefix.
- **llama.cpp and opencoti get the sampler and thinking budget you set.**
  Before, only Ollama received them. Thinking levels are sent as
  `reasoning_budget_tokens`, which these engines actually read. The panel has
  the full sampler, with each engine's own field names.

### xOllama

- **A new provider for xOllama**, an Ollama fork that can run opencoti as its
  engine, with PolyKV and council chat. It uses Ollama's native API on its own
  default port (22434), so it can sit beside a stock Ollama, and keeps its own
  settings.
- **Council models.** A model the server reports as a council compacts its own
  conversation, so Cerebriline's compaction is off for it and the history it
  sends is the one you see. The council's past deliberation is not sent back.
- **Each council member's deliberation under its own heading** in the thinking
  block: *Planner*, *Researcher 2 · round 1*, *Critic 1 · round 1*.
- **Read-only tools are marked** for the council's researchers and critics:
  the built-in readers, and MCP tools whose server says they only read. Only
  the synthesizer writes.
- **Councils run your tools.** A council's tool calls come back to Cerebriline
  and their results go back to the council, which resumes its deliberation
  from where it paused instead of starting again (`council_chat_state`).
- **PolyKV on plain models.** On a model that keeps pool seats for Cerebriline
  (`session.client_pools` in xOllama), conversations share the system prompt
  and tools through PolyKV, as on opencoti. A council model's pools stay
  xOllama's, and Cerebriline sends it no pool controls. The xOllama settings
  show which case the selected model is in, and the engine's PolyKV status
  where Cerebriline drives it. They ask for 6 pool seats: a lead and a swarm
  take 5, and the lead's compaction needs one more.

- **xOllama as a media server.** A session on an xOllama model that carries
  media engines uses them for the image, audio and video tools without a
  second endpoint (see Media tools above).
- **Jev from xOllama.** xOllama serves Ollama's `/v1/systemone`, so the Jev
  tab can point at it.
- **The KV rolling window.** xOllama's opencoti engine can keep part of the KV
  cache in host RAM and stream it through VRAM while the model computes
  (`kv.rolling_window` in a model's configuration: `on`, `off` or a size in
  MiB). It acts only when the cache does not fit in VRAM. It is the engine's
  feature; Cerebriline needs no setting for it.

  **What the rolling window buys on a 12 GB card.** A 27B model with a
  131,072-token context wants about 12 GiB of video memory, which leaves no
  room on a 12 GB card. There are two ways to make it fit in about 10 GiB:

  - **Rolling window:** the whole model stays on the GPU. The oldest part of
    the conversation's cache is kept in system RAM and streamed to the GPU as
    it is needed.
  - **Layers in RAM:** the usual way. Part of the model (here 10 of its 64
    layers) runs on the CPU.

  | Setup | Video memory used | System RAM used | Fits a 12 GB card |
  |---|---|---|---|
  | Everything in video memory (the reference) | 11.9 GiB (12,196 MiB) | 0.4 GiB | No |
  | Rolling window | 9.9 GiB (10,140 MiB) | 2.2 GiB | Yes |
  | 10 of 64 layers in RAM | 10.1 GiB (10,322 MiB) | 2.9 GiB | Yes |

  Memory is what the engine holds once the model is loaded, before the first
  request. The system RAM of the layers-in-RAM setup includes the 2.1 GiB of
  the model file that those layers read.

  Speed while answering, in tokens per second, as the conversation grows:

  | Conversation size (tokens) | Everything in video memory | Rolling window | 10 of 64 layers in RAM |
  |---|---|---|---|
  | 8,091 | 89.1 | 88.7 | 5.0 |
  | 16,086 | 88.3 | 87.9 | 4.7 |
  | 30,486 | 85.4 | 82.8 | 4.5 |
  | 45,051 | 83.7 | 75.4 | 4.1 |
  | 59,196 | 81.9 | 69.7 | 3.8 |
  | 73,841 | 79.3 | 54.4 | 3.6 |
  | 88,115 | 78.0 | 42.1 | 3.4 |
  | 102,504 | 75.7 | 33.6 | 3.2 |
  | 116,821 | 74.0 | 28.3 | 3.1 |
  | 126,050 | 73.0 | 24.4 | 3.2 |

  - **Short conversations lose nothing.** Up to about 16,000 tokens the
    rolling window is as fast as having everything in video memory.
  - **Long conversations slow down gradually.** At 59,000 tokens it is 15%
    slower than the reference, at 126,000 tokens about a third of its speed.
  - **It is far faster than the usual way.** With layers in RAM the same model
    answers at 3 to 5 tokens per second at every size. The rolling window is 7
    to 18 times faster while using slightly less video memory.
  - **Reading a prompt** runs at 1,892 to 3,111 tokens per second with the
    rolling window, against 2,275 to 3,100 for the reference and 1,375 to
    1,682 with layers in RAM.

  **With the model's built-in drafter.** OmniMerge v6 carries a small helper
  that guesses several tokens ahead (MTP), and the engine uses it by default.
  It makes answers faster, and it needs video memory of its own, so on the 12
  GB budget the rolling window is in use from the start of the conversation:

  | Setup, with the drafter | Video memory used | System RAM used | Fits a 12 GB card |
  |---|---|---|---|
  | Everything in video memory (the reference) | 13.1 GiB (13,412 MiB) | 0.6 GiB | No |
  | Rolling window | 10.7 GiB (10,930 MiB) | 2.9 GiB | Yes |
  | 10 of 64 layers in RAM | 11.2 GiB (11,498 MiB) | 3.2 GiB | Yes |

  Of that, the drafter takes 751 MiB of video memory in each setup. Speed
  while answering, in tokens per second:

  | Conversation size (tokens) | Everything in video memory | Rolling window | 10 of 64 layers in RAM |
  |---|---|---|---|
  | 8,091 | 122.6 | 117.0 | 4.6 |
  | 16,086 | 193.9 | 172.6 | 5.5 |
  | 30,486 | 144.2 | 125.6 | 23.3 * |
  | 45,051 | 153.5 | 120.3 | 4.2 |
  | 59,196 | 130.2 | 74.3 | 3.6 |
  | 73,841 | 155.5 | 66.0 | 3.9 |
  | 88,115 | 117.5 | 55.4 | 3.0 |
  | 102,504 | 107.2 | 45.4 | 3.4 |
  | 116,821 | 124.8 | 41.2 | 2.6 |
  | 126,050 | 103.9 | 42.5 | 3.3 |

  \* an outlier reading.

  - **The drafter pays on a 12 GB budget too.** With the rolling window the
    model answers at 42 to 173 tokens per second with the drafter, against 24
    to 89 without it.
  - **These figures jump around more.** How much the drafter helps depends on
    the text being written, and each row is a single run.

  How it was measured: the opencoti engine (the engine xOllama runs), release 0.10.5-c8, 2026-10-04, on an RTX PRO 6000 under CUDA limited to 11,500
  MiB to act as a 12 GB card. Model: Qwen3.8-27B OmniMerge v6 at IQ2_M, cache
  quantized to q4_0, 256 tokens generated per row.

### Conversation history and the home view

- **Tags on conversations.** Add them from a history row's right-click menu,
  and remove them with the **x** on each chip. Filter by typing `#tag` in the
  search box or clicking a chip, with an **Any / All** switch. The home view's
  recent list shows tags too, and clicking one filters it.
- **A news panel** on the home view carries the fork's own announcements. It is
  hidden when there is nothing current. Upstream Cline's banners are no longer
  fetched. The recent list shows as many conversations as fit.
- **Right-click a conversation** for Copy first prompt, **Size on disk** (split
  into transcript, agent transcripts and agent overlays), and Delete.
- **What a session ran with.** Rest the pointer on a history row for two
  seconds to see its provider, model, context window, output budget, reasoning
  and sampler. Credentials are never recorded. This covers sessions started
  from this release on.
- Closing a conversation opened from the history returns you to the history.
- Sorting by cost or tokens covers the whole history, not just the 50 loaded
  rows.
- The Cerebriline mark replaces Cline's logo on every view.

### Escalation

- **Jev's complexity score** joins the escalation assessment (see Jev above).
- **The struggle detector reads the change protocol's own signal** and names the
  cheapest remedy first, so an escalation is offered when it can help, not
  whenever a check fails.
- **"Attempts thrown away"** is a threshold on the Escalation tab, beside
  "Refused edits in a row", and `--struggle-failed-transactions` in the CLI.
  It counts transactions the model discarded, which is how a model failing
  the change protocol shows up, since its tool calls themselves succeed.
- **A failed expert run is shown in the chat.** The "working" row becomes a
  failure row with the provider's reason. When the expert's account reached its
  usage limit, the row says so and the task header's Expert line shows **usage
  limit reached**. The base model is told which files the expert changed before
  it failed, instead of being told nothing changed.
- **The expert's transcript is saved** with the task after every ask, and when
  it fails, so a report includes it. A failed agent of any kind keeps its
  transcript now.

### Questions and images

- **Questions recommend an option.** When the model asks you to choose, it now
  marks the option it would pick, unless the choice depends on your taste or on
  something only you know. The recommended option is listed first. With Jev on,
  Jev's ranking replaces the model's own mark.
- **Generated images on text-only models.** When the model can't take images,
  it gets a text result and you still see the image in the chat.
- Unticking image generation removes `generate_image`.

### Output budget and thinking

- **One Output budget control, on every provider.** *Automatic* uses three
  quarters of the context window, capped at 96,000 tokens per turn. A slider
  scales it in 5% steps. *Manual* sends exactly what you type. The budget the
  prompt tells the model is now the budget sent on the wire.
- **"Default (provider decides)" no longer caps thinking.** It sent
  `think: "medium"`, which on Ollama is a 2,000-token budget. It now sends a
  plain `think: true`. An explicit level or off is unchanged.
- **Reasoning History works.** Automatic, Last only, Everything and None used
  to produce identical requests. They now do what they say. When a chat
  template drops the thinking field, prior thinking is folded into the reply
  text instead.
- **Default and Custom thinking levels can be selected** on Ollama and opencoti.
- **The context estimate follows what the server measured.** A retried turn no
  longer reports double its context, a provider count larger than the window is
  refused, and the estimate is anchored to the last request's real size.
  Sessions stop compacting with half the window free.
- **Compaction fires when the output cap runs thin**, before a whole-file edit
  is cut off mid-call.
- **A request whose window looks full keeps its output cap.** When the
  estimate left no room, the request went out with no cap at all, and Ollama
  and llama.cpp then generate until the context is full: a compaction summary
  ran 28,500 tokens to the end of a 128,000 window. It now keeps the cap it
  would otherwise have had.
- **An agent's context overflow no longer compacts the lead.** An agent's
  measurements are filed under its own session.
- **Stale reads are rewritten only under context pressure.** A file read that
  a later edit made stale used to be rewritten on almost every turn, which
  broke the server's prompt cache from that point on. It now waits until the
  transcript reaches 40% of the window.

### Compaction, reviewed by a council

- **Compaction Council** (on by default). A summary is the one thing in a
  session nobody checks, and after a compaction it *is* the session: every
  later turn reads it instead of the conversation. So the council reviews it
  before it replaces anything. The writer marks the halfway point of the work,
  the transcript is split there, and two fresh reviewers each get **half of the
  evidence and all of the summary**. In parallel, each corrects what its half
  contradicts, adds what it shows missing and fixes every quotation. A
  synthesizer joins the two corrected halves into one continuous replay and
  revises the retrospective against it. It costs three extra model calls, and it
  never fails a compaction: any step that can't run falls back to what it was
  given. Built after measured summaries reported a failing check as a pass,
  paraphrased the instruction they were told to quote, and slipped out of the
  present tense.
- **All three council prompts and the writer's are editable** in Features. A
  prompt template can carry its own compaction prompts in `# compaction: <id>`
  sections, and **Translate Compaction Prompts** can generate them for a model
  family.
- **Choose the strategy.** *Keep Recent Messages* on means the summary reads as
  the model's own memory of the turns it replaces (a present-tense replay). Off
  means the summary is a structured state record. Each strategy keeps its own
  prompt. From the second compaction on, the tail is dropped by default; this
  is a setting.
- **The replay cites tool calls instead of copying them.** `[#3]` or `[#2-5]`
  splices in the recorded call exactly as it happened. The replay is about 60%
  shorter with the narrative intact. What you typed is quoted verbatim and
  carried across compactions, and a record of every tool call and what it
  returned sits beside the summary.

- **A lead compacts for the server only for its own agents.** Engine
  pressure compacts a lead only while its own agents are placed on, or waiting
  for, that engine. A lead on another provider never reads it.
- **One huge turn no longer halves the window.** The room held back for the
  reply counts the three newest turns in full and, past them, ignores a single
  outlier. One 83,000-character tool call used to hold half a 128k window back
  for the next twelve turns, so the lead compacted at 50%.

- **Progress and cost on the divider:** *Auto compacting context (2/5) ·
  retrospective* while it runs, and the wall time once it's done.
- **A manual compaction uses your settings** when Auto Compact is off: strategy,
  prompts, council, thinking. Those controls are no longer greyed out.
- **The summarizer sees what the tools returned.** Results from `read_files`,
  `run_commands` and `search_codebase` used to reach it blank. A summary that
  echoes its own prompt back is cut and retried.
- Sub-agents compact with their own model, inside their own session.

### The context bar and the tool list

- **The context bar shows what the tokens are:** system prompt, the agent's
  tool schemas, MCP schemas, then the conversation. Hover for the cost of each
  before the first message. The bar no longer counts the reply, shrinks the
  fixed part on compaction, or jumps between turns.
- **The bar marks where the conversation compacts.** An orange marker sits at
  the size where compaction fires this turn, and the hover card lists it with
  the room held back for the reply. The point moves with that room, so a bar
  at half full can already be at it.
- **Tools can be switched off per profile.** The Tools section lists each tool
  with its schema cost, grouped as Read, Write, Check and Other. A file read
  over 24,000 characters is refused with the size that would fit. The limit is
  adjustable and can be turned off.
- **MCP tools say which server they came from.** A server named `vscode` is
  refused with a warning instead of silently colliding with the editor bridge.

### Tool calls that used to fail

- **`run_commands` reads a JSON array sent as a string** where only one reading
  is possible. That refusal was 81% of all tool errors in the measured runs.
  An ambiguous one is still refused, and the error now points at the character
  where parsing stopped. `grep`, `sed` and `awk` accept a single path, and task
  checklists sent as a list now reach the panel.
- **`editor`** shows the exact place where `old_text` and the file disagree,
  accepts a line range plus a fragment of that line, lets a model repeat the
  lines it named, and says when the lines being added are already in the file.
- **Files changed behind the model's back are caught.** Changes by a command, a
  parallel agent or you in your editor are noticed: reads warn, and edits
  refuse until the file is read again. Edits to one file are serialized, so two
  parallel edits no longer lose one of them.
- **`restore_file` and earlier revisions work without the change protocol.**
  Turning **Checkpoints** off now turns all of it off (`--no-checkpoints` in the
  CLI).
- **A batch of tool calls runs as a batch.** Several independent calls in one
  message run in parallel (up to 8) instead of one at a time.
- **`check_file`** answers in structured, LSP-shaped JSON and no longer demands
  every fix in one edit.
- The loop guard catches a restore, read, edit cycle it used to miss. Its
  repetition notice now tells the model that its own earlier reasoning is not
  in front of it, so the quote in the notice is not doubted.
- **"Wants to create a new file" no longer appears for a broken `editor`
  call.** A call that names no file creates none, and the model is told to
  resend the call smaller instead of seeing its own garbled output shown as a
  file.
- **Faster on Windows.** Each tool call spent about 600 ms spawning PowerShell
  to find the Documents folder. It now takes about 12 ms.
- An auto-approved edit's preview no longer holds the run up while it fades.

### Settings and profiles

- **Numbers are saved whole.** Number fields wait before saving and save on
  blur and Enter, so `65536` is no longer stored as `6553` on the way. Update,
  Save as… and switching tabs save what a field is still holding.
- **Profiles follow the node you are on**, and loading one onto Node2 no longer
  replaces Node1. Loading a profile asks first if it would discard changes. A
  profile no longer looks changed on the other kind of tab. Delete asks first,
  and Copy on the profile picker copies the profile's name.
- A profile that stores no context window keeps the shared one. The PolyKV
  switch stays off after a profile load. Temperature has one control, in the
  sampler.
- **Parallel Sessions** explains what it means for the provider you're on. An
  empty field lets an elastic or PolyKV engine decide, and the cap is 64.
- **`repeat_last_n`** offers only what the engine accepts. `-1` is no longer
  offered to llama.cpp, which rejects it.
- **Ollama cloud models** are recognised from what the server reports. The
  panel shows the account's plan and each model's real context length and
  warns when a model needs a plan the account doesn't have. Cloud models are
  budgeted at their real window instead of 32k.
- **A prompt template you wrote outranks a shipped one**, however specifically
  the shipped one matches. Four shipped templates were refreshed.
- **Strong coding nudges** is a switch. Turn it off if you mostly ask questions.
- The OpenAI Compatible panel has one Advanced section, the output budget slider
  for opencoti and llama.cpp, and a dialog that is no longer drawn under the
  model list.

### Chat fixes

- **Copy is plain text by default.** *Copy Formatted* in the right-click menu,
  or Ctrl+Shift+C, keeps the Markdown. The thinking block's copy button sits on
  its title and works while the thinking is still streaming.
- The chat panel could crash with *Minified React error #310* when a command
  row followed a tool row. Rows now belong to their message, not their position.
- Dragging the scrollbar counts as scrolling away. The thumb has a minimum size.
- A copied selection no longer ends in a newline that sends the message when
  pasted.
- Cancel shows whenever the Thinking/Generating loader does.
- A turn discarded at the output cap stays visible after the task is reopened.
  Nudge notices read as sentences, and runtime reminders no longer show as your
  own blue messages.
- Edit rows show their diff whether or not background edit is on.
- Popover and right-click menu text follows the theme instead of being black on
  dark.
- A terminal left open after a command error is closed.
- A provider error shows its message instead of `[object Object]`.
- **An unreachable server shows in the input box.** When the Ollama or xOllama
  server doesn't answer, the chat input takes the error tint and says which
  server was asked, what came back, and where to fix it. It clears by itself
  within 15 seconds of the server coming back. A server without the selected
  model gets the warning tint.

- **A resumed conversation keeps its compaction.** Reopening a compacted
  conversation after a reload sent the whole transcript again (134.5k tokens
  into a 128k window in one case). The saved compaction is now carried across.
- **The context bar measures the session's own window**, not the model
  selected in the settings panel.
- **A running tool's status is shown on its row**: a busy engine and when it
  is asked again, a video job's place in the queue.
- **A folder row always names its folder** and its glob.
- **History lists conversations only.** Agents' sessions are no longer listed
  as conversations of their own, and sessions closed after a crash are dated
  by their last activity.
- **Profiles.** A profile saved with thinking on and no level no longer reads
  as unsaved when loaded. An Agents node's profile keeps the model picked for
  it. A cloud model Ollama offers but has not pulled is listed and usable.
- **The CLI sizes the output budget like the extension**: three quarters of
  the window under the 96,000 ceiling, with the matching thinking budget.
  Before, CLI runs thought on half the extension's budget.
- **Tool arguments in the log.** Every tool call writes one debug line with
  its arguments as the model sent them, before parsing or repair.
- **Extension host memory** is logged at start and every five minutes.

### Reports

`Collect-CerebrilineReport.ps1` collects logs and settings from a renamed
install, and says when both `~/.cline` and `~/.cerebriline` exist. It now
finds the log of the window that is still open: Windows reports a file VS Code
is writing as empty, and the collector used to skip it. Logs are picked by the
time of their last line, each window's VS Code logs are taken once, and
`logs/index.txt` lists every log found and whether it was taken.

## [4.100.118] — 2026-09-15

### Three local engines, not one

The READMEs named Ollama and stopped there, while the fork carries real work for
two more engines and nothing told anyone about it. All three are described now,
including where the line is:

- **Ollama** — the thinking budget needs the fork's build of Ollama, because
  stock Ollama accepts unknown request options and silently drops them. The
  link in the README is
  [`releases/latest`](https://github.com/mann1x/ollama/releases/latest), which
  now resolves to 0.34.0-thinkbudget.
- **llama.cpp** — a `llama-server` is reached through the OpenAI Compatible
  panel, and its own `timings` object, which a standard OpenAI client discards,
  is read back: the prompt and generation split the server measured, how much of
  the prompt came from its KV cache, and how many speculative tokens were
  accepted. Behind **Show request timings**, off by default.
- **[opencoti-llamafile](https://huggingface.co/ManniX-ITA/opencoti-llamafile)**
  — a single-file engine with PolyKV shared-prefix KV pools. It has a provider
  of its own in the CLI and SDK: a session pins one pool for its system prompt
  and tool schemas, asks the engine how much room is left before each turn,
  compacts when the engine reports cache pressure rather than when a token
  estimate guesses at it, and forks the pool at the prefix afterwards so the
  expensive part is not processed again. Delegated agents let the engine's
  admission control set the concurrency.

### A local server has nobody to authenticate to

`cline auth` demanded an API key from every provider whose registry entry
declares one — which includes Ollama, LM Studio and opencoti-llamafile, since
each has a hosted deployment where a key is real. Setting up a local engine
meant inventing a word for `--apikey`.

The decision now follows the endpoint rather than the field: a loopback address
needs no key, and the same provider id pointed at a remote host still does.

```bash
cline auth --provider opencoti --modelid <model> --baseurl http://localhost:8080/v1
```

### check_file quoted Windows paths as JSON

`check_file` built its command line with `JSON.stringify`, which escapes a
backslash by doubling it — so on Windows the linter was handed
`eslint "D:\\repo\\my file.ts"` and could not find the file. Paths are quoted
for the shell that will run them now.

### The test suites run again, on every platform

Three workflows were red, and most of what was failing were tests asserting
facts about the machine they ran on: a brand name in a path, a POSIX separator,
`sh -c`, win32 case folding. Thirty-eight of those are fixed, the extension's
end-to-end suite passes on Linux, macOS and Windows, and the CLI's recorded
conversations were re-recorded against a real model.

One of them mattered beyond the suite: `sdk-test` builds and tests the CLI but
fired only on changes under `sdk/`, so a CLI change reached the trunk untested
and surfaced later under whatever unrelated commit happened to run it next.

### Publishing to Open VSX by hand

The release publishes to Open VSX without being allowed to fail there — a
gallery outage must not lose a tag that is already pushed — which left no way to
publish afterwards except re-running the whole release. There is now a manual
**Publish VSIX to Open VSX** action that builds a given tag and publishes only
to the gallery, with a dry run that packages the `.vsix` without touching it.

## [4.100.117] — 2026-09-14

### The listing says what this is

The Open VSX page was rendering almost empty, for three separate reasons.

- **The description** was byte-identical to upstream Cline's. It now says what
  Cerebriline actually is: a Cline fork built for local and small models, with
  per-model prompt templating, escalation, sub-agents and image generation.
- **The Overview tab shipped a zero-byte readme.** `vsce` reads `README.md` from
  the extension root, and ours is an empty upstream placeholder; the swap that
  fills it was never wired into this fork's release workflow. Every release up
  to 4.100.116 shipped it blank.
- **The Changelog tab shipped nothing at all**, because no changelog was
  packaged. This release is the first to carry one.

Release notes are now the single source for both: written once per release, they
become the GitHub release body *and* the Changelog tab, so the two cannot
disagree. A release with no notes now fails before anything is built.

### Ollama: num_gpu

Ollama decides how many model layers to offload with its own estimator, and it
is conservative — it has been measured refusing layers that fit and dropping a
model to the CPU without saying so. **num_gpu** now sits in the Ollama advanced
settings so you can overrule it.

`-1` leaves the decision to Ollama and `0` keeps the model on the CPU; both are
real settings and are sent as typed. Above that the number is a layer count, and
the range goes to 9999 because layer counts are not bounded by the 99 people
habitually type. Left blank, nothing is sent and Ollama's own estimate stands.

### Fixed

- **The Images tab trapped you on it.** The Model tab button and the gate that
  hides the "Use a different model for …" toggles asked the same question in two
  hand-written copies that disagreed — the button's list omitted the Images tab.
  Standing there, Model rendered as both the selected tab and a disabled one, so
  the only control that leads back was unusable and the section had to be left
  entirely. Both now share one checked definition.
- **Parallel Sessions was invisible to profiles.** It saved correctly, but it was
  missing from the list of fields a profile carries, so changing it never marked
  a profile as having unsaved changes and saving one did not store it.
- **The provider-config write log** named only the context window, so editing any
  other field looked identical to a no-op refresh. It now names the fields a
  write actually carried.

### Telemetry is off, and the switch is gone

"Allow error and usage reporting" offered a choice this fork cannot honour: no
telemetry key is built into it, and the ingest host is upstream's. The switch
could only ever have meant reporting your usage to Cline — under a label reading
"Help improve Cline" — and with no key it did nothing at all.

The control is removed, and the setting is forced off in code rather than merely
hidden, so a value inherited from a Cline install or set by a remote config
cannot quietly turn it back on.

## [4.100.116] — 2026-09-14

### The expert works beside you, not instead of you

Escalation no longer blocks the session that asked for it. The base model stays
live while the expert works, and supervises rather than sitting idle:

- **Stand-down.** While the expert holds the transaction, the base model's
  writing tools are refused and `run_commands` warns, but reads and checks stay
  open — so it can watch, verify and form an opinion without racing the expert.
- **`wait_for_expert`.** An explicit way to wait for the hand-over to come back,
  instead of guessing when to look.
- **Guards on the expert's own output.** The reasoning-loop and repetition
  guards now run on the expert too, and their verdicts are reported as something
  for the supervising model to judge rather than as an automatic stop.
- **Two-way messaging.** The supervising model can send a note to the expert
  mid-task, and the edits the expert made are summarised back when it returns.
- **A prompt of its own.** The expert is given its own prompt rather than
  inheriting the session's.

### Keeping itself current

- **Settings → General → Check for Updates**, with **Off**, **Notify** (default)
  and **Auto**. VS Code only auto-updates extensions it installed from a gallery,
  so a `.vsix` install was never re-checked; Cerebriline now checks daily itself.
- Downloads are **verified against the SHA-256 published with the release**
  before anything is installed, and nothing installs without you asking unless
  you choose **Auto**.
- A **Cerebriline: Check for Updates** command for checking on demand, and a
  notice in the main panel when a newer release is waiting.

### Published to Open VSX

Cerebriline is now on the [Open VSX Registry](https://open-vsx.org/extension/mann1x/cerebriline)
as `mann1x.cerebriline`, so VSCodium, Cursor, Windsurf and Gitpod can install and
auto-update it the ordinary way.

### Fixed

- The **activity-bar icon** now survives VS Code's masking instead of rendering
  as a filled blob, and the **Fix** button lines up with the controls beside it.

## [4.100.115] — 2026-09-14

### Fixed

- **A decimal could not be typed into the Ollama sampling fields.** Entering
  `0.9` stored `9`: the field discarded the separator as you typed, so the value
  that reached the model was ten times what the panel showed.
- **Every editable number in the Ollama provider panel** was audited for the same
  class of fault after the above was found.
- **Escalation counted a refusal as a success** when a tool returned one inside
  an otherwise successful result, so a blocked hand-over looked like it worked.
- **`expert_in` and `expert_requests` were in different units**, which made the
  escalation budget readout disagree with itself.
- **`struggle_edit_streak` was missing from the proto**, so the struggle
  detector's edit-streak threshold never reached the settings panel.

## [4.100.114] — 2026-09-14

### Complexity scoring

- The complexity score now reads the **scripts inside an HTML page**, instead of
  treating the page as opaque markup, and reports the number earlier in the run.
- Scores are **comparable between files**, and the result says what the number
  actually means rather than leaving it to be guessed at.
- Fixed a parser and a syntax tree being **leaked on every score** — a long
  session scored many files and never released any of them.

### Fixed

- `restore_file` now says **which revision it restored to**. It reported that it
  had rolled something back without naming the state you landed on.

## [4.100.113] — 2026-09-14

**This release renames the extension.** It installs as a *new* extension beside your current one rather than upgrading it, and it ships the migration script that brings your data across.

Supersedes v4.100.112, which was withdrawn — its copy of the migration script loses your conversation history. If you installed it, upgrade to this one; the fix below repairs the damage automatically on first run.

---

### The rename

The fork is now **`mann1x.cerebriline`**, with its data in `~/.cerebriline`. It was published under Cline's own identity (`saoudrizwan.claude-dev`) and kept its data in `~/.cline`.

VS Code keys an extension's storage on its publisher and name, so this is a different extension as far as VS Code is concerned: installing it leaves the old one in place, with its own settings and storage.

**Your conversations are not lost either way.** If Cerebriline starts and finds no `~/.cerebriline` but does find `~/.cline`, it keeps using the old directory. You can install and carry on.

#### Migrating properly

`Migrate-ToCerebriline.ps1` is attached to this release. Close VS Code, then:

```powershell
.\Migrate-ToCerebriline.ps1 -WhatIf   # show what would move, change nothing
.\Migrate-ToCerebriline.ps1           # do it; asks whether to back up first
```

`-Backup` backs up without asking, `-SkipBackup` skips without asking. It copies, verifies the copy, and only then renames the original aside as `*.migrated-<timestamp>` — nothing is deleted and re-running it is safe.

Project-level `.cline` folders and `.clinerules` files are **not** touched. That name is unchanged and shared with upstream Cline, so a repository you work on with other people keeps working for everyone.

---

### Fixes in this release

**A moved data directory no longer empties your history.** Each session stores the absolute path of its own messages file. Move the data directory and every record points somewhere that no longer exists — so the history list renders perfectly and every conversation opens *empty*. The stored path is now treated as what it always was, a cache: when it no longer resolves, the location is derived from the session id and wherever sessions live now. This repairs affected installs on first run, with no script involved. A session whose messages are genuinely gone still reports as missing rather than empty.

**The migration script rewrites what it moves.** Session manifests, `globalState.json`, and puppeteer's cached Chromium path — which named the old extension id, so every browser action would have looked for an executable that is no longer there. Task JSON is deliberately left alone: it names the old id too, but as conversation content.

**The script proves the result is usable, not just copied.** Its old check compared file counts and bytes, which matched exactly while every conversation opened empty. It now follows each session's recorded path and reads the file at the other end.

**A locked folder no longer abandons the migration.** Renaming a directory on Windows needs every handle inside it closed, and closing VS Code is not enough — an Explorer preview pane is enough to block it. The script now names the process holding it and carries on; your data is already copied and verified at that point.

**Escalation thresholds are now yours to set.** The five numbers that decide when a stuck session is offered the expert are in the Escalation tab, in filled boxes showing the value actually in force. Worth knowing before you tune them: a session running the change protocol rarely fails a tool call, so the failed-call count stays near zero and the offer never comes.

**Revisions you can choose between.** `restore_file` lists newest-first, each revision carries a short note describing what it was for, and a `find` action searches them — so restoring no longer means picking blindly from a list of identical-looking entries.

---

### Install

Cerebriline is not on the VS Code Marketplace.

```
code --install-extension cerebriline-4.100.113.vsix
```

Or **Extensions** → **...** → **Install from VSIX...**, then reload the window.

## [4.100.111] — 2026-09-13

A session that is stuck can now hand the task to a second model, and you can watch it work.

### The expert

Some tasks a small model cannot finish, and it usually discovers this several hundred turns in. **Escalation** gives it somewhere to go: a fifth model scope, configured on its own **Escalation** tab, that a stuck session can hand the whole task to — workspace, tools and all.

- **It is asked for, not assumed.** The expert is meant to be the expensive one — a metered account, a limited allowance, a larger model that has to be loaded — and it is told so, and asked not to be called for work the session's own model can finish.
- **Three ways in.** The model can call `escalate` itself; a struggle detector can offer it when a run is going badly; and the terminal guards — the ones that used to just stop a run — spend a hand-over before they give up.
- **Budgets.** Three escalations per task and twenty follow-ups within one exchange, both configurable. A follow-up is far cheaper than a fresh escalation, and the model is told that too.
- **A brief, not a dump.** The expert receives the task as the user stated it, the open transaction and its change budget, what has already been tried and been rolled back, and — separately — the harness's own reading of the run beside the model's account of itself. A disagreement between those two is the most useful thing in the brief.
- **Approval, if you want it.** Off by default. When on, every hand-over is put to you before it happens.
- **In the CLI too**, with `--expert-*` flags.

### Watching it work

An escalation is one tool call from the base model's side, so the first builds showed a collapsed grey line and nothing else — for twenty minutes, while the expert made a dozen tool calls and spent 40k tokens. Reported as *"I should see the conversation between the model and the expert, i only see the files being changed and some shell commands."* Fixed, in four rows:

| row | what it does |
| --- | --- |
| the hand-over | names the escalation, expands to the brief it was given |
| **the progress row** | live: tool count, last tool, running tokens, elapsed — rewritten in place |
| **the expert's thinking** | one row per block, collapsed like the main model's, uncapped |
| **what it said** | its running commentary, shown without an interaction |
| the delivery | takes over the progress row, with what the turn cost |

The task header carries an **Expert** line, separate from the session's own totals — the one model whose spend has to be separable from the rest.

### Failures that used to be silent

Three, all found in one real run:

- **A failed hand-over came back as an answer.** The endpoint returned `ollama cloud is disabled: remote model is unavailable` 31ms in, and that text was handed to the model wrapped in *"THIS IS A DELIVERY, NOT A VERDICT"*. It read it as an empty delivery and carried on alone. A run that finished on `error` now says so.
- **The escalation was charged anyway.** It is spent before the expert is asked anything, because that is the only place that can refuse one. When the ask fails, it is refunded.
- **The dead conversation stayed open**, so the *next* `escalate` arrived as a follow-up — the raw goal, into a context the expert had never seen, with no brief at all.

### Approvals moved into the chat

Both decisions a session puts to you — the check a model proposed, and handing the task over — were modal dialogs. A modal renders markdown as literal asterisks and truncated the escalation brief at 2,000 characters, cutting exactly the part being judged.

They are chat rows now, rendered as markdown, **whole**, with real option buttons. And you can **type instead of clicking**: your words go back to the model as the reason. *"don't escalate for syntax errors, run node --check first"* is now an expressible answer. For the proposed check this replaces two dialogs — decline, then a separate input box that could be dismissed into a dead end — with one act.

### The change protocol

- **A file has a history, not just an original.** `restore_file` takes a `revision`: `"last"` undoes only the most recent change and keeps everything before it, a number goes back to any earlier point, `"original"` is the transaction's base. A single bad edit costs one step instead of the whole transaction. Snapshots are content-addressed and refcounted, so repeated identical states cost nothing.
- **Off / On / Static**, with the per-task half of the settings split from the global half, and engage/disengage reachable from the chat where the problem actually shows up.
- A check whose answer moved is no longer read as a failed hypothesis, and a check that never ran the change is not a verdict on it.

### Smaller things

- **`grep` stopped refusing reasonable requests.** Reported as a frequent failure: `✗ Too big: expected number to be <=20 → at context`. The cap was invisible — nothing in the tool's description mentioned 20 — and it was guarding something already guarded, since the executor enforces a 48,000-character output ceiling and says so. Both context limits are now 50, every capped field states its bound, and a test walks every input schema so the next one cannot be added silently.
- `grep`, `sed` and `awk` belong to an auto-approve domain, so something finally asks about them.
- The copy button either works or tells you it did not.
- Tree-sitter grammars ship in the VSIX.
- The loop guard's first hard verdict is a warning, and no longer claims the run ended.

### Cerebriline

New name, new icons, and the extension now carries both — the icon it ships is a different file from the one in the README, and only the README's had been replaced.

### Skills

Two from **@chaoscode**: a mandatory QA prompt-and-issue-resolution skill, and a docker-compose deploy skill.

## [4.100.107] — 2026-09-13

### Prompt templates

#### A section handed back unchanged is not a rewrite

The audit's verbatim-copy rule compares a tool section against the **built-in**
description, so it only fires while the section still holds that text. Once a
section has been written by anyone, a model can return it byte-for-byte and the
run reports clean.

`kimi-k3:cloud` showed both halves. Asked six times on 2026-09-12 for `grep`,
`sed` and `awk` it returned the built-in text and was caught, so those three were
written by hand. Asked again on 2026-09-13 it returned that hand-written text
byte-identical — and the run said *"clean on attempt 2"*. Same behaviour, opposite
verdict, because nothing compared the reply to the input.

A section rewrite (`--tool`) is the one path that knows what the model was shown,
so the check lives there: each returned section is compared against the one it
replaces, and an unchanged one becomes a problem the repair loop can state. With
it live, the same model was refused three attempts running and then rewrote three
of its four sections.

It is not airtight and cannot be — one changed word satisfies it. It moves the
failure from invisible to visible, which is the part that was missing.

#### `--temperature` on the template generator

The generator pins `temperature 0.2`, which is the setting that produces this
copying, and a params overlay cannot help: a request's `options` override a
Modelfile `PARAMETER`. The flag moves the request and the provenance header
together, so a header still cannot record a value the request did not send.

#### `kimi-k3.md` now carries the model's own words for three of four tools

`grep` and `run_commands` at temperature 0.6, `awk` at 0.9. `sed` is still
hand-written and the provenance header says so plainly: asked at both
temperatures, the model returned the existing text with one sentence extended,
both times borrowing the tail of its own `grep` section. Audited 37/37.

## [4.100.106] — 2026-09-13

### Fixes

#### `sed`, `grep` and `awk` were guarding against a record nobody wrote to

The three POSIX tools added in 4.100.105 enforce read-before-write against the read
registry the SDK builds for them. The VS Code extension supplies its own `read_files`
and `editor`, which write to a registry of **its** own — so nothing ever wrote to the
SDK's, and every in-place `sed` was refused for a file the model had just read.

Measured on a live run of 4.100.105: six `read_files` calls on the target file, four
`sed --in-place` calls on the same path, and all four refused with *"has not been read
in this session"* — twice immediately after a `read_files` that the refusal itself had
asked for. The model then fell back to an `editor` call it had already sent, and the
repeated-call guard ended the session.

The registry now travels with the executors as a capability: a host that replaces half
the read-before-write guard hands over the record the other half reads. The CLI was
never affected — it takes the SDK's executors whole, which is why every test passed.

#### A `sed` row named no file, and its code block opened with ` ```undefined `

Two faults on the same chat row. `grep`, `sed` and `awk` name their files under `files`,
which neither the `path` nor the `paths` lookup read — so the row named no file and fell
through to dumping the raw arguments. And the block it dumped them into took its language
from the path, which by then was the bare tool name with no extension, so an undefined
language was stringified into the fence itself.

The three now render as what they are: the file they act on, and the script, pattern or
program they run on it, with `-i` shown when the run rewrites the file rather than
printing it. The fence fix is general — every tool that names no file hit it.

### Tests

Five new tests across the two fixes, each watched failing before the fix went in:
the capability merge carries the registry, a `sed` run is refused without a shared
registry and applies with one, and the four rendering cases.

## [4.100.105] — 2026-09-13

### grep, sed and awk, in process

Three POSIX tools the model can call directly, rather than reaching for the
shell. None of them shells out: `grep` is not the `grep` binary and does not
need one installed, which matters because `search_codebase` already spawns `rg`
from `PATH` and silently falls back to a JavaScript regex when it is absent —
so the same call could mean two things on two machines. These cannot.

- **`grep`** — POSIX semantics on a file or directory you have already located:
  every matching line, counts, inverted matches, whole words, context windows.
  BRE by default, as grep reads it, with `extended` and `fixed` for the rest.
  `search_codebase` is still the right first call when you do not yet know
  where to look.
- **`sed`** — one mechanical change in many places. Without `in_place` it only
  prints what the script would produce, which is how you check it. With
  `in_place` it writes, and takes the same read guard the editor takes.
- **`awk`** — columns and totals. Read-only by construction: output
  redirection, pipes, `system()` and `getline` are refused rather than ignored.

All three share the editor's read registry, so a `grep` counts as having read
those lines and the next edit is not refused for a file the model has just been
through.

### Three fixes found while wiring them in

**`sed` reported a refused write as a success.** Its read guard refused by
appending a sentence to the output, so the tool returned `success: true` — a
blocked write was indistinguishable from a completed one. Because one `sed`
call names a list of files that do not share a fate, it now answers once per
file, as `run_commands` and `search_codebase` already do.

**Plan mode could write.** Every `enable*` flag defaults to true, so the three
presets that set `enableEditor: false` silently acquired a file writer, and the
plan-mode guard only ever inspected `run_commands` — a `sed` call with
`in_place: true` crossed the boundary built to stop exactly that. Presets now
state all three flags, and the guard refuses `in_place` in plan mode with the
same message it gives `sed -i`.

**`cwd` was baked in at construction** rather than taken per call, so a host
that set `cwd` on the tools and nowhere else would have searched the process's
directory and been told "no match" — which reads exactly like a correct empty
result.

### Prompts

All ten templates gained sections for the three tools. Every template also said
`NEVER use grep`, which was unambiguous while that name belonged to nothing and
now names a tool in the model's own list; `run_commands` sections must name what
to reach for instead, and the remaining prohibitions say "through the shell".

## [4.100.104] — 2026-09-12

### The model submits the transaction; the boundary is only a guard

There was no way for a model to submit anything. `onCompletionAttempt` — the
only path that judges a transaction — is reached from exactly one place in the
runtime: **a turn that called no tools**. So submission was never a decision.
The model would think a turn through, call nothing, and be told *"TX-01 was
submitted"*, which is a report of something it had not done.

It is also the one thing the rest of the contract forbids. The no-tool-call
nudge exists precisely to stop a turn ending without a call, and the protocol's
only exit was to do exactly that on purpose. A model strong enough to hold both
ideas at once absorbs the contradiction — which is why this never showed up
before — and a smaller one either breaks on it or calls tools it does not need
in order to avoid ending a turn.

Measured on the test host under 4.100.103: ten turns, no tool calls, six
boundary messages, and reasoning reading *"I keep failing to emit actual tool
calls"*, *"I have called none of those yet"*, *"this loop above shows exactly
why things keep ending"*. It was not confused about the task. It was reacting to
being told it had submitted.

**`submit_transaction` is the submission now.** The model calls it when it is
confident, the check runs, and the verdict comes back as the tool result. The
opening rules gained a `HOW THIS TRANSACTION ENDS` section that says so.

The completion boundary stays, demoted to what it should always have been: a
guard for a run that has stopped calling anything at all. Until
`DEFAULT_SILENT_TURNS_BEFORE_GUARD` silent turns it asks rather than judges, in
words that never claim the model submitted, and any tool call resets the streak.
Submitting is not working, so the submit call itself does not count toward
whether the transaction was begun.

#### Two wordings the model read back to us

Both from the same session, quoted in its own reasoning:

- *"nothing has been used up"* / *"there is no clock on you here"* became
  *"there's nothing being wasted by my inactivity"*. It now says the transaction
  is not spent — still true — and then that this is not the same as costing
  nothing, because the run has a wall clock.
- *"`<check>` was run at that boundary and it FAILED"* became *"the prompt said
  this was pre-run"*. It now adds that this is the state of the files, not the
  model's diagnosis being done, and to read the file.

#### Also fixed

Four host tests. Three drove the boundary directly and now submit the way a
model does. The fourth had been red since 4.100.102 — that release deliberately
made a changed-nothing task run the check, and the test still asserted the old
behaviour; it is now two tests, one per verdict.

## [4.100.103] — 2026-09-12

### A transaction nothing was called in was never attempted

The empty-attempt budget charged a transaction for turns a reasoning model
spends reasoning. One nudge, two quiet turns, and TX-01 was spent — so roughly
four turns of thinking cost an attempt, and a six-transaction budget could go in
about twenty turns without a single edit ever being tried.

Measured on the test host: ten assistant turns, zero tool calls, TX-01 through
TX-03 discarded and TX-04 open, with the file untouched throughout. Four
transactions "failed" and nothing had been attempted once.

The note on `DEFAULT_MAX_EMPTY_ATTEMPTS` already describes that run — *"it read
as six failed attempts and it was one"* — and answers it by spending the budget
faster, which makes the misreading arrive sooner rather than removing it.

**The distinction it was missing.** A transaction the model worked in and left
with no net change is an attempt that failed, and spending it is fair. A
transaction it spent thinking, calling nothing, is not an attempt at all.
`withAnyToolSignal` counts calls of any kind in the open transaction — wrapped
outermost, so a call the check-first gate refuses still counts, because that is
the model reaching for a tool — and an empty submission with a count of zero no
longer spends anything.

What nudges a run that has stopped converging is the runtime's turn-level
non-convergence guard, which is built for exactly this and documented as nudging
and never ending. The transaction budget is not that guard and should not have
been standing in for it.

`DEFAULT_MAX_UNSTARTED_ATTEMPTS` is the backstop, at 6, so a model that will
never call a tool cannot hold a session open forever. When it fires the run ends
saying so, instead of leaving six discarded transactions behind that read as six
attempts.

**Tests.** 278 in `src/runtime/atomic`. Two existing tests drove the file with
`fs.writeFile` and no tool call, which a real edit never does — it reaches the
file through a decorated tool; they now work through one, which is what they
were describing.

## [4.100.102] — 2026-09-12

### A completion the check disagrees with is not a completion

The atomic change protocol had one silent exit, and it was the first branch of
the boundary it exists to guard:

```ts
if (controller.outcomes.length === 0 && untouched) { finished = true; return undefined; }
```

`finished` is permanent. A model that ended its turn before touching a file did
not just end that turn — it disengaged the protocol for the rest of the run.
Measured on the test host: a run ended `completed` on an early turn with TX-01
open, nothing read, nothing edited and the defect still present.

The reasoning behind the branch was sound and its scope was not. A task that
changed nothing really is not a transaction, and a model answering a question
about the code should be able to finish. But whether a run had work to do is
not the model's to declare where something here can answer the question: a
failing check is the defect still being there, and a completion on top of one
is a fix reported rather than made.

Everything needed to push back already existed a few lines below and was simply
unreachable — the empty attempt is held open, the transaction is not spent, the
rules are restated in full, and the empty-attempt budget bounds the repeat by
spending the transaction rather than hanging the run.

**What changed.** The stand-down now asks the check and only fires when the
check agrees. When it does not, the attempt falls through to the empty-attempt
handling, which now also reports that the check was run at the boundary and
failed, quotes its output, and says that what finishes the task is the check
passing rather than the model's account of the work.

A check that *cannot be run* yields no verdict rather than a failing one: a
broken harness must not produce a session with no way out.

**Tests.** 276/276 in `src/runtime/atomic`. The two new guard tests were
confirmed to fail against the pre-fix source. The existing test that asserted
the old behaviour used `exit 1` precisely so that a stand-down which ran the
check would be caught; it now uses a passing check, which is the case it was
really protecting.

## [4.100.100] — 2026-09-12

Five reporting fixes, all from one session on the test host.

**The context meter counted a request that could not exist.** `observeRequestTokens` judged a provider's count and its chars-per-token ratio together, then kept the count whichever way the judgement went. One usage event reported 138,549 input tokens for 138,262 characters — a token per character, which no tokenizer produces. The ratio was refused; the count was kept, beat the estimate of 48,258, and forced a compaction of a transcript holding 45,783 real tokens against a 64,000-token window. The chat then announced that as "138.5k → 104.7k tokens". The two bounds now reject different things: above the ceiling only the pairing is odd and the count still stands, below the floor the count is the impossible term and goes with it.

**The condensed-reasoning row reported characters under a token budget.** "43k → 620 chars" beside a 16,000-token allowance reads as an overrun of nearly three times the budget when it was under it. Converted in core, where the reasoning rate is calibrated, and carried as its own fields — a task saved before this still shows characters, labelled as characters.

**The `plan` row rendered an empty body.** The tool names no file and runs no command, so the generic lookup found nothing and produced a bare header. It now shows the plan. Any tool that names no file falls back to its arguments.

**A settled transaction never said how long it took**, so an hour of looping read like a first-try landing. Timed from `open()`.

**The completion box's duration never appeared on the first run of a task** — the long one. `runStartedAt` is stamped on the idle→running edge, and a new session is constructed already running, so the edge never happened. Only follow-up turns were ever timed.

## [4.100.99] — 2026-09-12

Four changes to the change protocol, all aimed at one measured failure: a small
model batches its edits, the batch fails its check, and the only way back is to
undo several things instead of one. Measured on JackOD4-AC 9B: 13.6
`restore_file` calls per run against qwen3.6 27B's 0.23 over 40 runs, and within
the arm near-monotonic with wall time — the three runs that restored nothing
were the three fastest successes, the three highest counts were the three
timeouts.

**`qwen.md` no longer tells the model to batch its edits.** It was the only one
of ten templates saying "emit all `editor` calls in the same response" and "run
the program once, after every change is in place", which contradicts
`protocol.ts`. The model was obeying an instruction, not ignoring one. Batching
of *reads, searches and commands* is unchanged — those cost nothing when one
turns out to be unnecessary.

**The protocol says the planned changes are made one at a time.** "Make exactly
those changes, in that order, and nothing else" is about scope, but it reads as
pacing, and the correction sat fourteen lines later and only when an oracle
exists. Caught in a non-qwen coder's own reasoning, talking itself out of the
right choice.

**Three checks over files nobody changed now settle the transaction.** `settle`
was reachable only from the completion attempt, so a model that never yields its
turn never settled at all — the timeout signature, zero transactions closed. The
trigger counts checks *without a change between them*, not failed checks: a
healthy transaction fails its check after every edit until the last fix lands.
On the baseline it fires in 3 of 11 runs, and they are exactly the three
timeouts.

**The third restore in a transaction says what that many means** — that the
reading behind the edits is wrong rather than the typing, and that a transaction
ending on a failing check is put back in full anyway. Firmer from the sixth. The
refusal cap is unchanged.

## [4.100.86] — 2026-09-10

Two fixes from live sessions on top of [v4.100.84](https://github.com/mann1x/cline/releases/tag/v4.100.84), both found by running a 9B model at the harness and watching what it did.

### Copying out of the chat panel

Nothing could be copied out of the chat any more — the paste came back empty.

The `copy` listener was `async`. It awaited the HTML-to-Markdown conversion, then called `preventDefault()` and posted the text to the extension host with `copyToClipboard(...)` — a promise nothing waited on, whose handler swallows its own errors and returns success regardless. The browser's own copy was cancelled in favour of a write that might never land, and when it did not land the only trace was a log line nobody sees.

Two paths failed differently. A selection inside anything with a `pre`-like `white-space` — most of a chat message — took the branch with no `await` before `preventDefault()`, so the cancel was real and the host was the only writer. The Markdown branch awaited first, by which point the event had finished dispatching and `preventDefault()` was already a no-op. Neither reads that way in the source.

It is synchronous now, start to finish, and the text goes out through `e.clipboardData.setData` — the copy the browser was already about to make. No round trip, and no `preventDefault()` unless there is text in hand to replace it with.

### Four faults from one session

A 46-minute run: 362 messages, 74 editor calls, two transactions, and it ended still sending an edit that had been refused five times.

**Compaction deleted the request.** 322 messages folded into 70, and neither the user's own words nor the transaction rules survived. Sixteen seconds later the model asked the user what the task was and which files it was working on. The pin that keeps a typed prompt verbatim refused index 0 — so the one transcript shape where the prompt matters most, a single request followed by a long tool loop, was the one shape that could not pin it. It pins now, unless that message is a previous summary.

**Running the check bought an exemption from stating the plan.** The check-first gate fired only when `run_check` had not run, and the two things it asks for were one condition. This session did the right thing first — `run_check` was tool call #1 — so the gate never fired and the whole run produced exactly one plan. The gate now fires once per transaction either way, and a model that has already run the check is asked for the plan alone rather than told to re-run what it just ran.

**A list sent as text was run as one item.** `search_codebase` was called six times with `queries` holding the *text* `["Math.random()<", "Math.random()>", …` — a serialised array, truncated. The whole literal became one regex, `[` opened a character class, and the tool answered "Unterminated character class". The model read that as an escaping problem, spent a thousand tokens on backslashes, gave up on the tool and shelled out to PowerShell — where `run_commands` took the same argument the same way. Both now parse a bracket-and-quote string as the list it is, or refuse it by name if it will not parse. `[a-z]+` and `[ -f package.json ]` are left alone.

**The refusal explained itself five times.** The same no-op edit, refused five times over the last twenty messages, with a full re-read of the file between three of them. Past four, the message stops explaining and names what is left instead.

### Also in here

Everything from v4.100.85, which was built and tested but never released separately.

## [4.100.84] — 2026-09-10

Everything since **v4.100.80**. Six reported issues are closed here, and the atomic-changes protocol was retuned against a small model.

### Reported issues

**#53 — image generation.** There is a `generate_image` tool now. It posts to any endpoint serving the OpenAI images API and writes the result into the workspace, returning the image to the model as well when the model can see images — so it can look at what it made and try again. Configured on a new **Images** tab in the API configuration settings, behind the checkbox *"Use an endpoint for image generation"*: an endpoint, a key, a model and a default size. The model field queries the endpoint the way the Ollama picker does. Checked end to end against `gen.pollinations.ai`, which lists 388 models of which 63 draw, needs a key, and answers with a JPEG while declaring nothing — so the file takes its extension from the bytes rather than from an assumption.

**#75 — context exceeded the set limit.** Delegated agents were running with no context pipeline at all: no compaction and no thinking cap. A reported session ran a sub-agent 34 consecutive requests past the window, peaking at 491,454 input tokens against the 262,144 configured, while the lead agent on the same model compacted normally. Each delegated agent now gets a pipeline of its own, and it compacts against *its own* model's window rather than the lead's.

**#73 — MCP auto-approve.** Two defects in one lookup. The per-tool tick boxes had been hidden as no-ops upstream while this fork still required the per-tool flag, so nothing could be granted from the UI and the VS Code-borrowed servers could not be granted at all. Worse, and unreported: policies were keyed by the raw `server__tool` pair while tools register under a transform that rewrites punctuation and truncates past 64 characters — so a server called `Microsoft Learn`, or any long `github.com/...` name, matched no policy and the SDK auto-approved it regardless of the toggle. Both were in the reporter's own settings file.

**#76 — total token count.** A line under the context bar with the task's totals in and out plus a generation rate, taken only from providers that time themselves. Every usage record now carries the provider and model that spent it, so a task split across connections shows the split — which of those tokens were free and which were billed. Two accounting gaps closed on the way: a batch of sub-agents was summed into one record even across endpoints, and a *configured* agent's tokens reached no total at all.

**#72 — agent name and colour.** `spawn_agent` takes an optional `name`, and the lead is asked to give each sub-agent one. Colour comes from position in the row rather than a hash, so two visible agents cannot collide. Red and green are not in the palette — they mean failed and completed everywhere else.

**#56 — terminals.** The last abandoned terminal of a session stayed open until you ran another command or closed the window. The cleanup queue now records *why* each terminal is waiting: one that received nothing but Cline's own `cd` closes immediately, one that may hold output you want still waits.

### Atomic changes

Five findings from a single 75-minute JackDelta 9B session, six transactions, all discarded:

- **The prefill rate was nonsense.** `prompt_eval_count` is the whole prompt including the cached prefix, while `prompt_eval_duration` covers only what was evaluated — the two divided reported 1.44 million tokens/s. Computed on the evaluated tokens now, and a fully cached prompt reports no rate rather than an infinite one.
- **Three declared changes is a large-model number.** The model made 56 editor calls against a ceiling of three; the ceiling was not restraining the work, it was making the declaration a fiction. Now six — and the extension kept a second copy of that default which silently overrode it, so the number the model was actually told stayed three until this release.
- **The restore cap ended runs.** Nine now, up from three; the model had been naming the exhausted cap as its reason for giving up.
- **The check is run before the first edit**, once per transaction, and the plan is asked for on the record.
- **A failed transaction is asked for a retrospective** — what worked, what did not, what to reuse, what to approach differently — and it is carried into the next transaction's plan.
- **When the user's own check has reported the identical string all run**, the model is now told so, and told the check is the gate to marking the task complete rather than the task itself.

### Also in here

**Settings: an oracle field no longer erases the other as you type.** This shipped as the `v4.100.81` tag, which never had a release cut for it; it is folded in.

## [4.100.80] — 2026-09-08

### 4.100.80

One change: the green box says how long the run took.

#### The completion box says what the run cost

A finished request has reported its duration since 4.100.12, as a grey row
after the answer and only past a three-minute floor. The row is easy to miss,
and it is in the wrong place — "how long did that take" is asked while reading
the green **Completed** box, not while scanning the transcript underneath it.

The duration now sits beside the label:

```
COMPLETED in 28m
The task is finished.
```

It is carried on the completion row itself rather than written into the model's
sentence. That distinction is the reason for the new field: the sentence is a
transcript message, and appending to it would send the annotation back to the
model on the next turn as something it had written.

**No floor on this one.** The floor exists because an annotation nobody asked
for has to earn its place on every row it appears on. The completion box is
being read for exactly this, so a run that finished in forty seconds has a
right to say so. Seconds below a minute, then minutes, then hours: `45s`,
`28m`, `1h2m` — rounded, so 59m50s reads `1h0m`.

**Known limit.** The translator pushes the completion row in the same batch as
the run's `done` event when the turn ended with text, which is where it gets
stamped. A turn that completed through the completion *tool* emitted its row in
an earlier batch and cannot be stamped from there; that path keeps the old row
after the answer, three-minute floor and all.

## [4.100.79] — 2026-09-08

### 4.100.79

One change: a guard for a run that thinks at length and does nothing.

#### Thinking at length is not the same as working

A run on the manic_miner harness spent six consecutive turns and roughly
226,000 characters of reasoning without emitting a single tool call, and the
runtime did not notice. `consecutiveNoToolCallNudges` sat at 1 throughout: it
increments only when a nudge is actually sent, and every silent turn in between
was answered by something else — a `check_file` reminder, `TX-01 discarded`, a
plan reminder — each of which returns from `runCompletionBoundary` and
continues the loop. There is no bound on those re-entries in the runtime.

**The obvious guard does not work.** Measured over 106 thinking blocks from
eight runs of one model (87 turns that also called a tool, 19 that did not), no
property of the text separates them:

| feature | productive (n=87) | barren (n=19) |
|---|---|---|
| chars, max | **51,141** | 41,412 |
| max line repeat | **17** | 21 |
| repeat mass | **0.567** | 0.369 |

The longest block in the corpus, the most repetitive, and the highest shingle
repeat all belong to turns that *did* call a tool. Any threshold on length or
repetition that caught the stuck turns fired on at least a third of the working
ones. This is also why `ReasoningLoopGuard` is silent here: it detects
repetition collapse, and this is non-convergence, which reads as deep
productive work.

**The streak of turns does separate.** Consecutive turns with no tool call: six
in the failing run, one or two in every other. A threshold of three fires
exactly once across all 106 turns.

So the guard counts turns, and it **nudges** — it never ends a run. The sample
is small enough that it should not be trusted to: zero false triggers in 105
turns puts the ceiling near 3% per turn, not at zero. A false positive that
costs one message on a working run is affordable where killing that run is not.

A **reasoning floor** came out of the test for the opposite failure, which the
first draft had: a model that has finished, answers a completion boundary in one
sentence, is asked again, and answers again. Telling that run to stop analysing
is backwards. Stuck turns carried 26,000–41,000 characters each, and every
barren turn under 4,000 was a final answer, so the floor sits at 2,000 and a
turn below it resets the streak.

The message is new rather than the existing nudge repeated. That one was sent 11
times across this corpus and the next turn called a tool 4 times — and it failed
at the exact case here: nudged, and the next turn came back with 41,000 more
characters and nothing called.

`noToolCallTurnStreakLimit` configures the threshold; zero turns it off. It is
gated behind the existing nudge budget, so a host that set that to zero is
unaffected.

## [4.100.78] — 2026-09-08

### 4.100.78

Two small fixes, both found by watching a local model work rather than by reading code.

#### A window title is not command output

`run_commands` was handing the model this, twice in one session:

```
{"ok":false,"error":"SyntaxError: Unexpected token '{'", …}
;pwsh in test
```

That second line is half of PowerShell's shell-integration title sequence. The
ANSI stripper took the introducer off and left the rest in the captured output,
where it reads as something the command printed — directly after the JSON the
model was trying to interpret.

The OSC branch came from `ansi-regex`, and its payload charset has no space in
it. `ESC ] 0 ; pwsh in test ESC \` is mostly spaces, so that branch could not
match, and the CSI branch underneath then matched `ESC ] 0` on its own. A
window title is the common case for an OSC payload, so the new branch runs to
the first terminator instead of trying to constrain what is inside it — lazily,
so an unterminated introducer in a chunked read cannot swallow output up to some
later BEL.

#### `code_intel` took the name it was given under the wrong key

`workspace_symbols` reads the name to search for from `symbol`, and already
accepted `path` as a second spelling. It did not accept `query` — so this call

```
code_intel {"operation":"workspace_symbols","query":"setupLevel"}
```

was answered with "needs a `symbol` to search for" while the name it needed sat
unread in the same call. The model burned a turn and fell back to
`search_codebase`, which is the fallback the tool description explicitly tells
it not to make.

The guess is a reasonable one: `search_codebase` sits beside this tool in the
same tool list and takes `queries`. `symbol` stays the only documented name —
the schema is unchanged — and the parser is simply tolerant of the near-miss.
The refusal now names both spellings.

## [4.100.77] — 2026-09-08

### 4.100.77

#### The blank panel, found

Since 4.100.72 a few people have opened Cline to an empty panel — no message,
nothing in the output channel, nothing in the webview logs, and no way back but
a reload. 4.100.76 added the instrumentation that would say *something* when it
happened. It said this, on the first try:

```
TypeError: Cannot read properties of undefined (reading 'length')
```

A scoped tab — the Vision tab, or an agent's configuration — stores the model
selection it was committed with, and it stores the plain overrides object rather
than the protobuf message. The provider panels read that object back through
`fromProtobufModelOverrides`, which guarded thirteen of its fourteen fields
against `undefined` and read `capabilities.length` unguarded, because a message
built the normal way always has that array. A stored one does not.

So a scoped tab holding **any** saved per-model override — Per-Turn Max Output
Tokens is the one people actually set — threw during render. React unmounted the
tree, and before 4.100.76 nothing caught it. That is why it was "only when I'm
doing something in the config or editing an agent, not on the main chat": those
are the two scoped tabs.

Both halves are fixed: the reader guards `capabilities` like every other field,
so no caller can take the webview down this way again, and the scoped selection
is now built as a real message rather than cast into one.

#### A broken settings panel is not a broken session

The boundary that caught this one is at the root, so a panel that could not draw
took the chat down with it -- the whole webview became an error card over a task
that was still running, and the only way back was a reload that also empties the
composer.

Each overlay view -- Settings, History, Marketplace, MCP, Account, Worktrees --
now carries its own boundary above the permanently mounted chat. A view that
throws stops at itself: the conversation stays on screen behind it, the message
names which view fell over, and a button closes it instead of reloading. The
failure is still written to the output channel either way.

#### Agents that work while you carry on

`/delegate` suspends the lead model until the agent reports back. Sometimes that
is what you want and sometimes you would rather keep talking.

**`/delegate-background <agent> <task>`** starts the agent beside the session
instead of in front of it. It runs on its own, the conversation continues, and
its report is delivered when it is done — appended directly if the session is
idle, queued as a steer if a turn is holding the transcript, so nothing is
dropped and nothing interrupts a reply mid-stream.

A **Background agents** panel in both surfaces lists what is running, what it is
doing right now (which turn, which tool), and lets you **pause**, **resume** or
**stop** any of them. Pausing holds the agent between requests rather than
killing a response in flight.

#### Also in this release (and in the unreleased 4.100.76)

- **A panel that goes blank now says so.** Four independent mitigations: the
  initial state build is inside the try/catch that owns the subscription, a
  webview render failure is reported to the extension output channel and the
  subscription retried with backoff, a watchdog replaces an indefinitely blank
  panel with a message and a reload button, and a root error boundary catches
  what React would otherwise unmount silently.
- **One server's slot count is not another server's.** Concurrent-agent limits
  are per endpoint now, so a single-slot local server no longer sets the bound
  for the fast one next to it.
- **An event does not need a copy of the whole conversation.** Runtime snapshots
  clone the transcript lazily. Every event carried one, including per-token
  deltas, and two consumers actually read it.
- **The diagnostic report is versioned**, so a report collected with an old
  script can be spotted rather than trusted.

## [4.100.75] — 2026-09-07

### 4.100.75

#### Delegate to an agent, deliberately

Configured agents already carried their own model, profile, tool list and skill
list, and each one already reached the model as a `subagent_<name>` tool. What
was missing was a way to *tell* Cline to use one: only the model could decide to
call it, so "run the QA agent on this" was a suggestion it could decline.

**`/delegate <agent> <task>`** runs the agent directly, in the CLI and in VS
Code. The lead model is not consulted about whether to delegate and does not get
a turn until the agent has reported back. It executes the same tool object the
model would have called, so provider resolution, profile resolution, per-agent
skill filtering and the endpoint slot gate are the implementations that already
work rather than second copies of them. The report enters the conversation as a
user-role message, not a manufactured tool call answering a request nobody sent.

An agent file is markdown with frontmatter, in `.cline/agents` in the workspace
or in the Cline data directory:

```yaml
---
name: qa
description: Runs the QA skill over a change
profile: local-qwen      # or providerId + modelId
skills: [qa]
---
You are QA. ...
```

Worth knowing: `subagent_<name>` tools are **not** withheld on a
one-request-at-a-time endpoint, unlike `spawn_agent` and the team tools. A
delegated hand-off is synchronous — the lead is suspended while the agent runs —
so one slot is enough. Only the tools that run agents *beside* the lead need
more.

#### The model can create an agent

**`create_agent`** — "create an agent for software engineering and one for
network troubleshooting" now works. Until now the format was documented nowhere
the model could read and the only writer was the VS Code editor, reachable by a
human with a mouse. It is offered to the lead alongside the subagents it creates
and withheld with them, and it will not overwrite an existing agent unless asked
to. Agent files are read when a session starts, so a new agent is available in
the next session rather than the one that wrote it.

The renderer now lives in one place shared by the editor and the tool, so a file
written by either is a file the other can read.

## [4.100.74] — 2026-09-07

### 4.100.74

#### A guard on the thinking channel (#69)

A model that collapses into a repetition cycle mid-thought keeps generating
until something stops it. On a local Ollama model that something is
`think_budget`; Ollama Cloud has no thinking budget, so there is nothing
between a degenerate draw and the context window — which is what #69 paid for.

Cline now watches the reasoning stream itself and cuts the request when it sees
a cycle. Cutting the stream cancels the provider request, so the tokens stop
being billed at the cut rather than at the window. The turn keeps whatever it
produced and continues, so a model that was briefly stuck can recover; a model
that redraws the same collapse three turns running ends the task instead.

Three signals, all taken from real collapses rather than invented:

- a window of completed lines carrying almost no distinct lines — your case,
  two checklist items flipping between `[ ]` and `[x]`, which defeats a
  plain period test but is unmistakable this way;
- an exactly periodic block of lines;
- a phrase repeating inside one unbroken line.

**Length is never the signal.** Healthy agentic reasoning runs to 150k–260k
characters in a single turn, and a guard that fired on volume would kill good
turns. Thresholds were set against 1,556 recorded reasoning blocks and checked
against a run that completed its task successfully. On by default; settable
through `execution.reasoningLoopDetection` (`false` turns it off).

This is a mitigation, not the fix. The fix is a thinking budget the provider
enforces — ollama/ollama#18212 is the sampler side of that and is still open.

#### Compaction asked for mid-turn now waits instead of vanishing (#70)

VS Code answered "Cannot compact while a response is in progress"; the CLI
silently did nothing at all. Both now hold the request and run it the moment
the turn ends. It is keyed to the conversation you asked from, so it cannot
fire against a different one later, and asking twice says it is already queued
rather than queuing twice.

#### Streaming text no longer repeats itself

Every text delta on the wire carried the whole block so far, making the event
stream quadratic in the length of a reply: one long answer cost 830 MB of
events against 12 MB for the same content sent as deltas. The webview now
accumulates on its side, as it always did for reasoning.

## [4.100.73] — 2026-09-06

### A check the model proposed can now be wrong

Where a workspace holds nothing runnable, the model proposes the check that
decides whether its change worked and you approve it once. That check is then
frozen for the rest of the run, and the freeze is load-bearing: a model allowed
to re-propose after a failed attempt will weaken the check until one passes,
which is an elaborate way of arriving back at judging its own work.

The freeze also froze checks that could never pass. Measured over ten runs on
one workspace, that cost two of them outright — about forty minutes each, every
attempt discarded, the file rolled back to the broken original:

* one adopted a check keyed on a field that is true only when the page did
  **not** start on its own, so no correct fix could ever satisfy it
* one adopted `node -e "try{...}catch(e){...}&&node run_game.js ..."`, which is
  not valid JavaScript — a `try` statement cannot be followed by `&&` — so node
  died on its own argument identically whatever the workspace held

The second one worked out what was wrong. Its third and fourth proposals were
both the correct check, the one eight other runs used, and both came back
"frozen for the rest of the run". The prompt had been arguing against that
conclusion the whole time: the record of earlier attempts closed with *"if the
same symptom is still there, the previous reading of it was wrong"*, which is
right about a check that has ever passed and wrong about one that has not.

So there is now exactly one way out. After two discarded attempts in which the
check has never once passed, the model is told so and may propose **one**
replacement. Every clause is a guard:

* only a check the model proposed — one you wrote, or one detected in the
  workspace, is the specification and is never reconsidered
* only if it has never passed, in any `run_check` call or at any attempt's end
* only counting attempts that actually changed files, so a model that edits
  nothing cannot buy its way to a fresh proposal
* never on the last attempt, where a replacement would judge nothing
* once
* the replacement is held to the same standard — it must fail on the unmodified
  files — and offering the same check back is refused rather than re-frozen

It also brings its own proposal round rather than spending the run's budget:
the measured run that needed this had one round left by luck, and a single
decline would have closed it.

**Two settings**, under Features → Change Protocol, shown when *Model proposes
the check* is on:

* **Attempts before a rethink** — 2 by default, **0 turns it off** and restores
  the freeze exactly as it was
* **Proposals you judge** — 2, which is what it always was before it could be
  changed

On the CLI: `--check-reconsider-after` and `--max-check-proposals`.

### A check that could not run is no longer mistaken for a check that failed

"The command found a problem" and "the command is itself broken" both arrive as
a non-zero exit, and only one of them is a check. Before approving, a proposal
is now also refused when the failure is the interpreter rejecting the check's
own program — node's `[eval]`, the shell's `-c`, python's `<string>` — or when
the exit code is **127**, which is the shell saying it never found the program
at all. A check reporting a syntax error *in a file in your workspace* is the
check working, and still adopts; the difference is where the error is, not that
it is a syntax error.

### The model no longer loses a round to a proposal that was already clear

Three things measured across ten runs, each of which cost a round trip:

* **`kind` left out, four times.** Every one of them named `path` or `command`
  and nothing else, so there was never anything to disambiguate. The kind is
  now read off whichever field is present. Giving both, with no `kind`, is two
  different checks and is asked about — it used to take the command and drop
  the path in silence.
* **No `expect`, three times**, against a runner that prints its verdict and
  exits zero either way. Each was told only that the check "already passes",
  which is true and not the thing to fix. It now says the exit code was the
  whole verdict, shows what the command printed, and asks for an `expect`.
* **The working directory guessed**, once, as an absolute `cd` baked into the
  command. The tool description now states that a check runs with the workspace
  root as its working directory.

Across the twenty runs after these changes, every run adopted a workable check
on its first or second proposal, and none of the two whole-run losses recurred.

## [4.100.72] — 2026-09-05

### Cline can now use the MCP servers you configured in VS Code

Any MCP server VS Code is running is offered to the model as a Cline tool,
prefixed `vscode__` so it cannot collide with a server you have also configured
in Cline itself. Nothing to set up: if VS Code has it, Cline offers it.

**This reaches servers Cline cannot connect to on its own.** Figma's MCP server
advertises a registration endpoint and then 403s everyone who tries to
register, so Cline can never obtain a client id and can never authenticate.
VS Code already holds a token for it. Cline now invokes through VS Code instead
of trying to connect.

They appear in **Manage MCP Servers** as an entry of their own, with the
controls every other server has:

* a toggle that stops offering them to the model
* a tick box per tool that lets it run without asking

Auto-approvals here are Cline's own list — the approval settings for those
servers live in VS Code, where Cline cannot read them, so nothing is assumed
and an untouched tool asks every time. The entry cannot be deleted from Cline;
the server belongs to VS Code and is removed there.

They are grouped under one entry rather than one per originating server because
VS Code does not say which server a tool came from — it flattens that into the
tool's id, and the field that would answer it is behind a proposed API.

`cline.vscodeMcpTools` turns the whole thing off.

### `providers.json` is no longer read three times a second

Posting state to the webview re-read and re-validated the whole provider
settings file from disk, synchronously, on every streamed chunk. In one
reporter's logs that was **21,556 reads across two sessions** — the loudest
line in the file after the agent events themselves. The parse is now kept while
the file's stat has not moved, keyed on modification time and size together so
a write from the CLI or the hub is still seen.

### The report script collects VS Code's own logs

`tools/Collect-ClineReport.ps1` now takes `exthost.log` and `renderer.log` for
the same windows it takes Cline's log from. An extension host that dies and a
webview that crashes both leave Cline's own log ending mid-line, which is
indistinguishable from the user closing the window; both are recorded next
door, by VS Code.

It also picks the Cline logs better. Windows does not update a file's directory
entry while a handle is open on it, so the log of the window that is actually
running can look hours older than one closed long before — and newest-by-mtime
dropped it. A report collected on 2026-09-05 arrived without the log covering
the incident it was about. It now takes the newest by path as well, since the
timestamp in the log directory's name is written when the window starts.

The copy on `main`, which is the one the link in an issue points at, was also
three changes behind and is now current.

### `--propose-check` for the CLI

`propose_check` only arms where the host can ask a user to approve what the
model proposed, and the extension was the only host that could — so every
headless run in a workspace with nothing runnable got the verdict that preceded
the feature, the model's own account of its work, with no way to ask for the
other one.

`--propose-check auto` approves the proposal without asking, which is the only
shape an unattended batch can run it in. `--propose-check off` pins the
self-declared verdict explicitly. Absent behaves as before, and a typo is
rejected rather than coerced: falling back to the default would run a whole
batch on the verdict you believed you had switched away from.

## [4.100.71] — 2026-09-05

### The check the model is judged by is now a check it can run

The protocol's check reached the model from exactly one place — `settle`, at the
completion attempt — while `propose_check` told it the opposite: *"it is run for
you, unattended, every time your turn ends, and its result comes back to you."*
So a model that proposed a check believed it had a feedback loop, stopped
building one of its own, and got no verdict at all until the transaction was
over.

Measured on one workspace with nothing runnable in it, under 4.100.68: TX-01 ran
**341 messages and 65 edits with nothing judged**, then one `SyntaxError:
missing ) after argument list`, then a full rollback — after which the model
copied the original file back over its work and started again. Across a dozen
runs there, the arm with a proposed check took **four to six times** the model
time of the self-declared verdict it replaced (18 minutes and a clean finish on
4.100.61; 41, 45, 81 and 107 minutes after), and closed nothing.

The arm that works has never had this problem, and not because its check is
better. There the check is a shell line named in the opening prompt, so the
model reruns it whenever it likes — 88 `run_commands` in one run that ended
FIXED. **A check the model cannot type is a check it cannot consult.**

#### `run_check`

No arguments, offered whenever the protocol is armed, including before any check
exists. It runs the current check against the working tree and **settles
nothing and rolls nothing back**: the result is information, the transaction
stays open, the changes stay on disk. Ten per transaction, counted again on the
next one so a discarded attempt can still see what it died on. A check that
cannot run at all says so and says explicitly that this is not a reason to stop.

It is also the only way to reach a `page` check, which runs inside Cline and
cannot be typed at a shell — and it is offered for a configured oracle too,
where it saves the model retyping the command.

#### The description now says what happens

Which matters on its own: a model told it is being checked stops checking
itself. Both branches of the opening protocol prompt point at `run_check` as
well, with the same instruction — run it *before* you edit, so you see the
failure in the check's own words, and again after each change.

#### A switch, so the two can be compared

**Settings → Features → Change Protocol → "Model proposes the check"**. On by
default. Off returns the no-check case to the model's own account of its work,
including standing down in Auto exactly as it did before the feature existed —
there is a test on that last part, because it is the easy thing to get wrong.

#### Verified

New tests run the check twice across an edit and assert the file is left as the
model wrote it and no transaction was settled; others cover the no-check
message, the per-transaction budget and its reset, and a check that throws.
Suites: core 3177, vscode 1516, llms 949, CLI 1226, agents 134, hub 111.

## [4.100.70] — 2026-09-05

### Auto-compaction stood down on a full transcript

Reported on 4.100.67 (#68): a 256k Ollama window showing **262.1k of 262.1k
used**, no compaction anywhere in the task, and the turn dying on repeated
"output limit reached before the turn finished — retrying" against a window
with no room left in it.

The compaction trigger prefers a provider's own count of the last request over
its own character estimate, because a count cannot be wrong. But that count
lives in **one slot on `globalThis`**, and the gateway wrote it for every
stream that did not set `auxiliary`.

The SDK's summarisers set `auxiliary`. **Neither host set it anywhere** — the
flag appeared nowhere in `apps/vscode` or `apps/cli` — so the image describer,
the commit-message writer and the prompt-template generator each left their own
small count standing as the session's. The next compaction pass read it and
concluded the transcript had room.

In the reporter's own diagnostics, **302 decisions across twelve days and five
models** had the estimate above the trigger and the observed count below it.
The worst vetoed a 436,717-token estimate with an 18,875-token observation,
against a 262,144-token window.

#### The retry was suppressed by the same slot

A turn cut off at the output cap with no tool call asks `lastOutputCap()`
whether the *window* is what capped it, and forces a compaction if so. That
report shares the slot. A cap another call ran into answers the question wrong,
which is why the screenshot shows two retries and no compaction between them.

#### Stated positively now

`GatewayStreamRequest.conversation` says a request **is** the conversation, and
only such a request writes the token count, the output cap and the overflow
note. The session orchestrator sets it; nothing else does. Forgetting it now
costs an estimate instead of a measurement — a bad turn rather than a dead run
— which is the whole point of turning the question around.

`auxiliary` keeps its other job: queueing behind the conversation for a local
server's single slot. The two host paths that never claimed it now do.

#### Two conversations in one process

The records also carry the session they describe, and readers ask in their own
session's name, so a delegated agent and the lead that spawned it stop
answering each other's questions. Unknown on either side reads as a match, so a
caller that cannot name its session keeps exactly what it had.

### A command that printed nothing is not a command we failed to read

The terminal reported an empty capture and an empty command identically, so a
command that legitimately printed nothing came back carrying **unrelated
scrollback** — the terminal's own snapshot, handed to the model as that
command's output. Measured at 5 of 9 calls in one run.

The two are now separate questions: whether output was captured, and whether
the capture machinery ran at all. A silent success says so in words; only a
genuine capture failure falls back to the snapshot, and it says that is what it
is.

#### Verified

The gateway test goes red against the old behaviour with the exact symptom
(`expected 4000 to be undefined` — a foreign request's count standing as the
session's). Suites: vscode 1516, core 3166, llms 949, CLI 1226, agents 134,
hub 111.

## [4.100.69] — 2026-09-05

### The tool-result cap belongs to a configuration, not to the app

The cap decides how much of a single tool result reaches the model, and it is
read **against a context window**: the number that keeps a result useful at
256k throws most of it away at 8k.

It was global on both sides — written with no scope awareness, and read once
when a session was built from the one global settings key. So a profile with a
256k window and a profile with 8k had to agree on it, and a field sitting in a
per-profile panel saved nothing per profile.

It now lives on the configuration, exactly where the context window lives:
stored in `providers.json`, carried in a profile's snapshot, and owned by the
Vision and Agents tabs rather than shared with the session.

**Resolution is profile, then the provider entry, then the global setting.**
Anything configured before this release behaves precisely as it did — an
absent value still means the global one decides.

#### Delegated agents take it too

`DelegatedAgentConnectionOverride` gained the field, deliberately, though it is
not a connection field. An Agents tab that names a context window of its own
has named a different budget with it, and a tab that shows a cap its agents
ignore is worse than a tab with no cap on it. Absent, agents keep the
session's — the rule the rest of that override already follows.

#### A bug found on the way, in the same family

`parallelSessions` was **write-only**. The store wrote it to `providers.json`,
the settings panel read it back off the effective config, and the effective
config never read it out of the settings record. So the field went blank after
a reload and looked as though nothing had been kept — while the runtime was
using the value quite happily, because the runtime reads a different path.

Two read paths, one of them wired. Both are read back now, and the new cap
would have shipped with the identical hole had it copied the pattern.

#### Zero clears it

A stored zero would say "send no tool result at all", and nothing downstream
would have explained why results had gone empty. Blank means the global
setting decides again.

#### Verified

New tests cover the read-back, the absent case, and a stored zero being
ignored; the read-back test fails without the fix, which was checked by
removing it. Suites: vscode 1510, core 3163, webview 614, CLI 1226.

## [4.100.68] — 2026-09-05

### A scoped tab must not build a write on a stale snapshot

Fixes #67, and with it a class of "the profile won't save" reports going back
a month — the Vision and Agents tabs, the context window, the request timeout
and Per-Turn Max Output Tokens were all one mechanism seen from different
angles.

#### What was happening

Vision and Agents keep their **whole** configuration in a single settings
string, and that string reaches the panel as a prop — a round trip behind,
updating only once the host echoes it back. Every field built its patch on
that prop. So any two writes in one interaction started from the same stale
base, and the second silently undid the first.

The Ollama context window fires exactly two, from one `onChange`:

```
write({ contextWindow })           → providerConfig patch
commitModelSelection({ modelId })  → providerConfig patch, same stale base
```

The second stored a `providerConfig` with no `contextWindow` in it.

**That is why there was no Update button.** The panel ended up matching the
saved profile exactly, so the dirty check was right to say nothing had
changed — the edit had already been reverted. Done then had nothing to keep,
and reopening the tab showed the old value. Reported as "the change is not
detected", which was a more accurate description than "the save failed".

#### The fix

The snapshot now lives in a writer rather than in a prop. It applies each
patch **synchronously**, so the second write in a turn builds on the first;
it **persists in order**, so the last edit applied is the last one stored;
and it **ignores an incoming prop while its own writes are unacknowledged**,
because mid-flight that prop is the state from before the edit — adopting it
reintroduces the same bug from the other side.

#### Two more, found while tracing it

- **Per-Turn Max Output Tokens could never be saved on Vision or Agents.**
  The scope contract took `commitModelSelection(modelId: string)` and
  discarded the rest; that field rides in the selection's `overrides`. Not a
  race — a hard drop. The selection now travels whole, and is read back beside
  the model id so the field shows what it committed rather than reverting.
- **A request timeout rolled back the context window.** The settings save
  rebuilt the snapshot around the render's `providerConfig` instead of the
  current one.

#### Plan and Act were never affected

With no scope, those writes go to the host, which merges them into
`providers.json`. The stale-prop base does not exist on that path.

#### Still global, deliberately

The **Tool Results Character Cap** is not per-profile and this release does
not pretend otherwise. It is a global setting end to end — written with no
scope awareness, and read once globally when a session is built. Making it
per-profile needs a snapshot field *and* per-scope resolution in the session
factory; storing it per profile in the UI alone would have looked fixed while
the runtime went on ignoring it.

#### Verified

Seven tests, run against the previous behaviour as well as the new: **four go
red without the fix**, including both headline cases — the context window
surviving the model commit, and a settings edit not rolling back a provider
edit. The per-turn-max case is held by the type signature rather than by the
writer, which is stated here because the suite alone does not prove it.

## [4.100.67] — 2026-09-05

### A range and an `old_text` that disagree is not an edit

`editor` dispatched on `start_line` and never passed `old_text` to the range
path. A call carrying both replaced the lines it named and **never checked the
anchor it also sent**.

Measured live, in a transaction that then failed:

```
{ start_line: 100, end_line: 102, old_text: "\n", new_text: "\n" }
```

One blank line named as the anchor, three lines replaced. It deleted a class's
closing brace and a `function update(){` declaration, reported `Replaced lines
100-102` as success, and left the model to work out what had eaten its code.
It concluded that blank lines "anchor incorrectly" and that the file was
"un-editable through micro-edits". They were not anchoring at all.

Across six sessions: **134 editor calls, 26 carried both, and 13 of those 26
had an `old_text` whose line count could not fit the span it named.** Ten of
the thirteen were on 4.100.65 — before `restore_file` existed — so this is not
a regression in the new tools. It is the failure they made visible: until a
model could undo one file, a destructive edit stayed in the transaction and
poisoned everything after it, silently.

**The two halves must agree, or nothing happens.** A mismatch is refused, with
the file's current lines quoted back, and the file untouched. A leading or
trailing newline around the anchor is tolerated — a model brackets its anchor
with line breaks about as often as not, and refusing over punctuation is its
own failure — and a pasted read gutter is stripped before comparing.

**Refused, not re-anchored.** Preferring `old_text` and re-finding it would act
on whichever half happened to be right by luck. A call whose two halves
describe different code is a call whose author is wrong about the file, and the
repair that works is to read it again. A refusal costs one turn; the silent
version cost a transaction.

**The large-range guard now skips an anchored range**, which is what its own
message and the test named for it always claimed. That test passes `old_text`
with *no* range, so it took the other path entirely and the both-supplied case
had no coverage at all. Its `carries no old_text to check it against` is now
only printed when that is true.

Four tests, two of which go red with the check disabled.

## [4.100.66] — 2026-09-05

The change protocol has always held what every file said when the open transaction started — that copy is the undo the rollback is built on. Until now only the rollback could read it, so a model that damaged a file had to rebuild the original from memory. This release hands both halves to the model.

**`read_files` with `revision: "base"`** — the file as this transaction found it. Ranges, line numbers and truncation go through the same windowing as a working read, so the two can be laid side by side. No read receipt is recorded for it: those line numbers are the pre-edit ones, and crediting the read would let the editor accept an edit to lines of the working file the model has never seen.

**`restore_file`** — one file back to that state, discarding your changes to *that file* and nothing else. A file the transaction created is deleted, because that is what putting it back means. A path that never existed is refused without spending budget. A file that already matches the base is refused and told so — that is a model that has lost track of what it changed, and the answer it wants is that the fault predates it.

Both appear **only while the change protocol is armed**. `read_files` is decorated inside the protocol session rather than given a permanent parameter, so a host running without the protocol keeps byte-for-byte the schema it had: there is no base revision without an open transaction, and advertising one anyway teaches a call that can only be refused.

**Bounded, on purpose.** Three restores per transaction, reset on a new one, with the remaining budget stated on every call. A cheap undo lowers the price of a reckless edit, and this model class has been measured issuing twelve `rm` of the file under test in one transaction and losing the file when the twelfth outlived it. A restore loop that announces itself is the point — the failure it replaces was silent and cost two hours.

**Why now.** Measured on the run that prompted it: 7328s and three discarded transactions, with 22 of 43 edits going to a line the same transaction had already edited, and 91% of the wall clock falling after the model first wrote *"I accidentally deleted the entire `dDec` method. Let me restore it correctly"* — restoring, from memory, a 400-character minified line. The snapshot next door had it exactly.

**Known limit.** `forgetReads`, which retires a restored file's read receipts, is wired in the VS Code host. The CLI's receipts are created inside `createDefaultExecutors` and are not reachable from the runtime host, so there it is unset and the warning in the tool's own result is all there is.

---

### Also in this release: a tool call nobody could read is not a turn that called nothing

Ollama's qwen parser hands a block it cannot parse back as content rather than failing the request — which is right, since a turn may already have run commands and there is no safe automatic retry. What it leaves behind is a turn that looks, to everything downstream, like a model that called nothing. It is not: the model tried to act, and `Your last message contained no tool calls` is false in the one way most likely to make it do the same thing again.

Measured on the run that prompted this: **eight such turns, 526s and 16,552 output tokens, one discarded transaction**, and the raw `<tool_call>` left standing as the run's Completed message.

The defect is diagnosable rather than guessed at. In all eight the model opened a call, got part-way through a parameter, abandoned it without a closing tag, and started the whole call again — and the count of unterminated parameters matched the count of extra `<tool_call>` openings exactly, every time. The parser cannot tell an abandoned attempt from the value of the parameter it was abandoned inside. Each of the eight ended in a complete, well-balanced call: the model got it right on its final attempt and was told it had emitted nothing.

So the nudge now names the function the model was reaching for, counts the restarts back to it, and says plainly that nothing ran. And a garbled call no longer ends the run once the silence budget is spent — once per run, gated like every other extension of the nudge policy, so a host that set the budget to zero still ends on a silent turn.

Detection is narrow on purpose: an unterminated parameter is the evidence, and a nested `<tool_call>` alone is not. A model editing a file *about* tool calls writes that tag inside a parameter it then closes properly, and prose that merely mentions the tag names no function at all. Both have tests.

The Modelfile was never the problem — `RENDERER qwen3.5` and `PARSER qwen3.5` are both set, and ollama's qwen3.5 parser delegates tool calls to the qwen3-coder one, so the dialect was the expected one. The remaining fix belongs in that parser: treat a `<tool_call>` opening inside an unterminated parameter as a restart and parse the tail. All eight were recoverable that way.

## [4.100.65] — 2026-09-05

Two things reported from live use of 4.100.64 on Ollama, and the first was mine.

#### The engine rows were empty, and how I checked is why

The panel showed Cline's own two numbers and nothing from Ollama. The cause:
`streamText`'s `finish` part carries `finishReason`, `rawFinishReason` and
`totalUsage` — and no `providerMetadata`. That rides `finish-step`. Reading it
off `finish` produced `undefined` for every streamed request, and nothing said
so, because the field is optional: an empty one is indistinguishable from a
provider that reports nothing.

4.100.64 was verified live against a real Ollama server — by calling
`doStream` directly, one layer below `streamText`, where the raw model *does*
put metadata on its finish part. The check passed while the shipped path was
always empty. The regression test now drives the layer that broke, and fails
without the fix.

#### Both throughputs, because they are two different numbers

Prefill and generation are separate rates, and a single "tok/s" hides which of
them moved between two runs:

```
17.2s · 96.5 tok/s prefill · 48.3 tok/s gen · 13.8s to first token · Ollama
```

Expanded, the split is there in full — model load, prompt tokens/time/rate,
cached prefix, generated tokens/time/rate, draft acceptance.

A provider that reports no engine timings now gets a generation rate too, from
the output tokens it did report over the span measured after the first token.
It is marked `gen*` and labelled as derived, because it is two reported
quantities divided rather than the engine's own count of decode steps — with
speculative decoding those are different numbers.

Measured end to end through the gateway on ollama 0.33.3-thinkbudget: engine
total 17211ms against Cline's 17231ms. That 20ms is admission, and showing both
clocks is the only way it is visible.

#### "Let me propose a check" is not an answer to the nudge

A run ended *Completed* with the file untouched and no check ever proposed. The
model wrote "I see several bugs … Let me propose a check, then fix them",
called nothing, was nudged, wrote another sentence of the same kind, and the
run stopped. Six messages, no edit.

The nudge budget is one, and the reasoning for it holds: the nudge asks a
question with two branches — keep working, or say you are finished — and a
model that answers "the task is fully complete" has answered it. Sending that
model the same text again was measured to change nothing.

But a model that answers by announcing *more* work has not answered. It has
restated the plan, which is the exact behaviour the nudge exists to catch, and
the counter cannot tell the two apart because it counts turns rather than what
they said.

There is now one further nudge, and it is not the same message again: it quotes
the model its own sentence and names the gap between saying and calling. Once
per run, never for a model that claims completion, and never at all where the
host has switched nudging off — that host has said a silent turn ends the run,
and this must not be a second door into the same room.

## [4.100.64] — 2026-09-05

What a request cost in time, under the request — asked for on #64 against a
screenshot of Open WebUI's per-message panel.

#### Two clocks, and the gap between them is the point

Every request now carries its timings, from two independent sources:

- **Measured by Cline** — total wall time and time to first token. Every
  provider has these, hosted ones included.
- **Reported by the engine** — Ollama's model load time and its
  prompt-eval/eval split; llama.cpp's equivalent, plus the prefix it served
  from KV cache and its speculative-decoding acceptance when a draft model is
  attached.

Keeping both is deliberate. A request whose measured total far exceeds the
engine's own total spent the difference queueing, and one whose prompt time
dwarfs its generation time is re-reading a prompt the cache should have held.
Neither question can be asked of a single number. Where an engine reports
nothing, those rows are absent rather than derived from the wall clock: a
prompt/generation split invented from a total would be a guess printed as a
measurement.

Collapsed it is one line under the request:

```
17.3s · 77.1 tok/s · 1.20s to first token · Ollama
```

Expanded, the whole of what was reported — Cline's total and first token, then
the engine's total, model load, prompt tokens/time/rate, cached prompt,
generated tokens/time/rate, and draft acceptance. `reasoning_tokens` is in
there too, where the provider separates it out.

Measured live against Ollama 0.33.2 and a llama.cpp server rather than only
against fixtures:

```
ollama     engineTotal 8990ms · load 4573ms · prompt 14 @ 3.2 tok/s · gen 11 @ 210.5 tok/s
llama.cpp  prompt 35 @ 100.1 tok/s · gen 7 @ 51.7 tok/s · cache_n 0
```

#### Why this was missing rather than merely unshown

Cline already recorded `tokensIn`/`tokensOut`/cache/cost per request. The row
read `cost` as a boolean meaning "the turn ended", showed none of the rest, and
was filtered out of the chat entirely unless the request errored — so the
totals in the task header were the only view, and a single slow request cannot
be seen in a sum.

The durations were not recorded at all. `ollama-ai-provider-v2` parses all six
timing fields into its own zod schemas and forwards only a response id, so the
patch this build already carries now keeps them. llama.cpp needed no patch —
its `timings` object arrives on the same response and only needed reading,
through the metadata extractor `@ai-sdk/openai-compatible` provides. That is
wired into the opencoti vendor and the generic OpenAI-compatible form alike, so
a llama.cpp server reached either way reports the same numbers.

`reasoning_tokens` had travelled as far as the SDK's usage normalizer and died
one layer short of the UI.

#### Off by default, from the provider panel

Under *Advanced* in the Ollama and OpenAI-compatible provider settings. One
switch shown in two places rather than one per provider: a chat where some
requests carry the line and others do not reads as a bug in the line, and the
measurements Cline makes itself are identical across providers.

The switch decides what is **displayed**, never what is recorded. Turning it on
shows the requests already made, not only the ones after; turning it off loses
nothing.

#### The CLI's unsubstituted messages

Three CLI errors printed their own source. `$getCliSubscriptionUrl()` and
`$resetTime` were written into template literals without their braces, so a
user who hit the ClinePass subscription wall was told to visit
`$getCliSubscriptionUrl()`, and one who hit the daily free-model limit was told
to `Try again in $resetTimeor select another model.` Both now say what they
meant to.

## [4.100.63] — 2026-09-04

Two reports from live use of 4.100.62, and what testing the second one
against the real server settled.

#### A check nobody has to watch, and a dialog that said otherwise

First live use of the check proposal. The model proposed exactly the right
thing:

```json
{ "kind": "page", "path": "manic_miner.html",
  "reason": "Loading the page in a browser will confirm no JavaScript
             parse/runtime errors and the game renders correctly." }
```

which Cline runs headless in its own process — no browser window, nobody
watching. The user declined it as manual work they would have to repeat every
attempt, and they were reading it correctly. The dialog opened with

```
Load and run `manic_miner.html`, and fail if it throws or never draws a frame.
Why: Loading the page in a browser will confirm …
This one runs inside Cline — nothing is installed and no shell command is used.
```

The first line is an instruction to whoever is reading it, the second is the
model's own sentence about browsers, and the one line that says who actually
runs it comes last.

**The dialog now leads with who runs it:**

```
Cline runs this itself after every attempt, start to finish. You are not asked
to test anything, now or later.

It loads `manic_miner.html` here in Cline — no browser window opens — runs its
scripts, and fails if the file does not parse, throws, or never draws a frame.

Cline's reason for choosing it: …
```

**The tool description now states the requirement it only implied.** The check
is the model's feedback loop, run unattended when its turn ends, and never
something a person performs — no "open it in a browser and see", no "confirm
the layout looks right". Its `reason` is to be written about the code rather
than about how someone would test it by hand.

**And there is a way to never be asked.** Approval is once per run, which for a
task run repeatedly is once too many every time. Writing

```
cline:page manic_miner.html
```

in Settings → Features → Change Protocol → check command names the same check
directly, with no proposal and no dialog. It is the same code path an approved
proposal takes.

#### Setting the OAuth client on a server that already exists

The client ID and secret were on the *Add Remote Server* form only, which helps
nobody: you find out your server refuses to register Cline by adding it and
watching it fail, and from there the only way to supply a client the provider
issued was hand-editing `cline_mcp_settings.json` — for a server sitting in the
list with a red error under it.

There is now an editor in the server row, under the error, where the failure
is. It clears any stale tokens and previously registered client in the same
atomic write, since those belong to the client being replaced and would fail in
a way that reads like the new one is wrong. A stored secret is never rendered
back into the field, and clearing the ID returns the server to dynamic
registration so a wrong paste is not permanent.

**Why this is the fix rather than a workaround.** Figma's server — the one this
was reported on — advertises a registration endpoint and refuses every
anonymous registration. Measured against it directly:

| request | result |
| --- | --- |
| our exact body, `token_endpoint_auth_method: "none"` | 403 `Forbidden` |
| `client_secret_basic`, which it advertises | 403 |
| minimal body / https redirect / added `scope` | 403 |
| `client_name` of "Visual Studio Code", "Claude", "Cursor" | 403 |
| with an initial access token, and with `X-Figma-Token` | 403 |
| browser User-Agent and `Origin` | 403 |
| a wrong path under the same prefix | clean JSON 404 |
| `OPTIONS` | 200 |

The route exists and declines everyone. The body is nine bytes — `Forbidden` —
sent as `application/json`, which is exactly the `JSON.parse` SyntaxError in
the report. Dynamic registration is not going to start working there, so a
client you register in Figma's own developer settings is not a workaround: it
is the only way that server is ever reached. The refusal message now names the
button instead of the settings file.

## [4.100.62] — 2026-09-04

Two fixes reported from live runs, and the feature both of them argue for.

#### A console that said nothing is not a page that worked

A run on 4.100.61 ended:

> Task is finished — the game HTML file loads with zero JavaScript errors and
> a clean linter check.

It did not. The next run opened the same file 22 seconds later and read it
back broken; the file does not parse — `missing ) after argument list` — and
the run's own last edit is what broke it, closing an arrow function with `}};`
and putting `});` on the line below.

Two checks stood between that edit and the claim, and **both came back clean**:

```
open: file:///C:/.../manic_miner.html
Console: nothing. The page printed no messages and threw no errors.

c:\...\manic_miner.html: no problems reported by the editor.
```

The model was not lying. It was reporting what it was told.

The `browser` tool's own description says a page that printed nothing is a
pass, and for a page whose scripts never ran that is exactly backwards:
silence and success are indistinguishable from the console alone. So for a
local file the silence is now checked against the file. A real parser is asked
whether the scripts parse, and when they do not the tool says so and appends
the delimiter scan that names the line:

```
Console: nothing. The page printed no messages and threw no errors.

That silence is not a pass: manic_miner.html does not parse — SyntaxError:
missing ) after argument list. The script never ran, which is why there was
nothing to print. Fix the file and open it again: silence only counts once
the page parses.

Delimiter scan — 4 line(s) do not balance:
  line 90: counting only code, this line has 1 more `}` than `{` …
```

A parser refusing the source is the only thing allowed to contradict a clean
page; the heuristic delimiter scan stays where it was, placing an error
someone else found.

`BrowserSession` also swallowed navigation timeouts outright. That is right
for a page that polls and never reaches networkidle2, and wrong when it is the
only thing that happened: the result was an empty console reported as a pass
over a page that may not have loaded at all. It is now logged when nothing
else was captured.

#### A closing sentence is a declaration, nudged or not

A regression shipped in 4.100.61. A run ended:

```
Task is finished — the game HTML file loads with zero JavaScript errors and a
clean linter check.
TX-01 kept but UNVERIFIED — the run was cut short before you said whether the
change worked, and nothing here could check it.
```

The model said whether the change worked in the sentence immediately above the
line claiming it had not.

`readSelfReport` looks only for *doubt*, deliberately: a model that ends a run
is already asserting it is done, so what is worth finding is the sentence where
it says it is not sure. A confident closing line therefore comes back
`undefined`, exactly as silence does, and .61 read those two the same way.
Worse, the nudge that produced the stop asks for that very sentence — *"If the
task really is finished, say so in one short sentence."*

Declared now means the model said anything at all. `forced` is left to do the
one job it was added for: colouring the wording when there is genuinely nothing
to report.

#### The model proposes the check, and you approve it

The change protocol judges every attempt by running something. Where a
workspace holds nothing runnable — one HTML file, a script, a game — there is
nothing to judge with, `auto` stood down, and the verdict fell back to the
model's own account of its work. That fallback is where every wrong verdict so
far has come from, including both of the ones above.

The model is nonetheless the one party that has read the code and knows what
would demonstrate the fix. So it proposes and you decide.

**A check Cline runs itself.** Every oracle until now was a command, and a
command only judges anything where one is installed — which is exactly what
these workspaces do not have. `kind: "page"` builds a stub DOM, runs every
`<script>` and pumps animation frames, and fails a page that does not parse,
throws, or never draws. Nothing to install, so it always works.

**Through a typed tool**, `propose_check`, never by reading the closing
message.

**Approval is a boundary, not a formality.** An approved command is then run
repeatedly and unattended as the judge, so the dialog is modal, shows the exact
text, names a shell line as one, and never falls under auto-approve. Declining
takes what you want instead and hands it back. Two declined rounds and the
protocol moves on rather than negotiating.

**Frozen once taken on.** A model free to re-propose after a failed transaction
will weaken the check until one passes, which is self-declaration with a
ceremony around it.

**And it has to fail before it can pass.** An approved check is tried against
the files as the transaction found them:

- it already passed there → refused, it cannot tell a fix from no fix
- it could not be run at all → refused, and named as that rather than as a
  failure, because "pytest is not installed" and "pytest found a problem"
  arrive looking identical and only one is the check working
- it ran and reported a problem → taken on

That last rule is what makes a model-proposed exam worth anything: failing
before and passing after is the definition of a regression test.

A host with no user — cron, CLI automation — supplies no approver and gets
exactly the previous behaviour.

#### MCP: a failed OAuth handshake is a server asking to be authenticated

Second half of the fix from 4.100.60, reported again on .61 with no popup
appearing. The registration-refusal detection was on the *authenticate* path
only; connecting to a server — enabling it, or a reconnect — went through
`connectToServer`, which turned any failure into `Failed to update server
state:` and never offered sign-in.

The fetch the transport uses is now watched on both paths, so a handshake that
fails is reported as the server asking to be authenticated, with the endpoint
and status named:

```
MCP server "figma" refused to register Cline as an OAuth client (HTTP 403 from
https://…/register). This server only accepts clients it issued itself, so no
credentials were sent. Add an "oauthClient" entry with the client ID the server
gave you …
```

## [4.100.61] — 2026-09-04

One report, from a .59 run, and it turned out to be worse than the wording it
was reported as.

#### Silence is not a verdict, and a forced stop is not a completion

A session ended `TX-01 kept — self-declared, nothing here could check it`, and
the model had declared nothing anywhere in the transcript. It had not. Running
the file it left behind:

```
{"ok":false,"error":"SyntaxError: Unexpected token ')'","frames_run":0}
```

A transaction was kept, and reported as declared, over code that does not run.

Two faults, compounding.

**The run did not end because the model was done.** It never called a
completion tool at all — the whole session is `read_files`, `editor` and
`check_file`. Its last two turns produced thinking and no tool call, so the
no-tool-call nudge fired, was spent, and the loop fell straight through to the
completion boundary, which reads that as *"the model believes it is done,
which is exactly when its belief is worth checking"*. It is not. It is the
runtime giving up on a model that was still working: the final turn is 13,492
characters of counting braces and losing its place. The boundary now knows the
difference, because the runtime tells it — a stop that happened with the nudges
already spent is marked as forced.

**Then silence was reported as a judgement.** A change nobody could check and
nobody spoke about is still *kept*, and that has not changed: discarding real
work over a sentence the model forgot to write is the failure a host-owned
boundary exists to avoid. But the verdict was labelled `self-declared`, which
asserts a claim that was never made, and sends whoever reads it hunting the
transcript for a sentence that is not there. The code had the honest version
all along — it computed an evidence line saying the change "was never stated
to work or not" — and threw it away before writing the message.

There is a third verdict source now. `undeclared` says what happened:

> TX-01 kept but UNVERIFIED — the run was cut short before you said whether the
> change worked, and nothing here could check it. The changes are on disk;
> check them before relying on them.

or, where the run ended normally and the model simply never said:

> TX-01 kept but UNVERIFIED — nothing here could check the change and it was
> never stated to work. The changes are on disk; check them before relying on
> them.

The source rides the settled event and its `atomic_transaction` metadata as
well as the message, because anything counting kept transactions as successes
could not previously tell "the check passed" from "nothing checked and nobody
said" — both arrive as `kept: true`.

Four tests, each of which fails on the old code: the runtime reports a forced
stop as forced and a clean finish as not, an unspoken verdict is `undeclared`
rather than `self-declared`, and a forced stop says it was cut short while
leaving every changed file exactly where it is.

Worth saying plainly what this does **not** affect: a workspace that has
something to run is judged by running it, and none of this path executes there.
It is the case where nothing can be run — which, in an editor, is most of them.

## [4.100.60] — 2026-09-04

One report, from testing .59: a subagent was still pointed at a provider
profile that had been deleted, and the only sign of it was the delegation
failing partway through a task.

#### A profile that was deleted should not be found out mid-task

Nothing rewrites an agent file when a profile is removed in Settings, so the
agent goes on naming something that resolves to nothing. It was already refused
rather than quietly run on the session's model — that part was right, and it is
the failure this fork fixed once before — but the refusal arrived at the first
call, which is well into a task, and it read as the subagent being broken
rather than as configuration that had gone stale months after it was written.

The Agents list had been the worst of it. A dangling profile left the "Runs on"
picker rendering **blank**, which looks exactly like "runs on the session's own
model". An agent that was going to fail was displayed as one of the healthy
ones, and there was nothing in the picker to replace.

Four things say it now, in the order a user meets them.

The list marks it: `Workspace · vision-box (missing)`. Opening the agent offers
the dead name as an item of its own, so there is something to replace, and says
plainly that the agent fails when it is called. Choosing another profile and
saving rewrites the file.

The session says it at load, once the agent files have been read and before
anything can delegate, naming the agent, the profile and the profiles that do
exist.

A notification offers to fix it, and fixes it. As the session is built, the
agent files are checked against the saved profiles; anything broken produces a
notice with a button, the button lists the profiles that exist plus the
session's own model, and the choice is written to the agent file. Nothing to
open and nothing to hand-edit.

And the refusal itself, if it still gets that far, now lists the profiles you
could pick instead of only naming the one that is gone. "Cannot resolve X"
answers what went wrong, not what to do about it, which is the question the
user is actually left holding.

Three things the notification deliberately does not do. It does not block a
session: the check is not awaited, and a failure to read the agent directory is
logged and dropped, because a session has to start either way. It does not ask
twice — an offer is remembered per agent-and-dead-profile, so a decline stays
declined until the file names a different missing one. And past six saved
profiles it stops offering buttons and opens the file instead, because a modal
whose buttons are the profiles stops being readable somewhere around there.

## [4.100.59] — 2026-09-04

A regression in .58 that I caused, and the half of mann1x/cline#63 that .58
left undone.

#### Every tool call failed, and the model was right about why

Reported on .58: `AI_NoSuchToolError: Model tried to call unavailable tool
'list_files'. No tools are available.` — on every call, while the system
prompt went on describing `read_files`, `editor`, `search_codebase` and the
rest. The reporter's transcript shows the model trying name after name and
concluding the environment was broken. It was.

"No tools are available" is not "the tool set was empty". It is the AI SDK's
wording for **no tool set at all** — the argument absent at the call, rather
than present and short. An empty set would have printed the list. So nothing
had been built, and the prompt describing tools that were never sent is what
made it read as a model failure.

.58 picked up an upstream gate that empties the tool set when a model's
capability list says it cannot call tools. That is right on its own. What it
collides with is that a capability list counts as *unspecified* only while it
is empty: the moment anything writes one, every capability left out of it
reads as an authoritative "cannot".

Something here writes one. For Ollama I ask the server whether the model reads
images rather than guessing, because the catalog has never heard of a local
model — that is what stopped screenshots reaching models that cannot see. For
a vision-capable model, that block produced a capability list of exactly

```
["images"]
```

a list saying nothing about tools, which after .58 means *cannot call tools*.
The tool set was emptied before the first turn. Before .58 nothing read the
list that way, so it had been wrong and harmless for as long as it existed;
the new gate made it fatal. That is why .56 is clean and .58 is not.

Ollama answers the tools question in the same `/api/show` response that was
already being fetched and cached, so it is read now instead of left out, and a
list written without an answer keeps `tools` — the fail-open default every
other capability check in this codebase already applies. A server that
positively reports no tool support is still believed.

The regression test fails on the old code with the reported symptom exactly:
`expected [ 'images' ] to deeply equal ArrayContaining ["images", "tools"]`.

Upstream had already guarded this same class of bug in two other places that
project capability lists from legacy booleans. This block bypassed both.

#### The auth-mode selector .58 said was missing

.58's notes ended by saying the settings form still offered no way to declare a
pre-registered OAuth client, that you had to write it into the config file
yourself, and that the half was worth doing. It is done.

*Add Remote Server* now asks how to authenticate: **Automatic**, which
registers Cline with the server and is unchanged and still the default, or
**Use an OAuth client I already have**, with client id and secret fields. That
second one exists for the servers that will not register anyone — GitHub, Slack
and Entra publish no registration endpoint at all, and Figma advertises one that
answers 403 to any client outside its allowlist. The secret is written to the
MCP settings file, and `${env:VAR}` is expanded there if you would rather it
were not.

There was a second bug underneath. The extension's connection-time OAuth
provider read the client only from the persisted `oauth` state — which the SDK
writes only after a *dynamic* registration. With a pre-registered client
nothing ever writes that block, so on every connection before the first
interactive authorize the answer was "no client", and the SDK fell back to
registering. A configured client was therefore invisible on exactly the path it
existed for. It now reads the configured client, which is what the CLI already
did.

#### A 403 that named the wrong thing

The same report carried `HTTP 403: Invalid OAuth error response: SyntaxError:
JSON Parse error: Unexpected identifier "Forbidden". Raw body: Forbidden`, and
the obvious reading — bad credentials — was wrong.

I built a mock MCP server with a full OAuth 2.1 authorization server behind it
and drove the shipped client against it headlessly, to read what actually goes
on the wire. The flow stops at step four of fifteen: discovery, discovery,
then the registration POST, refused. `/authorize` is never reached, `/token` is
never reached, and no credential is ever put in a request. The message was
accurate about the status code and misleading about everything else.

A refused registration now says what it is, and what to do about it, instead of
surfacing a body it could not parse. Two tests drive the real flow against a
local OAuth server, because both halves are only visible on the wire: that a
configured confidential client authenticates with `client_secret_basic` and
never touches `/register`, and that a refusing server is reported as refusing
registration.

#### Also

`hub-upgrades.test.ts` imported a type at the top and then wrote the same type
inline at its only use, leaving the import unread and the core package's
typecheck failing on it. It uses the import now.

## [4.100.58] — 2026-09-04

This one is mostly not mine. It is the fork caught up to upstream — 368
commits of it — plus the MCP fix that prompted the release and one guard
that had been quietly lying to the model.

#### A pre-registered OAuth client can reach the server now

mann1x/cline#63. MCP over OAuth worked here only if the server offered
dynamic client registration. If you had been given a client id and secret
out of band — which is the normal arrangement with anything corporate —
there was nowhere for them to go: the connection path never read a stored
client, and the interactive reset wiped one if you hand-edited it into the
config. The report was not "OAuth is broken", it was "OAuth is broken for
everyone who was issued credentials", which is a different and smaller
thing to fix.

A stored client now reaches the transport. Upstream had found the same
runtime path independently and built more on top of it — client binding
per SEP-2352 — so that implementation is the one that ships, with the
client-level test written for this fork kept, since upstream has no
coverage of that path at all.

What is *not* here: the settings form still offers no auth-mode selector.
A pre-registered client works, but you write it into the config file
yourself. That half is worth doing and has not been done.

#### The delimiter scan says what it does

`check_file` reports an unclosed bracket by naming the line to edit and
how many brackets that line is out by, and it proposes the exact `editor`
call. Its own description still said it "names the *opening* bracket" and
told the model the opener "is the one you have to edit" — which is the
opposite of what the scan now recommends, since the proposed edit is
usually on the closer. Two tests had been red on that mismatch, and
`default.md` shipped the stale copy verbatim. The tool, the template and
the fixture now agree.

#### Everything upstream did since early August

The rest is the merge. What a session actually notices: web search where
the provider supports it, workspace metadata reaching the system prompt on
the Cline provider, region guidance when Vertex rejects a model on the
global endpoint, hook context that no longer renders as a user bubble, and
a turn aborted for a plan/act switch that now settles into Resume Task
instead of leaving a spinner or dead approval buttons.

Four things this fork kept rather than take upstream's newer version, each
because a feature here depends on it: per-tool MCP auto-approval (the
toggle is the gate, the per-tool flag is the grant), model-initiated
plan→act switching (the prompt templates ship the tool's description
verbatim), the ollama and llama.cpp reasoning path, and the recoverable
error still arriving in the transcript rather than only the log.

This is also the first build cut from a branch that holds all of it. Every
other branch in the fork was checked by content rather than by commit id,
and the one that still carried work of its own was merged in first.

Core 3054 tests, llms 935, agents 125, extension 1104 bun and 1478 vitest,
every typecheck clean.

## [4.100.56] — 2026-08-27

One change, and a second one that only makes the first legible.

#### A name the provider mis-sliced is still a name

A provider that mis-slices the model's output can hand over the whole
turn as the tool name. Measured: a tool name roughly two thousand
characters long, made of a code block the model had just written, then
a sentence of prose — *Let me re-read the current state of modifySkill
and the rest:* — then `<tool_call>`, then `read_files`. A real tool,
called with well-formed arguments, and the turn was failed over it with
`Model tried to call unavailable tool`.

The name the model wrote is the part after the marker. It is now taken
from there, under two conditions that are the whole of the safety: the
tail has to be a bare identifier naming a tool this run actually has,
and the arguments have to parse as JSON. A mangled name *and*
unparseable arguments means nothing about the call is understood, and
two guesses do not make an answer.

This is deliberately not the argument repair that sits beside it. That
one invents content — closing a truncated string produces a *valid*
call carrying a fragment, and nothing downstream can tell that from a
value the model meant, which is how a whole-file write once replaced
14,127 bytes with 572 ending mid-rule. It refuses a payload cut off
inside a value, and it still does. This changes no value at all. It
moves a name out of text that was wrongly prepended to it, and if the
name is not there, the call still fails.

#### Diagnostics stop reproducing the transcript

The mis-sliced name went into the recoverable-error metadata three
times over, which is why the report that prompted this was a wall of
the reporter's own source code. A tool name that is two thousand
characters long is not a name, it is the turn. Tool name and provider
message are now bounded in that metadata, with the original length
stated so nothing is quietly lost, and the conversation itself remains
where a reader goes for the rest.

Seven tests: the name found after the marker, a tail that is not a tool
this run has, a name with no marker in it at all, a tail that is not a
bare identifier, the call recovered with its arguments untouched,
arguments that do not parse refused, and a tool this run does not have
refused. The llms package's 661 tests and core's 2421 are green, both
typechecks clean.

## [4.100.55] — 2026-08-27

One change, and the number in the error that prompted it was ours.

#### A cap we invented is not a reason to refuse the request

A model that publishes no output ceiling gets one synthesized from the
share of its window that the agent reserves for output: 32,000 per
128,000, which is a quarter. That share exists because a flat cap is
wrong at both ends — 32,000 is the whole window on a 32k model and an
eighth of it on a 262k one — and it has been the right answer everywhere
it has been measured.

It is the right answer because a local model's `num_predict` is a
generation limit with nothing above it. A hosted model validates the
number instead. At a 1,048,576-token window the quarter is 262,144, and
the model behind it accepts 131,072, so the request was refused before
it started — and refused again on every retry, because nothing about
the arithmetic changes between attempts. A whole session's worth of
work, unreachable, over a figure the user never set and could not find
anywhere in their settings.

The refusal carries the number the guess should have been. It is now
read out of the message, the request is retried once at that ceiling,
and the ceiling is remembered for the rest of the session. A model the
catalog does not know costs one round trip rather than the task.

Three things it deliberately does not do. It does not rewrite a cap the
caller asked for: that is a setting, and sending a different number
quietly would hide the field they have to change. It does not record
the ceiling as one the model publishes, which would send the default
back to the flat 32,000 and hold a model that had just said it accepts
131,072 to a quarter of that — it is a clamp, and the share still sets
the number. And it does not persist, because relearning costs one
request and a stale ceiling would outlive the model revision that set
it.

The retry only works because the stream is primed first, and that is
worth stating because the obvious version of this change does nothing
at all. Providers return an async generator: the request and the error
it raises both happen on the first `next()`, so a `try` around the call
that creates the stream catches an empty hand. One event is pulled
before the stream reaches the caller. That is also what makes re-issuing
safe — nothing has been delivered, so the second attempt cannot repeat
output anyone has already seen.

Five tests: the three refusal wordings it reads, a refusal naming no
ceiling left untouched, the retry, the ceiling reused on the next turn
without a second round trip, and an explicit cap left as the caller set
it. The llms package's 654 tests and core's 2421 are green, both
typechecks clean.

## [4.100.54] — 2026-08-25

One change, from a measurement rather than a report: the change protocol would
let a model spend every transaction it had left without editing anything.

#### A transaction with nothing in it is not an attempt

Run 0028 of the current harness campaign closed five transactions in about nine
minutes. TX-01 was a real attempt — 61 iterations, 62 commands, 10 edits, an
hour of work — and the check turned it down. TX-02 through TX-06 were three
iterations, one iteration, one iteration, one iteration, one iteration, with no
tool call at all between them. Each was judged, each failed, each rolled a file
back that had never been touched. The run ended `broken` with the work file
byte-identical to the file it started from, and it reads in every log as six
failed attempts. It was one.

The boundary already knew how to recognise an empty submission — it checks
whether the workspace is untouched — but only before the first transaction has
settled, where an untouched attempt means something else entirely: answering a
question about the code is a legitimate way for a run to end, and running a
typecheck to confirm nobody edited anything is a cost with no verdict in it.

After a transaction has been judged, the same signal means the opposite. The
model has stopped working, and settling that spends a transaction on nothing.

So it is not settled any more. Nothing is judged, nothing is rolled back, the
transaction stays open, and the model is told what it did: the submission was
empty, it cost nothing, and if it has run out of ideas then saying so and
stopping is worth more than another empty transaction. The budget is now spent
only on attempts that contained an attempt.

That nudge is bounded, for the same reason the no-tool-call nudge is: asking a
model that has stopped to carry on is worth one turn, and asking a third time
is a spin with the run's wall clock attached. A second empty submission in the
same transaction ends the run instead. A real change in between resets the
count, so a model that recovers does not start its next transaction a strike
down.

The empty submission appears in the transcript as its own notice rather than as
a verdict, because it is not one — no check ran and no file was put back. A
transaction that absorbed one and a transaction that never happened would
otherwise look identical.

Three tests cover it: the transaction is not spent and the check is never run,
the second empty submission ends the run with four transactions still unspent,
and a real change restores the full budget. The core package's 2421 tests and
its typecheck are green.

## [4.100.53] — 2026-08-18

Two reports from testing 4.100.52, and they turn out to be the same complaint
twice: something gets created, and then it is not there.

#### Agents written in the tab are read again

The Agents tab writes `.md`. The loader that reads agent files accepted `.yml`
and `.yaml` and nothing else — so an agent saved in the UI was invisible to the
tab that saved it, and to the runtime that was supposed to offer it. There was
no error, because an extension the reader does not recognise is not an error:
it is skipped. The result was a form that appeared to work and produced
nothing.

`.md` is the format — markdown with YAML frontmatter — and it is what the tab
writes, what `.cline/agents/*.md` means everywhere it is written down, and what
every previous note about this feature described. `.markdown` is accepted too.
Both YAML extensions still work, so a file already written under one keeps
working.

Worth saying plainly: this means the configured-agent feature has not worked
for anyone following the documented format, tab or no tab. If you wrote an
agent file by hand at any point and concluded subagents were broken, that file
should load now.

The loader's tests never wrote a file to disk — they called the parser with a
string, which was always fine. Three tests now put real files in a real
directory, which is the only way this particular gap is visible.

#### Terminals that get abandoned get closed

A terminal Cline cannot prepare for a command was dropped from its registry and
left open. Nothing could reuse it after that — it was out of the registry — and
nothing would ever close it.

That stays invisible as long as the working directory can be confirmed, because
then the terminal is reused and never abandoned. It needs shell integration: the
confirmation reads `shellIntegration.cwd`, and where a shell does not provide it
the check can never pass. Preparation then fails on every acquisition, so the
session opens a new terminal for each command and leaks every one of them.

Abandoned terminals now go on the registry's existing cleanup queue and are
disposed at the next terminal acquisition. Deliberately at the next one rather
than immediately: disposal fires close listeners, which can ask for a terminal,
and that must not re-enter the acquisition that queued it. It also means the
last command's output stays readable until something actually needs a terminal.

Only terminals that received nothing but Cline's own `cd`. A terminal running a
command Cline no longer observes — a markerless stream, an SSH session — is
still left alone, because it may be yours. Four existing tests cover that and
still pass.

If your shell does have integration, none of this changes anything: terminals
were already being reused and still are.

#### Also

CLI quick setup (`cline auth --provider … --modelid …`) demanded an API key from
every provider and allowed `--baseurl` for two named ones. Both questions are
answered by the provider registry, and the hardcoded answers disagreed with it
about Ollama, which has no API key and does take a base URL — and is the
provider most likely of all of them to be running on another machine. It now
asks the registry.

---

16 terminal-manager tests, 96 in the team suite, 164 in orchestration, 9 in CLI
auth, 1077 in the extension unit suite. `check-types` clean.

## [4.100.52] — 2026-08-18

#### New in this build

**Subagents can be written from the UI.** Customize (the scales icon by the chat
box) → **Agents**.

Until now an agent was a markdown file with YAML frontmatter and nothing
anywhere that wrote one, so the format was discoverable only by reading the
source. The tab is a full form: a name, when to use it, the profile it runs on,
which tools it may have, its prompt, and whether it belongs to this workspace or
every workspace. Save writes the file.

**Files stay the artifact.** This writes `<workspace>/.cline/agents/*.md` and
`~/.cline/agents/*.md` — the same two directories the runtime reads and the CLI
reads. An agent authored in the UI is one the CLI sees, and a hand-written file
opens in the form. Nothing moved into extension state.

Three things worth knowing about the form:

- **It starts from a worked example.** Reviewer, Researcher, Test writer, or
  Empty. The hard part of writing an agent is not the fields, it is knowing what
  a usable "when to use it" sounds like: that sentence is the only thing read
  when the model decides whether to hand work over, and a vague one produces an
  agent that is never chosen.
- **The tool picker comes from the runtime's own list**, so it cannot drift from
  what is actually offered. Leave everything unchecked and the agent gets the
  session's full set. `spawn_agent` and `submit_and_exit` are not on it: the
  first is how a sub-agent hangs a one-slot endpoint, the second is how it
  returns.
- **"Runs on" is a profile**, which carries the provider, the model and the
  context window together. It is also the answer to running an agent on a
  different provider than the session — and unlike the open-ended `spawn_agent`,
  agents defined this way are offered whatever the profile's parallel-sessions
  count is.

Remember the two switches around it: **Subagents** must be on in Settings →
Features → Agent (v4.100.50 put that toggle back), and the change takes effect
on the next task, not the one already running.

## [4.100.51] — 2026-08-17

#### New in this build

**Subagent loading says what it found, and where it looked.**

Follow-on from #55. Turning Subagents on with no agent file written produces no
tool and no error, because nothing is wrong — there is simply nothing to offer.
The loader logged only failures, so the feature was silent in exactly the case
where someone is asking why nothing happens.

The Cline output channel now carries one line either way:

```
[agents] 2 configured agent(s): reviewer, researcher
```

or, when the directories are empty:

```
[agents] No configured agents found. Looked in: /work/.cline/agents, /home/you/.cline/agents
```

Together with the two lines already there, that is the whole picture of what a
session resolved:

```
[Agents] Subagents enabled
[Agents] Concurrency: 1 — no parallel-session count configured; assuming 1
```

Nothing else changed. v4.100.50 remains the build that put the Subagents toggle
back in Settings → Features → Agent; this one only makes the result legible.

## [4.100.50] — 2026-08-17

#### New in this build

**The Subagents toggle is back in Settings → Features → Agent.**

Reported in #55: the model never delegates anything, on any model. It could
not. Upstream commit `c3671de7d` ("fix(vscode): disable subagents") deleted the
toggle's row from the settings section and hardcoded `enableSpawnAgent: false`
in the session factory. The factory was later taught to read `subagentsEnabled`
again — but the row was never put back, so the setting resolved to its `?? false`
default with no control anywhere in the UI that could change it. Every piece of
the machinery was present and shipping: agent files in `.cline/agents`, a tool
per agent, a delegated-agent connection, a slot gate. The model was offered none
of it.

The row's description says what the toggle alone buys, because it is not all of
it. Agents you define in `.cline/agents` are offered the moment subagents are
on. The open-ended `spawn_agent` and the team tools are additionally withheld
when the profile's parallel sessions is 1 — an endpoint that serves one request
at a time would run a delegated agent *after* the agent that spawned it rather
than beside it, so offering the tool would only cost turns. That is deliberate,
and until now the only place it was said out loud was a line in the extension
log. Raise the profile's parallel sessions above 1 to get those two as well.

Two lines in the Cline output channel report what a session resolved:

```
[Agents] Subagents enabled
[Agents] Concurrency: 1 — no parallel-session count configured; assuming 1
```

Also in this build: `read_files` resolves a relative path against the workspace
rather than the extension host's working directory (v4.100.49), and the
duplicating-refusal loop guard reports rather than advises when it stops a run
(v4.100.48).

## [4.100.49] — 2026-08-17

One fix, in a path every tool result flows through.

### `read_files` resolved a relative path against the wrong directory

It resolved against `process.cwd()` — the directory the *process* was started in. That is the workspace only when the agent was launched from the folder it is working in, and neither host does that: the extension host's working directory is wherever VS Code itself was started, and the CLI takes its workspace as `--cwd` while running from wherever the shell was. The editor never had this bug; it takes a workspace and resolves against it.

Nothing goes wrong until a model sends a bare filename instead of a full path — and then everything downstream of the read goes wrong at once. Measured on a harness run started one directory above its workspace:

```
56 × ENOENT  …/manic-harness/manic_miner.html     ← the parent of the workspace
32 × read_files input: "manic_miner.html"
19 × edit refused: the file had never been read
 6 × the loop guard stopping the run
```

Three hours, four applied edits, no transaction ever settled. The read-before-edit guard was doing its job on reads that could not succeed, and the loop guard was doing its job on a call that could not change — both correct, both downstream of one wrong base directory.

Five earlier runs on the same harness never saw it, for a single reason: that model always sent absolute paths, 43 of its 45 reads fully qualified. A model's habits decided whether the bug existed.

The workspace is now threaded in where both it and the reader are known, so the CLI and the extension both get it. An explicit `fileRead.cwd` still wins for an embedder pointing the reader elsewhere, and with nothing supplied it falls back to `process.cwd()` exactly as before — a standalone executor behaves as it always did, and the tests say so in both directions.

Verified live rather than only in tests: the same bare `manic_miner.html` that failed 56 times now resolves on the first read of a fresh run.

### Install

`code --install-extension cline-mann1x-4.100.49.vsix --force`, then reload the window. Installing is inert until the window reloads.

## [4.100.48] — 2026-08-17

Two builds' worth of one thing: a model that repeats a call the tool has already answered, and what it costs before anything stops it. All of it measured on a live session under the change protocol, on a local 27B model.

### A refusal now counts itself

The editor's refusals already explained themselves at length — the text is character-for-character what the file holds, here are the lines quoted back, sending it again cannot help. Measured anyway: the identical call to line 90 three times running before the model varied a character and the edit landed, and later the same 4,991-character whole-class replacement at line 84 **seven times in a row**.

Prose about what the tool will do next time is a prediction, and a model that has decided the change is still missing discounts it. A count of what it has already done is a fact:

> You have now sent this identical edit 3 times and it has been refused 3 times for the same reason, so nothing about the file, the tool or this call is going to change on the next one. Either the change you meant is already in the file — in which case it is done, and the next thing to do is the next change or the answer — or the text you want is somewhere else in the file, and only re-reading around it will find it.

Both refusals carry it: the no-op, and the replacement that would append a second copy instead of replacing. The ledger is per session, so the count is this task's history rather than the process's, and two tasks editing the same file are not one model repeating itself.

### The stop comes sooner, and stops advising

The loop guard routes a call onto a short ladder when the tool has *answered it in advance* — a refusal reached by comparing the payload against the file, which cannot come out differently for identical arguments. The duplicating refusal was missing from that class, so it took the ordinary six-strike ladder. That is the whole reason the run above spent seven attempts on one call.

And six is too many for that class. The advice is three distinct moves — look at what is there, address it differently, leave it and work on something else — and once they have all been read, further strikes buy more of the same call. The budget is now the advice: **three warnings, then the stop on the fourth attempt**, so *"leave this alone now"* arrives with an attempt still left to act on it rather than as decoration on the stop.

The stop itself no longer advises. It used to end with "take the next thing that is still wrong and work on that", addressed to a model that has just been stopped, and reaching the person instead — under a red row offering Retry and Start New Task. It now reports:

> This exact call to `editor` was refused 4 times because the tool compared it against the file and answered it in advance. The arguments are unchanged, so the result cannot be either.
>
> The run is being stopped here. It was warned about this call three times and the same arguments came back, so further attempts would spend turns without changing anything. Retry to run it again as it stands, or send a message saying what to do differently.

The steering keeps its place in the warnings, where there are turns left to use it.

### Install

`code --install-extension cline-mann1x-4.100.48.vsix --force`, then reload the window. Installing is inert until the window reloads.

Supersedes v4.100.47, which carried only the first half.

## [4.100.46] — 2026-08-17

Sixty-one commits since v4.100.40. The headline is the change protocol, which is now a feature of the product rather than a harness around it; the rest is what running it against a local model taught, most of it in the editor.

### The change protocol, natively

Settings → Features → Change Protocol. Off, **Auto**, or **Always**, with two limits you set yourself — changes per attempt (3) and attempts per task (6) — and a check of your own if the workspace has one.

The model works in transactions. It declares at most N changes as WHERE/WHAT/WHY before it edits anything, makes exactly those, and at the end the attempt is judged: kept if the check passes, rolled back and reopened if it does not, with what was tried carried into the next attempt. The rules travel in the task's own message, restated in full each time a transaction opens — not referred back to.

`Auto` engages only where something in the workspace can actually be run to judge a change. Where nothing can, it stands down and **says so in the chat**, because a feature that silently does nothing is indistinguishable from one that is broken:

> Change protocol stood down: nothing in this workspace can be run to judge a change, and the mode is Auto. Name your own check in Settings → Features → Change Protocol, or set the mode to Always to have the model judge its own work.

`Always` engages anyway and is honest about what is judging — *"the model judges its own work, which is the weaker of the two and is labelled as such on every attempt."*

### What the editor was losing

Measured by replaying every editor call a local model made under the protocol. Four repairs, and a fifth in this build:

| what failed | what happens now |
| --- | --- |
| `\n` and `\t` arriving as literal backslash-n in `old_text` | decoded and retried, and adopted only if the decoded form actually occurs |
| `start_line` and `insert_line` both set, one edit meant | resolved where it is unambiguous, refused by name where it is not |
| `old_text` that nearly matches | the reply names the longest prefix that did match, the line it stops on, and what the file holds there instead |
| an edit refused because the read was retired by the model's own earlier edit | a file that has ever been read stays readable to a text-anchored edit |
| the same no-op edit sent again and again | the refusal now counts: *"You have now sent this identical edit 3 times…"* |

The last one is this build. The refusal already quoted the lines back and said resending could not help; measured live, the model sent the identical call to line 90 three times anyway, then varied a character and it landed — five of that session's seven editor calls spent on it. Prose about what the tool will do next is a prediction; a count of what it has already done is a fact.

Against the same task and model: the run before these repairs made 14 applied edits and six failed editor calls. The run after made **50 applied edits and none**.

### Chat and session fixes

- **Jump to present** no longer sits there while you are looking at the newest message. It was keyed on following alone, and following ends when you expand a row, not only when you scroll — a row that expands below the fold leaves the list where it was, so nothing resumed following and the button never left. It now needs both: you stopped following *and* the view is away from the bottom.
- **The session's title is your words.** A protocol-armed task stored the prepared prompt — rules and all — as the session's prompt, so the list showed the rules instead of the task.
- **The engagement notice reaches the chat.** Dispatched while the session was being created, it was dropped as a stale event one line before it would have become a row; it now goes out with the first turn.
- **A condensed think is announced once.** The note was re-announced on every later turn that still carried the capped think — three rows for one condensation, then two for the next.

### Install

`code --install-extension cline-mann1x-4.100.46.vsix --force`, then reload the window. Installing is inert until the window reloads.

## [4.100.40] — 2026-08-12

Two fixes, both from tester reports, and both cases of the interface teaching one thing and accepting another.

### `search_codebase` refused the name it uses itself (#52)

The tool accepted `queries` and nothing else. But every result it returns is `{ query, result, success }`, and its description says as much — *"`query` is the pattern you sent"*. So a model that has read one of its own search results learns the singular and sends it back:

```
FAIL {"query":"SpectatorSelectionCard"}                   -> ✖ Invalid input | Received: {"query":"SpectatorSelectionCard"}
FAIL {"query":"startPlayerDrag"}                          -> ✖ Invalid input | Received: {"query":"startPlayerDrag"}
FAIL {"query":"SpectatorSelectionCard","max_per_file":10} -> ✖ Invalid input | Received: {…}
```

A Zod union that matches no branch prettifies to a bare `✖ Invalid input` — no path, no field, nothing to correct. In the reported session the model sent the same shape three times, then gave up on the tool and fell back to a comma-joined single query, which is a different search. `read_files` next door already accepts `path`, `file_path`, `filePath`, `files`, `file_paths` and `paths`; this one had four branches and none of them singular.

`query` is now accepted as a string or an array, and every shape normalises to the same canonical input.

Writing that surfaced a quieter bug beside it. `{"queries": "x", "max_per_file": 10}` matched the bare `{queries: string}` branch, which strips unknown keys — the search ran at the default of one match per file while having been asked for ten, and nothing said the option had been dropped. Both tuning fields now ride along on every object shape.

The UI had the same gap from the other side: the webview read `queries` only, so a call carrying `query` rendered as `"" in codebase`, naming neither what was searched nor why it failed. It reads both.

### The jump button contradicted the view (#49)

The button added in 4.100.38 was keyed on Virtuoso's `isAtBottom`, which answers "is the list within ten pixels of the bottom this frame". That is a different question from "has the reader stopped following", and during a streaming turn the two come apart continuously: every appended token extends the list before the pin scroll catches up, the smooth scroll spends its whole animation in transit, and the flag starts `false` at mount before Virtuoso has reported anything at all.

None of those disable auto-scroll. Tailing was working the entire time — only the button thought otherwise, which is precisely the complaint: it appeared while the chat was following perfectly well.

Following is now tracked as the decision it is. It ends when you scroll up or jump to an older message, and resumes when you return to the bottom, press the button, or a new turn starts streaming.

The pixel flag has not gone anywhere — every pin path reads it synchronously mid-scroll, so it stays a ref. The two now move together through one pair of helpers rather than six scattered assignments. Four handlers outside that file still clear the ref directly on send, approve, resume and compact; rather than chase each one, the pin effect reconciles the pair whenever it finds the ref clear, so none of them can leave the button asserting you have scrolled away while the view tails.

### Verification

Seven input shapes for `search_codebase` are pinned by tests — singular and plural, string and array, bare string and bare array, and the options surviving on each object form. I checked they fail without the schema change rather than assuming: reverting it fails seven of them. The scroll change is covered by tests that it starts out following, that expanding a row stops it, and that the flag and the state never move apart.

Full suites green: 2,179 in `@cline/core`, 1,223 in the extension, 491 in the webview.

## [4.100.39] — 2026-08-11

Four changes, and three of them are the same finding: the CLI and the extension
were not running the same agent.

### Each subagent is now held to its own endpoint (#47)

`spawn_agent` was gated to the number of requests the server serves at once.
Configured agents — the ones read from `.cline/agents/*.md` — were not gated at
all, and they are the only ones that can name a connection of their own. Four
agents pointed at a one-slot Ollama were therefore spawned four-wide and queued
inside the server socket, which is the exact failure the gate was written to
prevent, while the gate's own comment claimed to cover every spawn path.

Putting them under the same gate would have been the wrong fix. Since 4.100.33
an agent may name a `providerId`, and since 4.100.37 a `profile:`, so one turn
can spread agents over a local server and a cloud one — and a single shared
bound would queue an Anthropic agent behind a local model it was never going
near.

So the bound is applied per endpoint. An endpoint is a provider and a base URL
together, because a provider id alone does not identify a server: two profiles
both naming `ollama` may point at a machine each. Agents on one endpoint queue
against that endpoint; agents on different ones run at the same time. The
number itself is unchanged and still the one measured for the session's
endpoint, since that is the only one this host has — which never
over-subscribes a server, and gives a second provider its own queue rather than
a share of somebody else's.

**So: yes, subagents on several providers do run in parallel now, and until this
build they did not.**

### The CLI kept no checklist

`taskProgress` was the one host contract field the CLI never set, and unset is
not "off with the same effect": the runtime reads it to decide whether to build
a tracker at all, and without one it skips the `task_progress` tool, the
checklist parameter that tool adds to every *other* tool, the reminder and the
close-out guard. The extension has defaulted it on for months. The CLI now does
too, with `--task-progress off` to turn it off and `--task-progress-interval`
for the cadence.

### `check_file` was a different tool in each host

The extension's reads the editor's language servers and tells the model "This is
the linter. It is also the type checker". The one the CLI got is a syntax and
bracket check whose description says outright that it is neither. Both are
honest alone; together they mean `--edit-verification require` forced a much
weaker check than the words implied, and a model that read the bound went and
ran the linter through `run_commands` anyway.

The SDK's tool now takes an optional lint command: given one it runs it per file
after the syntax check, reports what it said, and describes itself as the
linter, naming the command. Given none it is unchanged, because a tool that
claims to lint and does not would be worse than the gap. `--lint-command "npx
biome check ${file}"` on the CLI; `${file}` marks where the path goes, and
without it the path is appended.

A command that could not run at all is reported as such rather than swallowed.
Silence would read as a pass to a model that has just been told this is the
linter.

### `list_files` was in the wrong package

It imported no editor API — it takes a lister through its options, precisely so
the listing could come from somewhere else — but it lived in the extension,
where the CLI could not reach it. A model with no way to ask what exists does
not go without: it runs `ls`, or `dir /s` from wherever the shell started, which
is unbounded, unscoped and formatted differently on every platform. That is as
true in a terminal as in an editor.

The tool moves to the SDK unchanged and gains a second lister backed by the
filesystem: one root, a bounded walk, `node_modules` and the VCS directories
left out — the same set the editor excludes by default. Deliberately no build
outputs in that set: `dist` is noise to one user and the answer to "where did
the build go" for another, and a lister that hides a directory you asked about
is the failure this tool exists to prevent. The extension keeps its own, which
answers from the editor and honours the excludes you have already set.

## [4.100.38] — 2026-08-11

Two changes, one from #49 and one that #49's investigation made necessary.

### Getting back to the newest message

Scrolling up in a chat stops it following, and until now the only way to start it following again was to land within ten pixels of the bottom — `atBottomThreshold`, which is what clears the flag that scrolling up sets. That works on a list that is sitting still. It does not work while a turn is streaming, because every token appended moves the bottom further away than the scroll just closed, so a reader who scrolled up to check something was left chasing the end of the list.

There is now a **Jump to present** button, which appears when the view is not at the bottom and disappears when it is.

Widening the threshold would have been the smaller change and the wrong one: it would re-engage tailing while the reader is still reading, which is the complaint in the other direction. The button asks rather than guesses.

The part that matters is not the scroll. Every place that pins the view to the bottom checks the same flag first, so scrolling to the end without clearing it lands there once and stops following on the very next token — which would have looked like the button working and then breaking. Clicking it clears the flag and then scrolls, and both are covered by tests that fail if the clearing is removed.

### Asking for a verification mode from the CLI

The edit-verification setting — whether the model is nudged, or required, to check a file it has just edited — shipped in 4.100.34 with a control in Settings. That control only ever reached the VS Code host. A CLI run had no way to ask for a mode, so it always got the host default of `nudge`, whatever the user wanted.

```
cline --edit-verification require "fix the failing test"
```

`off`, `nudge` or `require`. Only the mode is sent, so the host keeps naming the checker itself; it adds `check_file` and already defaults to it, and duplicating that here would be a default that drifts.

A mode it does not recognise **fails the run** rather than warning and carrying on, which is what `--retries` does with a bad value. The difference is deliberate: this flag decides whether the model may finish a turn without checking an edit, and a typo that quietly fell back to the default would produce a run that looks like the mode was in force when it was not. In an unattended loop nobody reads the warning.

### Measurements

488 webview tests, 1,028 CLI tests, 74 in the runtime host, all green. Typecheck clean on the CLI, the core package and the webview. The two hook tests for the flag reset were checked against a build with the reset removed, and both fail there.

## [4.100.37] — 2026-08-10

#### Subagents are actually reachable now, and an agent can name a profile (#47)

**The Subagents toggle was storing a value nothing read.** `enableSpawnAgent` and `enableAgentTeams` were written into every session as the literal `false`. Everything behind them had already shipped — agent files in `.cline/agents`, one tool per agent with the routing folded into its description, a second provider's own connection for an agent that names one (4.100.33), a slot gate to bound how many run at once (4.100.32) — and the model was never offered any of it while the settings page showed the feature on.

Turn on **Settings → Agent features → Subagents** and the agents in `.cline/agents` become tools the model can call.

#### `profile:` in an agent's frontmatter

An agent file had `providerId` and `modelId` and nowhere at all to put a context window — which on a local model is the setting that decides whether the thing runs. A profile is the unit you already work in: you picked a provider, a model, a window, a sampler and a thinking budget and gave the combination a name.

```yaml
---
name: reviewer
description: reviews code for correctness
profile: fast-local-reviewer
---
You review code.
```

- `providerId` and `modelId` still **win** over the profile's — "that configuration, this model" is the only reading under which writing both is not redundant.
- A profile's connection wins over the session's **even on the same provider**, because its settings are the entire point and inheriting the session's would discard them.
- A profile that has been renamed or deleted is **refused, naming the agent and the profile**, rather than quietly run on the session's model.
- The resolver reads the picker's `selectedModelId` before the mode keys, for the reason 4.100.36 established: two fields name a model, and a profile saved before that fix can be holding a stale one.

The CLI has providers but no named configurations over them, so an agent naming a profile there is refused rather than run on the wrong model.

#### Not in this build: PolyKV pool sharing between lead and subagent

The reason is in the code rather than in the effort. A configured subagent runs on **its own system prompt** — the body of its own file — so it and the lead diverge at token zero and have no shared contiguous prefix to fork at. The engine's fork contract checks exactly that and answers `409`.

The half of that gap that was real already shipped in 4.100.32: with PolyKV enabled, the slot cap is lifted and the engine's own admission control paces the agents instead of us counting slots.

## [4.100.36] — 2026-08-10

#### The vision model now runs the model the Vision tab names (#43)

Found by the tester dumping his own `visionModeApiConfiguration` out of the settings file, which is more than Cline ever told him.

A scoped snapshot has **two** fields that name a model, and nothing kept them in step:

| field | written by | read by |
|---|---|---|
| `providerConfig.selectedModelId` | the tab's model picker | the status check, and the log line |
| `mode.<provider>ModelId` | the settings fields | **`buildApiHandler` — the actual request** |

His snapshot had the vision model in the first and the *primary* model in the second — DeepSeek, which cannot read images and is the whole reason he configured a vision model. The describer was built, installed, and pointed at DeepSeek. Every image went to a model that refuses images; the refusal dropped the image and the run carried on.

The picker's copy was not ignored. It was passed on as provider settings — where the context window and the sampler come from, and where a model id means nothing. It is also the field the `Describer installed` line printed, which is why that line read correct through four rounds of this issue while every request went somewhere else.

**Fixed on read, not on write**, and deliberately: every install already has the mismatch stored, so a write-side fix would only help snapshots written after upgrading. `buildScopedApiConfiguration` now puts the picked model into the mode keys under the key that provider's handler reads. A tab configured through the settings fields alone has no `selectedModelId`, and its mode keys stay untouched.

The regression test carries his snapshot with the values unchanged and fails against 4.100.35 with `expected 'deepseek-v4-flash:0731-cloud' to be 'mannix/omnimerge-v4-mtp:vision-Q5_K_M'`.

**The log now names what was resolved rather than what was picked**, with the context window beside it:

```
[Vision] Describer installed: provider=ollama model=… contextWindow=…
```

That second number is there because #44 is the other half of the same snapshot — his vision entry also carried the primary model's 1,048,576-token window.

## [4.100.35] — 2026-08-10

#### QA credentials — the other half of #46

The agent can now log in to test what it changed, without the credential entering the conversation.

**Settings → Agent features → QA Credentials.** Enter a name and a value; the value goes to secret storage and is never shown again. The CLI equivalent is `--qa-credential QA_PASSWORD`, which names an environment variable and reads the value from it — so the secret stays off the command line and out of shell history.

**The three rules**, none of which depend on what your project looks like:

1. The model is told the **names** and never the values.
2. A value reaches a command's environment only when **that command asked** for it — by writing `$QA_USER` into the command, or by listing it in `credentials` on the call. The second is there for `npx playwright test`, where the framework reads the environment and the command line names nothing.
3. Every value is **masked out of tool output** before it becomes transcript: `[redacted: QA_PASSWORD]`.

Rule 3 is what makes the others safe in practice — rules 1 and 2 govern what goes out, and output is where a secret actually comes back. `echo $QA_PASSWORD`, a test runner dumping its resolved config, a stack trace with a connection string, the command line echoed back — one choke point, all masked.

**Two details worth knowing:**

- **A declared name is withheld from every command that did not ask**, including from what a child would otherwise inherit from the process environment. Without this the gate would be decorative wherever the host itself holds the secret. Verified against a real spawned process: withheld and the command prints nothing, granted and it prints the value, `env` does not list it at all.
- **A command carrying a credential runs in a child process, never a visible terminal**, even if you have foreground terminal execution selected. A terminal outlives the command that needed the secret; a child process does not.

The environment variable is the interface on purpose — a seeded-user script, a `curl` with a bearer token, a Playwright config and a `docker compose` file all agree on it.

**What this does not defend against:** a model that decides to exfiltrate. If it can write `$QA_PASSWORD` into a command it can write it into a request to a server it chose. That is inherent in giving a credential to a program, which is why the field says test and sandbox credentials only. The guarantee is against accident and drift.

Also in this build: QA credentials are excluded from the API configuration. `ApiHandlerSettings` folds every secret key into the object sent to the webview — correct for a provider key, and the exact leak this feature exists to prevent for a QA one.

## [4.100.34] — 2026-08-10

#### Check Edited Files — the QA guard is now yours to set (#46)

The guard itself has been running since it shipped: a run that edits a file and never looks at it again gets held back and told to check it, twice, then let through. What was missing was any way to change that.

`editVerificationSettings` existed in the state keys and in the generated `Settings` proto, and there was nothing else — no `UpdateSettingsRequest` field, no handler, no path to the webview, no control. The mode could only ever be the value it was born with.

**Settings → Agent features → Check Edited Files**, below Auto Compact Strategy:

| mode | behaviour |
|---|---|
| `off` | no tracker is built; edits are never held |
| `nudge` *(default, unchanged)* | two holds, then the run proceeds |
| `require` | four holds |

All three were already real in core — this only exposes them.

**Not in this build, deliberately:** the test-credentials half of the request. Command execution here goes through the terminal manager, and the cheap ways to get a credential to a QA command either write it into the transcript or put it in the environment of every command the model runs. That needs its own design; see the note on #46.

## [4.100.33] — 2026-08-10

First of the four pieces of #47, and the one that was a defect rather than a gap.

**What was wrong.** A configured subagent is a markdown file in `.cline/agents/` whose frontmatter may name `providerId` and `modelId`. `buildAgentRuntimeConfig` spread the session's config and overrode exactly three fields — `providerId`, `modelId`, `maxIterations`. So an agent naming a second provider got that provider's *name* carried on the lead's API key, base URL, context window and model catalog: a request to the wrong server, which fails as an auth error or, worse, succeeds against a model nobody chose. That is the reported case — *"we have multiple providers that I would like to create agents to handle specific tasks."*

**Two paths now.**

An agent naming only a **model** inherits the session's connection and swaps the model in `providerConfig` as well as at the top level. The gateway reads it from both, and swapping only one left the request naming one model and running another.

An agent naming a **provider** gets that provider's own credentials, base URL and catalog. The host resolves it, because only the host knows where its provider store is: the CLI's follows `--config`, the extension's follows its own data directory, so core reaching for a default path would read the wrong file in one of them. The host's proxy/CA-aware `fetch` is carried across either way — it belongs to the process, not the provider, and dropping it is how a corporate proxy or a self-signed CA stops working for subagents only.

An agent whose provider the host cannot resolve is **refused by name** rather than run on the session's connection. Silently calling a server the user did not choose is worse than a clear error.

**How this passed before:** the existing execution test ran an agent on `openai` under an `anthropic` session and asserted only the id and the model. It now supplies a resolver and asserts the credentials.

Still open on #47, in the agreed order: #46 first, then a profile per agent, the toggle that lets subagents run in the extension at all, and PolyKV pools for shared-prefix parallelism.

Tests: core 2066 passed, CLI 1017 passed, extension 1222 passed.

## [4.100.32] — 2026-08-10

**The problem.** A local server has a fixed number of slots — `OLLAMA_NUM_PARALLEL` for Ollama, `--parallel N` for llama.cpp and opencoti — and a request that finds none free is not refused, it is *queued*, and nothing says so. Spawning four agents against a one-slot server runs one and leaves three waiting: the run reads as slow rather than blocked. A hosted provider has the same shape for a different reason — a plan allows so many concurrent requests, and the rest wait.

**The setting.** `Parallel Sessions`, 1 to 10, default 1, on every provider panel — every endpoint has the number, so it is not gated to a chosen few. Neither Ollama nor a hosted plan publishes it, so it is typed rather than discovered, and it sits beside the context window because it belongs to the same thing: one profile's arrangement with one endpoint. Being per profile, Plan, Act, Vision and Agents each carry their own; a scoped tab stores it in its own snapshot rather than in `providers.json`.

**What it bounds.** Concurrent delegated agents. The lead is blocked awaiting them, so it holds no slot: four slots means four agents.

Two consumers, one gate. `AgentTeamsRuntime.maxConcurrentRuns` was a hardcoded 2 that no caller ever set — it now takes the resolved count. `spawn_agent` had no bound at all: the agent loop can issue several in one iteration and each runs its sub-agent to completion inline. The gate rides on the delegated-agent config provider, the one thing every spawn path already shares, so the team runtime, the lead's `spawn_agent` and a sub-agent spawning its own all count against it. It queues rather than refuses, and hands a freed slot straight to the next waiter so a late arrival cannot overtake a woken one.

**The PolyKV exception.** opencoti registers the `/polykv/*` routes only when it was launched with `--polykv-max-pools N`, so `GET /polykv/pools` answering *is* the probe — there is no capability endpoint to keep in step with the launch flags, and nothing for you to tick and keep in sync. When PolyKV is on, agents attach to a pool and share a slot, and the engine's admission control decides against measured KV headroom; counting slots there would refuse work the server would have taken, so the bound stands down. A server that cannot be reached reads as PolyKV off, because a fixed slot count is the safe answer when the question cannot be asked.

**CLI:** `--parallel-sessions <count>`.

Note the behaviour change: with nothing configured the effective bound is 1, where team runs previously used a hardcoded 2 and `spawn_agent` used none. That is the value under which nothing queues unexpectedly; raise it to what your server was launched with.

Tests: llms 634 passed, core 2059 passed, CLI 1017 passed, extension 1338 passed, webview 471 passed.

## [4.100.31] — 2026-08-10

Plan, Act, Vision and Agents each hold their own configuration now.

**Agents tab.** Subagents and teammates inherited the session's whole connection — provider, model, sampler, and the context window with it. There was no way to run a team of small agents under a strong lead, and no way to size their window for the narrower job. The new Agents tab, beside Vision, holds a configuration of its own.

Stored the same way as Vision and for the same reason: `providers.json` keeps one entry per provider, the session's model owns it, and a second configuration on that provider cannot live there without overwriting the first. Both tabs now render the same panel component, so they cannot drift apart.

**Pinned against the session.** Core reads the connection from `CoreSessionConfig.delegatedAgentConnection` and holds the fields it names, so a mid-run model switch or a refreshed key no longer moves the agents back onto the lead's model. Anything the override does not name — a refreshed key for a provider they do share — still reaches them.

**Two leaks fixed on the way.** Loading a profile into Vision also wrote its provider settings to `providers.json`, which resized Plan and Act. And the tab's dirty check and save read the provider settings back from `providers.json` rather than from its own snapshot, so a profile saved from Vision carried the *session's* context window under a name chosen for the vision model.

**CLI.** `--agents-model <model-id>` and `--agents-num-ctx <tokens>`. This is where delegated agents actually run today: the VS Code session config still sets `enableSpawnAgent: false`, so in the extension the tab configures a connection that takes effect wherever agents are enabled. Turning them on there belongs to #47.

Tests: core 2053 passed, CLI 1017 passed, extension 173 passed, webview 172 passed.

## [4.100.30] — 2026-08-10

Two fixes, both of the same kind: something reported a cause that was not the cause.

#### A profile keeps its own context window

`providers.json` holds one entry per provider — and Plan and Act are in force at the same time. So two profiles on the **same** provider had a single place between them to keep a context window: whichever was loaded last won, and the other quietly ran on that number. That is the setting behaving as a global one however the panel looked, which is what was reported in the first place.

4.100.27 separated the Vision tab from the session. This separates the modes from each other.

A profile already carries these fields in its snapshot, so the fix reads them back per scope rather than moving where they live: no migration, and a user with no profiles keeps exactly the behaviour they had. Two profiles on one provider now resolve independently —

```
plan → { contextWindow: 128000 }
act  → { contextWindow: 8192 }
```

— and the session log says when a mode's settings came from its profile rather than the shared entry.

#### An aborted run says what stopped it

The runtime aborts with a reason: the mistake tracker passes its own message into `abort()`. The result then dropped it, which left the CLI inferring a cause from the only two things it can see locally — a timeout, and its own abort call. Everything else came out as `external_abort`, "aborted by another client".

There is no other client in a headless run. Measured: a run that ended on `consecutive mistakes reached (6/6) in yolo mode` in the runtime log reported another client on the JSON stream, so anything machine-readable was sent to the wrong layer entirely.

This is the 4.100.21 defect one layer further out, and the same rule settles it: a stop names itself, or it says nothing. The JSON now reads `"reason": "stopped"` with the run's own words, and `external_abort` is kept for the case it actually describes.

`abortReason` sits beside `error` rather than inside it — an abort is a stop that was asked for, and a consumer treating the two alike would report a mistake limit as a crash.

core 2,050 passed; agents 104; cli 1,017; vscode 1,342; `tsc --noEmit` clean across core, agents, cli and the extension.

## [4.100.29] — 2026-08-09

#### A repaired tool call could destroy the file it was writing

Malformed and incomplete want opposite treatment, and the tool-call repair path treated them as one thing.

Single quotes and unescaped newlines are a model writing JSON badly; repairing those loses nothing and is why the path exists. A payload cut off **inside a value** is a model that ran out of output tokens — and closing the quote for it produces a *valid* call carrying a fragment. Nothing downstream can tell that from a value the model meant to send.

For a whole-file write, that fragment is the file.

**Measured on a headless run.** A 14,127-byte file came back as 572 bytes, ending mid-rule at `top: 50`, with no `<script>` left in it, after the model's rewrite hit the output cap:

```
14127  manic_miner.html   (before)
  572  manic_miner.html   (after)
```

Everything else behaved correctly, which is what made it hard to see: the editor's own guards refused six later edits with `Read before editing`, and no log line mentioned a repair — repairing is silent.

The same shape reproduces in isolation. Feeding the path a complete call and the same call truncated:

```
complete:            refused (null)
truncated mid-value: REPAIRED -> new_text 98B of 181B, ends "olute; top: 50", has <script>: false
```

After this change, both are refused. Refusing returns the SDK's own error for the call, which the model sees and retries. That costs a turn; guessing costs the file.

**The repairs that matter still happen.** Only double quotes are tracked, so a single-quoted key never opens a string, an unescaped newline does not close one, and a payload that ends after a *closed* value is only missing its brackets — a repair that invents nothing. Those cases are covered by tests alongside the new one, which fails against .28 with `expected { toolCallId: 'call_1', …(2) } to be null`.

llms 620 passed; core 2,050 passed; `tsc -p tsconfig.build.json --noEmit` clean in both.

## [4.100.28] — 2026-08-09

#### The vision model has never described an image

Not "was broken in .24". Never — on this runtime host, since the feature shipped.

`agentConfig` in `local-runtime-host` is an explicit list of fields with no spread, and neither `describeImages` nor `alwaysDescribeImages` was on it. Both were dropped in silence between the session config and the runtime. The describer was built, logged as `[Vision] Describer installed`, and never called once, so the image went straight to the model that configuring a vision model exists to keep it away from — which then refused it, and the recovery path dropped the image and carried on. That is exactly what it looked like from the outside: *"it says it removed the image from the context and then just keeps going."*

It is the same defect as `condenseDiscardedReasoning`, in the same shape, one layer further out: a host sets a field, nobody copies it, nothing reports anything.

**Measured, not argued.** With a real 640×200 PNG and a real vision model:

| | before | after |
| --- | --- | --- |
| `[Vision] Describer installed` | yes | yes |
| `[Vision] Described N of M` | **never** | `Described 1 of 1 image(s)` |
| image at request time | still in the transcript | replaced by its description |

The unit test fails against .27 with `expected undefined to be [AsyncFunction Mock]` — the describer arriving as nothing at all.

#### The CLI can now run this scenario

Arranging that measurement meant giving the CLI the half it never had. It already loads `@./shot.png` mentions into `userImages`; `--vision-model <id>` now supplies the describer, built from the session's own provider with the model id swapped:

```
cline "what does @./shot.png show?" --provider ollama \
  --model <your-model> --vision-model <your-vision-model>
```

So the whole path runs headlessly and can be watched, instead of being inferred from a tester's log three rounds in a row.

#### Two things that had to be true first

`CoreSessionConfig` never declared either field. The VS Code host has set both since the feature shipped, and only got away with it because it adds them through a conditional spread — which excess-property checking does not inspect. A host assigning them directly was rejected for setting a field that has always been read. Declared now.

`timeout: false` from 4.100.26 does not overlap `RequestInit`. The llms build tsconfig did not check that file the way a consumer does; the CLI's did, immediately. Cast through `unknown`, beside `dispatcher`, which is not in the DOM lib either.

core 2,050 passed; llms 617 passed; cli 1,011 passed; `tsc --noEmit` clean in core, llms and cli.

## [4.100.27] — 2026-08-09

#### The context window was fixed in the panel, not in the request

4.100.25 stopped the Ollama settings panel falling back to `ollamaApiOptionsCtxNum` — a single global value — when the scope it was rendered in held no context window of its own. That fixed what the Vision tab *showed*.

It did not fix the resolver that decides what the model is actually **loaded with**, and that one reached for the same global field. So the tab displayed its own (empty) setting while the request carried the primary model's number. A display corrected over a behaviour that was not, which is why this looked unfixed after .25.

Measured, and now asserted in a test that fails against .26: with the Vision tab holding no window and the legacy field set to `64000`, the vision model resolved to `64000`.

A scoped configuration owns its entry now. An empty window means empty, and falls through to the vision model's own `num_ctx` or the default — never to the other model's number.

**Still true, and not fixed here:** `providers.json` is keyed by provider id alone, so two profiles on the *same* provider share one entry. Per-profile context windows for two Ollama profiles need that key to change, which is a larger change than this one.

#### Two things found while proving it

Both came from executing the path rather than reading it.

**An image the describer never sees leaves no trace.** A pasted image already reaches the collector as `{type:"image", image: <string>}` — the shape it matched before .25 too, so the .25 collector change was not what was breaking pasted images. That matters because an installed describer with nothing to describe is indistinguishable in a log from one that was never installed: both end with the image gone, the task carrying on, and no line written. The empty case now says so — counts only, never transcript content.

**Anything at all counted as image data.** The bare-base64 fallback accepted any string, so a value that was never an image became one with an `image/png` label on it. Measured: `/home/user/screenshot.png` came out of it as a 26-character image part and went to the model as a picture. Nothing failed, because nothing there could fail. It is now rejected on both the character set and the length.

core 2,049 passed; agents 104 passed; vscode 1,335 passed; `tsc -p tsconfig.build.json --noEmit` clean in core and agents.

## [4.100.26] — 2026-08-09

#### The timeout that named nothing

A headless run died at iteration 17, after 16 tool calls, with `TimeoutError: The operation timed out.` — no host, no URL, no subsystem in the message, so it read as a network fault and was scored as a failure of the model.

It was neither. The Ollama vendor already argues that a started response is not required to keep arriving at a fixed rate: a thinking model breaks that rule by design, and prefill at a large context is silence of exactly the shape a dead server makes. It lifted undici's version of that rule by handing over a dispatcher with `bodyTimeout: 0`.

Bun enforces the same rule and does not read `dispatcher`, so wherever the CLI runs, nothing was ever lifted.

Measured on Bun 1.3.14 against a local server:

| stream | outcome |
| --- | --- |
| chunks, then silence | `TimeoutError: The operation timed out.` at **300s** |
| the same, with `timeout: false` | alive past **800s** |
| a chunk every 30s | **completed at 600s** |

So it is a bound on the gap between chunks, not a budget for the whole response — and the gap is what this vendor exists to allow. The flag now goes out on every request, beside the dispatcher, and is inert on Node for the same reason the dispatcher is inert on Bun.

Nothing is left unbounded. The two bounds that are ours both name themselves — `Ollama did not start responding within Ns` and `Ollama stopped responding: no response data for Ns` — and both ask the server whether it is alive instead of trusting a constant.

**This is a CLI-only fault.** The VS Code extension host runs on Node, where Bun's cap never applied.

The new test fails against 4.100.25 with `expected [ undefined, undefined ] to deeply equal [ false, false ]`. llms package: 617 passed, 4 skipped; `tsc -p tsconfig.build.json --noEmit` clean.

## [4.100.25] — 2026-08-09

Both of these came out of a tester's 4.100.24 log rather than from reasoning about
the reports, and the diagnostics added in .24 are what made them findable.

### #43 — the describer was installed and never called

The log said `[Vision] Describer installed: provider=ollama model=…`, the
transcript still read `transcriptTail=[user:text+image]` at request time, and
`[Vision] Described N of M image(s)` never appeared at all. That line is emitted
whenever the describer runs, so its absence says the collector matched nothing.

It required a **string** under `image`:

```ts
if (part?.type !== "image" || typeof part.image !== "string") continue;
```

`AgentImagePart.image` is typed `string | Uint8Array | ArrayBuffer | URL`, and
parts also reach the transcript in the llms shape, which carries the payload
under `data`. One of five possibilities was accepted and the rest were skipped in
silence — so the image went to a primary model that cannot read one, the turn
failed, and the recovery path dropped the image and carried on. Which is exactly
what it looked like from the outside: "it says it removed the image from the
context and then just keeps going."

The payload is now read from whichever field carries it, with bytes encoded where
needed. A `URL` is still skipped deliberately: there is nothing to hand a
describer that takes base64, and fetching it is not that function's business.

Two tests cover it, and both fail against the previous build with
`expected "vi.fn()" to be called 1 times, but got 0 times` — the tester's symptom
stated as an assertion.

### #44 — one global key behind two tabs

> "context window seems to be a global settings and when changing the context
> window on the vision tab doesn't set it only for the vision tab"

That is the shape of it, and the cause is a fallback. `providers.json` holds the
context window per scope, but the panel fell back to `ollamaApiOptionsCtxNum`
when its own entry had none — and that key is a single global value. The Vision
tab, which owns a separate entry, therefore displayed the main model's number and
carried it forward from there.

The legacy fallback now applies to the unscoped panel only. A scoped panel owns
its entry, and an empty one means empty rather than "borrow the other model's".

Also in this build: the profile loader clears a context window with `0` rather
than `undefined` (an absent field means *leave unchanged* to the patch reader, so
the .23 clear was inert), and provider-config writes are logged with what they
asked and what the entry holds afterwards.

## [4.100.24] — 2026-08-09

### The correction first

The context-window half of 4.100.23 could not have worked. It cleared a profile's
context window by sending `contextWindow: undefined`, and the patch reader treats
an absent field as *leave this alone*:

```ts
...(protoPatch.contextWindow !== undefined
    ? { contextWindow: protoPatch.contextWindow > 0 ? protoPatch.contextWindow : null }
    : {}),
```

Only a value at or below zero clears. The Ollama panel's own field has always
sent `numCtx ?? 0` for exactly this reason; the profile loader did not. So a
profile carrying no context window still inherited whatever the previous profile
left in the shared provider entry — which is the reported symptom, unchanged.

It now sends `0`.

### Instrumentation, because three rounds is enough

Two facts decided every round of this and neither was written down anywhere.

**Which provider entry a write landed on, and what it did to the window.** The
provider config store now says so on every write:

```
[ProviderConfig] write provider=ollama contextWindow=32000 stored=32000
[ProviderConfig] write provider=ollama contextWindow=cleared stored=none
[ProviderConfig] write provider=ollama contextWindow=unchanged stored=110000
```

`unchanged` is the interesting one: it means the profile being loaded carries no
context window at all, which is a different bug from a write going astray.

**Whether the vision describer ran, or ran and came back empty.** Both end with
the images dropped and the task carrying on, and the log could not tell them
apart:

```
[Vision] Described 0 of 1 image(s)
```

Counts only — no image, no prompt, no transcript. Alongside the existing
`[Vision] Describer installed: provider=… model=…` and the `names no model`
warning from 4.100.23, those three lines settle which of the four possible
states a session is in.

## [4.100.23] — 2026-08-09

Two reports from the same tester, both "still broken", both with a cause one level below where the previous fix landed.

### #43 — images dropped with a vision model configured

`resolveVisionModelStatus` asked whether the Vision tab named a **provider**. A tab naming a provider and no model was `ready`, so a describer was installed with nothing to call: every description came back empty, the images were dropped, and the run carried on without them.

This is the same disagreement fixed in 4.100.14 — two facts behind one question — one level further down.

- `ready` now requires a provider **and** a model.
- The model counts from either place it can live: the picker's `selectedModelId`, or the mode keys the handler is actually built from. A tab configured through the settings fields is not called unconfigured.
- The log names *which half* is missing, not merely that something is.
- The settings warning now says images will not be accepted — which is what happens.

### #44 — per-profile context window

Loading a profile wrote its provider config through a hook bound to the provider the panel was **showing**. A profile that also switches provider wrote its context window onto the entry of the provider being *left*, while its own entry kept the number it already had.

`commitModelSelection` on that same hook throws on a provider mismatch for exactly this reason. The config write had no such guard. It now goes around the hook, to the profile's own provider.

A profile carrying no context window also no longer inherits the one the last profile left in the shared entry — that is the same number appearing under another name, and is precisely what "still matches the main profile" looks like from outside. It is cleared, so the window falls back to what the model declares.

### Also

Four tests were failing on an empty delimiter verdict. The scan moved into core and the extension files calling it were repointed at `@cline/core`, which under vitest resolves to a stub that did not export it: the import was `undefined` and the scan silently produced nothing. Shipped builds were unaffected.

## [4.100.22] — 2026-08-09

### What was wrong

`--timeout` and Ctrl-C/SIGTERM both depended on state assigned **after** `sessionManager.start()` resolved. In non-interactive mode with a prompt, `start()` runs the entire task and does not resolve until it is over.

So in exactly the mode a script uses:

- the timeout was scheduled *after* the thing it was meant to bound, and then cleared immediately on the `started.result` path — it could never fire;
- `abortAll()` spent the whole run with `activeSessionId` still `undefined`, so a signal set a flag and aborted nothing.

**Measured.** One run given `-t 2400` and a SIGTERM at 2520s ran for **3,649s** and started **nine more iterations after the signal**. The only trace either left was the word `aborted` in the closing summary — a flag being reported nineteen minutes late by a run that had ended on its own terms.

### The fix

The session id is known before `start()` — it is passed in the config, and the event subscription already relies on it — so the timeout and the abort target are armed against it up front.

A timeout is now also emitted on the JSON stream (`{"type":"run_aborted","reason":"timeout"}`). It used to reach stderr only, so anything reading machine-readable output saw a run that stopped for no stated reason.

### Scope

`apps/cli/src/runtime/run-agent.ts`. No provider, prompt, or SDK changes.

## [4.100.21] — 2026-08-09

### The run that prompted this

A 34-iteration run that had made **nine edits and six checks in twenty-four minutes** ended on a single repeated `editor` call. It was reported as:

```
max consecutive mistakes reached (3) in yolo mode
```

One mistake had been recorded. The limit was never approached — and the limit is the first place a reader goes looking.

### What changed

**The first hard loop verdict is a last warning, not a stop.** It is delivered through the tool result the model actually reads, and the call still runs. The second one stops the run. A model that has ignored the strike countdown needs an instruction that differs from the ones it ignored, not the same one counted down again.

**Forced stops are worded as the loop guard, in every host,** with the real count. `forced` already existed on the limit context for exactly this purpose; the CLI ignored it and the SDK's own default did too.

**The loop detector's messages state the diagnosis only.** The consequence belongs to whoever decides it — "stopping to avoid a loop" was describing something that no longer always happens.

**`--retries` defaults to 6,** which is what its help text has always said. The code said 3, so every run that did not pass the flag got half the documented budget.

### Scope

`apps/cli`, `sdk/packages/core` (loop detection, mistake tracker, session orchestrator). No provider or prompt changes.

## [4.100.20] — 2026-08-09

### The other half of the context window

v4.100.18 put the model's own `num_ctx` on the wire. Compaction never saw it.

It reads `context.model.info?.contextWindow`, which is `undefined` for a local
Ollama model — `/api/tags` reports names and nothing else, so there is no
catalog entry — and falls back to `DEFAULT_MAX_INPUT_TOKENS` (128,000)
regardless of what the server was actually told.

Measured before the 4.100.18 fix, on a model that declares `num_ctx 128000`:

| | |
|---|---|
| server was sent | `num_ctx = 32,768` |
| compaction sized itself to | 128,000 → trigger at 103,680 |
| observed peaks | **32,674** and **31,666** of a 32,768 window |
| compactions | **none** |

It never triggered, because the number it was watching was four times the real
one. Ollama silently truncated the prompt instead — the same loss of
transcript, with no record that it happened.

Today those two numbers agree only by coincidence: the model declares 128,000
and the hardcoded default is 128,000. Point the same setup at a model declaring
256,000 and they diverge again — the server would hold 256k while compaction
fired at 104k and discarded the rest.

So the declared window is now injected into `knownModels` for the resolved
model, which is what `tryGetModelInfo` reads. **`num_ctx`, the compaction
trigger and the preserve-recent ladder read one number.**

That last one matters more than it looks: `resolvePreserveRecentTokens` scales
how much recent transcript survives a compaction by the window, so an under-read
window does not only compact too early, it also preserves too little when it
finally does.

#### Logged, because it is otherwise invisible

```
Using the context window v7-coder_tb:vision-iq4_nl declares: 128000
```

Nothing else reports which window compaction is sizing itself against, and a
wrong one shows up only as a prompt the server quietly truncated.

Related to #44, same as 4.100.18: that issue is per-profile windows in the
settings UI; this is the layer underneath, where the window one part of the
system uses was not the window the others did.

## [4.100.19] — 2026-08-09

### The CLI could not check its own work

The edit-verification guard from #46 stands aside when no checker is named, and
the CLI named none — `check_file` is VS Code's tool, built on the editor's
language servers, and nothing replaced it elsewhere.

Measured on the CLI against a deliberately broken page: **ten `editor` calls,
zero checks**, and the run reported *"the implementation is complete"* on a file
that does not parse. The model was not being careless so much as blind.

So the local host now supplies a checker. It answers a narrower question than
the editor does — syntax and brackets, not types — and the tool description says
so outright, because a model that reads a clean result as "correct" is worse off
than one that knows the bound.

What it reports, on the real file:

```
manic_miner.html: error: Unexpected token '}'. Expected ')' to end an argument list.
Delimiter scan — 4 line(s) do not balance:
  the `(` opened at line 90, column 30 is closed by `}` at line 90, column 382 …
  `}` at line 95, column 494 closes nothing that is open …
  `}` at line 97, column 1 closes nothing that is open …
  the `{` opened at line 111, column 31 is closed by `)` at line 111, column 386 …
```

The scan names the **opening** bracket, which is the one you have to edit and the
one a parse error can never name — a parse error is always reported where the
parser gave up, which is the closer.

`.html` files get each `<script>` block parsed, with line numbers mapped back to
the HTML. No language server looks inside those, so this is the only report
there is for a page like this one.

#### A runtime difference that nearly made it useless

The parse is `new Function`, not `vm.Script`. On the same broken page, Node's
`vm.Script` throws `missing ) after argument list` and **Bun's parses it without
complaint** — Bun compiles the script lazily. The CLI runs on Bun. `new Function`
has to produce a callable, so both runtimes parse eagerly and both throw.

`vm.Script` is kept only to supply a line number where it will; where it will
not, the report omits the line rather than claiming `:1:` and sending the model
to the wrong end of the file. Module scripts are excluded from the `new Function`
path, since `import`/`export` is a syntax error in a function body and flagging a
working module would be worse than silence.

#### Default changed

`off` → `nudge` on the local host. Off was the honest default while it had no
checker; a guard nothing can satisfy is worse than no guard. That is no longer
the situation.

#### Also

`delimiter-balance.ts` moved into the SDK unchanged (no VS Code imports, 21 tests
still green). VS Code keeps its own `check_file` and pairs the scan with the
language servers this one cannot reach.

Fixed a latent drop found on the way: with no task-progress tracker the tool list
fell back to the pre-checklist array, which would have discarded the new checker
on exactly the runs that have no checklist.

#### Tests

479 passing in `@cline/core` tools and host, 16 new for the checker, extension
typecheck clean. Verified live under Bun end to end.

## [4.100.18] — 2026-08-09

### Ollama: the context window belongs to the model

A local model whose Modelfile says `num_ctx 128000` was being loaded at
**32768**, and nothing said so.

Local models are discovered from `/api/tags`, which reports names and nothing
else, so the resolved model carried no `contextWindow` and the
`OLLAMA_DEFAULT_CONTEXT_WINDOW` constant was what every one of them got.
Sending that default *overrides* the model's own value — Ollama has no way to
tell a considered 32768 from a placeholder one — so the model ran at a quarter
of the window it was built with.

This is the same mistake as writing a temperature from client code, and it is
fixed the same way: the value is read from the server rather than guessed.

**Precedence is now** user setting → the model's own `num_ctx` from
`/api/show` → the constant, for a model that declares nothing.

The lookup is primed once per server and model *before* the first request,
not resolved lazily: a `num_ctx` that changes between turns makes Ollama
reload the model mid-task. A server that will not answer, or answers something
unparseable, leaves the previous behaviour exactly as it was.

Wired into both hosts — the SDK vendor covers the CLI, and `buildSessionConfig`
covers VS Code, where the host override otherwise supplies a window before the
SDK ever gets to ask.

Verified end to end against a live server: `runner.num_ctx` 32768 → 128000.

Related to #44 — that issue is about per-profile context windows in the
settings UI; this is the layer underneath it, where an unset window became a
wrong one rather than the model's own.

#### Also in this build

The edit-verification guard from #46 is wired into the VS Code host: files
changed by `editor`/`apply_patch` and not checked since block completion once,
then a second time, then let the run through. Off / nudge / require, defaulting
to nudge.

#### Tests

585 passing in `@cline/llms` (8 new), 92 in the session factory, extension
typecheck clean.

## [4.100.17] — 2026-08-09

**The loop guard can see a refusal that arrives as a string.**

Six identical `editor` calls, one signature, six `No change: lines 89-97 already reads exactly this way` refusals, a full re-read of the file between each — and not one warning, let alone the stop. Twenty-four minutes of a live run.

The guard was never the problem. `declaredNoOp`, `allOperationsFailed` and `introducedRegression` all read the `{query, result, success, error?}` envelope, and all three required it to arrive as an object. `editor` returns that envelope already serialised, so its results reach them as a JSON *string*, every predicate fell through its `typeof entry === "object"` test to the safe answer — not a failure, not a no-op, no regression — and the safe answer is `productive`. A productive call *clears* the tally. Every one of those six refusals was recorded as a success, so the counter never reached one.

The envelope is now parsed out of a string before it is read. Parsing is best-effort and silent: a string that is not the envelope is left exactly as it was, so an unrecognised shape still reads as productive rather than ending a task that was working.

**A reused note no longer reports itself as new work.**

`Condensed capped thinking: 38924 chars of reasoning to a 936-char note`, thirteen times, identical numbers, seconds apart — while the summariser was called exactly once and every line after the first was a cache hit. The line was the only evidence anyone had, and it described the wrong thing. A cache hit now says so.

## [4.100.16] — 2026-08-09

**The condenser for a discarded turn is actually installed now.**

The two-pass treatment for a turn cut off at the output cap has never once run, in any session. `createAgentRuntimeConfig` assembles the runtime config from an explicit list of fields; `prepareTurn` is on that list and `condenseDiscardedReasoning` is not. The host installed it, the builder dropped it, and nothing said so.

Both halves are built from the same config, which is what made this hard to see. The prepare-turn condenser worked throughout — seven successful condensations in one measured session, including 55,190 characters of reasoning into a 1,364-character note — while the discard half was never installed at all.

The diagnostic added in v4.100.13 named it on the first capped turn after it shipped: `Discarded turn not condensed: no condenser is installed`, against a turn that had just spent 31,294 output tokens. Before that the only evidence was an absence — `notes=0` across four sessions, and nine milliseconds between the truncated turn and the retry's request, far too little for the summariser round trip a note requires.

## [4.100.15] — 2026-08-09

**`task_progress` is a tool the model can actually call.**

Fixes [#48](https://github.com/mann1x/cline/issues/48). The report says it exactly: `AI_NoSuchToolError: Model tried to call unavailable tool 'task_progress'`, twice, beside a panel reading "Tasks (7/7)". Both of those were true at the same time, and that is the whole bug.

The checklist has two halves. A wrapper adds the `task_progress` parameter to every tool and feeds the tracker — which is why the panel counted the boxes correctly. The standalone tool, the name a model calls when it has no other call to hang the checklist on, was pushed somewhere else: by `createDefaultTools`, and only when a tracker was passed into it. On the local runtime host the tracker is built *after* the tools are, so it never was. The parameter worked, the tool did not exist, and every direct call cost a turn and taught the model nothing.

The tool is now added where the tracker is, guarded by name so a caller that did build its tools with a tracker keeps the one it already has.

Also carried since v4.100.14: nothing else. This is a single-fix release.

## [4.100.14] — 2026-08-09

**A turn that runs past the output cap no longer costs the run five minutes and its reasoning.**

A turn cut off at the per-turn output limit with no tool call in it is discarded — it never enters the transcript, so the retry starts where the turn did instead of resending a half-written reply. That much was already true. What was not true is that anything survived it.

Measured on one session: four turns ended at exactly 32,000 output tokens — 6m15s, 5m13s, 5m39s, 5m30s — 22m37s of a 31m43s run, generated and thrown away. None of it was window-bound; input ran 29,527 to 53,842 against a 110,000-token window, so there was nothing for compaction to fix. Between them the model re-read and re-analysed the same file from scratch, because the analysis went in the bin with the turn.

Two changes. The retry now gets **half the cap that was overrun**, and half again on a second consecutive failure, with a floor above the largest turn ever measured recovering from one of these. That asks for what the reminder already asks for — one tool call, or one short paragraph — and a relapse costs about a minute instead of six. It is left alone when the window was what truncated the turn: that cap is the room the prompt left rather than a budget the model overran, and compaction is about to change it.

And the discard path now **says what it threw away**. It had been declining in silence, which from the outside is indistinguishable from a condenser that was never wired — for four sessions that is exactly how it read. The gap that settled it was nine milliseconds between the capped turn and the retry's request, far too little for the summariser round trip a note requires. Part types and sizes are now reported on every discarded turn, and each guard says which one fired. No transcript content is logged.

**Also in this release**

- **Capped thinking leaves a note the model can read.** Reasoning that ends at the model's budget is condensed into first-person prose in the voice of the thinker, not a summary about it, and reinjected in place of the block it replaces. The condensation is a real request now: it used to be a whole system prompt against an empty message list, and an empty message list is not a request — six condensations in one session reached the server as nothing at all. The note is bounded and discarded if it degenerates into repetition.
- **Discarded reasoning gets the compaction's two passes** — a note of where the turn had got to, and a retrospective of what its reasoning established — when the window has room for both.
- **`editor`: a trailing newline is not a line.** A `new_text` ending in `\n` appended a phantom line on every range edit, so the model's `end_line` was permanently one short and it fought the file for whole turns. Both the range and insert paths are fixed, and the create-form line count agrees with them.
- **ollama: content before the end markers.** The final chunk carries the model's thinking; handling `done` before the delta freed the reasoning id first and killed runs with `reasoning part … not found`.
- **Vision: one question, asked once.** The toggle and the resolved configuration were allowed to disagree, so a session could accept an image and send it to a model that cannot read one. Both sides now resolve it in one place, and a toggle with no provider behind it says so in settings.
- **Task end: how long it took**, in parentheses, and only past three minutes — and a nudge, then a last one, to close out an unticked checklist before declaring completion.
- **opencoti**: the session pins its shared prefix as a KV pool, re-roots onto a fork after each compaction, and lets the engine's own capacity reading say when to compact.

## [4.99.93] — 2026-08-08

**Overflow recovery no longer recovers by dropping turns.**

It went straight to basic compaction, which drops whole turns. The reasoning was that recovery must end deterministically and the summariser's own call could overflow the same window — written when the estimator was the thing that had just undercounted. The price was the run: measured across sessions, every overflow recovery was followed by the model coming apart, because the transcript it wakes up in contains the work but not the reasons.

Basic is now the floor rather than the answer. It runs first — local, cheap, deterministic — and its result is held. Then the summarising strategy gets one bounded attempt, accepted only if it is strictly smaller than the input and within the recovery target, the same bar a custom compactor is held to. A throw, a decline, or a transcript that is still too large keeps the basic one, so recovery never depends on another LLM request succeeding.

## [4.99.92] — 2026-08-08

Follow-up to 4.99.91, which hardened the message matching but was not the reason the condenser produced nothing — measured against the live logs, the model's copy of the budget message is byte-identical to the Modelfile's, so the old matcher would have found it.

The likelier reason is structural: the detector stopped at the first assistant message from the end and stood down if it carried no reasoning. A turn reaches the transcript as its reasoning and its call, and depending on how it was assembled those are one message or two — with the half lacking the reasoning nearest the end. Where that split happens the detector could never find a capped turn at all.

It now steps over an assistant message carrying only calls and keeps looking, while still stopping at one that answered (text means the turn is over). Where no split happens this changes nothing, and the stand-down line reports how many fragments it stepped over — so the log now says which shape a transcript actually has.

## [4.99.91] — 2026-08-08

**Why the condenser still produced nothing on 4.99.88.** It arms correctly there — the budget and the message both reach the runtime now — but the match was too literal. `v7-coder_tb` writes its `think_budget_message` as one quoted Modelfile line of `\n` escapes opening with two blank lines, and what the model actually streams back keeps neither those blanks nor the line break between its two sentences. The matcher took the message's first non-empty line and looked for it verbatim, so a layout that had no reason to survive the round trip had to.

It now collapses whitespace on both sides, and looks for the **longest** line rather than the first — which also covers a message typed into the settings box, where the opener may be short enough to occur in ordinary reasoning.

The detector also says why it found nothing now: no budget, no assistant turn, a turn that did not reason, the message not present, or reasoning under the cap — with the reasoning tail it examined. All five used to look identical from outside: no note, no error, no line.

## [4.99.90] — 2026-08-08

**Capped-thinking condensation is now configurable, and no longer switched off by the compaction toggle.**

`cappedThinkingEnabled` and `cappedThinkingPrompt` have been read by the host since the condenser shipped, and nothing ever wrote either — so the built-in note was the only note it could produce and there was no way to turn it off, while both its siblings (the compaction summary and the retrospective) have had a prompt box and a switch all along. **Features → Capped Thinking Prompt** now has both.

The condenser was also tied to auto compaction by accident: its settings travel inside the compaction config, and that whole object was omitted when auto-condense was off. A feature that rewrites one capped turn — whatever the transcript is doing — silently depended on a setting about compacting transcripts. The object is now always sent, and `enabled` remains the only thing that turns compaction itself on or off.

## [4.99.89] — 2026-08-08

`check_file` now says what it is. Asked how many errors the linter was reporting, a model answered that it could not count them and recited its own last edit report instead — the description named `eslint`, `ruff` and `tsc` but never the word *linter*, and `check_file` does not read as one. The tool description and all seven shipped prompt templates now state it outright: this is the linter, the type checker, the diagnostics, the Problems panel, and a question using any of those words is a call to it.

## [4.99.88] — 2026-08-08

Compaction settings were being dropped between the extension and the runtime. `splitCoreSessionConfig` rebuilt the compaction config from a hand-written list of five fields; the seven added since — both summary prompts, the thinking-summary switch, and everything the capped-thinking condenser reads, including the thinking budget — never crossed. The condenser therefore armed on every session and could never detect anything, and a configured compaction prompt never reached a session either. What crosses is now everything except the callback, so a new field arrives without anyone having to list it.

## [4.99.87] — 2026-08-08

**Fixes #44 properly.**

The context window a profile stores comes from `providers.json`, and the profile bar and the provider panel each held their own copy of that entry — read once when settings opened, never refreshed. Typing a new context window in the panel therefore never reached the bar: it kept comparing, and saving, the old value. That is why the 4.99.83 fix (making the unsaved-changes check count the provider config) changed nothing — the value it compares never moved.

Both now read one shared entry, so a write from either is what the other sees immediately, without reopening settings.

Also in this build: a profile load writes `providers.json` after the settings copy instead of before, so the legacy `ollamaApiOptionsCtxNum` mirror is no longer overwritten by the profile's own older copy of that key.

## [4.99.84] — 2026-08-08

Everything in `4.99.83` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.84.vsix --force
```

**Reload the window after installing.**

### Local MCP servers (#45)

The settings file has always taken a server Cline launches itself — a `command`, its `args`, spoken to over stdio — and the runtime has always run them. There was no way to add one except to open `cline_mcp_settings.json` and write it by hand: the only form in the panel was for servers Cline connects to over the network.

**MCP Servers → Local Servers** now has the fields the file itself holds: command, arguments, environment, working directory.

```
Server Name:  azure
Command:      npx
Arguments:    -y
              @azure/mcp@latest
```

Arguments are typed as a line of shell and stored as a list — one per line or space-separated, with quoting so a path containing a space survives. Nothing is handed to a shell to run. What gets written is what was typed, so a server added here reads identically to one added by hand and can still be edited there.

Blocking personal *remote* MCP servers does not hide this tab: that setting is about servers reached over the network, and says nothing about one running on your own machine.

### Ollama stream timeouts, again

`UND_ERR_BODY_TIMEOUT` was still ending runs in `4.99.82`, and the log said why: the health watchdog probed Ollama every 30 seconds through a five-minute prefill, got an answer every time, and undici killed the stream at exactly 300 seconds anyway. The dispatcher that disables that timeout only applies to a fetch that reads `init.dispatcher`, and the VS Code host supplies the global one unconditionally. A supplied fetch that is merely the global is not a routing decision, and no longer wins.

## [4.99.83] — 2026-08-08

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.83.vsix --force
```

**Reload the window after installing.**

### Fixes

**A profile can carry its own context window** (#44). The context window is not part of the settings snapshot — it is `contextWindow` in `providers.json`, which is what the session reads. A profile did capture it, but the unsaved-changes comparison skipped the provider config whenever either side lacked one, and a profile that has none always lacks one. Changing the context window therefore never marked the profile as changed, so it could not be saved. Profiles saved before this now read as changed once; saving carries the provider config from then on.

**Images are usable when a vision model is configured** (#43). Image support was asked of the primary model, which is the right question only while the image would reach it. With a vision model configured it never does — the description goes in the image's place before the request is built. The file picker was refusing images on behalf of a model that was never going to see one, and the tools were refusing to attach them.

**Ollama stream timeouts.** `UND_ERR_BODY_TIMEOUT` again: the dispatcher that disables undici's five-minute body timeout only takes effect on a fetch that reads `init.dispatcher`, and the VS Code host supplies the global one unconditionally. The vendor now prefers undici's own fetch, and a stalled response is measured against the server's health rather than a stopwatch — a server that answers `/api/ps` buys the request another interval, however long prefill takes.

**Tool-result images stay on the tool message** for Ollama's native API, instead of being relocated to a synthetic user message. Chat templates replay reasoning only from the last user turn onward, so a user message after every screenshot deleted the model's whole thinking history from the prompt.

**Reasoning is counted apart from the rest of a request.** One chars-per-token ratio for a serialized request (JSON, code, tool output) undercounts a reasoning-heavy one, which is the direction that lets a request be built too large.

## [4.99.75] — 2026-08-08

Everything in `4.99.74` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.75.vsix --force
```

**Reload the window after installing.**

### Thinking Compaction

Compaction writes a summary of what happened and throws the reasoning away with
the turns it replaces. What dies with it is every approach the model had already
ruled out — so it resumes with no memory of having been wrong, and makes the same
mistakes in the same order.

A second pass now reads that reasoning before it goes, against what it actually
produced. Each thinking block is paired with the call it led to and how that call
came back — applied, refused as a no-op, failed, refused by the loop guard — along
with what the turn cost, which is the one thing a model cannot read back off its
own thinking: whether the stretch that felt thorough was the one that spent 18,000
tokens on a refused edit.

It writes a retrospective, not a second summary: what worked, what wasted time,
where the time went, what to do differently. Method only — file names, line
numbers and values are banned, because those are in the summary and paying for
them twice is what makes both thin. It is emitted as a **thinking block on the
summary message**, holding the position in the transcript that the reasoning it
replaces held, and it chains: each retrospective is input to the next.

**Settings → Features → Thinking Compaction Prompt**, with its own toggle, right
below Compaction Prompt. On by default. Costs one extra model call per compaction.

### The output budget is a ladder now

It was a flat cap: `min(window × 0.08, 8192)`, identical at the first compaction
and the ninth. A first compaction summarises one stretch of work; a fifth carries
everything a task has learned, and holding both to one number is what makes a long
session degrade.

| generation | combined | summary | retrospective |
|---|---|---|---|
| 1 | 33% of target | 7,550 | 3,230 |
| 2 | 40% | 9,150 | 3,920 |
| 3 | 45% | 10,290 | 4,410 |
| 4 | 50% | 11,430 | 4,900 |
| 5+ | 55% | 12,580 | 5,390 |

(Tokens shown for a 110k window — a 32,670 target.) Generation 1 lands within 5%
of the old flat cap, so nothing changes for short tasks.

The summary takes 70% and **writes first**; the retrospective takes what is left,
floored at 20% and capped at 50% of the combined budget. So a summary that comes
in at half its share buys the retrospective room instead of leaving it unspent,
and one that overruns cannot starve it.

### Recent-turn preservation scales with the window

`DEFAULT_PRESERVE_RECENT_TOKENS` was 20,000 for every model, which is right for
exactly one window size: on a 32k window it asks to preserve more than the whole
compaction target, so compaction can reclaim nothing; on 1M it discards a task
with room for forty times that.

It now scales as `20,000 × (window / 128k)^(2/3)` — sub-linear, because the useful
tail is set by the task rather than the hardware. 20,000 at 128k, ~79,000 at 1M,
~18,100 at 110k. Capped at 60% of the compaction target so it cannot crowd out
what compaction is trying to write, which is what binds on small windows.

### The compaction row shows its work

"Context compacted · 87k → 37.9k tokens · 27 → 5 messages" now expands, with
**Summary** and **Retrospective** underneath it. Compaction is the one operation
whose output was otherwise unreachable — it replaces the messages it was written
from, so there is nothing to scroll back to.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to
2,000 characters each. Basic compaction gets no retrospective: it is the fallback
for when a model call fails, and stays request-free.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `4a13b291a`.

## [4.99.74] — 2026-08-08

Everything in `4.99.73` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.74.vsix --force
```

**Reload the window after installing.**

### Reasoning is reclaimed at compaction, not on every request

`4.99.38` was meant to stop compaction from carrying stale reasoning forward.
What shipped resolved on every Ollama request instead, so the model's own recent
thinking was stripped out of every turn whether the context was full or not — on
a request using 40k of a 110k window as readily as on one that was overflowing.

Ollama goes back to sending its reasoning. The reclamation now happens once,
where it was meant to:

- Basic compaction drops the reasoning of the turns it is discarding.
- It keeps the most recent block, so the turn the model is still working on
  comes back with the thinking that produced it — but only while the result
  still lands inside the compaction target. One block at high effort can be 14k
  tokens, which is the difference between reaching the target and compacting
  again on the next turn, so the exemption is priced rather than assumed.
- The summarizer's own input still drops all of it. It is reading the transcript
  to describe it; how the model talked itself into each tool call is not part of
  that description.

### The strike countdown now reaches the model

`4.99.73` added the countdown. It was never delivered. The warning was appended
to the conversation store, which the run snapshots when it starts and overwrites
when it finishes, so nothing appended mid-run survives.

Caught on the wire: the guard counted six refusals of one `editor` call and
stopped the task, and not one of the twenty-six requests logged in that session
carried a word of the warning. The model was being counted down at in silence.

It now rides the tool result, appended to the failure text the model is already
reading:

```
Editor operation failed: No change: lines 94-98 already reads exactly this way…

Warning: you have only 3 strikes left before the system will stop the session.
```

Only ever onto a failure — the verdict is formed before the call runs, and a
repeat that finally works should not be counted down at.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to
2,000 characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `591924c3f`.

## [4.99.73] — 2026-08-08

Everything in `4.99.72` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.73.vsix --force
```

**Reload the window after installing.**

### The loop guard counts down instead of stopping without warning

The budget is six now, and it is spoken. It used to be one warning and then a
stop on the very next repeat, which — on a run that had been going for twenty
minutes — read like every other refusal until the run was over.

The first failure says nothing about strikes; one failure is ordinary. Every
repeat after it ends with the count:

```
Warning: you have only 5 strikes left before the system will stop the session.
…
WARNING: this is the LAST strike! Another failure and the system will STOP the
session! Do not send this call again — change the arguments, use a different
tool, or say what you are stuck on.
```

Six matches `maxConsecutiveMistakes` deliberately: those two are the only things
that stop a run for repetition, and a model told it has strikes left should not
find that a second, shorter budget was also counting. A call that succeeds
clears its own tally, so an edit-test cycle never accrues one.

### An edit that duplicates its range now names the gutter

When `new_text` carries the `read_files` line-number gutter and that gutter runs
past `end_line`, the refusal says so:

> The gutter on your `new_text` covers lines 129-168, but the call names only
> line 129: if you meant to replace 129-168, send `end_line: 168`.

The model wrote those numbers itself; the last one is the `end_line` it meant.
A gutter that stops inside the range is not mentioned — it was not the problem.

### The log can be read while the window is running

VS Code buffers the output channel and only writes
`…/exthost/output_logging_*/1-Cline.log` when the extension host restarts. The
current session's log is 0 bytes on disk, so reading it meant reloading the
window — which ends the run you were trying to diagnose.

Every line is now mirrored to `~/.cline/data/logs/extension.log`, flushed once
logging goes idle (and at least every five seconds under a continuous stream).
It rotates at 8 MB, keeping one previous file.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to
2,000 characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `63e658651`.

## [4.99.72] — 2026-08-08

A regression from `4.99.68`, found the same night. Everything in `4.99.71` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.72.vsix --force
```

**Reload the window after installing.**

### A stopped run left you with no buttons at all

The loop guard stops a task; the red **Cline stopped the task** row appears; and the footer is
empty. No Retry, no Start New Task, nothing to click.

`4.99.68` stopped the mistake tracker's in-run notices from ending the turn — the right fix, they
were putting Retry / Start New Task on screen over a task that was still working. But the flag
those notices set was also, by accident, the only thing carrying "something went wrong" to the end
of the turn. Turn end only ever handled `done(reason:"error")` explicitly, so a run that stopped
for any other reason resolved to *awaiting a follow-up* — a state that shows no buttons by design,
because it means the agent is waiting for you, not that it gave up.

Caught on a live install:

```
22:18:14  Recorded consecutive mistake 1/6 (tool_execution_failed): This exact call to `editor`
          was already refused because what it sends is character-for-character what the file
          already holds
22:18:15  Agent loop caught error (aborted): AgentRuntimeAbortError: mistake_limit_reached
```

Only `completed` means the run reached its end. Every other terminal reason — an error, an abort,
the mistake limit, max iterations — is a run that stopped, and now offers Retry / Start New Task.

Cancelling a task is unaffected: that path sets its own phase first and still offers Resume Task.

### Already in 4.99.68 – .71

- Recoverable in-run notices no longer end the turn.
- An MCP server whose transport died is reconnected and the call retried once.
- A repeated no-op edit gets a warning before it stops the task.
- The profile list opens over the provider controls instead of behind them.
- Loading a profile actually changes the model, and there is a Load button.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000
characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `d684f56b6`.

## [4.99.71] — 2026-08-07

Loading a profile did not change the model. Everything in `4.99.70` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.71.vsix --force
```

**Reload the window after installing.**

### A loaded profile left the model where it was

Picking a profile appeared to do nothing: the panel did not move, and the Update/Revert buttons
flashed and vanished as though there were nothing to save.

The model is held in two places. The settings snapshot records it as `ollamaModelId` (or whatever
the provider's key is), and the provider store records it as a per-mode *selection* in
`providers.json`. Loading a profile wrote the first. The model picker and the session both read
the second.

So the two disagreed, and neither the panel nor the dirty check could tell. Caught on a live
install mid-session:

```
globalState     actModeOllamaModelId = "a3b-coder_tb:vision-cd-iq2_xs"   ← what the profile set
providers.json  settings.model       = "v7-coder_tb:cd-q2_k"            ← what would have run
```

The picker showed the second one, so nothing looked like it had changed; the dirty check compares
against the first, so nothing looked unsaved either. The buttons appearing and disappearing was
that comparison settling.

A load now commits the profile's model through the same path the picker uses, which writes both.
A profile that also switches provider is committed directly, because that path is bound to the
provider the panel was showing.

**Profiles already saved do not need re-saving.** The model is read from the snapshot they already
carry; nothing about the stored format changed.

The Vision tab keeps its selection inside its own snapshot rather than in `providers.json`, and had
the same hole from the other side — a loaded profile left its picker to fall back to the first
model in the list. The selection is now carried into that snapshot too.

### A Load button

The dropdown fires nothing when you pick the value it already holds, so with a profile selected
there was no way to ask for it to be applied again — not to discard an edit, and not to retry a
load that looked like it had not taken. The button next to the dropdown does that: **Load** when
the panel matches the profile, **Revert** when it has been edited. Same action either way.

### Already in 4.99.68 / .69 / .70

- A recoverable in-run notice (`1 tool call(s) failed: …`) no longer ends the turn.
- An MCP server whose transport died is reconnected and the call retried once.
- A repeated no-op edit gets a warning before it stops the task.
- The profile list opens over the provider controls instead of behind them.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000
characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `573ce4a2a`.

## [4.99.70] — 2026-08-07

One UI fix on top of `4.99.69`.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.70.vsix --force
```

**Reload the window after installing** — and if you have been installing these without reloading,
check which version you are actually on first: the extension host keeps running the code it was
loaded with, so several builds can be unpacked on disk while an older one is still doing the work.

### The profile list was drawn underneath the provider controls

Once enough profiles were saved for the list to reach past the top of the form, it disappeared
behind the API Provider box instead of over it, and was cut off there.

The API Provider combobox raises its own input to a fixed z-index so its results paint above
everything below them. The profile dropdown sat above it in the panel with no z-index at all, so
the browser drew it first and the provider input covered whatever hung down into it. With one or
two profiles the list ended before it got that far, which is why this only appeared once a few
were saved.

It now uses the same raised container the provider dropdowns use, one step higher, and opens
downward.

### Already in 4.99.68 / 4.99.69

- A recoverable in-run notice (`1 tool call(s) failed: …`) no longer ends the turn: no more
  Retry / Start New Task, and no more disabled composer, over a task that is still working.
- An MCP server whose transport died is reconnected and the call retried once, instead of
  answering `{"error":"Not connected"}` to everything from then on.
- A repeated no-op edit gets a warning that says the change is already in place, and only stops
  the task if it comes back again.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000
characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `d059f039d`.

## [4.99.69] — 2026-08-07

One fix on top of `4.99.68`, from a run that died on it minutes after `.68` went out.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.69.vsix --force
```

**Reload the window after installing.**

### A repeated no-op edit killed the task on the second attempt

```
Cline stopped the task: tool_execution_failed: This exact call to `editor` was already
refused because what it sends is character-for-character what the file already holds.
```

The leash on a no-op edit was shortened to one repeat in `4.99.64`, for a good reason: the
same `editor` call had been sent seven times against six "No change" refusals, twenty-four
minutes, no edit, and the run ended on the loop stop anyway. Five attempts bought nothing but
the time.

One repeat turns out to be too few. A no-op is not a runaway — it means the file already holds
what the call asked for, so the model has misread the state, not lost control of it — and
stopping the task on the second attempt throws away everything still left to do.

So the first repeat is now a warning that says what happened in terms the model can act on
(the change is already in place, nothing failed, move to the next thing that still needs
changing), and the stop arrives on the one after. That still ends the seven-attempt case at
the third call. A repeat of a call that had previously *succeeded* already worked this way;
both paths now read the same, and an edit that starts working again gets a fresh warning
rather than inheriting the spent one.

### Already in 4.99.68

- A recoverable in-run notice (`1 tool call(s) failed: …`) no longer ends the turn: no more
  Retry / Start New Task, and no more disabled composer, over a task that is still working.
- An MCP server whose transport died is reconnected and the call retried once, instead of
  answering `{"error":"Not connected"}` to everything from then on.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000
characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `35153b33c`.

## [4.99.68] — 2026-08-07

The two problems left open in `4.99.67`. Everything in `4.99.67` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.68.vsix --force
```

**Reload the window after installing.**

### Retry / Start New Task over a task that was still running

The SDK has two kinds of error event, and only one of them ends a run. `recoverable: false` is a
terminal failure. `recoverable: true` is an in-run *notice* — the mistake tracker emits one for
every failure it records (`1 tool call(s) failed: [task_progress] …`), and the agent carries
straight on afterwards.

The UI translated both the same way. A single failed tool call therefore ended the turn as far as
the interface was concerned: the footer went to Retry / Start New Task, the composer was disabled
along with it, and the session was marked not-running — over a run that was still working, as the
text below the red row in your screenshots shows. Nothing put it back, because the only thing that
restores the streaming state is a new prompt.

Now only a terminal failure does any of that. A mistake notice is a red line in the transcript and
nothing else: no ask, no phase change, no footer, and an in-flight compaction is no longer closed
as failed underneath it.

**This is likely the "hangs when answering a question, needing several presses of Return" report
as well** — the failed-request footer disables the composer, so pressing Return did nothing until
some later render moved the state on. Worth re-testing; if it still happens with no error on
screen, it is a separate bug and I'd like the log.

### `{"error":"Not connected"}` from an MCP server

When a stdio MCP server exits, its transport closes and the client is left in place with the
transport cleared. Only the connection's *status* was updated — nothing rebuilt it — so every
later call to that server failed with a bare `Not connected`, handed to the model as the tool's
own result. Neither the model nor you were told that the server had simply gone away.

The call now reconnects the server and retries, once.

Retrying a tool call is normally not safe, and it is worth being precise about why it is here:
the MCP SDK raises `Not connected` *before* the request reaches the transport, so the call was
never sent and the retry cannot run anything twice. Timeouts and failures that happened mid-flight
are rethrown untouched — those may well have executed.

If the reconnect fails, the error now names the server, the tool that did not run, and the last
connection error, instead of two words.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000 characters
each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `b0d5e6307`.

## [4.99.67-mann1x] — 2026-08-07

Includes everything in `4.99.66`. One more fix from the tester's session — and, below, three reported problems that are **not** fixed here, with what is known about each.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.67.vsix --force
```

**Reload the window after installing.**

### `task_progress` can be called as a tool

Reported as:

```
Tool call task_progress was rejected before execution:
AI_NoSuchToolError: Model tried to call unavailable tool 'task_progress'.
```

…twice in a row, while the panel directly above showed `Tasks (2/6)`.

The checklist is a *parameter* that rides along on any tool call — that is the cheap way to keep it current, since it costs no extra round trip. But a model that is asked to maintain a checklist will call it by name, and being told the tool does not exist costs a turn and teaches it nothing.

It is now a tool as well as a parameter. It carries no behaviour of its own — the capture already reads the checklist off the raw input of every call, this one included. What it adds is a name to call at the moment a plan is usually written: before any work has started, when there is no other call to attach it to.

### Fixed in 4.99.66, if you are coming from earlier

- **`run_commands` answered "Invalid input" to everything**, `echo` included, until the model concluded the tool was non-functional and the loop guard stopped the task. The input union now takes the spellings models actually send, and an error that names no field shows the caller its own arguments back.
- **A base URL without `http://`** broke every request with `Invalid URL` and left the model picker silently empty. `host:port` is now read as `http://host:port`.

### Reported but not fixed here

Three problems from the same session are still open. Saying so rather than letting them look fixed:

**Retry / Start New Task stay on screen while the task is still running.** Reproduced in every screenshot. There is a lead — the mistake-limit handler emits a `running` status alongside a terminal error row, which is a contradiction the UI has no way to resolve — but that path is also what keeps a session resumable, and changing it blind risks breaking resume. It needs to be worked through against the UI rather than guessed at.

**An MCP tool failed with `{"error":"Not connected"}`** mid-run, surfacing as a tool failure rather than a reconnect. Not investigated yet.

**Hangs when answering a question, needing several presses of Return.** No screenshot and no log yet, so there is nothing solid to work from. If you can catch this one with the Cline output channel open, that would likely be enough to find it.

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000 characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `2f01f528b`.

## [4.99.66-mann1x] — 2026-08-07

Two bugs from a tester's session, both of which took a whole capability out rather than merely making it awkward. Everything in `4.99.65` is included.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.66.vsix --force
```

**Reload the window after installing** — `code --install-extension` unpacks the new version, but the running extension host keeps the old code until the window reloads.

### `run_commands` answered "Invalid input" to everything

Reported as: every command failed, `echo` included. The transcript shows the model working it out and giving up —

> `run_commands` is definitively non-functional in this environment (returns "Invalid input" for every command, even `echo`). This is a hard tooling limitation.

— and then sending the same call five times until the loop guard stopped the task. The loop guard was right; there was nothing else for the model to do.

**The shapes.** The input union took `cmd` at the top level but *not* inside `commands`, and `args` only as an array, so a single spelling slip failed the entire call. It now also accepts:

- `{"commands": [{"cmd": "…"}]}` — nested `cmd`, which the top level already allowed
- `{"commands": [{"command": "echo", "args": "hi"}]}` — `args` as one string
- `{"commands": [["echo", "hi"]]}` — an argv list
- `{"shell_command": "…"}` and `{"script": "…"}`

A bare list of strings still means a list of shell commands. The argv branch would read the same value as one command plus its arguments, and only the order of the union keeps them apart — so `["echo hi", "ls"]` is two commands, as it always was.

**The message, which mattered as much.** A union that matches no branch prettifies to a bare `✖ Invalid input` — no path, no field, no type. The model was told nothing it could act on, so it changed nothing and retried. When an error names no field, the caller is now shown its own arguments back:

```
✖ Invalid input
Received: {"commands":[{"shell":"echo hi"}]}
```

That applies to every tool validated through a union, not just this one.

### A base URL without `http://` broke the provider silently

Reported as "something is killing the http/https". The symptom was:

```
Failed to parse URL from 192.168.1.100:30068/api/chat: TypeError: Invalid URL (ERR_INVALID_URL)
```

Every request failed, and the model picker sat empty with nothing on screen connecting the two.

**Being straight about this one:** I could not find what drops the scheme. Every normalizer on the write path preserves it, so the fix is to the *reading* rather than the writing — `host:port` has exactly one sensible meaning, and both the session path and the model picker now assume `http://` when no scheme is given. `https://` and anything else already spelled out is left alone.

So a stored URL that lost its scheme now works, and typing `192.168.1.100:30068` deliberately works too. If you can still make the scheme vanish from the field as you type, that is worth reporting — it would be the underlying bug, which this only covers for.

### Already in 4.99.65, if you are coming from .63 or earlier

- Compaction reaches its target: the per-turn cap now reaches the model record, so a long conversation is aimed at a third of the window instead of silently falling back to 70% of the trigger.
- One long turn can no longer defeat a compaction — past two thirds of the budget the cut goes into the current turn, with its prompt pinned rather than summarized.
- The compaction notice compares like with like, so a compaction can no longer appear to make the context larger.
- The compaction prompt is rewritten and editable in **Settings → Features**.
- `/api/show` is retried instead of being lost to a busy Ollama.
- The loop guard can tell a repeat of a success from a loop, and a forced stop is no longer reported as "N errors in a row".

### Known limits

Video input is not supported. The summarizer's input still clips tool results to 2,000 characters each.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `3d3299867`.

## [4.99.65-mann1x] — 2026-08-07

A compaction release. Everything here came out of two consecutive compactions on `4.99.63` that reclaimed almost nothing and then fired again on the very next turn — with the first one displayed as making the context *larger*.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.65.vsix --force
```

**Reload the window after installing.** `code --install-extension` unpacks the new version, but the running extension host keeps the old code until the window reloads — which is how a `4.99.64` install spent an hour looking like it had changed nothing.

### "89.9k → 93.8k" was a measurement artifact

The two ends of that arrow came from different rulers. The "before" is the provider's own token count. The "after" could only ever be an estimate — it describes a request that has not been sent yet — and the estimator over-reads by 15–20%, because it counts reasoning blocks that Ollama strips before sending. When the over-read exceeded the reduction, the notice printed an increase.

The after-figure is now scaled by how far the same transcript's estimate stood from the count the provider actually gave it. Same messages, same method, moments earlier. On the measured case that turns 93,844 into 81,096, against an actual 80,317.

Nothing about the compaction changed there — it never made the context larger. But it was being reported as though it had.

### The 33% target was never in force

Compaction aims a long conversation at a third of the usable window. That branch only applies when the model reports a per-turn output cap below its input budget — and for a local model, nothing ever set one. Every diagnostic read `modelMaxTokens: null`, so the target silently fell through to 70% of the trigger: **54,600 instead of 36,300**, with no indication that the figure you configured was not the figure in use.

The session's output cap now reaches the model record. Carefully: an explicitly configured cap always wins, a model that publishes its own figure keeps it, and the synthesized default is written only for Ollama — where the model publishes nothing and that cap is what goes on the wire.

### One long turn could defeat the whole compaction

The cut stops at the start of the latest typed prompt, so the turn you are in survives intact. But a turn is a prompt *and everything the model did about it*, so one prompt followed by a twenty-call tool loop is a single turn that can be most of the transcript. The clamp then dragged the cut back to near the beginning and folded almost nothing: measured live, a 250,621-byte request compacted to 226,763 — ten small messages, 9.5% reclaimed — and the trigger fired again immediately.

Past two thirds of the budget, that turn stops being exempt.

Its prompt still survives, pinned verbatim rather than summarized. What costs the window is the tool traffic under the prompt, not the sentence that asked for it — so the model keeps the request it is working on and loses only the loop, which it can re-derive from the file.

### The compaction prompt is rewritten, and now yours to change

The summary replaces the turns it stands for permanently: every later turn reads it and never the conversation again. The instruction that produced it asked for a note that was "concise and factual" under five short headings — and the system half of the same request separately asked for something concise, so the one message that has to carry everything was being pulled toward brevity from both sides.

The new default asks for what has to survive: exact paths and identifiers, error text, commands, decisions already taken, and — the one that matters most — **approaches already ruled out**, so the next stretch of work does not re-try them.

It is editable at the end of **Settings → Features**. The field grows to fit, shows the built-in prompt as its placeholder so you can see what you are replacing, and has a Reset button. `{{files_read}}` and `{{files_edited}}` are substituted; a custom prompt that omits them still gets a Files section appended, because a summary that has lost track of which files are in play reads as authoritative while being wrong.

### Known limits

The summarizer's *input* is still built with tool results clipped to 2,000 characters each, so the summary is written from a clipped view of what it summarizes. That is unchanged here and is the next thing to look at if summaries come out thin.

Video input is not supported.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `d11382a66`. Tested against Ollama serving local Qwen3-family builds.

## [4.99.64-mann1x] — 2026-08-07

Three fixes, all of them found by reading the logs of a `4.99.63` run rather than by reasoning about the code. If you are on `4.99.63` and long sessions are working for you, the one that will change what you see day to day is the loop guard.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.64.vsix --force
```

### The compaction summary is no longer written in 1,024 tokens

When a long session compacts, everything before the cut is replaced by one summary, and every turn after it reads that summary instead of the conversation. It is the single most load-bearing thing the model writes all session.

It was being given a flat 1,024-token budget regardless of the window. Measured on a live run: a 67,363-character transcript went into a 110,000-token context and the summarizer was asked to answer in 1,024 tokens, with roughly 87,000 sitting unused.

The budget is now taken from the window — 8% of the usable input budget, never below the old default, never above 8,192. A 110,000-token window buys the full 8,192; a 32,000-token window gets 2,560; a small model keeps the small summary that suits it. The ceiling is deliberate: a summary becomes the context every later turn carries, so it must not be allowed to grow back into the space compaction just freed.

### `/api/show` is asked properly instead of once

Everything Cline knows about a local model — its real context window, whether it can see images, what its thinking budget resolves to — comes from Ollama's `/api/show`. That was one attempt with a two-second timeout, and if it missed, the session started on guessed values instead. A guessed context window is the bug that has had to be fixed twice in this fork, and it is silent: auto-compaction budgets against a window the model does not have.

It missed on a live run for the ordinary reason — Ollama was busy loading the model.

Now it asks until it gets an answer: ten quick attempts, then a warning on screen so the wait is not mysterious, then a timeout ramping to ten seconds out to thirty attempts. If Ollama never answers, **the session fails** rather than starting on values nobody chose.

That applies to the values a session cannot be started without. A prompt-template family lookup, or the placeholder text in a settings field, still takes one attempt and shrugs — opening the settings panel while Ollama is down should not mean sitting through a retry ladder to see what you would have seen anyway.

### The loop guard stopped a run that was not looping

Reported from a live session, and correct. What actually happened:

```
editor, lines 94-97   → applied
editor, lines 94-97   → "No change" (identical call)
editor, lines 94-97   → task stopped
```

Two things were wrong.

**The guard had no memory that the call had succeeded.** It treated a repeat of a call that had just *worked* exactly like a call that had only ever failed. Worse, what the model was told — "what you sent is character-for-character what the file already holds" — is true, reads like a failure, and never mentions the one fact that would have resolved it: *your own edit is what put it there*. The model now gets told that, once, in as many words: the edit already succeeded, nothing was lost, move on. Only a further repeat after that stops the run. A call that has never succeeded is still stopped on its first repeat, which is the case the guard was built for.

**"Cline ran into 6 errors in a row" had not happened.** Forcing a stop used to jump the mistake counter straight to the limit purely to reach the stop path, and the number was then reported as a count. There had been two failures, with two successful edits among the turns being counted. The count is now truthful, and a forced stop is described as what it is instead of as a tally.

### Known limits

Video input is not supported.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `28af7b4cc`. Tested against Ollama serving local Qwen3-family builds.

## [4.99.63-mann1x] — 2026-08-07

A settings-panel release. Everything here is a fix to something reported from live use of `4.99.59`; there are no new capabilities. If you are on `.59` and the Vision tab behaved itself for you, the one change you still want is the line-count fix.

Install the `.vsix` below with **Extensions → … → Install from VSIX**, or:

```
code --install-extension cline-mann1x-4.99.63.vsix --force
```

### The Vision tab is now a configuration of its own

Choosing a second model for vision was sharing state with the main model in three separate ways, and each one looked like a different bug.

**Your vision model came back as the first model in the list.** The selection was written correctly every time — confirmed against the stored state on the test machine — and then discarded on read. Both deserializers for a stored configuration rebuilt it field by field from only the two sections they knew about, so the provider settings, which is where the vision model id lives, never survived a round trip. Reopening the settings panel showed whatever was first alphabetically.

**Saved profiles were losing settings the same way, and had been since `4.99.57`.** A profile saved with a context size, sampling values and a thinking budget restored the provider and the model without them. Same dropped section, different symptom, so it was not obvious the two were one bug.

**Changing the model in the Vision tab overwrote the active profile without an Update.** The tab wrote through the shared provider store, which is also what the profile bar reads and writes.

**Act and Plan are separate from Vision, and from each other.** Editing one no longer moves another.

### Toggles that answer the click

"Use a different model for vision processing" needed three to five clicks to enable, and enabling it sometimes stopped the Act/Plan toggle from responding. These checkboxes flip their own internal state on click and were being driven from a setting that only came back after a write and a state broadcast — so the box would snap back before the real value arrived, and the next click toggled it the wrong way. The displayed state now changes immediately; the stored setting still wins when it arrives, so a write that genuinely failed shows up as the box returning, not as a lie.

### A Revert button, and a Save button that tells you it matters

The profile bar now outlines **Update** and **Save as…** in red when what is in the panel differs from what the profile holds, so unsaved changes are visible rather than remembered. **Revert** reloads the active profile and throws away those changes.

### `read_files` and the editor now agree on how long a file is

A file VS Code showed as 271 lines was reported as 270 by `read_files`, while the editor tool demanded `end_line: 271` for a whole-file rewrite. Two different ways of splitting on a trailing newline. Models were burning turns trying to reconcile the two numbers, and refusing edits that were correctly formed. Both now count the same way.

### Thinking level

**Custom** is now an entry in the Thinking Level list, and `think_budget` appears underneath it only when Custom is selected. The dropdown is the master: setting a named level clears a leftover budget rather than silently losing to it.

`think_budget_message` is a textarea that grows to fit its contents, so you can read the message the template is actually using — and write a replacement — instead of seeing the first few words of it.

### Also in this release

- The vision model replaces **all** of the primary model's vision, not just browser screenshots: images you paste or attach go to it too. When no vision model is configured and the primary model cannot see images, the transcript now says so explicitly instead of leaving a silent gap.
- An oversized replacement that arrives with line-number gutters baked into it (`  135 | </body>`) is no longer written into the file verbatim.

### Known limits

Video input is not supported. Very few local models accept it, and nothing here pretends to.

---

Built from `mann1x/cline`, branch `mann1x/loop-and-listing`, commit `191b45c4d`. Tested against Ollama serving local Qwen3-family builds; the Ollama-specific parts of the settings panel are the parts that get exercised.

## [4.99.59-mann1x] — 2026-08-07

Forty-one builds since 4.99.18, all of it driven by watching a local model fail a real task for an hour and then reading the transcript to find out why. Most of what follows was a measurement first and a fix second.

### Install

Download `cline-mann1x-4.99.59.vsix` and:

```
code --install-extension cline-mann1x-4.99.59.vsix --force
```

Reload the window afterwards — the extension host keeps the old build otherwise.

### Auto-compaction actually fires now

This is the important one. Long sessions were dying on *"Model reached the maximum output token limit before completing the turn"*, and the reason was not a threshold that needed tuning — it was two parts of the system reading different numbers.

The context window reaches consumers by several routes. The wire got `num_ctx: 110000` from your provider settings; the compaction trigger was computed from a catalog-shaped 128,000 and landed at **115,200 — beyond the end of the real window**. Auto-compaction could never fire at all. Every long session ran until its per-turn output cap collapsed to nothing and the turn died.

Four changes, each of which would have been enough to notice:

- **One window.** The session resolves it once and everything reads that. A context size you set wins outright, whatever the model would allow — ask for 128k from a model that supports 512k and you get 128k. Only when you have set nothing does the model answer, and for Ollama it answers exactly: `num_ctx` is in the Modelfile and `/api/show` reports it, so a local model is no longer guessed at by a catalog that has never heard of it.
- **A trigger that leaves room to answer.** It used to ask only whether the prompt fit. A turn needs the prompt *and* its reply inside one window, so the trigger is now the smaller of the old ratio and `contextWindow − outputCap`, floored at half the window.
- **An overflow signal that does something.** When the request path found no room for a reply it logged a warning and sent the request anyway. It now forces compaction on the next turn. This one is not a projection — it is the budget arithmetic having already failed, so it holds whatever the estimates said.
- **A retry that makes room.** A turn cut off at the cap was re-prompted to be briefer, which changes nothing when the cap is small *because* the prompt took the window. It compacts first now.

Measured on the run that verified it: trigger 78,000 against a 110,000 window, compaction fired at 80,413 tokens, transcript 37 messages → 11, and the output cap held at 32,000 for every turn of the session.

### The token estimator was measuring the wrong request

The input estimator ran anywhere from 5% to 70% high, and the error was not noise — it tracked how much the model had been thinking.

The estimator measured the request it was handed. The provider then dropped all but the last reasoning block before sending it. Everything in between was counted and never transmitted. Measured on a live 43-message session, reasoning was **32%–61% of the transcript by characters**, and the share moved every turn — so the estimate ran ~5% high on a tool-heavy turn and ~45% high two turns after a long think. Two consecutive prompts 1.5% apart in characters were counted by the server as 34,361 and 23,670 tokens.

Calibration could not absorb it and hid it: pairing an inflated character count with a true token count teaches the ratio only the *average* inflation. The error always overstated the prompt, and the overstatement came straight off the output cap.

The estimate now measures what the provider will actually send, in all three places that compute one. Live, `charsPerToken` settled at 2.96–3.87 — a real tokenizer ratio, where before it drifted to 5.18 and blew past the rejection ceiling.

### A second model for vision

If your main model cannot read images, you can now nominate one that can. It sits under its own tab in the API configuration.

It replaces the primary model's vision capability entirely — not just browser screenshots, but images you paste or attach in the message box, images read from disk, and images returned by MCP tools. The primary model never receives the image; it gets a description in its place. When a description cannot be produced, the image is replaced with a note rather than handed to a model that cannot read it.

Ollama is also asked directly whether a model reads images, via `/api/show`, instead of the catalog guessing optimistically for every local model.

### API configuration profiles

Named sets of provider settings, one list shared by Plan, Act and Vision — a profile holds a provider, a model and the settings around them, none of which is specific to the tab it was saved from. API keys are stored separately and are not part of a profile.

Profiles carry the provider's own settings too, which matters more than it sounds: for Ollama, the reasoning level, the context window and every sampling parameter live outside the settings the panel used to snapshot. The bar now also shows, in red, when what is on screen differs from the profile it was loaded from.

### Steering a run no longer ends it

A message sent while the model was working was answered, and then the run stopped — because a reply with no tool call reads as "the model is done". It is not: the task it was given is still unfinished. The model now takes the work back up where it left off, unless the message told it to change course.

### Thinking streams again

Reasoning was being absorbed into tool groups and never rendered, so streaming thinking vanished depending only on whether a group happened to be open. It is never absorbed now.

### Editor

- **The read gutter no longer reaches your files.** `read_files` renders `  95 | <text>` and models paste it back. The anchored form already recovered; a range edit had no anchor and no check, so `  135 | </body>` was written into a file verbatim and reported as success. The line numbers are now the evidence: a gutter counting up from exactly `start_line` came from a read of that range.
- Whole-file rewrites are reachable when meant and refused when a range is quietly acting as one.
- Range edits show a diff preview.
- A run no longer stops on "N errors in a row" it never had — a productive turn's reset was racing the failure records and losing.

### Ollama settings

- **Thinking is one control.** The level dropdown gained a `Custom (think_budget)` entry, and the budget field moved under it. Picking any other level clears the budget, so there is only ever one answer to the question.
- `think_budget_message` is a text area that grows to fit, and its placeholder is the model's own message in full — that is the value you are deciding whether to replace.
- Sampling fields show what the model's Modelfile actually sets instead of "model default".
- The per-turn cap is sent as `num_predict`, and the prompt states the cap the server will really enforce.

### Also

- A turn that spends its tokens and delivers nothing is retried instead of ending the run.
- A model that refuses image input no longer fails the run.
- The output-budget terms are in the log message, not only in dropped structured fields — `grep "Resolved output cap"` gives the window, the estimate and the resulting cap for every request.

## [4.99.18-mann1x] — 2026-08-06

Six releases' worth of work since 4.99.12, all of it driven by watching local models fail at real tasks and fixing what the transcript blamed.

### Install

Download `cline-mann1x-4.99.18.vsix` and:

```
code --install-extension cline-mann1x-4.99.18.vsix --force
```

Reload the window afterwards — the extension host keeps the old build otherwise.

### The browser tool is back

The SDK migration cut `browser_action` but left the entire service behind — puppeteer, Chrome discovery, screenshots, console capture, five gRPC handlers, both dependencies. This reconnects it as `browser`.

It opens a page in real Chrome and reports what the console printed and what it threw, so the model can check its own work instead of asking you whether the page loads. A screenshot comes back only when the model actually accepts images. It uses your installed Chrome, so nothing is downloaded, and Chrome is not launched until the tool is first called.

Off switch: `cline.browserTool` in settings. It has its own **"Use the browser"** entry in the Auto-approve panel now, separate from "Fetch web content" — fetching a URL returns text, while this launches a process that runs whatever the page contains, and those are not the same risk.

### `list_files`

There was no tool for finding out what files exist. Models shelled out — one session's only two commands were `dir /s manic_miner.html` and `ls`. Now backed by `workspace.findFiles`, which searches the folders you opened and nothing else, honours your `files.exclude`/`search.exclude`, and refuses a path outside the workspace. The boundary is enforced in code, not requested in a prompt.

### Broken files: from description to instruction

`check_file` had two bugs that made it answer "no problems" on a file that was visibly broken: Windows drive-letter case mismatched when filtering diagnostics, and the delimiter scan was suppressed whenever the editor said nothing — which is always, for script inside an `.html`.

Then the scan itself got sharper. It used to report *"the `(` opened at 94:29 is closed by `}` at 94:289"* — true, and useless, because it never said whether to add, delete or move a bracket. A model answered by sending back the line it already had, twelve times. It now counts each line's brackets in code only and says **"this line has 1 more `}` than `{` — that is the edit"**, and where a flagged line's counts do balance it says so, which separates real breakage from collateral damage.

Browser parse errors get the same scan, since a `SyntaxError` from Chrome names no line at all.

### Loops that actually end

- A no-op edit now **fails** instead of returning `success: true` next to prose saying "do not retry". A model weighing a flag against a paragraph takes the flag.
- The loop guard counts **per call**, not per adjacency — two calls to a different line used to reset the counter and let a loop run four times longer. Only failures accrue and a success clears the tally, so re-running tests is untouched.
- `read_files` teaches a strategy rather than just quoting a cap: locate first via diagnostics, `search_codebase` or `code_intel`, then read ~30 lines around the hit.

### Also

`tools/Collect-ClineReport.ps1` now lists your sessions with the model, status, size and task for each, and lets you tick which to include. `-StripImages` drops base64 screenshots when a report is too large to send.

### Verified

core 1730 tests · vscode vitest 1203 · vscode bun unit 1064 · check-types clean · biome clean across 1217 files. Installed and smoke-tested on Windows 11 with Ollama.

## [4.99.12-mann1x] — 2026-08-05

Six fixes on top of 4.99.11, every one of them from watching a local model fail at something the tools were making it guess at. Two measured sessions: a 265-message qwen3.5 run and a 44-message Gemma-4 run.

Install: download the `.vsix` and run `code --install-extension cline-mann1x-4.99.12.vsix --force`, or use *Extensions → … → Install from VSIX*. **Reload the window afterwards** — the running extension host keeps the old build until you do.

### How long is this file?

There was no way to ask. `read_files` reported a line count only when it had truncated the read; a ranged read stopped at `end_line` and never learned the file's length. One session spent five consecutive shell commands trying to find out — `wc -l` (not a Windows command), `type | find`, and three spellings of `(Get-Content).Count`.

Every read now ends with the length: `[137 lines, shown in full.]` or `[Lines 84-100 of 137.]`.

And `end_line: 9999` — sent twice as the only way that model had to say "to the end of the file" — now clamps to the last line instead of being rejected.

### Missing arguments say so

Sending `editor` without `path` used to produce:

```
✖ Invalid input: expected string, received undefined
  → at path
```

which names the field only as the tail of a type complaint and never says an argument is required. It now says `Missing required argument \`path\`. Send it and call again.` This is in `validateWithZod`, so it covers every tool.

The advice that led there is fixed too. The 4.99.11 message told a model to rewrite a file by sending "the same `new_text` with `start_line: 1` and `end_line: 136`" — and Gemma rebuilt the call from that sentence rather than amending its own, dropping `path` three times in a row. A message that lists some of a call's arguments gets read as listing all of them, so it now spells out every one.

### The bracket the parse error cannot name

A language server reports a parse error where the parser gave up — the closing bracket, never the opening one it failed to match. The question worth answering is the one it structurally cannot answer.

In one session, **23 of 29 shell commands were a brace-counting script the model wrote itself**. It then declared the last two errors "parser artifacts from the very long single-line JavaScript content" and stopped. They were not artifacts — `node --check` fails on that file. `check_file` now appends:

```
Delimiter scan:
  the `{` opened at line 98, column 2352 is closed by `)` at line 98, column 2707
  the `(` opened at line 98, column 2348 is closed by `}` at line 98, column 3744
```

The scan skips strings, comments, regex and template literals — the whole difference between it and counting characters. Its language list is deliberately narrow: JSX is excluded, because over 365 known-good `.tsx` files it produced 49 confident and wrong reports, and a false report sends a model to edit a line that was correct. Verified: 1200 known-good files report nothing; the one broken file reports the two crossings above.

### The word "LSP"

A session called an MCP server's `lsp__restart_server` while `code_intel` sat unused — not preferring it for symbol queries, but wanting to restart a language server because it believed the diagnostics were stale. They were not: the error count moved 10 → 8 → 18 → 17 → 15 → 6 across the session, tracking its edits the whole way.

`code_intel` now says it **is** the LSP, for a model searching for that word against a tool literally named `lsp__*`. `check_file` states that its results are live and that there is nothing to restart.

### Also in this download

`Collect-ClineReport.ps1` — for a tester to send a session back for analysis. Run it with no arguments; it collects the newest session's transcript, the Cline output log (which lives four directories deep in `%APPDATA%\Code\logs` and nobody ever finds), a machine description, and settings with credential-shaped fields redacted, into one zip on the Desktop. The README inside states plainly that the transcript contains the contents of every file the model read.

Detail and measurements are in PRs #6 through #35.

## [4.99.11-mann1x] — 2026-08-05

Everything here came out of watching a local qwen3.5 build work on one minified HTML file across four measured sessions. The pattern in every one: the model was not out of ideas, it was reaching for something the tools could not express, and falling back to PowerShell.

Install: download the `.vsix` and run `code --install-extension cline-mann1x-4.99.11.vsix --force`, or use *Extensions → … → Install from VSIX*.

### The editor can say where

- **Line ranges.** `start_line`/`end_line` replace a region outright with no match string. On minified and generated files "the text" is not something a model can retype — a 293-character line copied out of a numbered read came back with the `92 | ` gutter attached and failed to match.
- **Columns.** `start_column`/`end_column` replace characters, and `insert_column` inserts inside a line. This is the unit a diagnostic speaks in (`Line 108, column 385`), and on a 500-character minified line it is the only edit that leaves the rest alone.
- **`occurrence` and `replace_all`** for a match that appears more than once; an ambiguous match now reports the line each occurrence sits on.
- **No-op edits are reported as such.** 19 of 62 successful edits in one session had changed nothing and returned an empty diff, which read as failure and drove retry loops. They now say `No change: line 108 already reads exactly this way … do not retry this edit`.
- **A whole-file write is no longer refused.** It used to be told to "split the edit into smaller tool calls", which a create cannot do. The edit-size limit is also its own number now (16,000) rather than sharing the shell command's 6,000.

### Reading and diagnosing

- **`check_file`** answers "is this file broken?" from the IDE's own language servers, and **`code_intel`** exposes go-to-definition, references and workspace symbols.
- **Diagnostics carry their column**, and when a parse error cascades, the list is prefixed with the structural error that caused it. One unclosed brace produced seventeen errors, sixteen of them noise, with the real one reported last — the model spent many turns editing lines that were never wrong.
- **`read_files` takes `line_numbers: false`**, so text can be copied out of a read and into an edit, and now accepts a path field that carries a bracketed list instead of ENOENT-ing on it.
- **`search_codebase` takes `context_lines` and `max_per_file`.** `--max-count=1` was hard-coded, so "find every call site" reported one and the model went back to grep.

### Context and turns

- **Per-result cap raised to 32k**, configurable in Settings along with a per-turn output-token cap (`num_predict`), both under the Ollama provider.
- **Truncation markers say who truncated and why**, so a gap in a tool result is not read as a gap in the file.
- **A finished turn ends as finished.** A recovered mid-turn error used to leave the task stuck on Retry with the composer disabled; and the "you didn't call a tool" nudge no longer asks a model that has already answered to answer again.

### Prompt templates

A template per model family — claude, qwen, gemma, glm, kimi, deepseek — each written by that model given the prompt it actually receives, with a coverage audit that fails if a tool goes undocumented.

Full detail, with the measurements behind each change, is in PRs #6 through #34.

## [4.99.8-mann1x] — 2026-08-04

A build of Cline 4.1.3 carrying the patches from `v4.99.3-mann1x` plus five more, all aimed at running local models — Ollama in particular — where the stock build mismeasures context, hides feedback the model needs, or ends a run with the work undone.

Versioned `4.99.8` rather than `4.1.3` on purpose: it keeps upstream's extension ID, so your settings, provider config and task history carry over untouched, while sitting above anything upstream will publish for a long time — so auto-update has nothing to offer and cannot silently swap this build back for the marketplace one. The Extensions panel shows it as **Cline (mann1x build)**.

### Install

Download `cline-mann1x-4.99.8.vsix`, then either:

```
code --install-extension cline-mann1x-4.99.8.vsix --force
```

or, in VS Code: Extensions panel → `···` menu → **Install from VSIX…**

Opening the `.vsix` from the file manager does not work — Windows hands that extension to Visual Studio, which is a different product. Reload the window afterwards: the extension host keeps the old build loaded until you do.

To go back to stock: `code --uninstall-extension saoudrizwan.claude-dev`, then reinstall Cline from the marketplace. Task history survives either direction.

### New since 4.99.3

**The output cap that starved itself.** A request's output limit is `contextWindow − estimatedInputTokens − reserve`: a difference of two large numbers, so it carries the estimate's error magnified. Two things made that error uncorrectable. The calibration rejected any measurement above 8 characters per token as broken — but `measureRequestInputChars` counts serialized JSON, where quotes, braces and escapes are characters and rarely tokens, and a large-vocabulary tokenizer runs well past that: Gemma-4 counted 78,138 prompt tokens for 645,803 serialized characters, a ratio of 8.26. Every observation in the session was thrown away, the ratio stayed frozen at a stale 5.07, and the estimate ran 1.7× high. Measured live, the cap walked down 14,695 → 13,221 → 9,828 → … → **60 tokens** over ten turns while the transcript was only 78k of a 128k window. With Ollama it is worse than useless: an effort-level thinking budget is a share of `num_predict`, so the budget came out at 15 tokens, the forced end-of-thinking sequence spliced into a tool call the model had already begun, and the turn died on `expected '{' in tool call` — reported to the user as reaching the output limit. The ceiling now clears what serialized requests actually measure, the provider's token count is kept even when the ratio is rejected (it was freezing the compaction trigger fourteen turns behind), and a remaining-context term below 1,024 tokens is dropped rather than sent.

**Sampling controls for Ollama.** Every parameter the Ollama API accepts, by its wire name, in a collapsed **Advanced** section on the provider: `temperature`, `top_k`, `top_p`, `min_p`, `typical_p`, `repeat_last_n`, `repeat_penalty`, `presence_penalty`, `frequency_penalty`, `seed`, `num_predict`, `num_keep`, `stop`, `think_budget`, `think_budget_message`. Blank means not sent, so the model's own defaults stand. They are merged last on the request, which means an explicit `num_predict` overrides whatever the context arithmetic above would have computed.

**Resume no longer throws the transcript away.** A resumed session starts with no calibration, so the estimator falls back to three characters per token against a measured ~6 for real transcript content. Measured on two consecutive resumes: 237,977 and 261,494 estimated tokens against a 115,200 trigger — both compacted immediately, while the same session had reported 108,099 and 72,995 actual tokens minutes earlier in the previous process. The measurement is already in the transcript, in what the provider counted for turns that already ran; it is now read back before the first request.

**Tasks that would only offer "Resume".** A session's row keeps the pid of the process that owns it, and the reconciler marks a session dead when that pid is gone. Resume never updated it, so every `listSessions` killed the live session it had just started — four sessions in `sessions.db`, all `failed`, each with a dead pid. A non-terminal status write now claims ownership.

**Linter feedback the model never saw.** After an `editor` or `apply_patch` call, the diagnostics VS Code publishes for the files that call touched are diffed against the ones it had before, and anything the edit *introduced* is appended to the tool result — errors and warnings only, capped at 20 per file, and only for files an editor can actually parse (a `.mp3` produces nothing useful to a model). Includes the markdown a state summary is written in, which is where broken formatting usually goes unnoticed.

**The retry nudge is no longer part of the conversation.** The synthetic "your last message contained no tool calls" prompt is now hidden from the visible transcript, where it read as something you had typed.

### From 4.99.3

Context accounting calibrated from what the provider counted; the compaction trigger measuring the request that actually goes out; compaction that could only ever run once per typed prompt; a deterministic fallback when agentic compaction returns nothing; reasoning intent forwarded to the AI SDK with a level when none was named; prior reasoning carried in `thinking` rather than folded into `content`; the `read_files` paging loop that returned empty successes forever; runs that ended with the work undone; and the output cap stated in the system prompt.

### Verifying which build is loaded

```
code --list-extensions --show-versions | findstr claude-dev
```

should report `saoudrizwan.claude-dev@4.99.8`.

## [4.99.3-mann1x] — 2026-08-04

A build of Cline 4.1.3 carrying nine patches aimed at running local models — Ollama in particular — where the stock build mismeasures context, stops compacting, or ends a run with the work undone.

Versioned `4.99.3` rather than `4.1.3` on purpose: it keeps upstream's extension ID, so your settings, provider config and task history carry over untouched, while sitting above anything upstream will publish for a long time — so auto-update has nothing to offer and cannot silently swap this build back for the marketplace one. The Extensions panel shows it as **Cline (mann1x build)**.

### Install

Download `cline-mann1x-4.99.3.vsix`, then either:

```
code --install-extension cline-mann1x-4.99.3.vsix --force
```

or, in VS Code: Extensions panel → `···` menu → **Install from VSIX…**

Opening the `.vsix` from the file manager does not work — Windows hands that extension to Visual Studio, which is a different product.

To go back to stock: `code --uninstall-extension saoudrizwan.claude-dev`, then reinstall Cline from the marketplace. Task history survives either direction.

### What's in it

**Context accounting.** The token estimator is a constant — JSON characters over three, the same divisor for prose, code and base64 — and every downstream decision rides on it. Ollama already returns `prompt_eval_count` on every response and the provider already maps it into `usage.inputTokens`; nothing read it back. It now calibrates the divisor from what the provider actually counted.

**The compaction trigger.** It measured `apiMessages`, which is not the request that goes out. Measured live it ran ~5× the real body — 803,588 characters against 163,772 bytes — and the opposite way once a compaction state exists. It now triggers on the size the provider reported.

**Compaction that stopped working.** After the first pass the transcript reads `[summary, typed prompt, ...tool loop]`, so the prompt sits at index 1 and the prompt-preservation cap pinned the cut there — folding only the summary, which is no progress. An agentic run driven by one typed prompt could be compacted exactly once. Observed: seven consecutive turns with `shouldCompact: true` and no summarizer request, 122 → 134 messages, usable output budget falling 26,538 → 1,232 tokens, turn lost to "Model reached the maximum output token limit". The cut now moves past the prompt and pins it instead, folding at least half of what follows. A ratio rather than a token count, because every absolute threshold here is only as good as the estimator feeding it.

**A fallback when compaction declines.** Agentic compaction needs a working model request to succeed at exactly the moment the context is fullest. When it returns nothing, the deterministic basic strategy now runs instead of skipping.

**Reasoning.** The request's reasoning intent is forwarded to the AI SDK, and a request that asks for reasoning without naming a level gets `medium` on Ollama — the provider whose wire format has a boolean `think` and therefore has to say what a bare "on" means.

**Prior reasoning in the right field.** `ai-sdk-ollama` folds an assistant turn's reasoning into `content`, so every earlier turn's deliberation comes back as something the model said out loud, and renderers show it as answer text. Carried as a bun patch: the defect is in the dependency, and the real home is a PR there. Sending it in `thinking` also leaves retention to the chat template, which is where a model-dependent decision belongs.

**The `read_files` paging loop.** A range starting past EOF returns `{ result: "", success: true }`, which to a model reads as "nothing here yet, try again" — measured as 15 identical calls in a row that no instruction or output budget broke. An empty successful read now says what the emptiness means.

**Runs that ended with the work undone.** A turn with no tool calls ends the run, which fails on models that announce a plan and stop. Measured on gemma4: 7 of 7 replays of one captured request returned text and no tool call. Opt-in at the SDK layer (`completionPolicy.maxNoToolCallNudges`, default off — the contract is deliberate); Cline's own runtime builder opts in at 2, and the counter resets on any turn that does call tools.

**The output cap the model was never told about.** Every request carries a `maxOutputTokens` the provider truncates at, and nothing in the system prompt mentioned it. When no override exists that value is 32,000 — on a 32,768-token model, the entire context window. The prompt now states the cap, and hands back 75% when the cap is effectively the whole window.

### Verifying which build is loaded

Extensions panel shows **Cline (mann1x build)** v4.99.3. From a running session, View → Output → **Cline** logs a line stock has no string for:

```
LOG [SessionFactory] Output budget: cap=32000 contextWindow=65536
```

### Caveats

Test builds, not endorsed by or affiliated with Cline. Each patch is on its own branch for review; `mann1x/integration` is all nine merged. Upstream PRs will follow per the contributing guidelines once these have had real use.
