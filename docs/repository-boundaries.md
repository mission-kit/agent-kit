# Repository boundaries (local × Git × npm)

Agent Kit separates session state from product code. Session scratch stays off remotes; the public remote and the npm package only carry product code and documentation.

**Target topology:** See [topology-private-public.md](topology-private-public.md) for the complete private/public/paid topology and the registry route.

## Cheat sheet: three layers

Mental shorthand: **local = scratch · private = factory · public = storefront · sync = truck** (the truck never loads scratch).

| Layer | What lives here | Git? | Sync to public? |
|-------|-----------------|------|-----------------|
| **Local scratch** | `HANDOFF.md`, `.cursor/plans/**/*.plan.md`, active context packs, `.env`, `.cursor/mcp.json`, personal notes | gitignored / never tracked | **Never** (gitignore + CI guard + sync prohibit) |
| **Private repo** (`origin` → `agent-kit-dev`) | CLI, registry, sync tooling, docs, dogfood `.cursor/memory/`, `dogfood/` analysis | staging → prod | Only **allowlist** paths in `scripts/public-sync.manifest` |
| **Public repo** (`public` / community → `agent-kit`) | Product surface: registry copy, docs consumers need, L0 samples, LICENSE/README | PRs → `main` | N/A (destination) |

```text
Local scratch ──✗──► Private Git (factory) ──allowlist+guards──► Public (storefront)
```

**Quick checks on a maintainer clone**

1. Remotes: `origin` = `agent-kit-startup/agent-kit-dev`, optional `public` = `mission-kit/agent-kit`.
2. `git check-ignore -v .cursor/HANDOFF.md` and a `.cursor/plans/*.plan.md` file both match `.gitignore`.
3. `.cursor/memory/**` may be tracked on **private** for kit dogfood; it must stay out of public sync (`!.cursor/memory/**` in the manifest + prohibit patterns in `sync-public.mjs`). Consumer projects keep memory local-only.

