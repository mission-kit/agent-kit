# Topology - private × public × paid (Fase 7)

Target architecture for Agent Kit distribution and contribution. Complements [repository-boundaries.md](repository-boundaries.md) (including the [three-layer cheat sheet](repository-boundaries.md#cheat-sheet-three-layers)) and [public-launch.md](public-launch.md).

## Roles

| Surface | Repo | Owns | Does not own |
|---------|------|------|----------------|
| **Private** | `agent-kit-dev` | CLI (`packages/`), **registry** (`registry/**`), generators, CI secrets, sync tooling, roadmap/plans, experiments, dogfood session state | Outside PRs (they open on public) |
| **Public** | `agent-kit` | Published copy of the registry (`registry/**`), L0 samples under `.cursor/{rules,commands,hooks}`, packs, docs consumers need, CONTRIBUTING + PR gate | Private history, HANDOFF, memory, plans |
| **Paid (R2)** | MCP product | Managed updates, premium/private packs, team context | Free static registry (stays public) |

```text
Private (core + registry) ──staging, main, sync──► Public (published copy + tags)
       ▲                                              │
       │ consume registry URL                         │ agent-kit install/add/update
       └────────────── Fleet projects ◄───────────────┘
                              │
                              └── agent-kit contribute → PR to Public
```

## Release publishing

`sync-public`, `sync-landing` and `publish-engine` run on the **private** repo on `v*` tags. `publish-npm` runs on the **public** repo (ADR `2026-10-26_npm-publish-from-public-repo-oidc-provenance`, Accepted). It runs on the public `v*` tag that `sync-public` creates, on a GitHub-hosted runner, with npm trusted publishing (OIDC) and provenance and no npm token. A public `v*` tag ruleset gates it. `sync-public` and `sync-landing` need the private tree and `landing/` is factory-only, so they stay private together with `publish-engine`. Details: [repository-boundaries.md](repository-boundaries.md#flow-git-staging--git-prod--public).

## Registry route

Since 2026-12-27 the factory owns `registry/**` (ADR `2026-07-19_sync-preserve-public-owned-registry`, Amend 2026-12-27):

1. A skill, pack or persona is written in private, with `registry/registry.json` rebuilt by `node scripts/build-registry.mjs`.
2. It goes through staging and main, and `scripts/sync-public.mjs` replaces the public copy, with append-only history.
3. An outside PR still opens on public. A maintainer applies it in private ([External contributions](repository-boundaries.md#external-contributions)).
4. When public `registry/` has content that the factory never had, the sync stops before any public change and names the files. `scripts/public-tree-preflight.mjs` runs the same check before the tag.

## Phases

### Phase A and Phase B - closed

- **Phase A** (until 2026-07-19): the sync copied `registry/**` to public without checking the public copy.
- **Phase B** (2026-07-19 to 2026-12-27): public owned `registry/**`, and the sync kept the public copy.

### Phase C - marketplace + paid

- `f7-marketplace` - ✅ catalog versioning + gate docs ([marketplace.md](marketplace.md)); live Marketplace submission = ops/HITL.
- `f7-mcp-pago` - ✅ product spec (private doc); implementation gated on free marketplace.

## Manifest

| Glob | In the public sync |
|------|--------------------|
| `registry/**` | included, with the check above |
| `packages/**`, `docs/**`, L0 `.cursor/**` samples | included |
| `.github/dependabot.yml` | excluded; public keeps its own |
| Session paths | always excluded |

## Promote a mature artifact (runbook)

1. Ensure the content passes the contribute gate (hygiene, no secrets, no session state).
2. Copy it to `registry/` on a branch of the private repo, or run `agent-kit contribute --write` from a consumer into that checkout.
3. Rebuild the catalog with `node scripts/build-registry.mjs` and open the PR to `staging`.
4. It reaches public with the next release.

Do **not** `/git-prod` as part of promote; private prod remains HITL for CLI releases.

## CLI defaults

- Remote registry default URL already points at the **public** repo (`packages/cli` `DEFAULT_REGISTRY_URL`).
- Private CI checks that `registry/registry.json` matches its sources.

## Acceptance (`f7-topologia-repos`)

- [x] Target topology documented (this file + boundaries)
- [x] Phase A vs B sync rules for `registry/**` explicit
- [x] Promote runbook written
- [x] Phase B manifest exclude executed (`registry/**` removed from private→public sync)
- [x] Contribute surface repoint + leak audit + public-URL install dogfood (Phase B phase4–5)
