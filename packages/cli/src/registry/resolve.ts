import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { KIT_VERSION } from "../lifecycle/version.js";
import { acquireDirLock, refreshLockOwner, releaseDirLock } from "../utils/dir-lock.js";
import { fileExists } from "../utils/fs.js";
import { readKitEnv } from "../utils/kit-env.js";
import { REGISTRY_INDEX_REL } from "./paths.js";

const execFileAsync = promisify(execFile);

/** Registry cache lock (`${cacheDir}.lock`); the pattern lives in utils/dir-lock.ts. */
function acquireCacheLock(cacheDir: string): Promise<() => Promise<void>> {
  return acquireDirLock(cacheDir, {
    vanishedMessage: (target) =>
      `Timed out acquiring cache lock on ${target}: the lock parent directory kept vanishing (concurrent cache clear?).`,
    timeoutMessage: (target) =>
      `Timed out waiting for cache lock on ${target}. Another install may be stuck.`,
  });
}

const releaseCacheLock = releaseDirLock;

// refreshLockOwner is exported for tests only (like releaseCacheLock); none of
// these are re-exported from a package entry point.
export { acquireCacheLock, refreshLockOwner, releaseCacheLock };

export const DEFAULT_REGISTRY_URL = "https://github.com/mission-kit/agent-kit";

/** Public branch with the files of the last release, and the one with those of the last prerelease. */
const RELEASE_REF = "main";
const PRERELEASE_REF = "next";

/**
 * The branch this CLI reads. A prerelease CLI reads the prerelease files: with those of `main`
 * it would install the last release and record it as the prerelease.
 */
export function registryRefFor(version: string): string {
  return version.includes("-") ? PRERELEASE_REF : RELEASE_REF;
}

export const DEFAULT_REGISTRY_REF = registryRefFor(KIT_VERSION);

/** The ref to read when none was given. A fork need not have the prerelease branch. */
export function defaultRefOf(url: string, version: string = KIT_VERSION): string {
  return isDefaultRegistryUrl(url) ? registryRefFor(version) : RELEASE_REF;
}

/**
 * The ref to read for the `registry` a manifest recorded. In the default registry the two
 * branches above follow the CLI and are no choice of the user: a repository that tried a
 * prerelease goes back to releases with the first release CLI, and the other way round.
 */
export function recordedRegistryRef(
  { url = DEFAULT_REGISTRY_URL, ref }: { url?: string; ref?: string },
  version: string = KIT_VERSION,
): string | undefined {
  const follows = isDefaultRegistryUrl(url) && (ref === RELEASE_REF || ref === PRERELEASE_REF);
  return follows ? registryRefFor(version) : ref;
}

/**
 * Pre-transfer URLs of the default registry. The public repo moved from the
 * agent-kit-startup account to mission-kit/agent-kit on 2026-12-13 and GitHub
 * redirects the old URL, so installs that recorded it in `.cursor/agent-kit.json`
 * keep fetching from it and must not get the untrusted-registry warning.
 */
export const LEGACY_REGISTRY_URLS: readonly string[] = [
  "https://github.com/agent-kit-startup/agent-kit",
];

function normalizeRegistryUrl(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/** True when `url` names the default registry, under its current or a pre-transfer URL. */
export function isDefaultRegistryUrl(url: string): boolean {
  const normalized = normalizeRegistryUrl(url);
  return [DEFAULT_REGISTRY_URL, ...LEGACY_REGISTRY_URLS].some(
    (known) => normalizeRegistryUrl(known) === normalized,
  );
}

// url/ref can come from a project's committed .cursor/agent-kit.json — treat as
// untrusted input. Restrict to https and block git argument injection (leading -)
// and exotic transports (ext::, file://, ssh aliases) that can execute commands.
const SAFE_URL = /^https:\/\/[^\s]+$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export function assertSafeRegistrySource(url: string, ref: string): void {
  if (!SAFE_URL.test(url)) {
    throw new Error(
      `Refusing registry url "${url}": only https:// URLs are allowed. Use --registry <local-path> for local checkouts.`,
    );
  }
  if (!SAFE_REF.test(ref)) {
    throw new Error(`Refusing registry ref "${ref}": invalid characters or leading "-".`);
  }
}

/** Env for git subprocesses: refuse non-https transports even if url slips through. */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_ALLOW_PROTOCOL: "https" };
}

export type RegistrySource = "cwd" | "flag" | "env" | "remote-cache";

export interface ResolvedRegistry {
  root: string;
  source: RegistrySource;
  url?: string;
  ref?: string;
  /** Release the cache lock when the caller is done reading/writing from {@link root}. */
  unlock?: () => Promise<void>;
}

function cacheKey(url: string, ref: string): string {
  return createHash("sha256").update(`${url}@${ref}`).digest("hex").slice(0, 16);
}

