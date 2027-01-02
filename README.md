# Subscriptions for bb

A [bb](https://github.com/get-bb/bb) plugin that runs each thread on the Claude
Code or Codex profile you choose. Use profiles signed in with a subscription.
The plugin [checks the Codex login method](#sign-ins-and-billing) but cannot
guarantee how either client bills a request.

## What it does

- A control beside the message box shows the subscription and what is left of
  its quota. New threads of a project start on the one you chose last there,
  separately for Claude and Codex.
- A thread stays on its subscription once it has run: its history is in that
  subscription's folder. A fork and a child thread take the subscription of the
  thread they come from.
- If the first start fails before bb records a session, you can choose again.
  A fork already has history and keeps its source's subscription.
- A Claude thread can [move](#moving-a-thread) to another Claude subscription.
- A thread that ran before the plugin did, or while it was off, does not start
  until you choose the subscription that holds its history.
- Two settings, each "Refuse" or "Warn, and let me continue":
  - **Folder rules** (default: refuse) — `allow`, `deny` and `deny_remote`.
  - **Low quota** (default: warn) — less is left than `quota_stop`.
- No message is sent, by any agent, while text of a chat could leave the chosen
  subscription [through bb itself](#services-outside-your-subscriptions).
- A warning holds the message and opens a dialog. "Continue anyway" counts until
  the end of that thread. A child thread takes over the answer about quota, but
  not the one about folders.

A thread never starts, whatever the settings, when the subscriptions file is
missing or broken, when no subscription is chosen, when the profile folder is
missing or has changed, or when the thread runs on another machine.

## Moving a thread

Open the control beside the message box, choose another subscription and confirm.
The plugin copies the thread's Claude Code session, with its subagents and stored
tool results, to the profile folder of the other subscription. The next message
runs there, in the same thread.

- The whole conversation goes to another account and falls under its terms. So
  the plugin never moves a thread by itself, however low the quota is.
- The folder rules and the quota of the new subscription apply as for a new thread.
  The file is read again for each move and each message, so a new rule counts at
  once, for threads moved earlier too. When the new subscription has no folder
  rules, the dialog says so.
- The rules judge the folders the thread works in, not what the agent read
  elsewhere or what you pasted.
- The first message after a move reads the whole history again, mostly outside
  the prompt cache, and that counts against the new quota.
- Hidden reasoning of earlier turns does not carry over; messages and tool
  results do.
- The original stays in the old folder. Moving back brings the newer history
  along; whatever the copy there holds beyond it is kept beside it, in a file or
  folder named `….before-move-<time>`.
- The plugin prepares the copy in the source profile and checks again that the
  thread is idle and has no background tasks before writing to the destination.
  A failure or interruption after that check can leave a partial or complete
  copy there. Check the subscription shown in bb before sending again.
- After "clear context" there is nothing to move: just choose.
- For a moved thread the plugin sets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`.
  Without it Claude Code refuses a session that began on another account.

Codex threads stay where they are: whether Codex can continue a session of
another account is not tested.

## Claude in a live session

The plugin adds an agent of its own, "Claude (live session)". bb's own Claude Code
agent stays beside it and runs Claude through the Agent SDK. This one starts an
ordinary background session, `claude --bg`, and talks to it through a small Claude
Code plugin inside it ([claude-plugin](claude-plugin)).

- The answer comes as it is written; commands are shown with their results.
- A message sent while Claude works joins the turn after the command under way.
- If the connection restarts before Claude confirms a message, bb warns you and
  does not send it again. Check what Claude did before you resend it.
- Stopping ends the turn. Commands and helpers (subagents) that Claude started go on,
  and Claude answers by itself when they end. A helper goes on using up the limit.
- Each helper stands in bb's list of background agents above the message box and can be
  stopped there. That costs no request: Claude learns of it with your next message.
  One that is at work when bb quits goes on when the thread is opened again.
- Permission prompts and questions appear in bb. Claude Code itself decides what needs one:
  it edits files and runs some harmless commands without asking. With full access Claude Code runs
  in its `bypassPermissions` mode, which you have to have accepted once in Claude
  Code. Deny rules hold in every mode.
  After a no, bb can show a note in place of a part of the answer that repeats the call: Claude Code
  does not always let a plugin pass it on.
- A thread keeps its original access and list of forbidden tools. Start a new
  thread to change either. For older threads without a record of these settings,
  bb cannot check which restrictions Claude kept. It only resumes them if you
  already chose full access with no forbidden tools.
- When bb quits, the session is stopped. The next message continues it with the same
  history. After a crash of bb the session works on unseen until you open the thread; then
  it is stopped with its commands and helpers, and the thread goes on from its history.
- It uses the subscription chosen for the thread and does not start without one.

Not there yet: images, moving to another subscription, changing the access of a
thread, compaction, forks, and what a helper does while it works. Claude Code asks a
small model for a label of each background session, so there are a few short requests
beside the conversation. Whether such a session uses up the limit more slowly than the
Agent SDK has not been measured.

The folder has to be trusted in Claude Code on the subscription of the thread. Otherwise the thread does not start, and
its error names the command to run once: `cd <folder> && CLAUDE_CONFIG_DIR=<profile> claude`.

## Which Claude Code and Codex run

Claude threads, live or not, run the Claude Code that the Claude desktop app keeps for itself, and Codex threads
the Codex of the ChatGPT app. So bb and the apps use one version, also when the terminal has another.
A live thread runs a copy of it, kept in the plugin's data folder as long as something runs from it: the app deletes its
old version at each update, and the background sessions of Claude Code may end when their program is deleted.
Without the app, the program on `PATH` runs; an update that replaces that file can have the same effect. For live threads, `BB_CLAUDE_CODE_EXECUTABLE` names another one.

## Services outside your subscriptions

bb writes chat titles and commit messages and turns speech into text with "AI services". On "Automatic", its
default, it takes any service it finds: bb's own cloud once you sign in, or its own use of the default ChatGPT sign-in,
whatever subscription the thread runs on. The first message of a new chat goes there.

So the plugin refuses every message, for every agent, while

- one of bb's plugins `bb-ai`, `bb-account`, `connect` or `account-pool` is on, or
- titles, commit messages or voice input are set to anything but "Off" or a plugin you listed under "Services on this computer".

A row above the message box names what is open, and one button turns it all off. bb asks the plugin before it creates
the chat, so a refused first message reaches no service. To use these services anyway, choose "Allow them" in the
settings of the plugin.

The plugin checks when a message is sent. It does not stop a commit message or a recording that you ask for after you
turned such a service on, and it knows nothing about what other plugins send.
"Send now" on a waiting message skips bb's check: Claude and Codex then get no sign-in, but another agent runs.

## Sign-ins and billing

The plugin clears these variables for both thread launches and probes such as
listing models.

- **Claude Code**, including live sessions, gets empty `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`. The plugin does not
  check how Claude Code signs in or whether the profile uses API billing.
- **Codex** gets empty `CODEX_API_KEY` and `OPENAI_API_KEY`. The plugin runs
  `codex login status` with the profile's `CODEX_HOME`, using the ChatGPT app's
  program when available and otherwise the one on `PATH`. It never reads the
  sign-in file. A reported API key blocks the profile. A ChatGPT login passes.
  An unknown answer, failure or one-second timeout allows the turn with a
  warning in bb. Results are shared for ten seconds, so a change of login may
  take that long to register.

These checks do not verify a paid plan, who owns the account, or other ways
the client can get credentials from its settings.

## Subscriptions file

The plugin reads `~/.config/mothership/subscriptions.ini` and never writes it. The
file is shared with mothership, a command-line tool that is not public; the plugin
works without it:

```ini
[subscription one]
client = claude
profile = ~/.claude-one
purpose = Main work
deny = ~/private
quota_threshold = 20
quota_stop = 5

[subscription two]
client = codex
profile = ~/.codex-two
```

Without `profile` the client's default folder is used. A thread keeps both the
profile value and the folder it points to. Setting `profile = ~/.claude` and
leaving it out can select different sign-ins. Older records kept only the
folder, so the first successful check pins the current sign-in.

The plugin checks the names of `[rule NAME]`, `[worker NAME]`,
`[worker-defaults]` and `[worker-skills]` but ignores their contents.
Missing worker bundles do not stop bb.

Quotas come from
`mothership agent limits`. The last answer counts
until its reset. When there is none (the command is missing, fails, or takes more
than eight seconds the first time), the quota is unknown and does not hold a
thread.

## Install

Needs bb 0.52 or newer, on macOS or Linux.

```sh
npm install
npx bb plugin install .
```

## Limits to know

- bb 0.52 ignores an error from a plugin when it asks for a thread's environment,
  and would go on with the default sign-in. So for a refused turn the plugin
  answers with a profile folder that cannot exist (`/dev/null/refused`). The
  client then says "Not logged in", and the reason stands above the message box.
- When the very first message of a thread is refused after "Send now", later ones
  fail with "No conversation found". Clear the thread's context
  (`bb thread clear <id>`): there is no history to lose.
- When the plugin is disabled or fails to load, bb uses the default sign-in, and
  no folder rule is checked. To make bb refuse instead, give it a folder that
  cannot exist; the plugin's own answer wins over it:

  ```sh
  printf /dev/null/refused | bb machine env set CLAUDE_CONFIG_DIR
  printf /dev/null/refused | bb machine env set CODEX_HOME
  ```

  Without a thread, for example to list models, bb gets the first subscription
  of the file. `claude` and `codex` started by hand in a bb terminal then have no sign-in
  either, unless you set the variable there.
- If another plugin sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, bb keeps the value
  of the plugin it loaded first.
- bb cannot distinguish "Send now" on a held message from an edit, a compaction
  or a cleared goal. Any of them can pass the warning once. Only "Continue
  anyway" in the plugin remembers the answer for the rest of the thread.
- An edit or a compaction waits at most 1.5 seconds for the quota. Right after bb
  starts it can go through before a low quota is known.

## Development

```sh
npm test
npm run test:live   # starts the real Claude Code against a stand-in for Anthropic, without a subscription
npm run typecheck
npm run build
```

### When Claude Code is updated

A live thread depends on the plugin interface of Claude Code, which changes between versions.

- CI runs the live tests with the last version in `src/live/checked.json` and with the newest one on npm,
  also every six hours without a change here. GitHub stops such scheduled runs after 60 days without activity in the repository.
- `npm run test:live` on your machine takes the Claude Code of the desktop app. Run it there too: settings that
  your organization manages change how permission prompts reach the plugin, and CI has none.
- `CLAUDE_BEFORE=/path/to/an/older/claude npm run test:live` also updates Claude Code under a running thread.
- A thread says once when its version is not in `src/live/checked.json`. After the tests pass, add the version there.

`test/parity.test.ts` compares the file reader and the folder rules with
mothership's own code, so it runs only on the author's machine. It looks in `~/PersonalProjects/mothership`, or in
`MOTHERSHIP_SCRIPTS`, and is skipped when neither is there.
