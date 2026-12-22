import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgs, registryVersionUrl, releaseProblems } from "../scripts/check-release.mjs";

const NAME = "io.missionkit/mission-kit";
const OFFICIAL = "io.modelcontextprotocol.registry/official";

function entry(version, isLatest) {
  return { server: { name: NAME, version }, _meta: { [OFFICIAL]: { isLatest } } };
}

function sources(overrides = {}) {
  return {
    version: "6.35.0",
    serverJson: { name: NAME, version: "6.35.0" },
    initialize: { result: { serverInfo: { version: "6.35.0" } } },
    toolsList: { result: { tools: [{ name: "search_kit", annotations: { readOnlyHint: true } }] } },
    listed: entry("6.35.0", true),
    latest: entry("6.35.0", true),
    ...overrides,
  };
}

test("parseArgs takes the version from the flag or from a vX.Y.Z tag ref", () => {
  assert.equal(parseArgs(["--version", "6.35.0"]).version, "6.35.0");
  assert.equal(parseArgs([], { GITHUB_REF_NAME: "v6.35.0" }).version, "6.35.0");
  assert.deepEqual(
    parseArgs(["--attempts", "6", "--delay-ms", "0"], { GITHUB_REF_NAME: "v1.2.3" }),
    {
      version: "1.2.3",
      attempts: 6,
      delayMs: 0,
    },
  );
});

test("parseArgs refuses a missing version, a branch ref, bad counts and unknown flags", () => {
  assert.throws(() => parseArgs([]), /version must be X.Y.Z/);
  assert.throws(() => parseArgs([], { GITHUB_REF_NAME: "staging" }), /version must be X.Y.Z/);
  assert.throws(() => parseArgs(["--version", "6.35.0", "--attempts", "0"]), /--attempts/);
  assert.throws(() => parseArgs(["--version", "6.35.0", "--delay-ms", "-1"]), /--delay-ms/);
  assert.throws(() => parseArgs(["--latest"]), /unknown argument/);
});

test("a release whose four sources agree has no problems", () => {
  assert.deepEqual(releaseProblems(sources()), []);
});

test("server.json lagging the tag is reported", () => {
  const problems = releaseProblems(sources({ serverJson: { name: NAME, version: "6.34.0" } }));
  assert.deepEqual(problems, ["mcp/server.json is 6.34.0, the tag is 6.35.0"]);
});

test("a live server on another version or with a writable tool is reported", () => {
  assert.deepEqual(
    releaseProblems(sources({ initialize: { result: { serverInfo: { version: "6.34.0" } } } })),
    ["live serverInfo.version is 6.34.0, the tag is 6.35.0"],
  );
  assert.deepEqual(releaseProblems(sources({ initialize: {} })), [
    "live serverInfo.version is missing, the tag is 6.35.0",
  ]);
  assert.deepEqual(releaseProblems(sources({ toolsList: { result: { tools: [] } } })), [
    "live tools/list returned no tools",
  ]);
  assert.deepEqual(
    releaseProblems(
      sources({ toolsList: { result: { tools: [{ name: "x", annotations: {} }] } } }),
    ),
    ["a live tool is not annotated readOnlyHint: true"],
  );
});

test("a registry that does not list the tag, or names another latest, is reported", () => {
  assert.deepEqual(releaseProblems(sources({ listed: null, latest: entry("6.34.0", true) })), [
    `registry does not list ${NAME} 6.35.0`,
    "registry latest is 6.34.0, the tag is 6.35.0",
  ]);
  assert.deepEqual(
    releaseProblems(sources({ listed: entry("6.35.0", false), latest: entry("6.34.0", true) })),
    ["registry latest is 6.34.0, the tag is 6.35.0"],
  );
  assert.deepEqual(releaseProblems(sources({ listed: null, latest: null })), [
    `registry does not list ${NAME} 6.35.0`,
    "registry latest is none, the tag is 6.35.0",
  ]);
  assert.deepEqual(releaseProblems(sources({ latest: entry("6.35.0", false) })), [
    "registry latest is 6.35.0, the tag is 6.35.0",
  ]);
});

test("the registry is read by exact version, not by a paged search", () => {
  assert.equal(
    registryVersionUrl(NAME, "latest"),
    "https://registry.modelcontextprotocol.io/v0/servers/io.missionkit%2Fmission-kit/versions/latest",
  );
  assert.equal(
    registryVersionUrl(NAME, "6.35.0"),
    "https://registry.modelcontextprotocol.io/v0/servers/io.missionkit%2Fmission-kit/versions/6.35.0",
  );
});