async function hasRegistryIndex(root: string): Promise<boolean> {
  return fileExists(path.join(root, REGISTRY_INDEX_REL));
}

async function cloneRegistry(url: string, ref: string, dest: string): Promise<void> {
  const { mkdir, rm } = await import("node:fs/promises");
  await mkdir(path.dirname(dest), { recursive: true });
  // A killed or failed clone leaves a partial dest that makes every later clone fail
  // with "already exists". The caller holds `${dest}.lock`, so clearing dest is safe.
  const clearPartial = () => rm(dest, { recursive: true, force: true });
  await clearPartial();
  try {
    await execFileAsync("git", ["clone", "--depth", "1", "--branch", ref, "--", url, dest], {
      env: gitEnv(),
    });
  } catch (firstErr) {
    try {
      await clearPartial();
      await execFileAsync("git", ["clone", "--depth", "1", "--", url, dest], { env: gitEnv() });
      await execFileAsync("git", ["checkout", ref, "--"], { cwd: dest, env: gitEnv() });
    } catch (secondErr) {
      const msg = secondErr instanceof Error ? secondErr.message : String(secondErr);
      if (/403|Authentication|could not read Username/i.test(msg)) {
        throw new Error(
          `Registry clone failed (auth/access): ${url}@${ref}. Check git credentials or use --registry <local-path> for a local checkout.`,
        );
      }
      if (/Could not resolve host|Network is unreachable|Connection refused/i.test(msg)) {
        throw new Error(
          `Registry clone failed (network): ${url}@${ref}. Check network/proxy settings or use --registry <local-path>.`,
        );
      }
      throw new Error(
        `Registry clone failed: ${url}@${ref}. ${msg}. Use --registry <local-path> if you have a local checkout.`,
      );
    }
  }
}

async function refreshCache(cacheDir: string, ref: string): Promise<void> {
  try {
    // Fetch the pinned ref explicitly: a bare fetch follows the clone's default-branch
    // refspec, and the reset below would silently move a pinned cache to that tip.
    await execFileAsync("git", ["fetch", "--depth", "1", "origin", ref], {
      cwd: cacheDir,
      env: gitEnv(),
    });
    await execFileAsync("git", ["reset", "--hard", "FETCH_HEAD"], {
      cwd: cacheDir,
      env: gitEnv(),
    });
  } catch {
    // Offline / shallow quirks — keep existing cache.
  }
}

/** True when {@link resolveRegistryRoot} reads a local folder, so `registryRef` is not used. */
export async function usesLocalRegistry(options: {
  cwd: string;
  registryPath?: string;
}): Promise<boolean> {
  return Boolean(
    options.registryPath || readKitEnv("REGISTRY") || (await hasRegistryIndex(options.cwd)),
  );
}

/**
 * Resolve where registry files live.
 * Order: --registry flag → AGENT_KIT_REGISTRY → cwd (if has registry/) → remote cache.
 */
export async function resolveRegistryRoot(options: {
  cwd: string;
  registryPath?: string;
  registryUrl?: string;
  registryRef?: string;
  refresh?: boolean;
}): Promise<ResolvedRegistry> {
  if (options.registryPath) {
    const root = path.resolve(options.registryPath);
    if (!(await hasRegistryIndex(root))) {
      throw new Error(`No ${REGISTRY_INDEX_REL} under --registry ${root}`);
    }
    return { root, source: "flag" };
  }

  const envPath = readKitEnv("REGISTRY");
  if (envPath) {
    const root = path.resolve(envPath);
    if (!(await hasRegistryIndex(root))) {
      throw new Error(`No ${REGISTRY_INDEX_REL} under AGENT_KIT_REGISTRY=${root}`);
    }
    return { root, source: "env", url: options.registryUrl, ref: options.registryRef };
  }

  if (await hasRegistryIndex(options.cwd)) {
    return {
      root: path.resolve(options.cwd),
      source: "cwd",
      url: options.registryUrl,
      ref: options.registryRef,
    };
  }

  const url = options.registryUrl ?? DEFAULT_REGISTRY_URL;
  const ref = options.registryRef ?? defaultRefOf(url);
  assertSafeRegistrySource(url, ref);
  const dest = path.join(homedir(), ".cache", "agent-kit", "registry", cacheKey(url, ref));

  const unlock = await acquireCacheLock(dest);
  let ownershipTransferred = false;
  try {
    if (await hasRegistryIndex(dest)) {
      await refreshCache(dest, ref);
    } else {
      await cloneRegistry(url, ref, dest);
      if (!(await hasRegistryIndex(dest))) {
        throw new Error(`Cloned ${url}@${ref} but ${REGISTRY_INDEX_REL} is missing`);
      }
    }
    ownershipTransferred = true;
    return { root: dest, source: "remote-cache", url, ref, unlock };
  } finally {
    if (!ownershipTransferred) {
      await unlock();
    }
  }
}
