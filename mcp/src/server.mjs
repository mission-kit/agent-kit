// Mission Kit MCP server: read-only tools over the public skills and packs.
// The tools return text; nothing is written, stored or sent to a third party.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

/** The kit folder. A constant: this server is deployed without the path module. */
const KIT_DIR = ".cursor";
/** Where the published kit reads plans and the handoff. */
export const PLAN_DIR = `${KIT_DIR}/plans`;
export const HANDOFF_PATH = `${KIT_DIR}/HANDOFF.md`;

/** Largest request body the endpoint reads. */
export const MAX_BODY_BYTES = 256 * 1024;

const INSTALL = "npx missionkit@latest install";
const WEBSITE = "https://missionkit.io";
const DOCS = "https://github.com/mission-kit/agent-kit/tree/main/mcp";

const INSTRUCTIONS = [
  "Mission Kit is an open-source kit that makes coding agents plan, build, review and ship in a repository.",
  "search_kit finds a skill or pack; get_skill returns the text of a skill's SKILL.md.",
  "draft_plan_file and draft_handoff_file format text the user saves in their repository; they do not write files.",
  "All tools are read-only and need no account.",
].join(" ");

const ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-max-age": "86400",
};

export const slug = (text) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "plan";

const yamlString = (text) => JSON.stringify(text);

function score(item, words) {
  const haystack =
    `${item.id} ${item.title} ${item.description} ${item.category ?? ""}`.toLowerCase();
  let total = 0;
  for (const word of words) {
    if (haystack.includes(word)) total += item.id.includes(word) ? 3 : 1;
  }
  return total;
}

function catalog(data) {
  const skills = data.skills.map((skill) => ({
    type: "skill",
    id: skill.id,
    title: skill.title,
    description: skill.description,
    category: skill.category,
    install: skill.install,
  }));
  const packs = data.packs.map((pack) => ({
    type: "pack",
    id: pack.id,
    title: pack.title,
    description: pack.description,
    category: "pack",
    install: pack.install,
  }));
  return [...skills, ...packs];
}

