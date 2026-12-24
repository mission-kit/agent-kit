/**
 * Desktop side of release-mirror.mjs --open (ADR 2026-11-21_community-presence-discord-and-
 * release-mirror, amendment 2026-12-20b). Factory-only, local, never CI. It does two things
 * only: put one text on the clipboard and open one compose page in the default browser. It
 * never types, clicks or posts inside a network; the operator publishes.
 *
 * Kept apart from release-mirror.mjs so that file stays free of process spawns and env reads.
 */
import { spawn, spawnSync } from "node:child_process";

/**
 * Env markers of a run nobody is watching: CI, a headless kit child, the run-plan-all agent.
 * Both names of a kit variable count: an empty new one must not hide a marker.
 */
export const UNATTENDED_MARKERS = [
  { key: "CI", label: "CI" },
  { key: "MISSIONKIT_HEADLESS", label: "headless Agent Kit run" },
  { key: "AGENT_KIT_HEADLESS", label: "headless Agent Kit run" },
  { key: "MISSIONKIT_QUEUE_LEASE_SESSION", label: "run-plan-all ship lane" },
  { key: "AGENT_KIT_QUEUE_LEASE_SESSION", label: "run-plan-all ship lane" },
];

function markerSet(value) {
  if (value === undefined) return false;
  const v = String(value).trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false";
}

/** Why no page may be opened here, or null when an attended desktop session is present. */
export function desktopBlocker(env = process.env, platform = process.platform) {
  for (const m of UNATTENDED_MARKERS) if (markerSet(env[m.key])) return m.label;
  if (platform === "linux" && !env.WAYLAND_DISPLAY && !env.DISPLAY) return "no desktop session";
  if (!["linux", "darwin"].includes(platform)) return `unsupported platform ${platform}`;
  return null;
}

/** The commands for this platform: `copy` reads the text on stdin, `open` takes the URL. */
export function desktopCommands(env = process.env, platform = process.platform) {
  if (platform === "darwin") return { copy: ["pbcopy"], open: ["open"] };
  const copy = env.WAYLAND_DISPLAY ? ["wl-copy"] : ["xclip", "-selection", "clipboard"];
  return { copy, open: ["xdg-open"] };
}

function defaultCopy(argv, text) {
  // stdout and stderr ignored: wl-copy forks a clipboard server that keeps inherited pipes open.
  const r = spawnSync(argv[0], argv.slice(1), {
    input: text,
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 5000,
  });
  if (r.error) return r.error.message;
  return r.status === 0 ? null : `${argv[0]} exited ${r.status}`;
}

function defaultOpen(argv, url) {
  try {
    const child = spawn(argv[0], [...argv.slice(1), url], { detached: true, stdio: "ignore" });
    // A missing opener is reported as an async event; without a handler it crashes the run.
    child.on("error", (err) => process.stderr.write(`${argv[0]}: ${err.message}\n`));
    child.unref();
    return null;
  } catch (err) {
    return err?.message ?? String(err);
  }
}

/**
 * Copy `clipboard` (when given), then open `url`. Returns `{ ok, reason }`; never throws.
 * `run` is injected by tests so nothing real is opened there.
 */
export function openCompose(
  { url, clipboard },
  { env = process.env, platform = process.platform, copy = defaultCopy, open = defaultOpen } = {},
) {
  const blocker = desktopBlocker(env, platform);
  if (blocker) return { ok: false, reason: `not opened (${blocker}); the step is owed` };
  if (!/^https:\/\//.test(url ?? "")) return { ok: false, reason: `not an https URL: ${url}` };
  const cmds = desktopCommands(env, platform);
  if (typeof clipboard === "string") {
    const err = copy(cmds.copy, clipboard);
    if (err) return { ok: false, reason: `clipboard failed (${err}); page not opened` };
  }
  const err = open(cmds.open, url);
  if (err) return { ok: false, reason: `open failed (${err})` };
  return { ok: true, reason: null };
}
