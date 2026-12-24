import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopBlocker, desktopCommands, openCompose } from "./release-compose-open.mjs";

const wayland = { WAYLAND_DISPLAY: "wayland-1" };

function recorder() {
  const calls = [];
  return {
    calls,
    copy: (argv, text) => {
      calls.push(["copy", argv[0], text]);
      return null;
    },
    open: (argv, url) => {
      calls.push(["open", argv[0], url]);
      return null;
    },
  };
}

test("an unattended run or a machine without a desktop opens nothing", () => {
  assert.equal(desktopBlocker({ ...wayland, CI: "true" }, "linux"), "CI");
  assert.equal(
    desktopBlocker({ ...wayland, AGENT_KIT_HEADLESS: "1" }, "linux"),
    "headless Agent Kit run",
  );
  assert.equal(
    desktopBlocker({ ...wayland, AGENT_KIT_QUEUE_LEASE_SESSION: "abc" }, "linux"),
    "run-plan-all ship lane",
  );
  // Either name of a kit variable blocks, also beside an empty or off value of the other.
  for (const [name, label] of [
    ["HEADLESS", "headless Agent Kit run"],
    ["QUEUE_LEASE_SESSION", "run-plan-all ship lane"],
  ]) {
    const [current, old] = [`MISSIONKIT_${name}`, `AGENT_KIT_${name}`];
    for (const env of [
      { [current]: "1" },
      { [current]: "", [old]: "1" },
      { [current]: "0", [old]: "1" },
      { [current]: "1", [old]: "" },
    ]) {
      assert.equal(desktopBlocker({ ...wayland, ...env }, "linux"), label, JSON.stringify(env));
    }
    assert.equal(desktopBlocker({ ...wayland, [current]: "", [old]: "0" }, "linux"), null);
  }
  assert.equal(desktopBlocker({}, "linux"), "no desktop session");
  assert.equal(desktopBlocker({ CI: "0", ...wayland }, "linux"), null);
  assert.equal(desktopBlocker({ DISPLAY: ":0" }, "linux"), null);
  assert.equal(desktopBlocker({}, "darwin"), null);
  assert.match(desktopBlocker({}, "win32"), /unsupported platform/);
});

test("clipboard and opener commands follow the platform", () => {
  assert.deepEqual(desktopCommands(wayland, "linux"), { copy: ["wl-copy"], open: ["xdg-open"] });
  assert.deepEqual(desktopCommands({ DISPLAY: ":0" }, "linux"), {
    copy: ["xclip", "-selection", "clipboard"],
    open: ["xdg-open"],
  });
  assert.deepEqual(desktopCommands({}, "darwin"), { copy: ["pbcopy"], open: ["open"] });
});

test("a clipboard page copies first, then opens; an intent page only opens", () => {
  const r = recorder();
  const page = "https://substack.com/notes";
  assert.deepEqual(
    openCompose(
      { url: page, clipboard: "Mission Kit v1.0.0: a" },
      { env: wayland, platform: "linux", ...r },
    ),
    {
      ok: true,
      reason: null,
    },
  );
  assert.deepEqual(r.calls, [
    ["copy", "wl-copy", "Mission Kit v1.0.0: a"],
    ["open", "xdg-open", page],
  ]);
  const i = recorder();
  openCompose(
    { url: "https://bsky.app/intent/compose?text=a" },
    { env: wayland, platform: "linux", ...i },
  );
  assert.deepEqual(i.calls, [["open", "xdg-open", "https://bsky.app/intent/compose?text=a"]]);
});

test("blocked, failed copy or a non-https URL never opens a page", () => {
  const blocked = recorder();
  const res = openCompose(
    { url: "https://x.com/intent/tweet?text=a" },
    { env: { ...wayland, CI: "1" }, platform: "linux", ...blocked },
  );
  assert.deepEqual(res, { ok: false, reason: "not opened (CI); the step is owed" });
  assert.deepEqual(blocked.calls, []);
  const failing = recorder();
  failing.copy = () => "wl-copy exited 1";
  const res2 = openCompose(
    { url: "https://substack.com/notes", clipboard: "t" },
    { env: wayland, platform: "linux", ...failing, copy: failing.copy },
  );
  assert.equal(res2.ok, false);
  assert.match(res2.reason, /clipboard failed \(wl-copy exited 1\); page not opened/);
  assert.deepEqual(failing.calls, []);
  const plain = recorder();
  assert.equal(
    openCompose({ url: "javascript:alert(1)" }, { env: wayland, platform: "linux", ...plain }).ok,
    false,
  );
  assert.deepEqual(plain.calls, []);
});
