# Comms draft → HITL → publish pipeline

Kit-native first: drafts from the [templates](comms-templates/recap.md), then Ask questions (numbered-list fallback). **n8n is not wired** and is not a Core Pack or factory dependency.

Nothing in this pipeline performs an HTTP post to X, Discord, Slack, Medium, Substack, or HN. Release posts are published by the operator from compose links (below); only the Discord Release webhook posts on its own.

## Flow

```text
CHANGELOG / Release / calendar row
  → draft
  → operator Ask: Post / Edit / Discard
  → only the human publishes on the network
```

Fail closed: if Ask is skipped, do not publish.

## Release posts (decided 2026-11-24: Ask, then compose links the operator clicks)

```text
/kit-prod Done for version X (or the Colony release routine)
  → agent writes the release thread from the closed CHANGELOG section (release template)
  → operator Ask release-post: Post / Edit / Skip
  → Post: release-mirror.mjs prints the compose links (X: post 1; Bluesky: the condensed post)
  → operator clicks and publishes; pastes each X post URL back so post N+1 replies to post N
  → one ledger entry per network (version, network, posted URLs)
```

- Since 2026-12-20 a session that has the Claude Typefully connector authenticated (social set `MissionKitAgent`, 390743) schedules the release post through it instead of asking: standing operator authorization, ADR `2026-11-21_community-presence-discord-and-release-mirror`, amendments 2026-12-20 and 2026-12-20b. The session reads the connected networks and `publishing_quota` from the social set and schedules by the cadence below (X the thread, LinkedIn and Threads the pt-BR text, Bluesky and Substack the condensed post); `publish_at: "now"` is not used, because the connector reserves it for an explicit yes per post. `release-mirror.mjs --via typefully --scheduled <draft id> --slot <time>` records the draft, then `--posted` records each public URL. A patch release gets no post of its own: its section goes into the next minor's post. X, Bluesky, LinkedIn, Substack and Threads carry a standing connector authorization (`connectorAuth` in `NETWORKS`); the first connector post on any other network needs the operator's yes in that session (`--operator-yes`), and without it that network goes through its compose page.
- Quota out, a refused draft or a draft that ends in `error`: in an attended `/kit-prod`, `release-mirror.mjs --open` opens each pending network's compose page in the default browser with the text ready, one network at a time, with no Ask; the operator publishes and pastes the URL back. Headless and the `/run-plan-all` ship lane open nothing and print the step as owed. A session without the connector, or a social set without the X account, prints one warning and runs the Ask and compose-link flow above. Measured 2026-12-20: X, LinkedIn page, Threads (the operator's personal account `@dadado`, included in pt-BR by her decision of 2026-12-20), Bluesky and Substack connected; quota 10 a month on the free plan, resets 2027-01-01. Measured 2026-12-21 (v6.35.0): one draft on five networks used one unit.
- Only a release already live on npm and missionkit.io, and only the [release template](comms-templates/release.md). Authored posts keep the Ask flow above.
- The agent never types, clicks or schedules inside x.com or any other network site and never drives a browser there (X automation rules). Opening a compose page in the operator's default browser and putting one text on the clipboard are the only desktop actions, attended only. No posting token, no posting client and no n8n. The one scheduler allowed is Typefully through the Claude connector, for release posts only (amendment 2026-12-20); Buffer and any API-key client stay out. Hacker News is excluded.
- X: Web Intent `https://x.com/intent/tweet?text=<urlencoded>`, from post 2 on with `&in_reply_to=<id of the previous post>`, emitted one at a time. The [web intents overview](https://docs.x.com/x-for-websites/web-intents/overview) (read 2026-12-13) documents `https://x.com/intent/tweet` and shows `in_reply_to` on it for a reply. The page that lists the `text` parameter could not be read that day (HTTP 402 and 404), so `text` rests on the long-standing shape of that intent, not on a page read for this check. `https://x.com/intent/post`, the path named when the flow was decided, is routed like `/intent/tweet` (both redirect a signed-out request to the login page and keep the path, while an unknown intent path answers 403) but is not on the page that was read, so the script emits the documented `/intent/tweet`.
- Bluesky: `https://bsky.app/intent/compose?text=<urlencoded>`. The [action intent links guide](https://github.com/bluesky-social/bsky-docs/blob/main/docs/advanced-guides/intent-links.md) (read 2026-12-13) lists only `compose` with a `text` parameter and a 300 grapheme limit, and the app's intent handler reads no reply parameter, so Bluesky gets the one condensed post of the template.
- Threads: `https://www.threads.com/intent/post?text=<urlencoded>` ([Threads web intents](https://developers.facebook.com/documentation/threads/threads-web-intents), read 2026-12-20; it also lists `url`, `tag`, `reply_control`, `reply_post_shortcode` and `quote_post_shortcode`, and documents no text limit). The page does not say how a post URL maps to a shortcode, so Threads gets the one condensed post (pt-BR), not a chain.
- LinkedIn page and Substack Notes: no documented compose link takes text (LinkedIn's share dialog takes a URL only and posts as a member; Substack documents only `substack.com/notes`, read 2026-12-20). The text goes on the clipboard and the page opens: LinkedIn the admin page of the company page `missionkit` (URL not documented by LinkedIn, checked by the operator at the first use), Substack `https://substack.com/notes`. The two share the clipboard, so they open one at a time.
- Mastodon: no row until the own instance exists. GoToSocial has no integrated web client, so there is no compose page to link; the row will print the condensed post for copy-paste (500 characters).
- Limits are checked before any link is printed: 280 weighted characters per post on X (a link counts 23; an emoji and a character outside the Latin ranges, such as `→`, count 2; [twitter-text](https://github.com/twitter/twitter-text/blob/master/config/v3.json) config v3), 300 graphemes on Bluesky, 500 characters on Threads, 3000 on LinkedIn.
- A network row is active only once its account exists: X, Bluesky, the LinkedIn page and Substack are live, Threads (`@dadado`, the operator's personal account) is live, Mastodon waits for the instance (to-do `c8b-mastodon-instance`, deferred).
- A step after Done never gates Done, never reopens it and never authorizes another tag. `Skip`, an unfinished thread or a missing network is one follow-up line in the release's HANDOFF record (network, evidence, next step) and is fixed outside the release. The fail-closed Done and post-prod rows of `/kit-prod` are unchanged.
- Discord receives the release from the GitHub Release webhooks into `#releases` ([automation](community/discord-server.md#automation-zero-hosting)): the only release path that posts without an Ask (server-side, Release events only, no authored text).

### Cadence (since 2026-12-25)

`.cursor/scripts/release-cadence.mjs` decides when each network gets its post, and whether the release may be posted at all. There is no question on this path; the checks replace it.

- **When.** One send per network, one per hour, from 09:00 Brasília on the first business day whose first send is still 15 minutes away. Order: LinkedIn, Bluesky, X, Threads, Substack. pt-BR goes from 09:00, English from 10:00. The minute varies by release and network (3 to 22) and is the same on every run. Weekends and national holidays are skipped, and so is a day another release already uses.
- **Checks.** The version is on npm and not deprecated; the site shows it; its CHANGELOG section is closed; every text is within its network's limit; every link in the texts answers 200; the ledger has no post of this version on that network, nor of a newer version. One failed check holds the whole release: nothing is scheduled and one line goes to HANDOFF.
- **Replaced or withdrawn version.** `--review` names the drafts that have not gone out. The session deletes them through the connector and records `--cancelled`. The next release post covers that version; its networks get no second post before it.
- **Quota.** Ten sends a month on the free plan, no paid plan. One draft per network is expected to use one unit each (inference, to be measured on 2026-12-28), so about two releases a month. With fewer units than networks, the last draft carries the networks left. With none, the compose pages above.
- **Another product.** Same script, from this checkout, with `--changelog <that product's CHANGELOG.md>`; see [the products table](comms-templates/release.md#products). The desktop app starts at 0.8.0. A repository without a `CHANGELOG.md` (Night Shift, Mini Runner) uses a local file with the heading `## [X.Y.Z] - <date>` followed by the notes of its public GitHub Release.
- **Next step, not built.** Postiz as a second scheduler in `CONNECTORS`, once it has published a real post: Bluesky first, then LinkedIn and new networks. X and Substack stay on Typefully while there is no free equivalent path. The row needs three things: the connector's draft id and URL shape, a quota rule of its own, and one scheduler per network, so no post is sent twice.

```bash
node .cursor/scripts/release-cadence.mjs --version X.Y.Z --thread <file> --connected x,linkedin,bluesky,substack,threads --quota <remaining>
node .cursor/scripts/release-cadence.mjs --review
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --network x --via typefully --cancelled "replaced by X.Y.Z"
```

### Script

`.cursor/scripts/release-mirror.mjs` (factory-only, local, never CI) is the link builder. It reads the thread the agent wrote as JSON, refuses a version without a closed `CHANGELOG.md` section, and checks the thread before printing anything: limits per post, the version, and the last post carrying the version-pinned install command, the release link and the site. It holds no token and makes no HTTP request; the session passes it the connected networks and the quota it read through the connector. With `--open`, in an attended desktop session only, it opens compose pages and fills the clipboard.

```bash
# thread file: { product, version, install, releaseUrl, site, posts: [...], condensed }
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread .cursor/comms-drafts/mirror/vX.Y.Z.thread.json
# after the operator publishes a post on X, record its URL and get the next link
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --network x --posted <post URL>
# Bluesky: record the one post
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --network bluesky --posted <post URL>
# Skip, or a thread left unfinished
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --skip
# Typefully: record each draft with its time, then each public URL
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --network linkedin --via typefully --scheduled <draft id> --slot <ISO time>
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --network linkedin --via typefully --posted <post URL>
# quota out: open the next pending compose page (one network per run)
node .cursor/scripts/release-mirror.mjs --version X.Y.Z --thread <file> --connected x,linkedin,bluesky,substack --open
```

- One line per network: the next compose link, `posted`, `skipped` or `gated`. The ledger `.cursor/comms-drafts/mirror/<product>-vX.Y.Z.json` (gitignored) keeps the posted URLs, so a re-run prints the next link and never a repeat.
- A pasted URL must be a post of the brand account (X `@missionKitAgent`, Bluesky `missionkit.bsky.social`); a post from another account is refused unless `--account <handle>` records it as is. Check which account the compose window is signed in to before publishing.
- Another product (the desktop app, Oligarchy) uses the same script with `--changelog <that product's CHANGELOG.md>` and its own `product`, `install`, `releaseUrl` and `site` in the thread file. That product's release routine lives in its own repository; this repository wires only `/kit-prod` section 6.
- Tests: `node --test .cursor/scripts/release-mirror.test.mjs .cursor/scripts/release-cadence.test.mjs` (no network; the worked example of the release template must pass the same checks).

Record: ADR `2026-11-21_community-presence-discord-and-release-mirror` (Accepted 2026-11-22, amended for the rename; amendment 2026-12-05 for compose links Accepted; amendments 2026-12-20 and 2026-12-20b for the Typefully connector Accepted; amendment 2026-12-25 for the cadence Accepted). Channel dispositions: [comms-channel-map.md](comms-channel-map.md).

## Discord provisioning script

```bash
node .cursor/scripts/discord-provision.mjs                      # plan against an empty server, no network
node .cursor/scripts/discord-provision.mjs --guild <id>         # read the live server (GET only) and plan
node .cursor/scripts/discord-provision.mjs --guild <id> --apply --ask-provenance "<recorded operator decision>"
```

Reads the machine-readable block of [community/discord-server.md](community/discord-server.md) and converges the server to it: roles, categories, channels, permission overwrites, server settings, AutoMod rules and pinned messages. Dry-run by default; `--apply` refuses without the token, the server id and the recorded apply decision. Re-running after an apply plans zero changes. Pins with an unresolved placeholder (`--var discussionsUrl=...`) are skipped. Community, onboarding and the banner print as operator steps. The token is never printed. Tests: `node --test .cursor/scripts/discord-provision.test.mjs` (no network).

## Profile kits

```bash
node .cursor/scripts/presence-kits.mjs                 # every network and name
node .cursor/scripts/presence-kits.mjs --network mastodon
node .cursor/scripts/presence-kits.mjs --check         # validate only
```

Generates one paste-ready profile kit per network and name (handle candidates in order, display name, bio, links, avatar and banner sources) from [community/presence-source.json](community/presence-source.json), under `.cursor/comms-drafts/presence/` (gitignored). The operator pastes them while creating each account and records the live URL in [comms-presence.md](comms-presence.md). Field limits are applied only where an official page states them; elsewhere the kit shows both bios and says the limit is not verified. It never truncates a bio and never calls a network. The names are Mission Kit, Outpost and Oligarchy (Colony renamed Outpost, 2026-11-21); the Outpost links and avatar point at `colony.missionkit.io` and `mission-kit/colony`, where the repository has lived since the 2026-12-13 transfer. Tests: `node --test .cursor/scripts/presence-kits.test.mjs`.

## Env contract (names only)

Do **not** create a committed `.env` file (`.env` and `.env.*` are gitignored). Document names here. Live values stay in the operator's local `.env` (untracked).

| Name | Used for | Required to draft? | Required to post? |
|------|----------|--------------------|-------------------|
| `MISSION_KIT_COMMS_X_BEARER` | X API: operator tools only. Release posts use compose links and need no token | no | yes, if the human uses an API client |
| `MISSION_KIT_COMMS_DISCORD_WEBHOOK` | Discord webhook | no | yes, if used |
| `MISSION_KIT_DISCORD_BOT_TOKEN` | Discord bot token for [server provisioning](community/discord-server.md) (`discord-provision.mjs`); posts only the spec's pinned messages, after the apply Ask | no | yes, to apply |
| `MISSION_KIT_DISCORD_GUILD_ID` | Discord server id (not a secret; kept beside the token) | no | yes, to apply |
| `MISSION_KIT_COMMS_SLACK_WEBHOOK` | Slack webhook | no | yes, if used |
| `MISSION_KIT_COMMS_MEDIUM_TOKEN` | Medium | no | yes, if used |
| `MISSION_KIT_COMMS_SUBSTACK_SESSION` | Substack | no | yes, if used |
| `MISSION_KIT_GROK_API_KEY` | xAI API for the [Grok community manager bot](grok-community-manager.md) (triage/drafting only) | yes, for that bot | no |

Scripts must not print env values. Webhooks that post without a recorded HITL decision are forbidden. For the Discord Release webhook only, the recorded decision is the `/kit-prod` production confirmation of that version; no other webhook, bot or client posts without a per-post Ask, and release posts on other networks go through the Ask `release-post`.

## Rate limits and idempotency

- One public post per calendar row per channel unless the operator explicitly asks to retry.
- Draft ids: `{kind}-{channel}-{YYYY-MM-DD}`.
- Recaps must not duplicate the previous day's file without `--force-new`.

## GitHub Action

No workflow in this repo posts comms. A `workflow_dispatch` that published would still need a human click; even that is deferred so secrets never sit on CI for social posts.
