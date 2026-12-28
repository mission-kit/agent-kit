import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { replaceFile, writeJson } from "./fs.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

/** Run `code` in a process that cannot write a file over 100 blocks, as with a full disk. */
function runWithFullDisk(cwd: string, code: string) {
  return spawnSync(
    "sh",
    ["-c", 'ulimit -f 100; exec "$0" "$@"', process.execPath, "--import", TSX, "-e", code],
    { cwd, encoding: "utf8" },
  );
}

const importOf = (rel: string) => JSON.stringify(pathToFileURL(path.join(SRC, rel)).href);
const FILLER = "x".repeat(300_000);

describe.skipIf(process.platform === "win32")("a write that fails halfway", () => {
  it.each([
    [
      ".claude/settings.json",
      `${JSON.stringify({ env: { MINE: FILLER } })}\n`,
      `import(${importOf("generator/claude-session-start-hook.ts")}).then((m) => m.writeClaudeSessionStartHook(process.cwd()))`,
    ],
    [
      ".codex/hooks.json",
      `${JSON.stringify({ mine: FILLER })}\n`,
      `import(${importOf("generator/codex-hooks.ts")}).then((m) => m.writeCodexHooks(process.cwd()))`,
    ],
    [
      ".qwen/settings.json",
      `${JSON.stringify({ mine: FILLER })}\n`,
      `import(${importOf("generator/qwen-settings.ts")}).then((m) => m.writeQwenSettings(process.cwd()))`,
    ],
    [
      ".gitignore",
      `# ${FILLER}\n`,
      `import(${importOf("scanner/safe-fixes.ts")}).then((m) => m.applyKitOwnedIgnores(process.cwd()))`,
    ],
    [
      ".cursor/rules/kit.mdc",
      "the version before\n",
      `import(${importOf("lifecycle/apply.ts")}).then((m) => m.copyRegistryFile("registry", process.cwd(), "big", ".cursor/rules/kit.mdc", []))`,
    ],
  ])("leaves %s as the user had it", (rel, before, code) => {
    const root = makeTempDirSync("ak-full-disk-");
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, before);
    mkdirSync(path.join(root, "registry"));
    writeFileSync(path.join(root, "registry/big"), FILLER);
    const result = runWithFullDisk(root, code);
    expect(result.stderr).toMatch(/EFBIG/);
    expect(result.status).not.toBe(0);
    expect(readFileSync(file, "utf8") === before).toBe(true);
    const left = readdirSync(path.dirname(file)).filter((name) => name !== "registry");
    expect(left).toEqual([path.basename(file)]);
  });
});

