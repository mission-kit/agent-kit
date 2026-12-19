import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildData, MAX_SKILL_BYTES } from "../scripts/build-data.mjs";
import {
  createHandler,
  HANDOFF_PATH,
  MAX_BODY_BYTES,
  PLAN_DIR,
  planPath,
  renderHandoff,
  renderPlan,
  searchKit,
} from "../src/server.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixture");
const data = buildData(FIXTURE);
const NOW = new Date("2026-12-19T10:30:00Z");
const handle = createHandler(data, { now: () => NOW });
const URL_MCP = "http://localhost/mcp";
const HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

async function rpc(method, params) {
  const response = await handle(
    new Request(URL_MCP, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return { response, json: await response.json() };
}

const call = (name, args) => rpc("tools/call", { name, arguments: args });

test("buildData bundles registry skills, kit skills and packs from the tree", () => {
  assert.equal(data.version, "9.9.9");
  assert.deepEqual(
    data.skills.map((skill) => [skill.id, skill.tier, skill.install]),
    [
      ["beta", "core", "npx missionkit@latest add beta"],
      ["alpha", "kit", "npx missionkit@latest install"],
    ],
  );
  assert.equal(data.skills[1].description, "Alpha playbook for release checks.");
  assert.deepEqual(data.packs, [
    {
      id: "starter",
      title: "Starter",
      description: "First skills for a new repository.",
      members: ["skill:beta"],
      install: "npx missionkit@latest install --pack starter",
    },
  ]);
});

test("buildData refuses a tree without the public layout", () => {
  assert.throws(() => buildData(join(FIXTURE, "registry")), /Pass --root/);
});

test("skill size budget is below the tool result limit", () => {
  assert.ok(MAX_SKILL_BYTES <= 40 * 1024);
});

test("searchKit ranks id matches first and lists everything for an empty query", () => {
  assert.deepEqual(
    searchKit(data, "postgres").map((item) => item.id),
    ["beta"],
  );
  assert.deepEqual(
    searchKit(data, "").map((item) => `${item.type}:${item.id}`),
    ["skill:beta", "skill:alpha", "pack:starter"],
  );
  assert.equal(searchKit(data, "", 1).length, 1);
  assert.deepEqual(searchKit(data, "zzzz"), []);
});

test("renderPlan writes unique to-do ids and escapes YAML strings", () => {
  const file = renderPlan({
    name: 'Ship "v2": now',
    goal: "Checkout works end to end.",
    phases: [
      { title: "Setup", todos: ["Install the SDK", "Install the SDK"] },
      { title: "Flow", todos: ["Create the session route"] },
    ],
  });
  assert.match(file, /^---\nname: "Ship \\"v2\\": now"\n/);
  assert.ok(file.includes("  - id: phase0-1-install-the-sdk\n"));
  assert.ok(file.includes("  - id: phase0-2-install-the-sdk\n"));
  assert.ok(file.includes("  - id: phase1-1-create-the-session-route\n"));
  assert.ok(file.includes("### Phase 1: Flow\n- Create the session route\n"));
  assert.equal(planPath("Add Stripe Checkout"), `${PLAN_DIR}/add-stripe-checkout.plan.md`);
});

test("renderHandoff stamps the given time and fills empty lists", () => {
  const file = renderHandoff(
    { plan_name: "Add Stripe", done: "Routes written.", next_steps: "Write the webhook." },
    NOW,
  );
  assert.ok(file.includes("- **Plan:** add-stripe.plan.md"));
  assert.ok(file.includes("- **Last updated:** 2026-12-19 10:30 UTC"));
  assert.ok(file.includes("## Files Touched\n- none recorded"));
  assert.ok(file.includes("## Instruction for Next Agent\nWrite the webhook."));
});

test("initialize reports name, version, website and instructions", async () => {
  const { response, json } = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(json.result.serverInfo.name, "mission-kit");
  assert.equal(json.result.serverInfo.version, "9.9.9");
  assert.equal(json.result.serverInfo.websiteUrl, "https://missionkit.io");
  assert.match(json.result.instructions, /read-only/);
});

test("tools/list: four read-only tools with title, annotations and output schema", async () => {
  const { json } = await rpc("tools/list");
  const tools = json.result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["search_kit", "get_skill", "draft_plan_file", "draft_handoff_file"],
  );
  for (const tool of tools) {
    assert.ok(tool.title, `${tool.name} title`);
    assert.ok(tool.description.length <= 400, `${tool.name} description length`);
    assert.ok(tool.outputSchema, `${tool.name} outputSchema`);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
  }
});

test("search_kit returns structured results and text", async () => {
  const { json } = await call("search_kit", { query: "postgres" });
  assert.equal(json.result.structuredContent.results[0].id, "beta");
  assert.match(json.result.content[0].text, /install: npx missionkit@latest add beta/);
  const all = await call("search_kit", {});
  assert.equal(all.json.result.structuredContent.results.length, 3);
  const none = await call("search_kit", { query: "zzzz" });
  assert.match(none.json.result.content[0].text, /empty query/);
});

test("get_skill returns the playbook, and an error result for an unknown id", async () => {
  const { json } = await call("get_skill", { id: " Alpha " });
  assert.match(json.result.content[0].text, /# Alpha/);
  assert.equal(json.result.structuredContent.id, "alpha");
  assert.equal(json.result.structuredContent.content, undefined);
  assert.match(json.result.content[0].text, /Step one\./);
  const missing = await call("get_skill", { id: "nope" });
  assert.equal(missing.json.result.isError, true);
  assert.match(missing.json.result.content[0].text, /Known: beta, alpha/);
});

test("draft_plan_file returns the path and the file, and rejects invalid input", async () => {
  const { json } = await call("draft_plan_file", {
    name: "Add Stripe Checkout",
    goal: "Checkout works end to end in test mode.",
    phases: [{ title: "Setup", todos: ["Install the SDK"] }],
  });
  assert.equal(json.result.structuredContent.path, ".cursor/plans/add-stripe-checkout.plan.md");
  assert.match(json.result.structuredContent.file, /isProject: true/);
  const invalid = await call("draft_plan_file", { name: "x" });
  assert.equal(invalid.json.result.isError, true);
});

test("draft_handoff_file returns the handoff path and a stamped file", async () => {
  const { json } = await call("draft_handoff_file", {
    plan_name: "Add Stripe",
    done: "Routes written and tested.",
    next_steps: "Write the webhook handler.",
    decisions: ["Use hosted Checkout"],
  });
  assert.equal(json.result.structuredContent.path, HANDOFF_PATH);
  assert.match(json.result.structuredContent.file, /Last updated:\*\* 2026-12-19 10:30 UTC/);
  assert.match(json.result.structuredContent.file, /- Use hosted Checkout/);
});

test("unknown tool is an error result", async () => {
  const { json } = await call("create_plan_file", {});
  assert.equal(json.result.isError, true);
});

test("GET and DELETE on /mcp answer 405 with Allow", async () => {
  for (const method of ["GET", "DELETE"]) {
    const response = await handle(
      new Request(URL_MCP, { method, headers: { accept: "text/event-stream" } }),
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST, OPTIONS");
    assert.equal((await response.json()).error.code, -32000);
  }
});

test("OPTIONS answers the CORS preflight", async () => {
  const response = await handle(
    new Request(URL_MCP, {
      method: "OPTIONS",
      headers: { origin: "https://example.com", "access-control-request-method": "POST" },
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.match(response.headers.get("access-control-allow-headers"), /mcp-protocol-version/);
});

test("oversized body answers 413", async () => {
  const response = await handle(
    new Request(URL_MCP, {
      method: "POST",
      headers: HEADERS,
      body: "x".repeat(MAX_BODY_BYTES + 1),
    }),
  );
  assert.equal(response.status, 413);
});

test("invalid JSON answers 400, missing Accept 406", async () => {
  const invalid = await handle(
    new Request(URL_MCP, { method: "POST", headers: HEADERS, body: "{" }),
  );
  assert.equal(invalid.status, 400);
  const noAccept = await handle(
    new Request(URL_MCP, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
  assert.equal(noAccept.status, 406);
});

test("health and unknown paths", async () => {
  const health = await handle(new Request("http://localhost/health"));
  assert.equal(health.status, 200);
  assert.match(await health.text(), /Mission Kit MCP 9\.9\.9\. Endpoint: \/mcp/);
  const missing = await handle(new Request("http://localhost/nope"));
  assert.equal(missing.status, 404);
});

test("package.json, server.json and the repository root carry one version", () => {
  const json = (path) => JSON.parse(readFileSync(join(FIXTURE, "..", "..", path), "utf8"));
  const version = json("package.json").version;
  assert.equal(json("server.json").version, version);
  assert.equal(json("../package.json").version, version);
});

test("the ChatGPT domain verification path answers only when a token is set", async () => {
  const path = "http://localhost/.well-known/openai-apps-challenge";
  assert.equal((await handle(new Request(path))).status, 404);
  const verified = createHandler(data, { openaiAppsChallenge: " token-123 " });
  const response = await verified(new Request(path));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "token-123");
});
