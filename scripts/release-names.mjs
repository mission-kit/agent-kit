#!/usr/bin/env node
/**
 * Names a release gets in public: the Git tag and the npm dist-tag (ADR
 * 2026-12-27_prerelease-public-branch-and-dist-tag-next, amendment 2026-12-27).
 *
 *   node scripts/release-names.mjs tag 7.0.0-rc.1              next-v7.0.0-rc.1
 *   node scripts/release-names.mjs dist-tag missionkit 6.39.1  v6-latest while npm has 7.0.0
 *
 * No dependency: the publish jobs run it before the install.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

function parse(version) {
  const match = VERSION.exec(String(version ?? ""));
  if (!match) throw new Error(`Not a version: ${JSON.stringify(version)}`);
  return { core: match.slice(1, 4).map(Number), prerelease: Boolean(match[4]) };
}

/** True for `7.0.0-rc.1` and `v7.0.0-rc.1`. */
export function isPrereleaseVersion(version) {
  return /^v?\d+\.\d+\.\d+-/.test(String(version ?? ""));
}

/**
 * The public tag of a version. CLIs up to 6.38.1 read the public tag `v7.0.0-rc.1` as release
 * 7.0.0 and offer it; a tag that does not start with a version is none to them.
 */
export function publicReleaseTag(version) {
  return parse(version).prerelease ? `next-v${version}` : `v${version}`;
}

/** Below zero when release `a` is older than release `b`. Prerelease parts are not compared. */
export function compareReleases(a, b) {
  const [left, right] = [parse(a).core, parse(b).core];
  for (let n = 0; n < 3; n += 1) if (left[n] !== right[n]) return left[n] - right[n];
  return 0;
}

/**
 * The npm dist-tag of a version. `latest` never goes back: a fix for an older line gets the tag
 * of its major version. `current` is the version under `latest`, null when there is none.
 */
export function npmDistTag(version, current) {
  const { core, prerelease } = parse(version);
  if (prerelease) return "next";
  return current && compareReleases(version, current) < 0 ? `v${core[0]}-latest` : "latest";
}

/** Version under `latest` on npm, null for a package npm does not have. Any other failure throws. */
export function npmLatest(name, run = spawnSync) {
  const view = run("npm", ["view", name, "dist-tags.latest", "--json"], { encoding: "utf8" });
  if (view.status !== 0) {
    if (/\bE404\b/.test(`${view.stdout}${view.stderr}`)) return null;
    throw new Error(`npm view ${name} failed; the dist-tag is not known. ${view.stderr ?? ""}`);
  }
  const latest = view.stdout.trim() ? JSON.parse(view.stdout) : null;
  if (latest !== null) parse(latest);
  return latest;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [what, ...rest] = process.argv.slice(2);
  try {
    if (what === "tag" && rest.length === 1) {
      console.log(publicReleaseTag(rest[0]));
    } else if (what === "dist-tag" && rest.length === 2) {
      const [name, version] = rest;
      console.log(npmDistTag(version, isPrereleaseVersion(version) ? null : npmLatest(name)));
    } else {
      throw new Error("Usage: release-names.mjs tag <version> | dist-tag <package> <version>");
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