describe.skipIf(process.platform === "win32")("writeJson", () => {
  it("keeps the mode of a file that only its owner can read", async () => {
    const file = path.join(makeTempDirSync("ak-write-json-"), "config.json");
    writeFileSync(file, "{}", { mode: 0o600 });
    await writeJson(file, { a: 1 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces a symlink and a read-only file", async () => {
    const root = makeTempDirSync("ak-write-json-");
    const outside = path.join(root, "outside.json");
    writeFileSync(outside, "mine");
    symlinkSync("outside.json", path.join(root, "link.json"));
    writeFileSync(path.join(root, "locked.json"), "{}", { mode: 0o444 });
    for (const name of ["link.json", "locked.json"]) {
      await writeJson(path.join(root, name), { a: 1 });
      expect(JSON.parse(readFileSync(path.join(root, name), "utf8"))).toEqual({ a: 1 });
    }
    expect(readFileSync(outside, "utf8")).toBe("mine");
  });
});

describe.skipIf(process.platform === "win32")("replaceFile", () => {
  it("keeps the mode and a symlink, and leaves no other file", async () => {
    const root = makeTempDirSync("ak-replace-");
    const real = path.join(root, "real.json");
    writeFileSync(real, "old", { mode: 0o600 });
    symlinkSync("real.json", path.join(root, "link.json"));
    await replaceFile(path.join(root, "link.json"), "new");
    expect(readFileSync(real, "utf8")).toBe("new");
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(readdirSync(root).sort()).toEqual(["link.json", "real.json"]);
  });

  it("removes what a killed write left beside the file, and nothing else", async () => {
    const root = makeTempDirSync("ak-replace-");
    const file = path.join(root, "settings.json");
    const uuid = "88ef6a1a-5bde-46d3-973a-6e42022faf98";
    const { pid } = spawnSync("true");
    const stale = `settings.json.${pid}-${uuid}.tmp`;
    const kept = [
      `settings.json.${process.pid}-${uuid}.tmp`,
      `other.json.${pid}-${uuid}.tmp`,
      "settings.json.mine.tmp",
    ];
    for (const name of [stale, ...kept]) {
      writeFileSync(path.join(root, name), "x");
      utimesSync(path.join(root, name), 1, 1);
    }
    await replaceFile(file, "new");
    expect(readdirSync(root).sort()).toEqual(["settings.json", ...kept].sort());
  });

  it("writes in place when another name shares the file or the folder takes no new file", async () => {
    const root = makeTempDirSync("ak-replace-");
    const one = path.join(root, "one");
    writeFileSync(one, "old");
    linkSync(one, path.join(root, "two"));
    await replaceFile(one, "new");
    expect(readFileSync(path.join(root, "two"), "utf8")).toBe("new");

    const locked = path.join(root, "locked");
    mkdirSync(locked);
    writeFileSync(path.join(locked, "file"), "old");
    chmodSync(locked, 0o555);
    try {
      await replaceFile(path.join(locked, "file"), "new");
      expect(readFileSync(path.join(locked, "file"), "utf8")).toBe("new");
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  it.skipIf(otherGroup === undefined)("keeps the group", async () => {
    const file = path.join(makeTempDirSync("ak-replace-"), "file");
    for (const write of [() => replaceFile(file, "new"), () => writeJson(file, {})]) {
      writeFileSync(file, "old", { mode: 0o640 });
      chownSync(file, process.getuid?.() ?? 0, otherGroup ?? 0);
      await write();
      expect(statSync(file)).toMatchObject({ gid: otherGroup });
      expect(statSync(file).mode & 0o777).toBe(0o640);
    }
  });

  const canMount = spawnSync("unshare", ["-rm", "true"]).status === 0;
  it.skipIf(!canMount)("writes in place a file that is a mount point", () => {
    const root = makeTempDirSync("ak-replace-");
    writeFileSync(path.join(root, "host"), "old");
    writeFileSync(path.join(root, "file"), "");
    const code = `import(${importOf("utils/fs.ts")}).then((m) => m.replaceFile("file", "new"))`;
    const script = 'mount --bind host file && exec "$0" --import "$1" -e "$2"';
    const result = spawnSync("unshare", ["-rm", "sh", "-c", script, process.execPath, TSX, code], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(readFileSync(path.join(root, "host"), "utf8")).toBe("new");
  });

  it.skipIf(process.getuid?.() === 0)("does not replace a read-only file", async () => {
    const root = makeTempDirSync("ak-replace-");
    const file = path.join(root, "file");
    writeFileSync(file, "old", { mode: 0o444 });
    await expect(replaceFile(file, "new")).rejects.toThrow(/EACCES/);
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  it("never leaves a file that it writes in place empty for a reader", async () => {
    const root = makeTempDirSync("ak-in-place-");
    const file = path.join(root, "a.json");
    writeFileSync(file, "x".repeat(200_000));
    linkSync(file, path.join(root, "b.json"));
    let writing = true;
    const writes = (async () => {
      for (let i = 0; i < 200; i++) await replaceFile(file, "y".repeat(200_000 - i));
    })().finally(() => {
      writing = false;
    });
    let smallest = Number.POSITIVE_INFINITY;
    while (writing) {
      smallest = Math.min(smallest, statSync(file).size);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await writes;
    expect(smallest).toBeGreaterThan(199_000);
    expect(readFileSync(file, "utf8")).toBe("y".repeat(199_801));
  });

  const acl = (...args: string[]) => spawnSync(args[0] ?? "", args.slice(1), { encoding: "utf8" });
  const aclRoot = makeTempDirSync("ak-acl-");
  writeFileSync(path.join(aclRoot, "probe"), "");
  const hasAcl = acl("setfacl", "-m", "u:0:r", path.join(aclRoot, "probe")).status === 0;

  it.skipIf(!hasAcl)(
    "keeps an access list, and gives the group nothing it did not have",
    async () => {
      const root = makeTempDirSync("ak-acl-");
      for (const [name, write] of [
        ["settings.json", (file: string) => replaceFile(file, "new")],
        ["config.json", (file: string) => writeJson(file, { a: 1 })],
      ] as const) {
        const file = path.join(root, name);
        writeFileSync(file, "{}", { mode: 0o600 });
        acl("setfacl", "-m", "u:0:rw,g::---", file);
        await write(file);
        const after = acl("getfacl", "-c", file).stdout;
        expect(after, name).toContain("group::---");
        expect(after, name).toContain("user:root:rw-");
      }
    },
  );

  // The Rust `ls` (Ubuntu 25.10 and later) prints the same line as the GNU one.
  it.skipIf(process.platform !== "linux").each([
    ["ls (GNU coreutils) 9.4", true],
    ["ls (uutils coreutils) 0.2.2", true],
    ["ls (uutils coreutils) 0.10.0", true],
    ["ls (uutils coreutils) 1.0.0", true],
    ["ls (uutils coreutils) 0.1.0", false],
    ["ls (other) 1.0", false],
  ])("with `%s`, a plain JSON file becomes a new file: %s", (version, renamed) => {
    const root = makeTempDirSync("ak-ls-version-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "ls"),
      `#!/bin/sh\n[ "$1" = --version ] && echo "${version}" && exit 0\necho "-rw-r--r-- 1 u g 2 f"\n`,
      { mode: 0o755 },
    );
    const file = path.join(root, "f");
    writeFileSync(file, "{}");
    const before = statSync(file).ino;
    const code = `import(${importOf("utils/fs.ts")}).then((m) => m.writeJson("f", { a: 1 }))`;
    const result = spawnSync(process.execPath, ["--import", TSX, "-e", code], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    expect(statSync(file).ino !== before).toBe(renamed);
  });

  it.skipIf(!hasAcl)("keeps an access list where `ls` does not show it", () => {
    const root = makeTempDirSync("ak-acl-");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    // As BusyBox: no `--version`, and no `+` after the mode.
    writeFileSync(
      path.join(bin, "ls"),
      '#!/bin/sh\n[ "$1" = --version ] && exit 1\necho "-rw-rw----    1 u g 2 f"\n',
      { mode: 0o755 },
    );
    for (const PATH of [`${bin}:${process.env.PATH}`, path.join(root, "none")]) {
      for (const call of ['replaceFile("f", "new")', 'writeJson("f", {})']) {
        const file = path.join(root, "f");
        writeFileSync(file, "old", { mode: 0o600 });
        acl("setfacl", "-m", "u:0:rw,g::---", file);
        const code = `import(${importOf("utils/fs.ts")}).then((m) => m.${call})`;
        const result = spawnSync(process.execPath, ["--import", TSX, "-e", code], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, PATH },
        });
        expect(result.stderr).toBe("");
        expect(readFileSync(file, "utf8")).not.toBe("old");
        const after = acl("getfacl", "-c", file).stdout;
        expect(after).toContain("user:root:rw-");
        expect(after).toContain("group::---");
      }
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "keeps the mode of a read-only JSON file without `ls`",
    () => {
      const root = makeTempDirSync("ak-write-json-");
      const file = path.join(root, "f");
      writeFileSync(file, "{}", { mode: 0o444 });
      const code = `import(${importOf("utils/fs.ts")}).then((m) => m.writeJson("f", { a: 1 }))`;
      const result = spawnSync(process.execPath, ["--import", TSX, "-e", code], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: path.join(root, "none") },
      });
      expect(result.stderr).toBe("");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
      expect(statSync(file).mode & 0o777).toBe(0o444);
    },
  );

  it.skipIf(!hasAcl)("follows the access list that the folder gives to new files", async () => {
    const root = makeTempDirSync("ak-acl-");
    const shared = path.join(root, "shared.json");
    const mine = path.join(root, "mine.json");
    writeFileSync(mine, "{}", { mode: 0o640 });
    acl("setfacl", "-m", "d:u:0:rwx", root);
    writeFileSync(shared, "{}");
    await writeJson(shared, { a: 1 });
    await replaceFile(mine, "new");
    expect(acl("getfacl", "-c", shared).stdout).toMatch(/^mask::rw-$/m);
    expect(acl("getfacl", "-c", mine).stdout).not.toContain("user:root");
    expect(readFileSync(mine, "utf8")).toBe("new");
  });

  it("puts the old content back when a file it writes in place does not fit", () => {
    const root = makeTempDirSync("ak-in-place-");
    writeFileSync(path.join(root, "a.md"), "mine\n");
    linkSync(path.join(root, "a.md"), path.join(root, "b.md"));
    const result = runWithFullDisk(
      root,
      `import(${importOf("utils/fs.ts")}).then((m) => m.replaceFile("a.md", "x".repeat(300000)))`,
    );
    expect(result.stderr).toMatch(/EFBIG/);
    expect(readFileSync(path.join(root, "b.md"), "utf8")).toBe("mine\n");
  });
});
