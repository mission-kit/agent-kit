# 2.0.13 — 2026-12-04

## Features

- **Tables** copied from Grok now paste as formatted tables into Outlook, Teams, and other apps that accept HTML.

## Bug Fixes

- **`/model`** shows newly added models when you open it, even if the cached list is a few minutes old.
- **`grok inspect`** and **`grok mcp doctor`** now name servers from `~/.cursor/mcp.json` or a project's `.cursor/mcp.json`, and doctor quotes a working `--trust` command.
- **Prompts queued behind a running turn in Grok Build 2.0** show again after the session list has stopped updating.
- **Send Now** in Grok Build 2.0 no longer drops a message sent into a running goal when that round ends first.
- **`grok -p <prompt> -c`** in Grok Build 2.0 suggests `--fork-session` when that session is already open in another Grok.
- **A failed start in Grok Build 2.0** names the Node binary it cannot run, instead of telling you to install Node.
- **Session list** in Grok Build 2.0 puts an unopened `--fork-session` copy after its source, and `--continue` opens the source.
- **`grok usage`** in Grok Build 2.0, on a session opened from a `/btw` answer, includes the usage from the source session.
- **A typed `/compact` in Grok Build 2.0** shows as a prompt row again when the session is reloaded.
- **A `/compact` typed right after `/rewind` in Grok Build 2.0** still shows that prompt row after a reload.
- **A full session copy in Grok Build 2.0** (`--fork-session`, or a `/btw` opened as its own session) keeps a typed `/compact` prompt row.

# 2.0.12 — 2026-12-03

## Bug Fixes

- **Right or `e`** on a folded `/btw` row after scrolling brings the answer into view.
- **A collapsed shell command** no longer shows a separate link row. Open the command to copy or open a link in its output.
- **Reading saved session details in Grok Build 2.0** no longer stalls the session when that read is slow.
- **Opening a `/btw` answer as its own session in Grok Build 2.0** keeps images, attached files, and code citations from the source prompts.
- **A failed start in Grok Build 2.0** names the missing working folder when that is why it cannot find Node.
- **A second `/compact` in Grok Build 2.0** is refused when the first is still waiting after its turn has ended, and the command returns to the composer.
- **`/rewind` in Grok Build 2.0** does not open its list when the session is still busy as the turn settles.
- **Deleting a queued upgrade retry with `x`** also removes the Retrying line from the transcript.
- **`/context` in Grok Build 2.0** keeps its turn count after a reload when a reconnect missed the start of the turn that carried a `/rewind`.
- **After a reconnect in Grok Build 2.0**, a row you selected stays selected when the reconnect finishes.
- **A prompt given back unsent in Grok Build 2.0** because the send was refused, or after a model switch that does not fit, keeps its literal mark.
- **`/compact` in Grok Build 2.0** keeps its start and result lines in place after a reload, including in minimal mode.

# 2.0.11 — 2026-12-02

## Features

- **Plugin install failures** explain when git is missing, and that you should install git and restart Grok.

## Bug Fixes

- **Sign-in in Grok Build 2.0** shows why the account was refused, and tells you to run `/login` with another account.
- **Send Now during a running goal in Grok Build 2.0** drops a recap that would leave that message out.
- **`/context` in Grok Build 2.0** updates its turn count after a rewind even when that rewind's turn start was not shown.
- **A failed start in Grok Build 2.0** no longer repeats the same system error twice.
- **The MCP startup chip** is no longer shown in the top row. `/mcps` still lists each server.
- **A prompt given back unsent in Grok Build 2.0** from a steer or Send Now keeps its literal mark, so the next send does not treat it as a command.
- **`/rewind` in Grok Build 2.0** no longer preselects the point that moved into a steer row that disappeared.
- **`/context` in Grok Build 2.0** no longer counts a prompt that an exit left unfinished.
- **Closing the session picker in Grok Build 2.0** stops its search, so the next search is not held up by the closed one.
- **Canceling a queued retry** after a subscription upgrade also removes the Retrying line from the transcript.
- **A `/compact` during a turn in Grok Build 2.0** still shows its rows after a reconnect.
- **On Windows, a failed start of Grok Build 2.0** stops as soon as it cannot read the service, instead of waiting out the startup deadline.
- **Cursor CLI chat lookup** treats a symlink under a chat id as no chat.
- **`/rewind` in Grok Build 2.0** no longer preselects a later steer when the steers above it disappear together.
- **The installer** prints one short line on success. Download progress, warnings, and errors still print.
- **A `/plugins` action that fails after its window closes** leaves a notice in the transcript. A failed plugin auto-update is reported as well.
- **An Execute script whose runtime is killed** while it writes an answer stops that script and its running command. Queued calls still run, and the next Execute says that earlier bindings are gone.

# 2.0.10 — 2026-12-02

## Features

- **`.cursor/rules/*.mdc` files** load by their frontmatter (`alwaysApply`, `globs`, and `description`).

## Bug Fixes

- **`/context` in Grok Build 2.0** lists the AGENTS.md and project rules files the session loaded.
- **A queued prompt in Grok Build 2.0** opens on its own page when its turn starts, with that prompt at the top.
- **A failed start with exit status 127** explains that the shell could not find or start the command.
- **After a reconnect in Grok Build 2.0, a held rewind** no longer leaves the wrong row selected or off the page.
- **A fork into a new worktree in Grok Build 2.0** keeps images, attached files, and code citations from the source prompts.
- **Transcript** no longer shows a stray 'Retrying' line after an incompatible model switch returns a queued prompt.
- **`/rewind`** no longer selects the wrong point when a steer row disappears during turn cancellation.
- **Forking a session with very large attachments in Grok Build 2.0** no longer fails in the UI while the fork is still created.
- **`/compact` in Grok Build 2.0** is refused while a compaction is already queued, and the command returns to the composer.
- **On the dashboard, `+ N more`** shows the next 8 rows. When every row is visible, the line reads `show fewer`.
