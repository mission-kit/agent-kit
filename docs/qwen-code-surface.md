# Qwen Code surface

How a [Qwen Code](https://github.com/QwenLM/qwen-code) session gets Agent Kit: the kit's slash commands, session context and shell guard as files in your repository, how to use them with a local model, and how approvals work.

Needs an Agent Kit release later than 6.36.0. Checked on Qwen Code 0.30.8 in a scratch home, without a model: the commands Qwen Code lists, the hooks it reads, and that the session context hook runs in a trusted folder and does not run in one that is not approved. That a denied command is stopped inside a Qwen Code turn follows its hook documentation and was not run.

## Install

```bash
npx missionkit@latest install --qwen
```

`install` without a flag does the same when it finds Qwen Code: an executable `qwen` on your PATH, or your own files in `.qwen/`. `--no-qwen` leaves the files out. In a repository that already has the kit, run `update --qwen`. A flag names the whole list, so with Claude Code too it is `--claude --qwen`. The choice is stored and `update` follows it: [which coding agents the kit writes for](claude-cli-kit-load.md#which-coding-agents-the-kit-writes-for).

Then:

1. Put the CLI on your PATH (`npm i -g missionkit`) or in the project. The hooks call it; without it they do nothing.
2. Start `qwen` in the repository and approve the project hooks when it asks. Qwen Code runs project hooks only after that, or in a folder you trust explicitly. It asks each person, and again when the hooks change.

The commands work without either step.

## What is written

| File | What it is |
|------|------------|
| `.qwen/commands/<name>.md` | One short pointer per installed kit command. It tells the agent to read `.cursor/commands/<name>.md`, which stays the source of truth. |
| `.qwen/settings.json` | Two hooks, merged into the file you have: session context (`agent-kit hook session-start --format qwen`) and shell guard (`agent-kit guard shell --format qwen`). |
| `.cursor/agent-kit.qwen-settings.json` | What the kit wrote into the settings file, so that a hook you delete stays deleted. |

Commit all three.

- **Two names differ.** `/summary` and `/update` are Qwen Code's own commands, and a project command with the same name would replace them. The kit's versions are `/agent-kit-summary` and `/agent-kit-update`. A command of your own in `.cursor/commands/` gets a pointer with its own name, so do not name it like a Qwen Code command (`review`, `plan`, `commit`).
- **No skill files.** Qwen Code lists project skills as slash commands too, so they would only repeat the commands. The kit's skills are read from `.cursor/skills/` when a command names them.
- **Your settings stay yours.** The merge adds only its two hooks and sets no permission, trust or usage-statistics option. A settings file with comments, or one that is not valid JSON, is not touched: the command prints the hooks for you to paste. A `.qwen/` path that a symlink takes outside the project is refused. A pointer you edit is kept.
- **Session context** is the same compact text as in pi: hard rules, HANDOFF excerpt capped at 6 KB, short plan index, and a `Host: Qwen Code` section for approvals.

## Shell guard

The guard checks the shell commands Qwen Code runs (`run_shell_command` and `monitor`) with the rules used for the other coding agents: for example, it denies a push to `main` and a forced push to any branch ([full list](shell-guard.md)). It fails open: without your approval of the hooks, without a CLI, or on an error it checks nothing. For that reason the kit adds no permission row that relies on it. Keep Qwen Code's own approval prompts on.

## `doctor`

`agent-kit doctor` reads files only and never runs `qwen`. It says when the hooks still wait for your approval or the folder is not trusted, when command files are missing or out of date, when the CLI is missing or too old for the guard, and when the user-level `agent-kit` extension loads the same commands a second time (`qwen extensions uninstall agent-kit` removes it).

## Turn off Qwen Code usage statistics

Agent Kit sends no telemetry. Qwen Code collects usage statistics by default. The kit does not change that setting for you. Turn it off in `~/.qwen/settings.json`:

```json
{
  "privacy": { "usageStatisticsEnabled": false }
}
```

Or for one shell: `export QWEN_USAGE_STATISTICS_ENABLED=false`.

## Local model

Qwen Code talks to any OpenAI-compatible server. Example for a server on this machine, in `~/.qwen/settings.json`:

```json
{
  "privacy": { "usageStatisticsEnabled": false },
  "security": { "auth": { "selectedType": "openai" } },
  "model": { "name": "local-model" },
  "modelProviders": {
    "openai": [
      {
        "id": "local-model",
        "name": "Local model",
        "envKey": "LOCAL_MODEL_API_KEY",
        "baseUrl": "http://127.0.0.1:8080/v1",
        "generationConfig": { "contextWindowSize": 131072 }
      }
    ]
  }
}
```

- `id` is the model id the server reports under `/v1/models`, and `contextWindowSize` is the server's real context length.
- `envKey` is the name of an environment variable, not the key. A server without authentication accepts any value: `export LOCAL_MODEL_API_KEY=none`.
- Keep `baseUrl` on `127.0.0.1` so prompts stay on the machine.
- The server must support tool calling, because Qwen Code sends tool definitions with every request. llama.cpp's `llama-server` needs `--jinja` for that.
- A slow local model can take minutes for the first answer.

## Approvals (HITL) in Qwen Code

Where a command or skill asks a question, the agent uses Qwen Code's `ask_user_question` tool when the session offers it. Otherwise it prints one line `HITL_GATE: <ask-id> | <label 1> | <label 2> | ...` followed by the same labels as one numbered list, then waits for your answer. Skip or cancel means stop. `/git-prod` never runs without your explicit yes, and the model cannot start it by itself.

## Harness detection

A process runs inside Qwen Code when `QWEN_CODE_SESSION_ID` is in its environment. Hook processes get `QWEN_PROJECT_DIR` and also `CLAUDE_PROJECT_DIR`, so that variable does not mean Claude Code. The kit never infers the harness from the model name: a Qwen model running in pi is a pi session.

## Not in scope

- Qwen Code as a headless tick backend (`agent-kit run-plan`) or as an `agent-kit launch` harness.
- `QWEN.md`: Qwen Code reads `AGENTS.md` from the project, which already points at the kit.

## Related

- [pi kit surface](pi-kit-surface.md): the pi equivalent
- [Marketplace](marketplace.md): channels, update modes and store packages
