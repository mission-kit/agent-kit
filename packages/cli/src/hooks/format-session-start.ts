/**
 * sessionStart hook output formatting shared by both consumer hosts.
 *
 * Cursor's adapter (`.cursor/hooks/agent/session-start.sh`) expects stdout as
 * `{"additional_context": "..."}` JSON — that shape is unchanged here.
 *
 * Claude Code's SessionStart hook accepts plain stdout text directly as
 * session context; no JSON wrapper is required (live docs,
 * code.claude.com/docs/en/hooks, "SessionStart": "For UserPromptSubmit,
 * UserPromptExpansion, and SessionStart... Claude Code adds plain-text stdout
 * as context that Claude can see and act on" — the simplest of the two
 * documented shapes, the other being `hookSpecificOutput.additionalContext`
 * JSON). Emitting plain text CLI-side for `--format claude` means the
 * consumer `.claude/settings.json` command needs no `node -e` JSON-unwrapper:
 * `agent-kit hook session-start --format claude` is directly consumable.
 *
 * `--format pi` is plain text like `claude`, for the opt-in pi extension that
 * appends it to pi's system prompt (ADR
 * 2026-11-28_pi-harness-interactive-surface-extension, point 2). The context
 * itself gains the pi HITL section (`PI_HOST_HITL` in hard-rules.ts), added by
 * `buildSessionStartAdditionalContext` when the host is pi, not here, so the
 * degraded message stays the one-line notice in every format.
 *
 * `--format qwen` is plain text too: Qwen Code adds the plain stdout of a
 * SessionStart command hook to the model context. The hook in `.qwen/settings.json`
 * (`generator/qwen-settings.ts`) calls it, and the context gains
 * `QWEN_HOST_HITL` the same way. `--format codex` is the same for the hook in
 * `.codex/hooks.json` (`generator/codex-hooks.ts`), with `CODEX_HOST_HITL`.
 */

export type SessionStartHookFormat = "cursor" | "claude" | "pi" | "qwen" | "codex";

/** Unknown/omitted values fall back to `cursor` (default unchanged). */
export function resolveSessionStartFormat(value: unknown): SessionStartHookFormat {
  return value === "claude" || value === "pi" || value === "qwen" || value === "codex"
    ? value
    : "cursor";
}

export function formatSessionStartOutput(
  additionalContext: string,
  format: SessionStartHookFormat,
): string {
  if (format === "cursor") return JSON.stringify({ additional_context: additionalContext });
  return additionalContext;
}

/**
 * Fail-open diagnostic parity with the Cursor sessionStart adapter
 * (docs/marketplace.md, "Hook resolution boundary"): sessionStart is the one
 * hook surface that can carry text into the session, so this command must
 * never throw a non-zero exit even on an unexpected internal failure. The
 * *content* differs from Cursor's CLI-unresolved diagnostic on purpose — that
 * failure mode (agent-kit not resolvable at all) is a shell-level concern
 * handled by the consumer's own command line, not by this already-running
 * process — but the guarantee is identical: fail-open, exit 0, session start
 * is never blocked.
 */
export const SESSION_START_DEGRADED_MESSAGE =
  "Agent Kit session-start context is unavailable this session (internal error, fail-open mode). Nothing else is affected; retry next session.";
