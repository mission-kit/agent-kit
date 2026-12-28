# What the shell guard covers

`agent-kit guard shell` checks a shell command before a coding agent runs it and refuses the ones that throw away your work or skip your review. This page lists what it stops, what it lets through, and which layer covers the rest.

The guard is one layer, not a sandbox. Keep branch protection on in your forge and keep your agent's own approval prompts.

## What it denies

The rules are the same in the Grok Build desktop app (through `.cursor/hooks.json`), Claude Code, Qwen Code and Codex.

| Area | Denied | Still allowed |
|------|--------|---------------|
| Uncommitted work | `git checkout -- <path>`, `git restore <path>`, `git reset --hard`, `git clean -fd` | `git switch`, `git restore --staged`, `git stash`, `git reset --keep`, `git clean -n` |
| Protected branches | A push to `main`, `master` or `prod`, also as the current branch, and deleting them on the remote | A push of a working branch |
| Forced push | `--force`, `-f`, a `+` refspec and `--mirror`, on every branch | `--force-with-lease` on a working branch |
| Forced push to a shared branch | `--force-with-lease` to `main`, `master`, `prod`, `staging`, `develop` or `homologacao` | A pull request into that branch |
| Hooks | `git push --no-verify` | `git commit --no-verify` |
| Merges | `gh pr merge` and `glab mr merge` into `main`, `master` or `prod`, or into a base the guard cannot read; `gh pr merge --admin` on any base; merges through `gh api` and `glab api` | A literal `gh pr merge <number>` into another base |

The guard also reads a git command behind `sudo`, `env`, `nohup`, `time`, `timeout`, `nice`, `ionice`, `stdbuf`, `setsid`, `eval` or `xargs`, in `sh -c '…'` and in a substitution such as `x=$(…)`. A push that takes its branches from `xargs` is denied, because the guard cannot see them.

A command that only quotes one of these pushes, such as a commit message, is not denied. Text that mentions a pull request merge is, because the guard cannot always tell it from a merge.

## What it does not cover

| Not covered | What covers it |
|-------------|----------------|
| Other destructive commands: `rm -rf`, `docker compose down -v`, `npm publish`, database commands | Your agent's approval prompts and permission rules |
| Deleting a working branch or a tag, `git stash drop`, a local rebase | The reflog for local branches; branch and tag protection on the forge for remote ones |
| A git command that a script file, an alias or another program starts, such as `find -exec`, `make` or `npm run`. The guard reads the command text only | Branch protection on the forge |
| A branch name the text does not show, such as `git push origin "$BRANCH"` | Branch protection on the forge |
| Commands you type in your own terminal | The hooks in `git-hooks/`, if you installed them, and branch protection |

## When it does not run

The guard fails open: if the CLI or `node` is missing, or the CLI fails, the command goes ahead. In Qwen Code it also needs your approval of the hooks. `agent-kit doctor` reports whether the hooks are active.

In Claude Code, `install --claude` also writes deny rows to `.claude/settings.json`. They work without the CLI and cover pushes to `main` and `master`, forced pushes and hook-skipping pushes. They match text patterns, so they are a backstop, and they also refuse `--force-with-lease`: there, you run that push yourself or delete the rows. The kit writes no such rows for Grok Build or Qwen Code.

## Turning the forced push rule off

Start the harness with `ALLOW_FORCE_PUSH=1` in its environment. A prefix on the command does not count, and pushes to `main`, `master` and `prod` stay denied. Claude Code documents that hooks receive this environment; for Grok Build and Qwen Code this has not been confirmed.

Moving a published `v*` tag has its own switch, `ALLOW_TAG_FORCE=1`: see [git-hooks/README.md](../git-hooks/README.md).

## Check a command yourself

```bash
agent-kit guard shell --command "git push --force origin my-branch"
```

This evaluates the text and runs nothing. The answer is `"permission":"deny"` with the rule and the form to use instead, or `"permission":"allow"`.
