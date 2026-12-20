# Standard of care

What this repository does to stay safe and maintainable, stated only as far as it was checked.

Every statement carries one label:

- **Measured**: checked with the command or file named in the reference, on the date given.
- **Inference**: a conclusion drawn from measured facts, not checked directly.
- **Goal**: not true today; the intended state.

Measurements were taken on 2026-12-19 (UTC) against the factory `staging` branch at `ce75e40a` and the public repository `mission-kit/agent-kit` `main` at `04527909`, unless a line says otherwise. A value can drift after that date; re-run the command to re-check it.

## Scope

- Measured: two repositories. The private factory repository is where development happens; the public repository `mission-kit/agent-kit` receives an allowlisted subset of the tree on each release tag (`scripts/public-sync.manifest`, job `sync-public` in `.github/workflows/ci.yml`).
- Measured: published artifacts are the npm package `@dadado/agent-kit-cli`, the engine archive attached to the public GitHub Release, and the websites under `missionkit.io`.
- Measured: the kit version at measurement time was 6.33.0 in both repositories and on npm (`agent-kit status`; `packages/cli/package.json` at both refs; `npm view @dadado/agent-kit-cli version`).

## Code review

- Measured: `staging` and `main` in the factory accept changes only through a pull request with the `build` and `signature-scan` checks green; deletion and force-push are blocked (rulesets "Protect staging" and "Protect main", `gh api repos/<owner>/<repo>/rulesets/<id>`). The rulesets require 0 approving reviews.
- Measured: the public `main` requires a pull request with 1 approving review and the `build` check; the public-sync GitHub App is a bypass actor (ruleset "Protect main" on `mission-kit/agent-kit`).
- Measured: `signature-scan` fails a pull request whose commits or body carry an agent signature or session trailer (`.github/workflows/signature-scan.yml`, `scripts/ci-pr-signature-scan.sh`).
- Inference: code written with an LLM passes the same pull request and CI checks as any other change; no check distinguishes the author.
- Measured: the documented release routine promotes `staging` to `main` only after an explicit operator confirmation, given per release or once for a queued run (`.cursor/commands/git-prod.md`, steps 4 and 6). This is a process rule, not a platform control.
- Goal: a required human review on factory pull requests is not configured; whether to require one is an open operator decision.

## Complexity and non-goals

- Measured: documented non-goals and design limits are listed in `SECURITY.md` ("Scope and known posture"): Mission Control is local and single-developer, continuous plan execution runs with the IDE sandbox disabled, and prompt content is not a trust boundary.
- Measured: `PRIVACY.md` states that the product collects no telemetry. The statement itself was not tested.

## CI security

- Measured: the workflow default token is read-only (`permissions: contents: read` at the top of `.github/workflows/ci.yml`). `id-token: write` is granted only to the three publish jobs that run on the public repository.
- Measured: no workflow uses `pull_request_target` (`grep -rn pull_request_target .github/`).
- Measured: every third-party action is pinned to a full commit SHA (`grep -h 'uses:' .github/workflows/*.yml`).
- Measured: the three workflows are byte-identical in both repositories (`cmp` on the files at the refs above), so the findings below apply to both.
- Measured: `zizmor --offline --min-severity medium .github/workflows` (zizmor 1.33.1) reported 10 findings at `ce75e40a`: 4 high, 6 medium.
- Measured: commit `83401f4c` sets `persist-credentials: false` on the checkouts of the `build`, `signature-scan` and HOL plugin scan jobs; zizmor then reports 7 findings (4 high, 3 medium). The `build` and `signature-scan` jobs passed with this change on pull request #1831 and on the `staging` push run 50542151110. The HOL plugin scan job had not run when the change merged (its runs were queued), so that checkout change is not yet verified.

Open findings after that change:

| Finding | Where | Status |
|---------|-------|--------|
| `cache-poisoning` (high, low confidence) | `ci.yml` job `publish-engine` (`cache: pnpm`) | Goal: disable the package-manager cache, as the npm publish jobs already do. The job runs only on release tags, so the change is verified on the next tag. |
| `cache-poisoning` (high, low confidence) | `ci.yml` job `build` (`cache: pnpm`) | Inference: the job holds no secrets and publishes nothing; the risk is a consumer of its cache that does. Fixing `publish-engine` removes the only such consumer. |
| `github-app` (high, high confidence) | `ci.yml` jobs `sync-public` and `publish-engine` | Goal: scope the App token with `permission-*` inputs. Tag-only jobs; verified on the next tag. |
| `artipacked` (medium, low confidence) | `ci.yml` jobs `sync-public`, `sync-landing`, `publish-engine` | Goal: `persist-credentials: false`. Tag or manual-dispatch jobs; `sync-public` pushes with git, so it needs a separate check. |

## Dependencies

