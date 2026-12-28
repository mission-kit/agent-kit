# Claude CLI kit-load pack

Thin markdown adapters so Claude Code CLI (including a session started in Cursor's terminal) can load Agent Kit / Mission Control context without rediscovering the repository. Cursor agents already receive that context via `sessionStart` and always-apply rules. Claude does not.

**Decision:** ADR `.cursor/memory/decisions/2026-08-13_claude-cli-kit-load-bootstrap.md` (thin auto-load `CLAUDE.md` plus manual `/agent-kit` refresh), amended 2026-08-21 to sanction two further opt-in surfaces: a CLI-emitted SessionStart context hook and generated `.claude/commands/*.md` pointer adapters (see `claude-code-consumer-adapters.plan.md`; delivery details for those surfaces live outside this always-on kit-load pack).

This page is the pack contract. The generator in `packages/cli/src/generator/` must emit the snippets below (skip if the target already exists). Docs here are indicative; delivery truth is generator output plus tests.

## Surfaces

| File | Role | Load behavior |
|------|------|----------------|
| `CLAUDE.md` (repository root) | Always-on pointers | Claude Code loads this every session. Keep short. Scanner already treats this path as agent guidance. |
| `.claude/commands/agent-kit.md` | Slash `/agent-kit` | Manual refresh. Frontmatter `disable-model-invocation: true` so it does not auto-inject a second copy of the same pack. |

Do not emit `.claude/CLAUDE.md` as the primary file: the scanner only lists root `CLAUDE.md`.

## Shared SoT (read these; do not duplicate)

The pack points at existing files. It does not copy Cursor rules, hooks, or slash commands into a Claude dialect.

| Pointer | Why |
|---------|-----|
| `AGENTS.md` | Cross-IDE contract |
| `.cursor/project-context.md` | Derived repository facts |
| `.cursor/HANDOFF.md` | Active plan, queue, next to-do (gitignored session state; read when present) |
| `.cursor/commands/` | L0 slash command index (Cursor chat). In Claude Code, treat the filenames as the command catalog and follow the same HITL prose. |
| `.cursor/memory/decisions/` | Accepted tradeoffs |
| `autogit/gitupdate.md` | Staging to production spine |

Use backticked paths in `CLAUDE.md`. Do **not** use Claude `@path` imports for these files: imports expand at launch and would recreate Cursor always-on bulk.

## HITL in Claude Code

Cursor **Ask questions** is an IDE tool. Claude Code in the terminal does not have it.

When a kit command says to Ask, Claude Code must present the **same option labels** as a numbered list, wait for a reply (number, label, or a typed Other), and treat skip/cancel as stop. Interactive CLI confirmations (`agent-kit init`) stay on `@clack/prompts`. Never invent a second confirmation dialect.

`/git-prod` remains explicit operator confirmation. Kit-load must not promote to `main`.

## Readiness

`/agent-kit-onboard` (and `agent-kit doctor`) remain the readiness path. Missing a legacy `onboarded` marker must not block unrelated work. Essential unreadiness: surface the first check and offer onboard. Non-essentials are advisory.

## Non-goals (must appear in the emitted pack)

These lines are part of the generated `CLAUDE.md` so a Claude session does not invent adjacent scope:

- Not multi-IDE generator parity (Windsurf `.windsurfrules` / VS Code instructions). That is Action A7 in [cursor-native-audit.md](cursor-native-audit.md).
- Not opt-in **audits** / external plan review (`docs/external-plan-review.md`, `/plan-external-review`). Session kit-load is not that backend.
- Not a second tick dialect. `agent-kit run-plan --backend claude` is implemented since 2026-09-06 (`packages/cli/src/plan-loop/backends.ts`) and runs the same one-tick contract as `cursor-agent`; session kit-load is still not that runner. Keep this line consistent with the emitted bullet in the canonical `CLAUDE.md` block below.
- Not a Claude copy of Cursor hooks beyond two opt-in CLI-owned, fail-open adapters: SessionStart context (`agent-kit hook session-start --format claude`) and PreToolUse(Bash) guard (`agent-kit guard shell --format claude`, matcher `Bash`, deny JSON on stdout, exit 0; verified in `claude -p` on 2026-10-16, not with `--dangerously-skip-permissions`; it fails open, so the deny rows stay as backstop). Sanctioned by the 2026-08-21 and 2026-09-27 amendments to ADR `2026-08-13_claude-cli-kit-load-bootstrap.md`, mechanism per ADR `2026-07-29_cli-invariants-thin-hook-adapters.md`). Other Cursor hook types (`preCompact`, edit/prompt guards) stay Cursor-only; `.claude/rules/` mirrors of `.cursor/rules` and `.claude/agents/` generated from the registry stay closed. Invariants stay in the CLI; hooks and adapters both stay thin.

