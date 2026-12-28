# GitHub - About (copy-paste)

Use **Settings → General** (repo root on GitHub): fill **Description**, **Website** (if any), **Topics**.

## Description (live)

Read on `mission-kit/agent-kit` on 2026-12-26:

```
Plan, build, review, and ship to the real world. Full opinionated harness with built-in Project Management and DevSecOps to code and maintain software.
```

**Alternatives**, the product copy the README and the listings already use:

```
Plan, build, review and ship harness for coding agents; Mission Control is its dashboard
```

```
Agent Kit CLI is the building gear pack for AI coding agents: orchestrated plans with to-dos, human confirmation gates, and a staging-then-prod git flow.
```

No version number and no list of editors here: both go stale. The README carries them.

## Topics

Live on 2026-12-26:

`agent-kit` `ai-assisted-development` `cli` `context-management` `cursor` `developer-tools` `gemini-cli-extension` `handoff` `ide-bootstrapper` `monorepo` `prompt-engineering` `skills` `templates` `vscode` `windsurf`

Worth adding, since the kit installs adapters for them: `claude-code` `codex` `human-in-the-loop`.

## Website

```
https://missionkit.io
```

Legacy `agent.startupkit.com.br` redirects here; do not set it as the GitHub Website.

## Social preview

Asset: `dashboard/social-preview.png` (1280×640, `dashboard/social-preview.svg` is the vector source) — helmet mark on the Mission Control `#0b0e14` plate, same recipe as `dashboard/logo-marketplace.svg` (Bare Metal skin stroke art, centered), plus the "Mission Kit" wordmark. Synced via `dashboard/**` in `scripts/public-sync.manifest`, so it's present on the public mirror after the next promote + sync-public.

**Apply checklist (manual, public repo, after the asset has synced):**

1. `mission-kit/agent-kit` → **Settings → General → Social preview → Edit**.
2. Upload `dashboard/social-preview.png` from the public mirror tree (PNG/JPG only, GitHub does not accept SVG here — that's why both files exist).
3. Save. GitHub shows this image for link unfurls (Slack, X/Twitter, Discord, etc.) instead of falling back to the README/avatar.

Keep the README as the main narrative; do not duplicate the About text there.
