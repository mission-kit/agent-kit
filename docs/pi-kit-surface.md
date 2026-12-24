# pi kit surface

How a [pi](https://pi.dev) (`pi-coding-agent`) session gets Agent Kit: what pi reads on its own, what the opt-in extension adds, and how approvals work without a question tool.

**Decision:** ADR `.cursor/memory/decisions/2026-11-28_pi-harness-interactive-surface-extension.md`. Verified on pi 1.6.1.

## What pi reads without the extension

pi loads `AGENTS.md` and `CLAUDE.md` from the working folder and its parents in every session, trusted or not. The kit contract therefore already reaches pi. Without the extension a pi session has no kit slash commands, no kit skills and no session-start context (hard rules, HANDOFF excerpt, pending plans).

## What the extension adds

The CLI npm package is also a pi package. It ships one extension, `pi/agent-kit.ts`, listed under the `pi` key of `packages/cli/package.json`. In any folder that belongs to a kit project the extension:

| Surface | Source | Notes |
|---------|--------|-------|
| Slash commands | the kit command directory, as pi prompt templates | Read in place. Nothing is generated or copied into the repository. |
| Skills | the kit skill directories (core, domain, community) | Read in place. Core skills set `disable-model-invocation: true`, so they appear as `/skill:<name>` and not in the model's skill list. |
| Session context | `agent-kit hook session-start --format pi` | Added to the system prompt as a named `agent-kit` section, which pi sends with every turn. It is kept smaller than the Claude Code and Cursor context: the HANDOFF excerpt is capped at 6 KB (12 KB there), the Backlog and Parked plan lists in it are left to the Pending plans index, and the index names the active plan and 12 other open plans, then counts the rest (`agent-kit plan-index` lists them all). |
| Command arguments | the text after a kit slash command | pi drops arguments a template does not reference. The extension passes them to the model as an `ARGUMENTS: ...` message right after the command. |
| Footer | `agent-kit statusline` | The plan in progress, its finished and total to-dos and the run state in color, in pi's footer. Refreshed at session start, after each turn and when pi goes idle. Silent on any failure (an older CLI without `statusline` shows nothing). Not shown in `pi --print`. |
| `/agent-kit [path]` | the given folder (default: pi's working folder) | Re-points the bridge. pi has no `/cd`, and a `cd` in its bash tool does not change pi's folder. Run `/reload` afterwards to load that folder's commands. |

Where the kit lives comes from `agent-kit paths --json`, so the extension does not name the kit's folders. The extension runs only the CLI on PATH, `missionkit` or else `agent-kit`, never code from the repository. A `missionkit` that does not answer `paths --json` as this CLI does is not used.

The extension is fail-open. If the CLI is missing, too old to have `paths`, exits with an error or times out, pi keeps working without kit context and shows one warning. In `pi --print` there is no UI, so that warning is not shown.

Removing the extension leaves the repository unchanged.

## Install

```bash
agent-kit pi install            # user level: pi install npm:@dadado/agent-kit-cli@<this CLI's version>
agent-kit pi install --dry-run  # print the pi command without running it
agent-kit pi remove             # pi remove npm:@dadado/agent-kit-cli
```

- The install is opt-in. `agent-kit install`, `update`, `doctor` and headless ticks never run it.
- It is idempotent. When `pi list` already shows the same version it does nothing, and another configured version is replaced.
- pi installs npm packages in its own folder, outside the Node version manager's prefix, so a Node upgrade does not remove it. `pi update` follows later releases.
- `--local` writes the project's `.pi/settings.json` instead of the user settings. pi loads project packages only after you trust the project. Once that file exists, pi refuses to change it in an untrusted project. Pass `--approve` to let pi make that one change. pi's saved trust is not modified.
- If a standalone `~/.pi/agent/extensions/agent-kit.ts` exists (an older hand-made bridge), the install warns, because both would load.

The extension needs an `agent-kit` CLI that has the `paths` command.

## Launch a run in pi

```bash
agent-kit launch --harness pi            # pi --name <plan> -- /run-plan
agent-kit launch --harness pi --all      # pi --name run-plan-all-<repo> -- /run-plan-all
agent-kit launch --harness pi --dry-run  # print the pi command without starting it
```

- The session is named after the active plan (the HANDOFF `Plan` field), as with Claude Code.
- With the extension in pi's user packages, `/run-plan` is the kit command. Without it, the first prompt points pi at `.cursor/commands/run-plan.md` and the command warns; `pi list` does not show `--local` installs, so ignore the warning if you installed it that way.
- pi has no remote control, so the command prints one line saying so. The run state shows in the footer once the extension of a CLI release with the footer is installed (`agent-kit pi install`).
- Neither the launcher nor the extension runs `/share`, which uploads the session to an external viewer. Run it yourself if you want a share link.

## Approvals (HITL) in pi

pi has no structured question tool. With `--format pi` the session context carries a `Host: pi` section. Wherever a rule, command, skill, `AGENTS.md` or `CLAUDE.md` says to ask through a question tool, the agent prints one line `HITL_GATE: <ask-id> | <label 1> | <label 2> | ...` followed by the same labels as one numbered list, then waits for your answer. Skip or cancel means stop. `/git-prod` never runs without your explicit yes.

## Trust

pi loads a user-level extension in every folder, including folders you have not trusted. The bridge works in any folder that has a kit root. That folder supplies markdown (commands and skills), the same kind of input as the `AGENTS.md` and `CLAUDE.md` that pi already loads there. The bridge never executes code from the folder.

## Harness detection

A process runs inside pi when `PI_CODING_AGENT=true` (or `AI_AGENT=pi`) is in its environment. The kit never infers the harness from the model name: a local Qwen model running in pi is a pi session, not Qwen Code.

## Local models: reasoning effort and budget

Applies to an Omarchy local model served by gufo (provider `omarchy-local`). Checked on pi 1.10.0 and gufo v0.40.0 (flag and field names in its source; the budget values below come from gufo's current server docs).

- **Effort.** pi sends its thinking level as a reasoning effort. omarchy-models generates the pi provider overlay and maps each pi level to the nearest effort the model's chat template accepts (the recipe's `reasoning_efforts`). For Qwen4 35B-A3B, which accepts `low`, `high` and `xhigh`, the generated map is `minimal`/`low` to `low`, `medium`/`high` to `high`, and `xhigh` to `xhigh`, so pi sends no effort the template rejects. The overlay is rewritten whenever the models change, so the kit does not edit it.
- **Lower effort for mechanical turns.** Searches, file listings and benchmark runs rarely need long reasoning. Start pi with `pi --thinking low`, or pin the level on the model (`--model <id>:low`).
- **Token budget.** gufo can also cap reasoning tokens. `--reasoning-budget N` sets the server default (`-1` is unlimited, `0` ends reasoning at once), and a Chat Completions request can send `reasoning_budget_tokens` or the older `thinking_budget_tokens`. The budget is not taken out of `max_tokens`, so leave room for the answer. The server flag is one of the model's server arguments and takes effect when the model starts. Per request, pi sends a budget only when the model's `compat.thinkingTokenBudgetField` is `thinking_budget_tokens` and `thinkingBudgets` sets the budget per level; the generated overlay sets neither, so by default the effort is the only control.

## Not in scope

- pi as a headless tick backend (`agent-kit run-plan`) belongs to plan `colony-local-models-omarchy-panel-2026-11-27` (backend `local`).
- No `.pi/` mirror, no `PI.md` and no generator in consumers.

## Related

- [Claude CLI kit-load](claude-cli-kit-load.md): the Claude Code equivalent (CLAUDE.md, adapters, SessionStart hook)
- [Marketplace](marketplace.md): store and host listings
