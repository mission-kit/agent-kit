# Server-side staging merge

By default `/git-staging` asks you to merge each PR into `staging`. On GitHub you can let the server do it: the agent adds the label `staging-ready`, and a workflow in your repository merges the PR once its checks are green.

This is opt-in. `install` and `update` never write the workflow, and `doctor` never changes your repository settings.

**State of the evidence:** the merge conditions have unit tests. The workflow has not yet merged a PR end to end in the kit's own repository. Try it with one small PR first.

## What it does

- It looks at every open PR into `staging` that has the label `staging-ready`.
- It merges a PR only when it is not a draft, its branch is in the same repository, and the newest run of each required check on its head commit is `success`.
- When a PR is behind `staging`, it updates the branch and waits for the checks to run again.
- It squash-merges one PR per run and writes the merge commit SHA as a comment.
- It never merges into another branch. The branch name is a constant in the script.

The workflow uses a GitHub App token because a merge made with the default `GITHUB_TOKEN` starts no other workflow, so your CI would not run on `staging` after the merge.

## Set it up

1. **Protect the branches.** In Settings > Rules > Rulesets, require a pull request and your CI checks for `staging` and `main`. The App gets no bypass, so the ruleset still holds if the script is wrong. `agent-kit doctor` warns when the default branch or `main` has no protection.
2. **Create a GitHub App** (Settings > Developer settings > GitHub Apps) with the repository permissions Contents: read and write, and Pull requests: read and write. It needs no webhook. Install it on this repository only, and generate a private key.
3. **Create the Environment** `staging-merge` (Settings > Environments). Limit its deployment branches to your default branch, and add the private key as the environment secret `STAGING_MERGE_APP_PRIVATE_KEY`.
4. **Copy the two files** from [`docs/templates/staging-merge/`](templates/staging-merge/):
   - `staging-merge.yml` to `.github/workflows/staging-merge.yml`. Set `workflows:` to the names of the workflows that run your required checks.
   - `staging-merge.mjs` to `scripts/staging-merge.mjs`. Set `REQUIRED_CHECKS` to the names of your required checks.
5. **Bring both files to the default branch.** GitHub runs this workflow only from there.
6. **Create the label** `staging-ready`.
7. **Turn it on:** add the repository variable `STAGING_MERGE_APP_CLIENT_ID` with the client ID of the App (Settings > Secrets and variables > Actions > Variables).

In a private repository, Environments and rulesets need a paid GitHub plan.

To see what the script would do without changing anything, run it with a token that can read the repository:

```bash
READ_TOKEN="$(gh auth token)" node scripts/staging-merge.mjs --repo <owner>/<name> --dry-run
```

To turn it off, delete the variable and the workflow file. `/git-staging` then asks you again, and `agent-kit doctor` says so.

## How `/git-staging` decides

The routine uses the label only when the workflow is on the default branch, enabled in Actions, and the variable is set. When it cannot read one of them, it asks you to merge. The signature, identity, lint and check gates run before the label in both cases.

An unattended run with no server merge leaves the PR open and notes in `.cursor/HANDOFF.md` that the merge is owed.

## Limits

- The label is a request, not an approval. Someone with the triage role can add a label but cannot merge, so with this workflow that person can start a merge of a branch in your repository with green checks.
- A commit pushed after the label keeps the label. The checks run again, but the gates of the agent do not. Add the label after the last push.
- A PR that changes `.github/workflows/` may be refused, because the App has no permission for workflow files. Merge that PR yourself.

## GitLab

There is no server merge for GitLab. `/git-staging` opens the MR and asks you to merge it.
