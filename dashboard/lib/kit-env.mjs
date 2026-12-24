/**
 * The one reader and writer of the kit's environment variables: `MISSIONKIT_<NAME>` first, then the old
 * `AGENT_KIT_<NAME>` (ADR 2026-12-22_neutral-layout-missionkit-folder, 4c). Plain `.mjs` for
 * the reason in `kit-paths.mjs`; the CLI imports `packages/cli/src/utils/kit-env.ts`.
 */

export const KIT_ENV_PREFIX = "MISSIONKIT_";
export const OLD_KIT_ENV_PREFIX = "AGENT_KIT_";

/**
 * Switch for 7.0: true prints the replacement notice when a value comes from an old name.
 * It stays false in 6.x, where the old names are the documented ones. `writeKitEnv` must set
 * both names from then on, or the notice fires on values the kit itself passed to a child.
 */
export const OLD_KIT_ENV_NOTICE = false;

let noticePrinted = false;

/**
 * Value of the kit variable `name` (without prefix, e.g. `HEADLESS`), or undefined. A new
 * name that is set wins, also when it is empty, so an empty value can turn an old one off.
 * `options.notice` and `options.write` are for tests; callers leave them out.
 */
export function readKitEnv(name, env = process.env, options = {}) {
  const current = env[`${KIT_ENV_PREFIX}${name}`];
  if (current !== undefined) return current;
  const old = env[`${OLD_KIT_ENV_PREFIX}${name}`];
  if (old !== undefined && (options.notice ?? OLD_KIT_ENV_NOTICE) && !noticePrinted) {
    noticePrinted = true; // one line per process
    const write = options.write ?? ((line) => process.stderr.write(line));
    write(
      `${OLD_KIT_ENV_PREFIX}${name} is an old name: set ${KIT_ENV_PREFIX}${name} instead. The same prefix change applies to every ${OLD_KIT_ENV_PREFIX}* variable.\n`,
    );
  }
  return old;
}

/**
 * Set kit variables (names without prefix) in `env` for a child process; an undefined value
 * clears one. Returns a function that puts back what both names held before.
 *
 * The value goes under the old name, and the new name is removed. So the value set here wins
 * over an inherited one of either name, and every child gets it: `readKitEnv` falls back to
 * the old name, and an older CLI, a shell script or an installed hook knows only that one.
 * Setting both would leave a stale new name behind when an older CLI further down sets or
 * clears only the old one.
 */
export function writeKitEnv(values, env = process.env) {
  const previous = [];
  const put = (key, value) => {
    if (value === undefined) delete env[key];
    else env[key] = value;
  };
  for (const [name, value] of Object.entries(values)) {
    const current = `${KIT_ENV_PREFIX}${name}`;
    const old = `${OLD_KIT_ENV_PREFIX}${name}`;
    previous.push([current, env[current]], [old, env[old]]);
    put(current, undefined);
    put(old, value);
  }
  return () => {
    for (const [key, value] of previous) put(key, value);
  };
}
