# Codex surface

How a [Codex CLI](https://github.com/openai/codex) session gets Agent Kit: the kit's commands as skills, session context and shell guard, as files in your repository, and how approvals work.

Needs an Agent Kit release later than 6.38.1. Checked on Codex CLI 0.179.0 on Linux in a scratch home, against a stand-in server instead of a model: a kit skill reaches the model when you type its name, the session context reaches the model, and a `git push origin main` that the model asks for is denied, also from a subfolder. How well a model follows the skills was not measured. The Codex app and the IDE extension were not checked.

## Install

```bash
npx missionkit@latest install --codex
```

`install` without a flag does the same when it finds Codex: an executable `codex` on your PATH, or your own files in `.codex/`. `--no-codex` leaves the files out. In a repository that already has the kit, run `update --codex`. A flag names the whole list, so with Claude Code too it is `--claude --codex`. The choice is stored and `update` follows it: [which coding agents the kit writes for](claude-cli-kit-load.md#which-coding-agents-the-kit-writes-for).

Then:

1. Put the CLI on your PATH (`npm i -g missionkit`) or in the project. The hooks call it; without it there is no session context and no shell guard.
2. Start `codex` in the repository, trust the folder and approve the project hooks when it asks. Codex asks each person, and again when a hook changes. `codex exec` does not ask: it skips hooks that are not approved, without a message.

The skills work without either step.

## Run a command

Kit commands are skills in Codex. Type `$` where the documentation of the kit shows `/`:

| Documentation | In Codex |
|---|---|
| `/start-project` | `$start-project` |
| `/run-plan` | `$run-plan` |
| `/handoff` | `$handoff` |

## What is written

| File | What it is |
|------|------------|
| `.agents/skills/<name>/SKILL.md` | One short pointer per installed kit command. It tells the agent to read `.cursor/commands/<name>.md`, which stays the source of truth. |
| `.agents/skills/<name>/agents/openai.yaml` | Only for the commands you alone start, such as `git-prod`: Codex does not show them to the model. |
| `.codex/hooks.json` | Two hooks, merged into the file you have: session context (`agent-kit hook session-start --format codex`) and shell guard (`agent-kit guard shell --format codex`). |
| `.cursor/agent-kit.codex-hooks.json` | What the kit wrote into the hooks file, so that a hook you delete stays deleted. |

Commit all of them.

- **Other agents read `.agents/skills/` too.** Grok Build 2.0.13 lists such a skill in place of the Claude Code command with the same name. The pointer text works there as well.
- **Your files stay yours.** The merge adds only its two hooks. It writes no `.codex/config.toml` and sets no permission, sandbox or trust option. A hooks file that is not valid JSON is not touched: the command prints the hooks for you to paste. A path that a symlink takes outside the project is refused. A pointer you edit is kept, and so is a skill of your own.
- **Session context** is the same compact text as in pi and Qwen Code: hard rules, HANDOFF excerpt capped at 6 KB, short plan index, and a `Host: Codex` section for approvals. Codex also loads your `AGENTS.md`.

## Shell guard

The guard checks the shell commands Codex runs with the rules used for the other coding agents: for example, it denies a push to `main` and a forced push to any branch ([full list](shell-guard.md)). It fails open: without your approval of the hooks, without a CLI, or on an error it checks nothing. Keep the sandbox and the approval prompts of Codex on.

## `doctor`

`agent-kit doctor` reads files only and never runs `codex`. It says when the hooks still wait for your approval, when skills are missing or out of date, and when the CLI is missing or too old for the guard. It does not check the approval in a linked worktree, and it does not see that a hook changed after you approved it: Codex asks again in that case.

## Approvals (HITL) in Codex

Codex has a question tool (`request_user_input`), in Plan mode only. In the other modes the agent prints one line `HITL_GATE: <ask-id> | <label 1> | <label 2> | ...` followed by the same labels as one numbered list, then waits for your answer. Skip or cancel means stop. `/git-prod` never runs without your explicit yes.

## Related

- [Qwen Code surface](qwen-code-surface.md) and [pi kit surface](pi-kit-surface.md): the equivalents for those agents
- [Consumer configuration](consumer-configuration.md): Codex as a headless backend (`agent-kit run-plan --backend codex`), which does not need these files
