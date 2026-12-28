# Remote MCP server: deploy runbook

How the remote MCP server (`mcp/`) reaches `https://mcp.missionkit.io/mcp` and the official MCP registry entry `io.missionkit/mission-kit`, how to check a release, and how to roll back. Decision record: ADR `2026-12-19_remote-mcp-server-free-read-only` (points 5 to 8 and the amends of 2026-12-20). Variables are named here; their values are never written in this repository.

Labels: **measured** (read on the date given), **code** (stated by a script or workflow in this repository), **inferred** (not measured).

## Where it runs

| Item | Value | Source |
|------|-------|--------|
| Host | Hostinger Node.js website `mcp.missionkit.io`, on the Hostinger account that serves the other missionkit.io sites | ADR point 5 |
| Build options | `node_version` 22, `app_type` `other`, `entry_file` `src/node.mjs`, `package_manager` `npm`, `runtime` `node`, `source_type` `archive` | code: `BUILD_OPTIONS` in `scripts/deploy-mcp.mjs`; measured 2026-12-20: the site's stored build settings match |
| Archive | `mission-kit-mcp-<version>.zip`, the content of `mcp/dist/deploy/` | code: `archiveName()` |
| Site environment variables | `OPENAI_APPS_CHALLENGE` only (domain verification of the OpenAI plugin listing) | measured 2026-12-20: none in the afternoon; the challenge URL answers 200 from the evening |
| Build outputs on the site | `public_html` holds only `.htaccess`; build outputs sit under `hbuilds/versions/`, with a `current` link to the live build | measured 2026-12-20 (file listing of the website folder) |

## How a release gets there

Both jobs are in `.github/workflows/ci.yml` and run only on a `v*` tag. Nothing deploys the server or publishes the registry entry from `staging` or `main`.

1. **Version stamp (release close).** `node scripts/stamp-cli-pins.mjs` writes the release version into `mcp/package.json` and `mcp/server.json` (`MCP_MANIFESTS`); `pnpm check:cli-pins` fails when either lags the root `package.json`. `/kit-prod` close-release runs the stamp. (code)
2. **`deploy-mcp`** (private origin, after `sync-public` creates the public tag). Runs `node scripts/deploy-mcp.mjs`, which takes the version from the tag ref and then:
   1. clones the public repository at `v<version>`;
   2. `pnpm install --frozen-lockfile --ignore-scripts --filter mission-kit-mcp`, then in `mcp/`: `pnpm run data`, `pnpm test`, `pnpm run bundle`;
   3. refuses a bundle whose `package.json` version differs from the tag;
   4. zips `mcp/dist/deploy/`, uploads the archive to the website, starts a Node.js build with `BUILD_OPTIONS` and the message `Mission Kit MCP <version>, built from tag v<version>`;
   5. waits for the build (60 polls, 5 s apart), fails on `failed` or timeout;
   6. smoke test: `initialize` returns `serverInfo.version` equal to the tag, `tools/list` is not empty and every tool has `readOnlyHint: true` (12 attempts, 10 s apart). (code)
3. **`publish-mcp-registry`** (public origin). Refuses when `mcp/server.json` differs from the tag; skips when the registry already lists that version; requires `MCP_PRIVATE_KEY`; waits for the live server to serve the tag version (60 polls, 30 s apart; each prints the HTTP status, the curl exit code, the address and the timings), and stops after 10 polls in a row without an HTTP answer; downloads `mcp-publisher` (version pinned in `MCP_PUBLISHER_VERSION`), verifies it with cosign, logs in with DNS auth on `missionkit.io` and runs `mcp-publisher publish` from `mcp/`. (code)

The registry entry is therefore published only after the live server serves the same version.

## Variables (names only)

| Name | Kind | Where | Used by |
|------|------|-------|---------|
| `HOSTINGER_API_TOKEN` | secret | private repository | `deploy-mcp` (also `sync-landing`); locally, `scripts/lib/hostinger.mjs` also reads it from the environment or the repository `.env` |
| `HOSTINGER_API_BASE_URL` | environment, optional | runner or shell | `scripts/lib/hostinger.mjs`; defaults to the public Hostinger API |
| `PUBLIC_REPO_URL` | repository variable, optional | private repository | `deploy-mcp`: the public repository to clone; defaults to `https://github.com/mission-kit/agent-kit.git` |
| `CI_RUNNER` | repository variable, optional | private repository | `deploy-mcp` runner label; defaults to `ubuntu-latest` |
| `MCP_PRIVATE_KEY` | secret | public repository | `publish-mcp-registry`: Ed25519 seed of the registry namespace `io.missionkit`; its public half is the DNS TXT record on `missionkit.io` |
| `OPENAI_APPS_CHALLENGE` | site environment | Hostinger website | served at `/.well-known/openai-apps-challenge` (`mcp/README.md`); set on 2026-12-20 for the OpenAI plugin listing. Removing it fails that listing's domain verification. The Hostinger API replaces the whole variable set at once, so a change to one variable resends all of them |

Expiry and rotation for both secrets: rows `HOSTINGER_API_TOKEN` and `MCP_PRIVATE_KEY` of the secret-lifetime ledger (`scripts/secret-lifetime-ledger.json`, private repository).

