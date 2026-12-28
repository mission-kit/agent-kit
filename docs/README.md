# Mission Kit Docs

**Mission Kit** is the product-family name on [missionkit.io](https://missionkit.io). **Agent Kit** is the technical install surface (CLI, npm, slash commands, `.cursor/agent-kit.json`). The kit is a HITL framework for AI-assisted IDEs: plan, handoff, staging-to-prod git flow, and memory across long projects.

## Usage first

- [Getting Started](getting-started.md) - install, commands, workflow
- [CONTRIBUTING](CONTRIBUTING.md) - setup, standards, registry contributions
- [Contribute upstream](contribute-upstream.md) - `agent-kit contribute` return channel + gate

## Repository setup

- [Bootstrap](bootstrap.md) - install without nested `agent-kit/` folder
- [Repository readiness onboarding](repository-readiness-onboarding.md) - install discovery, guided preparation, and handoff to `/start-project`
- [Migrate consumer](migrate-consumer.md) - generic runbook to leave nested `agent-kit/` (`YOUR_PROJECT`)
- [Move from 6.x to 7](migrate-to-7.md) - `.cursor/` to `.missionkit/`: before you start, the move, the way back (7.0.0 is not released yet)
- [Multiple machines](multiple-machines.md) - what git does not carry (uncommitted plans, ignored HANDOFF, Claude auto-memory) and a read-only pull-then-curate procedure
- [Ubuntu 24.04 bare-metal install](install-ubuntu24-bare-metal.md) - fresh server with no Node.js, non-interactive provisioning in front of the same CLI path

## Configuration and features

- [Consumer configuration](consumer-configuration.md) - every consumer knob (session config, skin, install choices, CLI flags/env) with copy snippets
- [Domain packs (L1)](domain-packs.md) - seven discipline packs and membership
- [Agent Personas contract](personas-contract.md) - persona pack schema, mode defaults, acceptance rules
- [External plan review](external-plan-review.md) - opt-in Claude Code monitor after plan exhaustion
- [Claude CLI kit-load](claude-cli-kit-load.md) - thin `CLAUDE.md` plus `/agent-kit` session bootstrap (not audits, not A7)
- [pi kit surface](pi-kit-surface.md) - opt-in pi extension: kit commands, skills and session context in pi, numbered-list HITL, `agent-kit pi install`
- [Shell guard](shell-guard.md) - what the guard denies in every harness, what it does not cover, and which layer covers the rest
- [Server-side staging merge](server-side-staging-merge.md) - opt-in: GitHub merges labeled PRs into `staging` with a GitHub App; GitLab asks you
- [Qwen Code surface](qwen-code-surface.md) - `install --qwen`: kit commands, session context and shell guard in `.qwen/`, local model example, usage statistics off
- [Codex surface](codex-surface.md) - `install --codex`: kit commands as skills in `.agents/skills/`, session context and shell guard in `.codex/hooks.json`

## Reference

- [Agent Kit manifest](agent-kit-manifest.md) - `.cursor/agent-kit.json` schema (version, packs, protected L3)
- [Layers specification](layers-spec.md) - L0–L3 model, precedence, nomenclature
- [Repository Boundaries](repository-boundaries.md) - three-layer cheat sheet (local / private / public), npm, sync
- [Grok Build Native Features](cursor-3-features.md) - how Mission Kit uses native IDE features
- [Native audit (Grok Build desktop app)](cursor-native-audit.md) - hooks.json, plugin, rule modes, VS Code/Windsurf gaps

## Development

- [Development](DEVELOPMENT.md) - factory topology, local CLI, maintainer workflows (root README stays consumer storefront)
- [Creating Skills](creating-skills.md) - skill format, placement, registry
- [Creating Agent Personas](creating-personas.md) - persona pack format, placement, contribute checklist
- [Marketplace catalog](marketplace.md) - versioning, CLI add, Grok Build plugin, quality gate
- [Remote MCP server deploy](mcp-deploy.md) - tag jobs, variables by name, release check, rollback

## Community

- [Code of Conduct](../.github/CODE_OF_CONDUCT.md) - Contributor Covenant 2.1 and how to report a concern
- [Security policy](../SECURITY.md) - private disclosure channel, supported versions, documented posture (never open a public issue for a vulnerability)
- [Support](../.github/SUPPORT.md) - where to ask what, and what makes a question answerable
