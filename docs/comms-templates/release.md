# Template: release

A release post announces a version that is already public: the `CHANGELOG.md` section is closed, the GitHub Release exists, and the version is live on npm and on the site. The agent writes the thread after the ship, the operator answers the Ask `release-post` (`Post` / `Edit` / `Skip`) and publishes each post from a compose link ([publish pipeline](../comms-publish-pipeline.md#release-posts-decided-2026-11-24-ask-then-compose-links-the-operator-clicks)). Since 2026-12-20 a session with the Claude Typefully connector schedules the post itself on every connected network, without the Ask, one network per hour ([cadence](../comms-publish-pipeline.md#cadence-since-2026-12-25)), and opens the compose pages for the operator once the free quota is out (same pipeline section); without the connector nothing here is posted by the agent.

Language: the X thread, the Bluesky post and the Substack note are in English. LinkedIn (the company page) and Threads get the pt-BR texts of the thread file's `ptBr` field (decision of 2026-12-20).

Format approved on 2026-11-24 (thread of gains, install and links last). Opening rule amended on 2026-11-28 (the first line is the reader's gain) and again on 2026-12-20: post 1 and every condensed post open with the product and the version, then the gain, so a reader sees which release it is at once. The last post keeps the version, the install line and the links.

## Rules

1. **Only what the release says.** Every sentence is backed by the closed `CHANGELOG.md` section of that version. A patch release gets no post of its own: its section goes into the next minor's post, which then covers both (decision of 2026-12-20, to stay within the publishing quota). When that patch replaces a minor that was never posted, the patch's thread covers both and names the minor in the thread file: `"covers": ["X.Y.0"]`. No roadmap, no claim from `[Unreleased]`. One exception: the optional `Sponsors: {{names}}` line, the last line of the thread's last post, the single post, the condensed post and the two pt-BR texts. The operator gives the names for that release; only sponsors who agreed to be named, spelled as they gave it, with no amount or tier. No names: leave the line out. A post that does not fit drops this line before a gain or a link.
2. **Gains, not features.** Each arrow and each post says what the reader can now do, or what stops going wrong for them. A feature name alone is not a gain. Changes that only matter inside the project (CI, refactors, internal docs) are left out.
3. **Version first, then the gain.** Post 1 opens with `{{Product}} v{{version}}:` followed by one short sentence a person who has never used the product understands. No flag or command name and no detail about how the project is organised there. Commands and links belong to the last post.
4. **One post per gain**, three gains at most. More than three user gains: pick the three that matter most to a user; the release notes carry the rest.
5. **No user gain, no thread.** A release with fixes only is one single post.
6. **Limits, checked per post.** X: 280 weighted characters (a link counts 23; an emoji and a character outside the Latin ranges, such as `→`, count 2). Bluesky: 300 graphemes, links counted in full. Threads: 500 characters. LinkedIn: 3000 characters.
7. **Same structure for every product** (see Products below). Only the name, the install or download line, the release link and the site change.
8. Hacker News is never part of a release post.

## Thread (X)

Post 1, the hook:

```text
{{Product}} v{{version}}: {{gain line: what the reader gets, one short sentence}}

→ {{gain 1}}
→ {{gain 2}}
→ {{gain 3}}
```

Posts 2 to N, one per gain, in the order of the arrows:

```text
{{short title}}

{{what changed}}. {{why it matters to the reader}}.
```

Last post, version and links:

```text
{{Product}} {{version}}

{{install or download command pinned to the version}}

Notes: {{release link}}
Site: {{site}}
Sponsors: {{names}}
```

Each post replies to the previous one, so the thread reads top to bottom.

## Single post (fixes only)

```text
{{Product}} v{{version}}: {{what was fixed, in words a user recognises}}

{{install or download command pinned to the version}}
{{release link}}
Sponsors: {{names}}
```

## Condensed post (Bluesky, Substack, and any network whose compose link has no reply parameter)

One post instead of a thread: the hook, then the release link. When it does not fit in 300 graphemes, drop the last arrow before shortening a sentence.

```text
{{Product}} v{{version}}: {{gain line}}

→ {{gain 1}}
→ {{gain 2}}
→ {{gain 3}}

Notes: {{release link}}
Sponsors: {{names}}
```

## Portuguese texts (LinkedIn and Threads)

The thread file's `ptBr` holds two texts, both opening with `{{Product}} v{{version}}:` and carrying the release link:

- `ptBr.post`, for the LinkedIn company page: the thread as one post in pt-BR (hook, one short paragraph per gain, then the install line and the links), 3000 characters at most.
- `ptBr.condensed`, for Threads: the condensed post in pt-BR, 500 characters at most.

The same rules apply: only what the release says, gains not features, same order as the English thread.

## Products

| Product | Name in the post | Install or download line | Release link | Site |
|---------|------------------|--------------------------|--------------|------|
| Mission Kit (CLI, Mission Control, plugins) | `Mission Kit` | `npx missionkit@{{version}} install` | `https://github.com/mission-kit/agent-kit/releases/tag/v{{version}}` | `https://agent.missionkit.io` |
| The desktop app (from 0.8.0) and Oligarchy | The name on that product's own release | The line its release notes give | That product's GitHub Release | That product's site |
| Night Shift, Mini Runner | `Night Shift`, `Mini Runner` | `git clone --branch v{{version}} https://github.com/mission-kit/<repository>` | `https://github.com/mission-kit/<repository>/releases/tag/v{{version}}` | None: leave `site` out |

The npm package and the repository in the first row are the ones live today; they change with the rename only once the new names are published. `missionkit` is published with every CLI release at the same version and runs `@dadado/agent-kit-cli` at that version; releases before the first lockstep `missionkit` publish exist only as `@dadado/agent-kit-cli@<version>` (the 6.22.1 example below is one). Never write an install line that does not resolve.

## Example (Mission Kit 6.22.1)

Posts 2 to 5 are the draft approved on 2026-11-24. Post 1 and the condensed post are written to the opening rule of 2026-12-20; the pt-BR texts follow them. The thread covers the closed 6.22.0 and 6.22.1 sections, released one day apart.

```text
Mission Kit v6.22.1: a second model can now check every step of your coding agent's run.

→ a finding stops the run before the agent builds on a mistake
→ build with Opus, review with Sonnet or Fable on one Claude plan
→ Mission Control stops calling a fresh repo "broken"
```

```text
Review on every tick

Set roles.reviewer.scope to "tick" and a reviewer model checks each tick of `agent-kit run-plan`. If it finds something, the run stops and the finding lands as a ticket for you. No more agents building on top of a mistake.
```

```text
Same-family review, one subscription

Only the identical model is refused now. Opus builds, Sonnet or Fable reviews.

The reviewer is also checked against the model that actually ran, so a --model sonnet run can't be quietly reviewed by Sonnet.
```

```text
An honest first run

A new workspace shows "Not started" and one next step (/start-project) instead of a red Health page. A plugin installed in Cursor or Claude Code counts as working. Every check says what it found and where.
```

```text
Mission Kit 6.22.1

npx @dadado/agent-kit-cli@6.22.1 install

Notes: https://github.com/mission-kit/agent-kit/releases/tag/v6.22.1
Site: https://agent.missionkit.io
```

Condensed, for Bluesky and Substack:

```text
Mission Kit v6.22.1: a second model can now check every step of your coding agent's run.

→ a finding stops the run before the agent builds on a mistake
→ build with Opus, review with Sonnet or Fable on one Claude plan

Notes: https://github.com/mission-kit/agent-kit/releases/tag/v6.22.1
```

`ptBr.post`, for the LinkedIn page:

```text
Mission Kit v6.22.1: um segundo modelo agora pode conferir cada passo da execução do seu agente de código.

Revisão em cada tick: com roles.reviewer.scope em "tick", um modelo revisor confere cada tick de `agent-kit run-plan`. Se encontrar algo, a execução para e o achado vira um ticket para você.

Revisão na mesma família, uma assinatura: só o modelo idêntico é recusado agora. O Opus constrói, o Sonnet ou o Fable revisam.

Primeira execução honesta: um workspace novo mostra "Not started" e um próximo passo (/start-project) em vez de uma página de saúde vermelha.

npx @dadado/agent-kit-cli@6.22.1 install
Notas: https://github.com/mission-kit/agent-kit/releases/tag/v6.22.1
Site: https://agent.missionkit.io
```

`ptBr.condensed`, for Threads:

```text
Mission Kit v6.22.1: um segundo modelo agora pode conferir cada passo da execução do seu agente de código.

→ um achado para a execução antes que o agente construa sobre um erro
→ construa com Opus e revise com Sonnet ou Fable no mesmo plano Claude

Notas: https://github.com/mission-kit/agent-kit/releases/tag/v6.22.1
```