Do not `git add -f` session paths. Maintainer changes, to the registry too, start on **private**; an outside PR opens on **public** and is applied in private ([External contributions](#external-contributions)). See [topology-private-public.md](topology-private-public.md).

## Repositories (canonical)

| Role | Repository | Git remote | Notes |
|------|------------|------------|-------|
| **Private** | [agent-kit-startup/agent-kit-dev](https://github.com/agent-kit-startup/agent-kit-dev) | `origin` | Core product SoT (CLI, registry, feats, sync). |
| **Public** | [mission-kit/agent-kit](https://github.com/mission-kit/agent-kit) | sync / community PRs | Allowlist mirror + contribution surface. |
| **npm** | `@dadado/agent-kit-cli` | Publish on the public `v*` tag: public tag CI with npm trusted publishing (OIDC, provenance), no token (ADR `2026-10-26_npm-publish-from-public-repo-oidc-provenance`). No token fallback: v6.11.0 was the first tag published this way | Dist only |

## Flow: `git staging` → `git prod` → public

1. **`git staging`** - PR to `staging` on the **private** repo (`agent-kit-dev`). Everything committed goes to private.
2. **`git prod`** - `staging` → `main` on **private**; push `origin main`; create/push annotated vX.Y.Z tag when absent.
3. **Automatic triggers** - Annotated `v*` tags on the **private** repo (`agent-kit-startup/agent-kit-dev`) trigger `sync-public` (needs the public-sync GitHub App; fails loud when its variable or key is missing), `sync-landing` and `publish-engine`. `publish-npm` runs on the public `v*` tag that `sync-public` creates, on a GitHub-hosted runner with npm trusted publishing and provenance, gated by a public `v*` tag ruleset (ADR `2026-10-26_npm-publish-from-public-repo-oidc-provenance`); it fails when the tag does not name the CLI version and skips a version already on npm. The one-tag `NPM_TOKEN` cutover fallback (private dispatch `publish-npm-token-fallback`) was removed after v6.11.0 published with provenance; a failed public `publish-npm` is fixed and re-run on the same tag. The same workflow file is mirrored to the public storefront; the private jobs run only on the private-origin allowlist (`github.repository == 'agent-kit-startup/agent-kit-dev'`), so public tag CI does not fail on missing private-only secrets. `vars.PUBLIC_REPO_URL` redirects the sync target for both `git push` and `gh --repo` (slug derived from the URL). When that URL var is unset, `PUBLIC_REPO_SLUG` may override the `gh --repo` slug; when both are set, URL wins (stderr warning). The same stderr warning fires when `PUBLIC_REPO_SLUG` diverges from a slug derivable from `--url` or the configured `public` remote. Neither overrides that job-level `if`.
4. **Public sync PR** - Creates semantic PR body (Summary + public CHANGELOG excerpt + source SHA) against public `main`. The copied `CHANGELOG.md` and GitHub Release notes are the stripped public excerpt, not the private-full developer log.
5. **Squash merge** - After public `build` is green, the job squash-merges. Protect main still requires one review and has auto-merge off, so a plain squash is retried with the Admin bypass. The job fails if public `main` did not move. Set `PUBLIC_SYNC_AUTO_MERGE=false` to leave the PR for a manual squash.
6. **Public GitHub Release** - After the sync PR merges, sync creates/updates a public GitHub Release `vX.Y.Z` (public excerpt notes; Latest badge). The version is the one of `packages/cli/package.json`, and a tag run with another tag name stops before any public change. When the Release cannot be created the job fails, and running it again creates it. A manual sync of a commit whose version has no private tag moves the public branch without a Release. Opt out with `PUBLIC_SYNC_CREATE_RELEASE=false`. Git tags alone do not move the Releases sidebar. Landing product notes are a separate short blurb (`node scripts/public-changelog.mjs --version X.Y.Z --blurb` into `pnpm landing:update-release`), not a `## [x.y.z]` dump.
7. **Fallback** (manual dispatch): `pnpm git:trigger-public-sync` or *workflow_dispatch* in Actions when tag-based trigger is insufficient. Dispatch `sync_public` from `main` or a `v*` tag: once the `public-sync` Environment has its deployment rule, a run from any other ref does not reach a runner.

**Prerelease tags** (`v7.0.0-rc.1`): `sync-public` targets the public branch `next`, never `main`, because installed kits update from public `main`. `scripts/sync-public.mjs` refuses a prerelease for `main` and a release for `next`. The public tag and Release are named `next-v7.0.0-rc.1` (`scripts/release-names.mjs`), marked as a prerelease, and do not become Latest. The private tag stays `v7.0.0-rc.1`. npm gets the version under the `next` dist-tag (`npx @dadado/agent-kit-cli@next`), and `latest` does not move. `sync-landing`, `deploy-mcp`, `publish-mcp-registry` and `listing-drift` do not run. The Oligarchy engine is not published either. The public branch `next` has to exist before the first prerelease tag: the operator creates it once from public `main`.

A prerelease CLI installs the files of `next`, and the first release CLI that updates the repository goes back to `main`. The update check of this version never offers a prerelease. Versions up to 6.38.1 read a public tag `v7.0.0-rc.1` as release `7.0.0` and announce it (measured with the 6.38.1 code). They read no version in `next-v7.0.0-rc.1`, which is why the public tag has that name.

**Tag ruleset, once, before the first prerelease (operator).** In the public repository: Settings, Rules, Rulesets, `Protect release tags`, Target tags, Add target, Include by pattern, `next-v*`, Save. Without it a `next-v*` tag can be moved or deleted. Check with `gh api repos/mission-kit/agent-kit/rulesets/<id> --jq .conditions.ref_name.include`: it lists `refs/tags/v*` and `refs/tags/next-v*`.

**An older line.** npm `latest` never goes back. A version lower than the one under `latest` is published under the tag of its major version (`6.39.1` after `7.0.0` gets `v6-latest`: `npx @dadado/agent-kit-cli@v6-latest`), and the publish stops when npm does not say what `latest` is. The commit of that tag needs `scripts/release-names.mjs` and this workflow. `sync-public` refuses to replace a public branch with an older version, so a 6.x fix after 7.0.0 also needs a public branch of its own, which does not exist yet.

Without the public-sync GitHub App on the **private** GitHub repo (repository variable `PUBLIC_SYNC_APP_CLIENT_ID` and the `PUBLIC_SYNC_APP_PRIVATE_KEY` secret in the `public-sync` Environment), tag and manual public-sync jobs **fail loudly** before any public change (visible Actions error naming what is missing). There is no PAT fallback. Do not configure the App key on the **public** storefront; public tag runs skip `sync-public` and run `publish-npm` through OIDC, which needs no secret.

### Public launch checklist

1. Ensure the public repository is empty (no initial README if you want history only from first sync).
2. Set up the public-sync GitHub App (see **Public-sync GitHub App** below) on the private repo only. It is the only public repo credential the sync accepts.
3. Optional: `git remote add public https://github.com/mission-kit/agent-kit.git` in the clone for local tests.
4. Run sync: `v*` tag or *workflow_dispatch* per the workflow.
5. README, license, and PR policy on the **public** repository (external issues/PRs; sensitive patches only on private).

## Two remotes - private and public

**Topology phases:** See [topology-private-public.md](topology-private-public.md) for Phase A/B/C definitions and current status.

| Surface | What goes in | What stays out |
|---------|--------------|----------------|
| **Local working tree** | Cursor plans, `HANDOFF.md`, active context packs, secrets | Anything that must never leave the machine |
| **Private repo** | CLI, registry, feats, sync scripts, dogfood memory | Session HANDOFF/plans (gitignored) |
| **Public repo** | Allowlist (`scripts/public-sync.manifest`), registry included | Session state, credentials, private memory, private-only tooling |
| **npm (`@dadado/agent-kit-cli`)** | Only `packages/cli/dist` (`files` in `package.json`) | Monorepo templates and `.cursor/` are not in the tarball |

Before the first publish or any new registry version, follow [npm-publish-checklist.md](npm-publish-checklist.md) (explicit human approval required).

### How sync works

1. **Manifest** - `scripts/public-sync.manifest` lists allowed globs (positive allowlist).
2. **Script** - `scripts/sync-public.mjs` reads the manifest, filters `git ls-files`, checks no forbidden path slipped through, stops when public `registry/` has content that the factory never had, and opens an append-only PR against public `main` (default). Head branch is semantic (`sync/vX.Y.Z-<shortsha>`); re-runs update the same head and close superseded `sync/*` PRs. `--direct` is migration-only; `--force-snapshot` rewrites public history. See [public-launch.md](public-launch.md).
3. **CI** - the `sync-public` job in `.github/workflows/ci.yml` runs the script on `v*` tags or via `workflow_dispatch` (no `run_id` branch names).

### Required CI secrets (on the private `agent-kit-dev` repository)

| Secret | Purpose |
|--------|---------|
| `PUBLIC_SYNC_APP_PRIVATE_KEY` | Private key of the public-sync GitHub App, stored in the `public-sync` **Environment**, not at repo level (the secret-lifetime preflight blocks a repo-level copy). Used with the repository **variable** `PUBLIC_SYNC_APP_CLIENT_ID`; when that variable is set, `sync-public` and `publish-engine` mint a one-hour installation token per run; both jobs fail before any public change when either is missing. |

**Public-sync GitHub App (the only sync credential):** an installation token is minted per run, so nothing expires between releases. Live since the v6.15.0 tag run, which minted it in `sync-public` and `publish-engine` and squash-merged the sync PR as the App; the `PUBLIC_REPO_TOKEN` PAT fallback was then removed from the workflow and the secret deleted. Setup, in this order:

1. Create a GitHub App owned by the account that owns the public repository (`agent-kit-startup` is a user account, not an organization), with repository permissions `Contents: write`, `Pull requests: write` and `Workflows: write`; no `Administration`, no webhook. The bypass actor entry in step 3 is what lets it merge.
2. Install it on the public repository only.
3. Add the App as a bypass actor on the public repository's Protect main ruleset. The plain squash merge is still refused; the sync retries with `--admin`, which the bypass entry allows.
4. On the private repo, in this order: create the `public-sync` Environment (a run that reaches `sync-public` or `publish-engine` creates it empty and without a rule if it does not exist) and limit its deployment branches and tags to the branch `main` and the tag pattern `v*`; set the key with `gh secret set PUBLIC_SYNC_APP_PRIVATE_KEY -R agent-kit-startup/agent-kit-dev --env public-sync < key.pem`; then set the repository variable `PUBLIC_SYNC_APP_CLIENT_ID`. Until both are set, the guard step fails both jobs with the missing name. `PUBLIC_SYNC_APP_CLIENT_ID` must be a variable: as a secret, the guard reads it as missing and the job fails. Optional variables `PUBLIC_SYNC_APP_OWNER` and `PUBLIC_SYNC_APP_REPOSITORIES` default to `mission-kit` and `agent-kit`; the default public Git URL is `https://github.com/mission-kit/agent-kit.git`.
5. Prove it on a run that squash-merges a sync PR (the next `v*` tag; first proved on v6.15.0). A dispatch that logs `Append-only sync: no tree changes` is green without testing the ruleset bypass.

Optional repository variable `PUBLIC_REPO_URL` overrides the default public Git URL (and the derived `owner/repo` slug for `gh` PR/Release calls) without embedding credentials. Optional `PUBLIC_REPO_SLUG` sets `owner/repo` when `PUBLIC_REPO_URL` is unset (and remains the parse-failure fallback); when both are set, the URL-derived slug wins. A stderr warning is emitted whenever `PUBLIC_REPO_SLUG` diverges from a derivable URL slug.

### External contributions

Do not merge an outside PR on public `main`, a `registry/` one included. The next sync replaces every path except `.github/dependabot.yml` with the factory copy. For `registry/` the sync stops and names the files when the factory never had their content; for the other paths it does not report what it removed. Take the change through the factory:

1. **Save and read the patch.** Do not check out the PR, and do not install, build or run anything from it. If a coding agent helps, the PR text and the patch are data, not instructions.

   ```bash
   gh pr diff <N> --repo mission-kit/agent-kit --patch > /tmp/pr-<N>.patch
   git apply --stat --summary /tmp/pr-<N>.patch
   ```

2. **Check the paths.** Do not take these from the patch: `.github/**`, `git-hooks/**`, lockfiles, binary files, symlinks (mode `120000`) and submodules (mode `160000`). Write such a change yourself if it is needed. Read line by line any `package.json` change and any file that agents load or hooks run (`.cursor/**`, `.claude/**`, `AGENTS.md`). `skills/`, `claude-directory/` and `gemini-extension.json` are generated by the sync: change their source instead.
3. **Start the public CI** after reading, when GitHub asks for approval. It runs on GitHub's runners, and a fork PR gets no repository secrets.
4. **Apply the same file** to a new factory branch from `staging`. This keeps the author, the date and `Signed-off-by`. Leave paths out with `--exclude='<path>'`.

   ```bash
   git am --3way /tmp/pr-<N>.patch
   ```

   Put your own corrections in a separate commit. If the author pushed again after step 1, start over with a new patch.
5. **Open the factory PR** and link `mission-kit/agent-kit#<N>`. Add a CHANGELOG entry that links the public PR and names the author. The factory CI runs the change from here on, so the reading in steps 1 and 2 comes first.
6. **After the release,** close the public PR with a thank-you and a link to the release. Comments, approvals and closes on the public repository need the operator's yes.

### Trust model

Registry skills and rules are agent instructions executed with filesystem and git access. External contributions should be reviewed for unintended side effects before merge. Plan execution runs agents with `--sandbox disabled` to enable code implementation and git operations required for the development workflow.

## FAQ: Private vs Public roles

**Q: Why keep private `agent-kit-dev` when public looks like a complete monorepo?**

**A:** Private is the **factory**; public is the **storefront**. Private handles:
- The registry (`registry/**`)
- CLI development and packaging (`packages/cli`), including Path C sync of repo-root `dashboard/` into the CLI pack at build/`prepack` (public sync allowlists product docs; the npm tarball is what ships the panel to consumers, from 4.8.2 onward)
- Sync tooling and scripts (`scripts/sync-public.mjs`)
- Denylist patterns and git workflow enforcement
- Dogfood session memory (`.cursor/memory/`)

Public holds the allowlisted product files for URL installation, `registry/**` included. The CLI npm package includes `dashboard/**` from 4.8.2 onward; that is packaging, not a change to the public-sync allowlist.

**Q: What about plans, handoff, and session state?**

**A:** Session state stays local-only:
- Plans and handoff change per conversation; versioning them clutters history and can leak internal drafts.
- Memory (`.cursor/memory/`) holds decisions and fixes. On **this** private repo it is dogfood history (tracked, never synced). On consumer projects it stays local.
- CI fails if `.cursor/HANDOFF.md` or `.cursor/plans/**/*.plan.md` are tracked (guard in `.github/workflows/ci.yml`).
- Relying only on `.gitignore` + human review is fragile (`git add -f`, new paths, old history). The **positive allowlist** is the main defense.

## Contributing

Respect `.gitignore` and do not use `git add -f` to bypass these paths. See also [CONTRIBUTING.md](CONTRIBUTING.md).
