import { describe, expect, it } from "vitest";
import { buildHandoffSlice } from "./handoff-slice.js";

const HANDOFF = `# Handoff - synth

- **START HERE:** general note.
  - \`a-plan.plan.md\` waits for #7.
  - other line.
- **Plan a-plan (worker), newest:** entry four.
- **Plan a-plan (worker):** entry three.
- **Plan a-plan (worker):** entry two.
- **Plan a-plan (worker, t9):** entry one.
- **Plan a-plan-extra (worker):** a longer name.
- **Plan:** \`a-plan.plan.md\`
- **Mode:** run-plan-all
- **Gaps:** stop reason here
- **Instruction for the next agent:** resume t9
- **Backlog plans:**
  - \`a-plan.plan.md\` (added)
    - nested note
  - \`b-plan.plan.md\` (after a-plan)
  - \`c-plan.plan.md\`
- **Parked plans:** none
- **Run queue:** [a-plan.plan.md, c-plan.plan.md]
- **Queue cursor:** 0 (current: a-plan.plan.md)
- **Queue status:** running
- **Ship runbook:** {"plans": [{"plan": "a-plan.plan.md"}]}
- **Confirmed backlog:** [a-plan.plan.md]
- **Queue outcomes:**
    a-plan.plan.md: deferred-operator (gate: Ask a-accept (\`Accept\` / \`Modify\`))
    c-plan.plan.md: completed
`;

describe("buildHandoffSlice", () => {
  const slice = buildHandoffSlice(HANDOFF, { plan: "a-plan.plan.md" });

  it("has the state fields and every row that names the plan, gate included, with line numbers", () => {
    for (const line of [
      "L11: - **Plan:** `a-plan.plan.md`",
      "L13: - **Gaps:** stop reason here",
      "L14: - **Instruction for the next agent:** resume t9",
      "L16:   - `a-plan.plan.md` (added)",
      "L17:     - nested note",
      "L18:   - `b-plan.plan.md` (after a-plan)",
      "L22: - **Queue cursor:** 0 (current: a-plan.plan.md)",
      "L27:     a-plan.plan.md: deferred-operator (gate: Ask a-accept (`Accept` / `Modify`))",
    ]) {
      expect(slice.split("\n")).toContain(line);
    }
  });

  it("leaves out other plans and the orchestrator's fields, and counts them", () => {
    expect(slice).not.toMatch(/c-plan\.plan\.md(`|:)/);
    expect(slice).not.toContain("a-plan-extra");
    expect(slice).not.toContain("other line");
    expect(slice).toContain(
      "Left out: 2 row(s) of other plans, 3 other entries, Ship runbook, Confirmed backlog.",
    );
  });

  it("keeps the 3 newest entries of the plan, and an older one that names the to-do", () => {
    expect(slice).toContain("waits for #7");
    expect(slice).toContain("entry three");
    expect(slice).not.toContain("entry two");
    expect(slice).not.toContain("entry one");
    expect(buildHandoffSlice(HANDOFF, { plan: "a-plan", todoId: "t9" })).toContain("entry one");
  });

  it("cuts a line over 2,000 characters and says so", () => {
    const out = buildHandoffSlice(`- **Gaps:** ${"x".repeat(2_500)}\n`, { plan: "a-plan" });
    expect(out).toContain("[cut: 512 more characters]");
  });
});
