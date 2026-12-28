import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentKitManifest } from "../manifest/types.js";
import {
  DEFAULT_REGISTRY_URL,
  defaultRefOf,
  LEGACY_REGISTRY_URLS,
  recordedRegistryRef,
  registryRefFor,
} from "../registry/resolve.js";
import { olderPinnedRef, resolveRegistryFromCli } from "./resolve-cli.js";
import { KIT_VERSION } from "./version.js";

const resolveRootMock = vi.hoisted(() => vi.fn());
const infoMock = vi.hoisted(() => vi.fn());
const warnMock = vi.hoisted(() => vi.fn());

vi.mock("../registry/resolve.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../registry/resolve.js")>();
  return { ...mod, resolveRegistryRoot: (...args: unknown[]) => resolveRootMock(...args) };
});

vi.mock("../utils/logger.js", () => ({
  logger: { info: infoMock, warn: warnMock, success: vi.fn(), error: vi.fn() },
}));

function manifestWith(url: string, ref = "main"): AgentKitManifest {
  return { registry: { url, ref } } as AgentKitManifest;
}

describe("resolveRegistryFromCli registry source notice", () => {
  beforeEach(() => {
    resolveRootMock.mockReset().mockResolvedValue({ root: "/r", source: "remote-cache" });
    infoMock.mockReset();
    warnMock.mockReset();
  });

  it("prints nothing when the url comes from --url or the built-in default", async () => {
    await resolveRegistryFromCli({ cwd: "/p", manifest: null });
    await resolveRegistryFromCli({
      cwd: "/p",
      url: "https://example.com/fork",
      manifest: manifestWith("https://example.com/other"),
    });
    expect(infoMock).not.toHaveBeenCalled();
    expect(warnMock).not.toHaveBeenCalled();
    expect(resolveRootMock.mock.calls[1]?.[0].registryUrl).toBe("https://example.com/fork");
  });

  it("prints an info line when the manifest carries the default url", async () => {
    await resolveRegistryFromCli({ cwd: "/p", manifest: manifestWith(DEFAULT_REGISTRY_URL, "v1") });
    expect(infoMock).toHaveBeenCalledTimes(1);
    expect(infoMock).toHaveBeenCalledWith(`registry: ${DEFAULT_REGISTRY_URL}@v1 (from manifest)`);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it("treats the pre-transfer url recorded by existing installs as the default registry", async () => {
    // The public repo moved to mission-kit/agent-kit on 2026-12-13; manifests
    // written before that keep the old URL (GitHub redirects it), so neither
    // form, with or without .git, fires the trust warning.
    const [legacy] = LEGACY_REGISTRY_URLS;
    expect(legacy).toBeDefined();
    await resolveRegistryFromCli({ cwd: "/p", manifest: manifestWith(legacy as string, "v1") });
    await resolveRegistryFromCli({ cwd: "/p", manifest: manifestWith(`${legacy}.git`, "v1") });
    expect(infoMock).toHaveBeenCalledWith(`registry: ${legacy}@v1 (from manifest)`);
    expect(warnMock).not.toHaveBeenCalled();
    expect(resolveRootMock.mock.calls[0]?.[0].registryUrl).toBe(legacy);
  });

  it("leaves the prerelease branch when a release CLI runs, and only there", async () => {
    const other = "https://example.com/fork";
    await resolveRegistryFromCli({
      cwd: "/p",
      manifest: manifestWith(DEFAULT_REGISTRY_URL, "next"),
    });
    await resolveRegistryFromCli({ cwd: "/p", manifest: manifestWith(other, "next") });
    await resolveRegistryFromCli({
      cwd: "/p",
      ref: "next",
      manifest: manifestWith(DEFAULT_REGISTRY_URL),
    });
    const refs = resolveRootMock.mock.calls.map(([options]) => options.registryRef);
    expect(refs).toEqual([registryRefFor(KIT_VERSION), "next", "next"]);
  });

  it("adds a warning line when the manifest url is not the default", async () => {
    const url = "https://example.com/fork";
    await resolveRegistryFromCli({ cwd: "/p", manifest: manifestWith(url) });
    expect(infoMock).toHaveBeenCalledWith(`registry: ${url}@main (from manifest)`);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock.mock.calls[0]?.[0]).toContain(url);
    expect(resolveRootMock.mock.calls[0]?.[0].registryUrl).toBe(url);
  });
});

describe("the public branch a CLI reads", () => {
  it("is next for a prerelease and main for a release", () => {
    expect(registryRefFor("7.0.0")).toBe("main");
    expect(registryRefFor("7.0.0-rc.1")).toBe("next");
  });

  it("follows the CLI, also in a repository that recorded the other one", () => {
    expect(defaultRefOf("https://example.com/fork", "7.0.0-rc.1")).toBe("main");
    expect(defaultRefOf(DEFAULT_REGISTRY_URL, "7.0.0-rc.1")).toBe("next");
    expect(recordedRegistryRef({ ref: "main" }, "7.0.0-rc.1")).toBe("next");
    expect(recordedRegistryRef({ ref: "next" }, "7.0.0")).toBe("main");
    expect(recordedRegistryRef({ url: LEGACY_REGISTRY_URLS[0], ref: "next" }, "7.0.0")).toBe(
      "main",
    );
  });

  it("leaves a version, a branch and another registry as they were recorded", () => {
    expect(recordedRegistryRef({ ref: "v6.38.1" }, "7.0.0-rc.1")).toBe("v6.38.1");
    // The public tag of a prerelease is a pin like any other version tag.
    const pin: AgentKitManifest = {
      schemaVersion: 1,
      version: "7.0.0-rc.1",
      registry: { ref: "next-v7.0.0-rc.1" },
    };
    expect(olderPinnedRef(pin, "7.0.0")).toBe("next-v7.0.0-rc.1");
    expect(olderPinnedRef(pin, "7.0.0-rc.1")).toBeNull();
    expect(recordedRegistryRef({ ref: "staging" }, "7.0.0")).toBe("staging");
    expect(recordedRegistryRef({}, "7.0.0-rc.1")).toBeUndefined();
    expect(
      recordedRegistryRef({ url: "https://example.com/fork", ref: "main" }, "7.0.0-rc.1"),
    ).toBe("main");
  });
});