## Check a release

Run after both tag jobs finish. All three reads are anonymous and change nothing.

```bash
# 1. The tag jobs
gh run list --branch vX.Y.Z --limit 3                                 # private: deploy-mcp
gh run list -R mission-kit/agent-kit --branch vX.Y.Z --limit 3        # public: publish-mcp-registry

# 2. The live server
curl -s -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  https://mcp.missionkit.io/mcp | jq -r .result.serverInfo.version

# 3. The registry latest
curl -s --get --data-urlencode 'search=io.missionkit/mission-kit' https://registry.modelcontextprotocol.io/v0/servers \
  | jq -r '.servers[] | select(._meta["io.modelcontextprotocol.registry/official"].isLatest) | .server.version'
```

The release is consistent when the tag, `mcp/server.json` at the tag, the live `serverInfo.version` and the registry latest are the same version. From a checkout at the tag, `node mcp/scripts/check-release.mjs --version X.Y.Z` runs the last three reads and exits 1 with one line per difference; from the release that adds it, it is also the last step of `publish-mcp-registry`. The Hostinger side can also be read with the hosted Hostinger MCP operation `hosting_get-deployment` (domain `mcp.missionkit.io`): state, archive name and message of the latest build.

## When a job fails

| Symptom | Meaning | Next step |
|---------|---------|-----------|
| `deploy-mcp`: `HOSTINGER_API_TOKEN is not configured` | the private secret is missing | operator sets it (the ledger row has the command) and reruns the failed job of the same tag |
| `deploy-mcp`: `bundle is A, tag is B` | the stamp did not run before the tag | fix forward in the next release; the live server keeps the previous version |
| `deploy-mcp`: `build <uuid> failed` | Hostinger build failed | read the build log with `hosting_get-deployment` (`buildUuid`); the previous build keeps serving until a build completes (inferred) |
| `deploy-mcp`: `live check failed` | the build completed but the endpoint does not serve the tag version or a tool lost `readOnlyHint` | read the endpoint by hand (step 2 above) before any rerun |
| `publish-mcp-registry`: `mcp/server.json is A, the tag is vB` | the stamp did not run | no publish; fix forward |
| `publish-mcp-registry`: `did not serve X within 30 minutes` | `deploy-mcp` failed or is still running on the private run | once step 2 above returns the tag version, rerun the failed job of the public tag run (operator yes: it publishes) |
| `publish-mcp-registry`: `This runner got no HTTP answer` | that runner cannot reach the endpoint; the server can be fine | read step 2 above from another machine; when it returns the tag version, rerun the failed job of the public tag run (operator yes: it publishes), which gets another runner. Keep the last poll line: `connect 0.000000s` means that TCP never connected |
| `publish-mcp-registry`: `MCP_PRIVATE_KEY is not configured` | the public secret is missing | operator sets it (ledger row) and reruns |
| `publish-mcp-registry`: `check-release: registry latest is A, the tag is B` | the publish ran but the registry does not show the tag as latest yet, or a newer version is latest | read step 3 above; a rerun of an older tag's job fails this step by design once a newer release is latest, so it is not a reason to rerun |

A rerun uses the same tag. A new tag is never cut to repair a failed deploy or publish.

## Manual deploy and rollback

Both change production: they need the operator's yes for that action.

- **Dry run (no change):** `node scripts/deploy-mcp.mjs --version X.Y.Z --dry-run` clones, tests, bundles and zips, then stops before the upload. No token is needed.
- **Manual deploy of a tag:** `node scripts/deploy-mcp.mjs --version X.Y.Z` from a checkout of the private repository, with `HOSTINGER_API_TOKEN` in the environment or the repository `.env`. Same steps and smoke test as the tag job.
- **Rollback:** run the manual deploy with the previous release tag, which builds that tag again. The uploaded archive is not kept in `public_html`; earlier build outputs stay under `hbuilds/versions/`, but a search of the hosted Hostinger MCP operations on 2026-12-20 found none that switches the live build back to one of them (start build, build settings and deployment status only). hPanel was not checked for such an option.
- **Registry after a rollback:** published registry versions are immutable (code comment in `publish-mcp-registry`); the entry keeps the newer version as latest while the server serves the older one, until the next release publishes a version that is live.

## Known history

- 6.33.0 was deployed by hand from the public tag `v6.33.0` (Hostinger build `01a2921b-0ac3-7574-a334-b7f5e08676d3`) and is not on the registry: the tag jobs were added after that tag. (measured 2026-12-20)
- 6.36.0, 6.37.0 and 6.38.1: `publish-mcp-registry` failed on the first attempt and passed on a rerun, on another runner. All 60 polls of each failed attempt ran into the 15 s curl limit. (measured 2026-12-25, from the time between polls) The network cause is not known.
- 6.34.0 is the first release through both jobs: `deploy-mcp` and `publish-mcp-registry` green on the tag runs, Hostinger build `01a29383-2d77-7639-9e65-e2545d766fdb` completed 2026-12-20T12:53:05Z, registry latest 6.34.0 published 2026-12-20T12:53:22Z. (measured 2026-12-20)
