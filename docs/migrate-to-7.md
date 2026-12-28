# Move a repository from 6.x to Mission Kit 7

**7.0.0 is not released yet.** Until it is, `npx missionkit@7` finds no version and nothing here applies to a 6.x repository.

Mission Kit 7 keeps its files in `.missionkit/` instead of `.cursor/`. `update` does the move. Your plans, memory and HANDOFF go with it, and there is a way back.

## Before you start

1. **Finish or commit your work.** Uncommitted edits are kept, but a clean tree makes the change easy to read.
2. **Merge open branches first, if you can.** A branch cut before the move still writes to `.cursor/`, and merging it later brings files back there.
3. **Close other agent sessions and stop a running queue.** The move waits while another session, a path claim or a queue is active in the repository.
4. **Tell the people who share the repository.** After you push the move, everyone needs version 7. A CLI from 6.37.0 on stops and says so; an older one creates a second `.cursor/` folder.
5. **Update the tools that read the kit folder.** Colony and Night Shift need a version that reads `.missionkit/`; the 7.0.0 release notes name them.

## Move

```bash
npx missionkit@7 update
```

It prints what will move and asks before it writes:

```text
Mission Kit 7 keeps its files in .missionkit/. In /path/to/repository:
  move      93 files from .cursor/ to .missionkit/ (5 plans, 1 memory, 1 HANDOFF, 9 other of the project, 76 of the kit, 1 local state)
  change    kit paths in .claude/commands/agent-kit-onboard.md, ... and 95 more
  stay      .cursor/hooks.json, .cursor/rules/mine.mdc
  copy      .missionkit/local/backups/ keeps every moved file except local state
```

Answer no and nothing changes. With `--yes`, or without a terminal, it prints the same lines and moves without asking.

Each file is compared with its original after the move. Then the same command updates the kit as usual.

## What goes where

| 6.x | 7 |
|---|---|
| `.cursor/plans/`, `memory/`, `HANDOFF.md`, `project-context.md` | same names in `.missionkit/` |
| `.cursor/commands/`, `rules/`, `skills/`, `agents/`, `scripts/`, `hooks/` | same names in `.missionkit/`: the kit's files, and the ones of yours that a coding agent's settings name |
| `.cursor/agent-kit.json` | `.missionkit/manifest.json` |
| `.cursor/context/config.json` | `.missionkit/config.json` |
| `.cursor/context/templates/` | `.missionkit/templates/` |
| logs, claims, caches, backups | `.missionkit/local/`, ignored by Git |

- **Your other files in `.cursor/` stay**, for example your own rules and `mcp.json`.
- **Git history is kept.** Tracked files are moved in the index, and a file that was ignored stays ignored: one that only a rule of your own covered gets its exact line, in `.git/info/exclude` when the rule was not in a committed `.gitignore`. Your rule itself still names `.cursor/`, so change it if new files must match. The ignore rules are in `.missionkit/.gitignore`; the kit's old lines in your root `.gitignore` have no effect any more, and you can delete them once you no longer want to go back.
- **Claude Code, Qwen Code and Codex files** point at the new folder, the shell guard included.

## Two things you change by hand

`update` names them at the end, only when they apply:

- **A Git hook in `.git/hooks/`.** If you copied the kit's `pre-commit` there, change `KIT_DIR=".cursor"` to `KIT_DIR=".missionkit"`. Until then its secret scan does not run.
- **Your files that name a moved path**, such as a CI workflow that calls `.cursor/hooks/pre-commit/check-secrets.sh`.

## Check, then commit

```bash
npx missionkit@7 doctor
git status
```

Commit the move alone, without other work in the same commit.

## Go back

```bash
npx missionkit@7 update --undo-move
```

The files return to `.cursor/` with the plans, memory and HANDOFF as they are now, including what you wrote after the move. When a file has two versions, the other one goes to `replaced/` in the folder of the copies, and the command names it. Use a 6.x version after that: version 7 moves the files again on its next `update`.

## When it stops

| Message | What to do |
|---|---|
| `The move to .missionkit/ waits until nobody else works in this repository` | Close the session or stop the queue it names, then run `update` again |
| `a merge is not finished`, or a rebase, cherry-pick or revert | Finish or abort it |
| `... is a symlink` | Replace the link with the file, or move it out of `.cursor/` |
| `... is a linked worktree or a submodule` | Finish and remove it, or put it outside `.cursor/` with `git worktree move` |
| `the sparse checkout does not hold both folders` | Run `git sparse-checkout add .cursor .missionkit` |
| `... is not in the working tree and Git was told not to look` | Run the command it prints, then restore the file or commit its removal |
| `... is not valid JSON` | Correct the file, for example a merge marker, or delete it |
| `... both exist with different content` | Compare the two files, keep one |
| `This repository has a kit manifest in .cursor/ and in .missionkit/` | Keep the folder with your current HANDOFF and plans, and move the other one away |
| It was interrupted | Run `update` again: it finishes the move. `--undo-move` also works. If a file changed in between and `update` stops on it, use `--undo-move` and start again |