/** Rank skills and packs by the words of the query; an empty query lists everything. */
export function searchKit(data, query = "", limit = 8) {
  const words = query
    .toLowerCase()
    .split(/\W+/)
    .filter((word) => word.length > 1);
  const all = catalog(data);
  if (words.length === 0) return all.slice(0, limit);
  return all
    .map((item) => ({ item, rank: score(item, words) }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank)
    .map(({ item }) => item)
    .slice(0, limit);
}

export function planPath(name) {
  return `${PLAN_DIR}/${slug(name)}.plan.md`;
}

export function renderPlan({ name, goal, phases }) {
  const short = (text) => slug(text).split("-").slice(0, 4).join("-");
  const todos = phases.flatMap((phase, phaseIndex) =>
    phase.todos.map((todo, todoIndex) => ({
      id: `phase${phaseIndex}-${todoIndex + 1}-${short(todo)}`,
      content: `Phase ${phaseIndex}: ${todo}`,
    })),
  );
  const front = [
    "---",
    `name: ${yamlString(name)}`,
    `overview: ${yamlString(goal)}`,
    "todos:",
    ...todos.flatMap((todo) => [
      `  - id: ${todo.id}`,
      `    content: ${yamlString(todo.content)}`,
      "    status: pending",
    ]),
    "isProject: true",
    "---",
  ];
  const body = [
    `# ${name}`,
    "",
    `**Goal:** ${goal}`,
    "",
    "## Phases",
    "",
    ...phases.flatMap((phase, phaseIndex) => [
      `### Phase ${phaseIndex}: ${phase.title}`,
      ...phase.todos.map((todo) => `- ${todo}`),
      "",
    ]),
  ];
  return [...front, "", ...body].join("\n");
}

export function renderHandoff(
  { plan_name, done, next_steps, decisions = [], open_issues = [], files = [] },
  now = new Date(),
) {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  const list = (items, empty) => (items.length ? items.map((item) => `- ${item}`) : [`- ${empty}`]);
  return [
    `# Handoff - ${plan_name}`,
    "",
    `- **Plan:** ${slug(plan_name)}.plan.md`,
    `- **Last updated:** ${stamp} UTC`,
    "",
    "## Current State",
    done,
    "",
    "## Files Touched",
    ...list(files, "none recorded"),
    "",
    "## Decisions Made",
    ...list(decisions, "none recorded"),
    "",
    "## Issues Found",
    ...list(open_issues, "none open"),
    "",
    "## Instruction for Next Agent",
    next_steps,
    "",
  ].join("\n");
}

const line = (max) => z.string().min(3).max(max);

export function createServer(data, { now = () => new Date() } = {}) {
  const server = new McpServer(
    { name: "mission-kit", title: "Mission Kit", version: data.version, websiteUrl: WEBSITE },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "search_kit",
    {
      title: "Search Mission Kit skills and packs",
      description:
        "Use when the user asks which Mission Kit skill or pack fits a task (testing, security, Postgres, n8n, clean code, docs). Returns matching skills and packs with the command that installs each one in a repository. Leave query empty to list the catalog.",
      inputSchema: {
        query: z
          .string()
          .max(200)
          .optional()
          .describe("What the user needs, in a few words. Empty lists the catalog."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results, default 8"),
      },
      outputSchema: {
        results: z.array(
          z.object({
            type: z.enum(["skill", "pack"]),
            id: z.string(),
            title: z.string(),
            description: z.string(),
            category: z.string().optional(),
            install: z.string(),
          }),
        ),
      },
      annotations: ANNOTATIONS,
    },
    async ({ query, limit }) => {
      const results = searchKit(data, query, limit);
      const text = results.length
        ? results
            .map(
              (item) => `${item.type} ${item.id}: ${item.description}\n  install: ${item.install}`,
            )
            .join("\n")
        : "No skill or pack matches. Call search_kit with an empty query to list the catalog.";
      return { structuredContent: { results }, content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "get_skill",
    {
      title: "Open a Mission Kit skill",
      description:
        "Use when the user wants to apply a Mission Kit skill in this chat (for example clean-code on a pasted diff, qa on a release, security-review on a file). Returns the full text of that skill's SKILL.md.",
      inputSchema: {
        id: z.string().min(1).max(80).describe("Skill id from search_kit, e.g. clean-code"),
      },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        description: z.string(),
        install: z.string(),
      },
      annotations: ANNOTATIONS,
    },
    async ({ id }) => {
      const wanted = id.trim().toLowerCase();
      const skill = data.skills.find((candidate) => candidate.id === wanted);
      if (!skill) {
        const known = data.skills.map((candidate) => candidate.id).join(", ");
        return {
          isError: true,
          content: [{ type: "text", text: `No skill "${id}". Known: ${known}` }],
        };
      }
      const { title, description, install, content } = skill;
      return {
        structuredContent: { id: skill.id, title, description, install },
        content: [{ type: "text", text: `${content}\n\nInstall in a repo: ${install}` }],
      };
    },
  );

  server.registerTool(
    "draft_plan_file",
    {
      title: "Draft a Mission Kit plan file",
      description:
        "Use after you and the user agree on a plan for a coding project. Formats it as a Mission Kit plan (.plan.md with to-dos in the frontmatter) that any coding agent can execute, and names the path to save it under. Returns text only; it does not write the file.",
      inputSchema: {
        name: line(120).describe("Short plan name"),
        goal: z.string().min(10).max(600).describe("Expected result in one or two sentences"),
        phases: z
          .array(
            z.object({
              title: z.string().min(1).max(120),
              todos: z.array(line(300)).min(1).max(20),
            }),
          )
          .min(1)
          .max(12),
      },
      outputSchema: { path: z.string(), file: z.string() },
      annotations: ANNOTATIONS,
    },
    async (args) => {
      const path = planPath(args.name);
      const file = renderPlan(args);
      const text = `Save as ${path}\n\n${file}\n\nNo kit in the repo yet? Run: ${INSTALL}\nThen ask your coding agent to run /start-project with this file.`;
      return { structuredContent: { path, file }, content: [{ type: "text", text }] };
    },
  );

  server.registerTool(
    "draft_handoff_file",
    {
      title: "Draft a Mission Kit HANDOFF",
      description:
        "Use when the user wants to stop and continue the work later or in another chat or agent. Formats what was done, decisions and the next step as a Mission Kit HANDOFF.md that the next session reads first. Returns text only; it does not write the file.",
      inputSchema: {
        plan_name: line(120),
        done: z.string().min(10).max(4000).describe("What was done so far"),
        next_steps: z
          .string()
          .min(10)
          .max(2000)
          .describe("One to three sentences for the next agent"),
        decisions: z.array(z.string().max(500)).max(40).optional(),
        open_issues: z.array(z.string().max(500)).max(40).optional(),
        files: z
          .array(z.string().max(500))
          .max(100)
          .optional()
          .describe("Files created or changed, with what happened to each"),
      },
      outputSchema: { path: z.string(), file: z.string() },
      annotations: ANNOTATIONS,
    },
    async (args) => {
      const file = renderHandoff(args, now());
      return {
        structuredContent: { path: HANDOFF_PATH, file },
        content: [{ type: "text", text: `Save as ${HANDOFF_PATH}\n\n${file}` }],
      };
    },
  );

  return server;
}

function rpcError(status, code, message, headers = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null });
  return new Response(body, {
    status,
    headers: { "content-type": "application/json", ...CORS, ...headers },
  });
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Stateless streamable HTTP: a new server and transport per POST. There are no
 * sessions and no server-initiated messages, so GET and DELETE answer 405.
 */
export function createHandler(data, options = {}) {
  // Domain verification token for the ChatGPT app listing; unset means the path answers 404.
  const challenge = options.openaiAppsChallenge?.trim();
  const banner = `Mission Kit MCP ${data.version}. Endpoint: /mcp\nDocs: ${DOCS}\n`;

  return async function handle(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/" || pathname === "/health") {
      return new Response(banner, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (pathname === "/.well-known/openai-apps-challenge" && challenge) {
      return new Response(challenge, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (pathname !== "/mcp") return new Response("Not found\n", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") {
      return rpcError(405, -32000, "Method not allowed. This endpoint accepts POST.", {
        allow: "POST, OPTIONS",
      });
    }
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
      return rpcError(413, -32000, `Request body over ${MAX_BODY_BYTES} bytes.`);
    }
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) {
      return rpcError(413, -32000, `Request body over ${MAX_BODY_BYTES} bytes.`);
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createServer(data, options);
    try {
      await server.connect(transport);
      const forwarded = new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body,
      });
      return withCors(await transport.handleRequest(forwarded));
    } catch {
      return rpcError(500, -32603, "Internal error.");
    } finally {
      await server.close().catch(() => {});
    }
  };
}
