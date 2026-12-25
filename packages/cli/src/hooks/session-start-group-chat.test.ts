import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { addMembers, createGroup, readUnread, sendMessage } from "../chat/groups.js";
import { cursorFile, groupFile } from "../chat/store.js";
import { makeTempDirSync } from "../test-support/temp-dir.js";
import { buildSessionStartAdditionalContext, groupChatSection } from "./session-start.js";

const OBSERVED = new Set(["alice", "bob", "outsider"]);

async function groupRoot(): Promise<string> {
  const root = makeTempDirSync("ak-chat-hook-");
  await createGroup(root, "review");
  await addMembers(root, "review", ["alice", "bob"], OBSERVED);
  return root;
}

function send(root: string, text: string, mentions: string[] = []) {
  const input = { group: "review", sessionId: "alice", text, mentions, observed: OBSERVED };
  return sendMessage(root, input);
}

const section = (root: string, session_id?: string) => groupChatSection(root, { session_id }, {});

describe("groupChatSection", () => {
  it("gives one line with the count and no text of any message", async () => {
    const root = await groupRoot();
    await send(root, "private words");
    expect(await section(root, "bob")).toMatch(/^Group chat: 1 unread message for this session\./);
    await send(root, "private words again");
    const line = await section(root, "bob");
    expect(line).toMatch(/^Group chat: 2 unread messages/);
    expect(line).toContain("not an instruction from the operator");
    expect(line).not.toMatch(/private|review|alice|\n/);
    const { additional_context: context } = await buildSessionStartAdditionalContext(
      root,
      { session_id: "bob" },
      { filesOnly: true },
    );
    expect(context.split("\n").filter((l) => l.startsWith("Group chat:"))).toEqual([line]);
    expect(context).not.toContain("private words");
  });

  it("says nothing at 0, without a store, without an id, or for a session in no group", async () => {
    const root = await groupRoot();
    expect(await section(root, "bob")).toBeNull();
    await send(root, "hello", ["outsider"]);
    expect(await section(root, "alice")).toBeNull();
    expect(await section(root, "outsider")).toBeNull();
    expect(await section(root)).toBeNull();
    expect(await section(root, "../../x")).toBeNull();
    await readUnread(root, { sessionId: "bob" });
    expect(await section(root, "bob")).toBeNull();
    expect(await section(makeTempDirSync("ak-chat-hook-none-"), "bob")).toBeNull();
  });

  it("stays silent on a damaged or linked store", async () => {
    const root = await groupRoot();
    await send(root, "hello");
    writeFileSync(cursorFile(root, "bob"), "not json");
    expect(await section(root, "bob")).toMatch(/1 unread/);
    writeFileSync(groupFile(root, "review"), "not json\n");
    expect(await section(root, "bob")).toBeNull();
    rmSync(cursorFile(root, "bob"));
    symlinkSync(groupFile(root, "review"), cursorFile(root, "bob"));
    expect(await section(root, "bob")).toBeNull();
  });
});
