# Skill categories - Agent Kit

Official list of categories for skill metadata. Used in frontmatter (`category`) and as base for registry and listing.

| Category    | Description |
|-------------|-----------|
| integrations | Automation, APIs, n8n, webhooks, external tools |
| data       | SQL, JSON, schemas, migrations, persistence |
| docs        | README, documentation, prompts, guides, ADRs |
| devops      | CI/CD, deploy, infra, environment scripts |
| quality     | Tests, accessibility, UX, code review |
| creation    | Creation of skills, rules, agents; generators; technical design |
| api         | API design and contracts: REST, GraphQL, gRPC, OpenAPI |
| language    | Language and runtime conventions: Node.js, PHP, Python |
| mobile      | Mobile apps: React Native, Expo, Flutter |
| web         | Web front end: HTML, CSS, JavaScript frameworks, accessibility |
| core        | Everyday kit workflow: git routine, docs upkeep, IDE use, security review |
| community   | Contributed skills for one team tool, such as Jira |
| pm          | Project management: tasks and trackers such as ClickUp |
| prompts     | Writing and versioning agent prompts |
| ux          | Message and conversation design: tone, flows, public posts |

## Usage in frontmatter

In each `SKILL.md`:

```yaml
---
name: my-skill
description: ...
category: data
---
```

The value of `category` must be in the table. `node scripts/build-registry.mjs` fails when a skill under `registry/skills/` uses another one. To use a new category, add its row here first.
