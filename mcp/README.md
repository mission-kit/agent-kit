# Mission Kit MCP

Connect your chat to Mission Kit. Ask which skill fits the job, run its playbook on the diff you pasted, and leave with the plan and HANDOFF files your coding agent reads next.

```
https://mcp.missionkit.io/mcp
```

No account and no API key. The four tools are read-only: they return text and write nothing.

|                |                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Transport      | Streamable HTTP, stateless (`POST /mcp`)                                                                                             |
| Authentication | None                                                                                                                                 |
| Tools          | 4, all annotated `readOnlyHint: true`                                                                                                |
| Registry       | `io.missionkit/mission-kit` in the [official MCP registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.missionkit) |
| License        | Apache-2.0                                                                                                                           |

## Install

Claude Code

```bash
claude mcp add --transport http mission-kit https://mcp.missionkit.io/mcp
```

Cursor

Put this in `.cursor/mcp.json`:

```json
{ "mcpServers": { "mission-kit": { "url": "https://mcp.missionkit.io/mcp" } } }
```

VS Code

```bash
code --add-mcp '{"name":"mission-kit","type":"http","url":"https://mcp.missionkit.io/mcp"}'
```

Codex

```bash
codex mcp add mission-kit --url https://mcp.missionkit.io/mcp
```

Gemini CLI

```bash
gemini mcp add --transport http mission-kit https://mcp.missionkit.io/mcp
```

Claude and ChatGPT on the web: open Settings, go to Connectors, add a custom connector and paste the URL.

## Tools

| Tool                 | Use it when                                                                                    | Input                                                                           | Returns                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `search_kit`         | You want the skill or pack for a task.                                                         | `query` (optional; empty lists the catalog), `limit` (1 to 50, default 8)       | Matching skills and packs, each with its install command. |
| `get_skill`          | You want to apply a skill in the chat, like clean-code on a diff or security-review on a file. | `id` from `search_kit`                                                          | The skill's full `SKILL.md` playbook.                     |
| `draft_plan_file`    | You agreed on a plan and want it as a Mission Kit `.plan.md` any coding agent can execute.     | `name`, `goal`, `phases` (1 to 12, each with a title and to-dos)                | The file text and the path to save it under.              |
| `draft_handoff_file` | You're stopping for the day and the next session needs a `HANDOFF.md` to read first.           | `plan_name`, `done`, `next_steps`, optional `decisions`, `open_issues`, `files` | The file text and the path to save it under.              |

The two `draft_` tools format the text you give them. Saving the file in your repository is done by you or by your coding agent.

Every tool declares `readOnlyHint: true`, `destructiveHint: false` and `openWorldHint: false`, and an output schema for its structured result.

## Try it

| Prompt                                                                                 | What happens                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| "Which Mission Kit skill helps me write Postgres migrations?"                          | `search_kit` returns `sql-postgres` and the command that installs it.                                                    |
| "Clean up this diff with Mission Kit's clean-code skill."                              | `get_skill` returns the clean-code playbook and the assistant applies it to the diff in the chat.                        |
| "Turn our plan for adding Stripe Checkout into a Mission Kit plan file."               | `draft_plan_file` returns a `.plan.md` with one to-do per step and the path `.cursor/plans/add-stripe-checkout.plan.md`. |
| "I'm stopping for today. Write the HANDOFF so my coding agent picks this up tomorrow." | `draft_handoff_file` returns a `HANDOFF.md` with the current state, decisions and the next step.                         |

The full kit, with the slash commands and the git routine, installs in a repo:

```bash
npx missionkit@latest install
```

## Limits

- `OPENAI_APPS_CHALLENGE`, when set in the environment, is served as plain text at `/.well-known/openai-apps-challenge` (domain verification for a ChatGPT app listing). Unset, the path answers 404.

- Request body: 256 KB.
- `POST /mcp` only. `GET` and `DELETE` answer 405: the server keeps no session and sends no server-initiated messages.
- Cross-origin requests are allowed (`Access-Control-Allow-Origin: *`); the server holds no credentials and no user data.

## Privacy

The server reads the bundled public skills and packs and formats the text you send. It has no database: the application uses the text of a request to build the response and does not store it, log it, or send it to a third party. It sets no cookies and has no analytics or telemetry.

The endpoint runs on a third-party web host behind its CDN. The host and the CDN keep their own access logs under their own policies; this project does not configure or read them.

Full policy: [PRIVACY.md](https://github.com/mission-kit/agent-kit/blob/main/PRIVACY.md).

## Run your own

From a checkout of this repository:

```bash
pnpm install
pnpm --filter mission-kit-mcp run data     # builds src/data.json from skills/ and registry/
pnpm --filter mission-kit-mcp start        # http://localhost:8787/mcp
pnpm --filter mission-kit-mcp test
```

`pnpm --filter mission-kit-mcp run bundle` writes `mcp/dist/deploy/`: one bundled file with the dependencies and the data inside, started with `node src/node.mjs` on Node 22.12 or newer. `PORT` sets the port.

## Support

Open an [issue](https://github.com/mission-kit/agent-kit/issues). Security reports: [SECURITY.md](https://github.com/mission-kit/agent-kit/blob/main/SECURITY.md).

Apache-2.0