## Generator wiring

- Emit on install/personalization **always**, same as `AGENTS.md`, not gated on `detectIde`. Claude CLI inside Cursor is the target.
- Skip each target independently if it already exists (`skipped-customized`).
- Register both paths on `protectedPaths`.
- Call from `applyPersonalization` (install/personalization path).
- Do not add `.claude/` to scanner `CONTEXT_PATHS`; root `CLAUDE.md` is enough for honesty.
- The factory root `CLAUDE.md` is the template plus a "Commit messages" section (no Claude commit trailers), a rule of this repository. Consumer files carried that section until the 2026-12-19 amendment. `agent-kit update` keeps it. `agent-kit update --remove-claude-commit-section` removes it when it is exactly the shipped text and says why when it does not (changed text, symlink, the kit's own repository). `overrides` on `CLAUDE.md` keeps the file untouched, flag included.
- Factory dogfood: commit the same two files in this repository so a Claude Code session here loads the pack without running install.

## Canonical `CLAUDE.md`

```markdown
# Agent Kit (Claude Code)

This repository uses Agent Kit / Mission Control. Before rediscovering the tree, read the shared sources of truth (paths below are pointers; do not treat this file as a second rulebook).

## Read first

1. `AGENTS.md` - cross-IDE contract
2. `.cursor/project-context.md` - verified repository facts (derived; prefer code, tests, SHAs when docs conflict)
3. `.cursor/HANDOFF.md` - if present: active plan, next to-do, queue fields
4. `.cursor/commands/` - slash catalog (Cursor). Follow the same HITL contracts here.

Mid-session refresh: `/agent-kit`.

## HITL

Cursor "Ask questions" is unavailable here: use AskUserQuestion when possible, else print one line `HITL_GATE: <ask-id> | <label 1> | <label 2> | ...` immediately followed by the same labels as one numbered list, one list per message, and WAIT for the answer (ask-id and labels: `.cursor/skills/core/hitl-gates/SKILL.md`). A headless reply arrives as `HITL_REPLY: <ask-id> | operator reply <n> | <label>`; cite that line as the Ask provenance. Skip or cancel means stop. Never `/git-prod` without an explicit operator yes.

## Non-goals

Do not clone other Cursor hooks (Claude gets only the SessionStart context and PreToolUse(Bash) guard hooks; `agent-kit launch` and `agent-kit statusline` are CLI commands, not hooks); never `/git-prod` from a headless tick.
```

## Canonical `.claude/commands/agent-kit.md`

```markdown
---
description: Load Agent Kit session context (HANDOFF, project-context, commands). Manual refresh only.
disable-model-invocation: true
---

Read these files if they exist. Prefer a one-shot ASCII Mission Control snapshot over a plain HANDOFF paraphrase.

1. Run `agent-kit mission-control --once` (or `npx @dadado/agent-kit-cli mission-control --once`) in the project root and paste the stdout frame as the snapshot. Do not start a live loop: Claude Code cannot sustain one across turns.
2. If that command is missing or fails, fall back to reading:
   - `AGENTS.md`
   - `.cursor/project-context.md`
   - `.cursor/HANDOFF.md`
   - The plan file named in HANDOFF `- **Plan:**` under `.cursor/plans/`

If HANDOFF is missing, say so and point at `/agent-kit-onboard` or `/start-project` rather than inventing a plan.

HITL: numbered-list fallback for Ask questions labels. Never `/git-prod` from this skill.

Non-goals: not audits / `/plan-external-review`, not a second tick dialect, not Cursor hook clones beyond the SessionStart and PreToolUse(Bash) adapters, not a continuous TUI loop.
```

## Detected surfaces: command adapters and the SessionStart and PreToolUse hooks

Everything above is always-on kit-load. Two more surfaces are written by `install` when Claude Code is detected (`packages/cli/src/harness/claude-detect.ts`), and kept current by `update` while the manifest lists `claude` ([how the list works](#which-coding-agents-the-kit-writes-for)):

- **Signals:** a `claude` executable on PATH (npm's npx cache does not count), or an entry in `.claude/` other than the kit's own `.claude/commands/agent-kit.md`. The command prints the signal it found.
- **Flags:** `--claude` writes the set without detection; `--no-claude` leaves it out. Both are recorded.
- **Grok Build** reads the same files. When `grok` is on PATH and Claude Code is not detected, `install` writes them and says so in one line. Grok Build loads them only in a folder it trusts (`grok --trust`).
- **Left alone on a detected run:** a `.claude/` path that a symlink takes outside the project (a warning; `--claude` exits 1 instead), and a `.claude/settings.json` you protected in `.cursor/agent-kit.json` yourself (no kit settings ledger present).
- **No signal:** only the kit core is written, the exit code is 0, and one line names the flags.

Decision trail: the 2026-08-21, 2026-12-19 and 2026-12-23 amendments on ADR `2026-08-13_claude-cli-kit-load-bootstrap.md`.

### Which coding agents the kit writes for

`.cursor/agent-kit.json` holds the list in `harnesses`, for example `["claude", "qwen"]`. `[]` means the kit core only.

| Coding agent | Name in the list | Detected by | Files |
|---|---|---|---|
| Claude Code | `claude` | `claude` on PATH, or your own files in `.claude/` | this page |
| Qwen Code | `qwen` | `qwen` on PATH, or your own files in `.qwen/` | [Qwen Code surface](qwen-code-surface.md) |
| Codex | `codex` | `codex` on PATH, or your own files in `.codex/` | [Codex surface](codex-surface.md) |
| Grok Build | none: it reads the Claude Code files | `grok` on PATH, on `install` only | this page |
| pi | none: `agent-kit pi install` adds a package to your own pi settings | `pi` on PATH: `install` prints that command | [pi kit surface](pi-kit-surface.md) |

The flags below work the same for every name in the list.

| You run | Files written | List afterwards |
|---|---|---|
| `install` | the listed ones plus every detected one | the same |
| `install --claude` or `update --claude` (`--claude --qwen` for both) | exactly the named ones | exactly the named ones |
| `install --no-claude` or `update --no-claude` | the others | without `claude` |
| `update` | the listed ones | unchanged |

- With a positive and a negative flag together, the positive one decides.
- `update` does not add a coding agent you installed later. It prints one line with the flag that adds it.
- A coding agent that leaves the list keeps its files; `update` stops refreshing them and says so once. Delete them by hand if you do not want them.
- A manifest from an earlier version has no list. The first `update` builds it from the files the kit wrote and from detection, so that update writes the same files as before. Qwen Code and Codex files are newer than the list: that update only names those agents when it finds them. `update --check` records nothing. `update --all` does not open a branch only to add the list to a repository that is otherwise current.
- Names this version does not know stay in the list, with one line about them.
- `doctor` prints the list, and says when a listed coding agent has no files or when files are there for one that is not listed.

### `.claude/commands/<name>.md` pointer adapters

- Generator: `packages/cli/src/generator/claude-command-adapters.ts` (`generateClaudeCommandAdapters`).
- One adapter per installed `.cursor/commands/*.md` — filename + frontmatter `description:` read from the source, body is a fixed "read the SoT and follow it" pointer plus the same HITL adapter rules as `.claude/commands/agent-kit.md`. No command prose is copied. A command the consumer did not install gets no adapter.
- Reserved: the `agent-kit` name is always skipped — it is the kit-load refresh command above, not a command adapter.
- Overlay, not write-once: `.claude/commands/` is a `CONSUMER_OVERLAY_PREFIXES` entry (`lifecycle/overlay.ts`), sharing the managed-hash ledger with `.cursor/agents|skills|commands`. An adapter that still matches its last-managed body refreshes when the source description changes; a hand-edited adapter is preserved, never clobbered. (Write-once was rejected here: unlike `CLAUDE.md`, each adapter mirrors a live source that can change and the installed command set can grow across updates.)

### Adopting the adapters after install

An `install` that did not detect Claude Code (or ran with `--no-claude`) leaves `.claude/commands/` with only `agent-kit.md`, so `/run-plan`, `/handoff`, `/continue-plan` and the rest are not recognized by Claude Code. Two soft advisories make that visible, and `update --claude` fixes it:

- `agent-kit doctor` prints an advisory when `.claude/` exists and installed kit commands have no `.claude/commands/<name>.md`. It is silent without `.claude/` or without installed commands.
- `agent-kit install` prints one info line under the same condition, in the readiness summary; `--no-claude` silences it.
- `agent-kit update --claude` (or `update` while the manifest lists `claude`) generates the missing adapters (and applies the Claude settings merge). It writes only `.claude/commands/*`, the Claude settings files and the shared managed-hash ledger; it is safe on a dirty working tree, refreshes unedited adapters, preserves hand-edited ones, and never writes through a symlink that leaves the project. It never runs from hooks, cron or the plan loop.

Headless stays available without any adapter: `agent-kit run <command>`, `agent-kit run-plan --backend claude`, `agent-kit run-plan-all`. Decision trail: the 2026-10-01 amendment on ADR `2026-08-13_claude-cli-kit-load-bootstrap.md`.

Boundary with unattended runs: session kit-load never schedules anything. `agent-kit countdown` (fired by your own timer) wraps the same headless lane with `--no-hitl --land-on-gate`, so its `claude` ticks load this pack like any headless tick; the review job (`--job review`) instead runs `claude` with no tools in an empty directory outside the repository, so it loads no project `CLAUDE.md`, only the user-level one. See [the countdown detail](consumer-configuration.md#agent-kit-countdown-detail).

### SessionStart hook (`.claude/settings.json`)

- Generator: `packages/cli/src/generator/claude-session-start-hook.ts` (`writeClaudeSessionStartHook`).
- Idempotent JSON merge into `.claude/settings.json`, touching only `hooks.SessionStart` — every other key and hook type in the file is preserved untouched. A marker substring in the generated command (`hook session-start --format claude`) makes the entry findable for refresh-in-place and prevents duplicates on re-run.
- Command line: `_AGENT_KIT_HOOK_ROOT="${CLAUDE_PROJECT_DIR}"; AGENT_KIT_RUN_FAILURE=; command . "${CLAUDE_PROJECT_DIR}/.cursor/hooks/agent/resolve-agent-kit.sh" 2>/dev/null && resolve_agent_kit && { if command -v run_agent_kit >/dev/null 2>&1; then run_agent_kit hook session-start --format claude; else exec $AGENT_KIT_RESOLVED hook session-start --format claude; fi; }; printf '%s%s' '<degraded-mode text>' "${AGENT_KIT_RUN_FAILURE:+ Cause: $AGENT_KIT_RUN_FAILURE.}"` — reuses the existing L0 resolver ([which CLI the hooks run](#which-cli-the-hooks-run)) rather than a new `.claude/hooks/` script. The hook-private `_AGENT_KIT_HOOK_ROOT` pins the resolver's root to the project, since under `sh -c` its `$0` is the shell rather than the script; the resolver does not read a user's exported `AGENT_KIT_ROOT`, so that variable cannot redirect the Cursor adapters. `run_agent_kit` quotes arguments and runs the CLI: once the CLI answers (exit 0, or any stdout) it prints that stdout byte for byte and exits with the CLI's status, so nothing after it runs. It returns non-zero without an answer when a `packages/cli/dist` CLI or a node shim resolved but `node` is not on `PATH`, or when the CLI exited non-zero with nothing on stdout (a mise shim with no agent-kit for the active Node prints only to stderr), and sets `AGENT_KIT_RUN_FAILURE` to the reason, which names the resolved path. The `exec $AGENT_KIT_RESOLVED` branch only runs for an older resolver without `run_agent_kit`. The trailing `printf` runs when resolution fails or `run_agent_kit` returns non-zero, appends `Cause: <reason>.` when there is one, and the command then exits 0. A failed `exec` itself (the older-resolver branch with a missing binary) exits the shell before `printf`. A command written before the reason existed (`printf '%s' '<degraded-mode text>'`) keeps working with the current resolver and prints the text without a cause until `agent-kit update --claude` refreshes it.
- If an existing `.claude/settings.json` cannot be parsed as JSON, nothing is written — `install` prints the hook entry as copy-paste JSON instead (never guess at repairing a file the kit cannot parse).
- Not `.claude/settings.local.json`: that file is routinely auto-created by Claude Code itself on the first permission approval and is conventionally gitignored, so a skip-if-exists write there would silently no-op for most real users and would not ship as a team default.

### Which CLI the hooks run

The CLI has two binary names: `missionkit`, and `agent-kit`, which is removed in 7.0. The npm package `@dadado/agent-kit-cli` installs both, the package `missionkit` only the first. The hooks work with either one. They take the first of:

1. The executable file named by `MISSIONKIT_HOOK_BIN`. The older name `AGENT_KIT_HOOK_BIN` is read only when `MISSIONKIT_HOOK_BIN` is not set; an empty `MISSIONKIT_HOOK_BIN` turns both off.
2. `node_modules/.bin/missionkit`, then `node_modules/.bin/agent-kit`, in the project.
3. `packages/cli/dist/index.js`, in a checkout of the kit itself.
4. `missionkit`, then `agent-kit`, on PATH.

- A `missionkit` counts only when the first lines of the file name this CLI, so another program with that name does not switch the guard off. If yours is behind a wrapper script of your own, set `MISSIONKIT_HOOK_BIN` to it.
- A version-manager shim (mise, asdf, Volta) names no package. A `missionkit` shim is used when there is no `agent-kit`.
- If the `missionkit` found cannot start, the hooks run `agent-kit` when it is installed too.
- `doctor`, and the check behind the "Hooks are off" notice of `install` and `update --claude`, follow the same steps. A file without the execute bit does not count.

### PreToolUse(Bash) shell guard (`.claude/settings.json`)

What it denies and what it does not cover: [shell-guard.md](shell-guard.md).

- Same merge as the SessionStart hook, touching `hooks.PreToolUse`: one group `{"matcher": "Bash", "hooks": [{"type": "command", "timeout": 10, ...}]}`, found by the marker `guard shell --format claude`. Your own groups are kept; re-runs are idempotent.
- The command runs `agent-kit guard shell --format claude` through the same resolver as above. It reads `tool_input.command` and `cwd` from stdin. A blocked command prints one JSON object with `hookSpecificOutput.permissionDecision: "deny"` and a reason, exit 0; an allowed command prints nothing, with one exception: in a worker, `agent-kit queue worker-context` gets the worker's context and cap as `additionalContext`, without a permission decision. The guard never answers `allow` and never uses exit 2.
- Fail-open: if the CLI cannot be resolved, needs a missing `node`, errors, or exits non-zero with no stdout (a mise shim with no agent-kit for the active Node), stdout stays empty and the exit code is 0, so the tool call proceeds. The SessionStart text says the guard is inactive. The `permissions.deny` rows stay as a backstop. Headless (`claude -p`) enforcement of the hook is still unverified; do not rely on it there.
- `agent-kit doctor` probes the hook (it expects a deny for a force push to `main`) and warns when the resolved CLI is too old or a stale build.
- Merge allow rows: the kit writes none, so your permission mode decides about `gh pr merge` and `glab mr merge` (the default mode asks you). Earlier 6.x versions wrote `Bash(gh pr merge)`, `Bash(gh pr merge *)`, `Bash(glab mr merge)` and `Bash(glab mr merge *)` to `permissions.allow`. `update --claude` (and `install` with Claude Code) removes the ones the ledger below records as written by the kit and prints each removal; other rows stay. If you want such a row, add it after that run: the ledger no longer lists it, so the kit leaves it alone. With or without a row, the guard resolves the PR/MR base and denies a merge into `main`, `master` or `prod`, or into a base it cannot resolve (rule `pr-merge-protected-base`).
- Ledger: `.cursor/agent-kit.claude-settings.json` records the deny rows and hook entries the kit has written, and the merge allow rows of earlier versions until they are removed. Commit it. `install` and `update` add only rows and entries the ledger has not recorded, so a row or hook you delete stays deleted. `update --no-claude` only prints what is missing, and an `update` without `claude` in the list never writes settings or the ledger.
- Symlinks: install and update never write `.claude/settings.json`, `.claude/commands/` or the ledger through a symlink that leaves the project. With `--claude` they exit 1 naming the path; a detected run warns and continues.

### Status line (`.claude/settings.json`, opt-in)

- Written only by `install --claude-statusline` or `update --claude-statusline`: `{"type": "command", "command": "agent-kit statusline", "refreshInterval": 5}` under `statusLine`. Detection and `--claude` never write it.
- `statusLine` is one value, not a merged list: the highest settings level that sets it wins. The kit skips the write, with one line on chaining `agent-kit statusline` from your own command, when `.claude/settings.json`, `.claude/settings.local.json` or `~/.claude/settings.json` already sets it or cannot be parsed.
- The ledger field `statusLineWritten` records the write. Without the flag, `update` only reports a kit entry that is out of date; `doctor` reports a local status line that hides the kit's, a kit entry that replaces your user-level one, and an `agent-kit` missing from PATH. The entry keeps the `agent-kit` name in 6.x: with only `missionkit` on PATH, change its command to `missionkit statusline`; the kit then leaves the entry to you.

### `agent-kit hook session-start --format claude`

- `packages/cli/src/commands/hook.ts` / `packages/cli/src/generator/format-session-start.ts`. `--format cursor` (default) is byte-identical to today's `{"additional_context": "..."}` JSON; `--format claude` emits the same context as plain stdout text — Claude Code's SessionStart hooks inject plain stdout directly, no JSON wrapper needed, so the consumer command needs no `node -e` unwrapper. Fail-open: any internal error degrades to a short diagnostic in the requested format instead of throwing; exit is always 0.

## Related

- Operator path: [Getting Started](getting-started.md#claude-code-cli-session-kit-load)
- ADR `2026-08-13_claude-cli-kit-load-bootstrap.md`
- ADR `2026-07-29_cli-invariants-thin-hook-adapters.md`
- ADR `2026-07-20_optional-claude-code-plan-review.md`
- [External plan review](external-plan-review.md) (audits only)
- [Cursor-native audit](cursor-native-audit.md) Action A7