- Measured: `pnpm-lock.yaml` is committed; `packageManager` is `pnpm@10.0.0` (`package.json`).
- Measured: `pnpm audit` reported no known vulnerabilities on 2026-12-19.
- Measured: CI installs with `pnpm install --frozen-lockfile=false`, so CI does not fail on lockfile drift (`.github/workflows/ci.yml`).
- Goal: a frozen-lockfile install in CI, once checked on the public subset tree as well as the factory tree.
- Measured: Dependabot opens grouped npm and GitHub Actions version updates monthly against `staging` (`.github/dependabot.yml`). No Renovate configuration exists.
- Measured: commit `65a07920` adds a 7-day `cooldown` to both Dependabot ecosystems, so a version update is proposed only after the release has been public for 7 days. Security updates are not delayed. Dependabot reads the file from `main`, so this takes effect after the next promote.
- Goal: the same cooldown in the public repository's own `.github/dependabot.yml` (not part of the sync).
- Measured: Dependabot alerts are on in both repositories (`gh api repos/<owner>/<repo>/vulnerability-alerts` returns 204). Dependabot security updates are off in the public repository.

## Credentials

Names and locations only.

- Measured: factory repository secrets `ENGINE_SIGNING_KEY` (engine archive signature) and `HOSTINGER_API_TOKEN` (website deploy); `PUBLIC_SYNC_APP_PRIVATE_KEY` in the `public-sync` environment, which only `main` and `v*` tags can use (`gh secret list`, `gh api repos/<owner>/<repo>/environments/public-sync`).
- Measured: the public repository is reached only through a GitHub App installation token minted per run; there is no personal access token path (`ci.yml`, step "Mint public repo App token").
- Measured: npm publishing uses trusted publishing (OIDC) with no npm token. Version 6.33.0 was published by `GitHub Actions <npm-oidc-no-reply@github.com>` with SLSA v1 provenance (`npm view` on the package at that version; public CI run 50515480743, job `publish-npm` succeeded).
- Measured: the public repository has one Actions secret, `PUBLIC_REPO_URL`. `SECURITY.md` states that CI secrets live only on the factory repository; that statement and this secret disagree.
- Measured: `.env` is gitignored; only `.env.example` is tracked (`git ls-files`).
- Measured: secret scanning and push protection are off in the public repository (`gh api repos/mission-kit/agent-kit`, `security_and_analysis`).
- Goal: rotation dates for the long-lived secrets above. No rotation schedule is recorded in the repository.

## Vulnerabilities

- Measured: `SECURITY.md` is the reporting policy; private vulnerability reporting is enabled on the public repository (`gh api repos/mission-kit/agent-kit/private-vulnerability-reporting`).
- Measured: `SECURITY.md` supports only the latest release and declares no response time.
- Goal: a stated response window. None is set; it is an operator decision.

## Availability

- Measured (2026-12-19 21:05 UTC): `missionkit.io`, `agent.missionkit.io`, `colony.missionkit.io` and `oligarchy.missionkit.io` answered HTTPS 200; `mcp.missionkit.io/mcp` answered HTTP 406 to a plain GET (`curl`). Inference: 406 is the MCP endpoint rejecting a non-MCP request, so the host is up.
- Measured: TLS certificates are issued by Let's Encrypt; the earliest expiry is `colony.missionkit.io` on 2027-01-19 (`openssl s_client`). The domain `missionkit.io` expires on 2027-08-03 (`whois`). No CAA record exists (`dns.google` resolve, type CAA).
- Measured: the repository contains no availability, certificate-expiry or domain-expiry monitoring (`git grep` over `.github`, `scripts`, `infra`, `docs`). Monitoring outside the repository was not measured.
- Measured: a release deploys `agent.missionkit.io` and `missionkit.io` to their staging hosts and checks the served version before promoting the same files (`scripts/sync-landing-release.mjs`). The other hosts above are not part of that step.
- Goal: availability and expiry monitoring for the hosts above.

## License

- Measured: Apache License 2.0 (`LICENSE`; `license` field in `package.json` and `packages/cli/package.json`; GitHub detects Apache-2.0 on the public repository). Trademark terms are separate (`TRADEMARKS.md`).

## Owed outside the repository

These items need account or infrastructure access and are not changed by this repository:

- Turn on secret scanning and push protection in the public repository.
- Remove the public `PUBLIC_REPO_URL` Actions secret, or correct the `SECURITY.md` statement.
- Align the public `main` ruleset merge methods (merge, squash and rebase allowed) with the "squash only" note in `ci.yml`, or correct the note.
- Add the Dependabot cooldown to the public repository's `dependabot.yml`.
- Add a CAA record for `missionkit.io` and availability and expiry monitoring.
- Record rotation dates for `HOSTINGER_API_TOKEN`, `ENGINE_SIGNING_KEY` and the public-sync App key.

## Not a contract

This document describes practice and its measured state. It is not a warranty, a service-level agreement or a support commitment; the license terms govern use of the software.
