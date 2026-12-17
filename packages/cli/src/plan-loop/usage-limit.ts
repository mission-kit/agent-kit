/**
 * Structured "stopped on a vendor usage limit" signal for a headless tick
 * (ADR 2026-09-19 invariant (vi)).
 *
 * Read from the tick log after the child exits (the log is already redacted,
 * so quoting it is safe). Signals, in order:
 * - a claude `rate_limit_event` whose status is neither `allowed` nor
 *   `allowed_warning` (e.g. `rejected`);
 * - a `result` event with `is_error: true` whose text names a limit, or a
 *   codex `turn.failed` / `error` event or an ACP JSON-RPC error response
 *   whose message does;
 * - a non-JSON line (vendor stderr) that names a limit in a fixed phrase.
 * Assistant text is never scanned: an agent quoting "rate limit" is not a stop.
 */

export interface UsageLimitHit {
  source: "rate_limit_event" | "result" | "stderr";
  /** One-line detail for the run summary (status, limit type, reset time when known). */
  detail: string;
}

const LIMIT_TEXT_RE =
  /\b(?:usage|rate)[ _-]?limit|\blimit (?:reached|exceeded)|\bquota (?:exceeded|reached)|\btoo many requests\b|\bout of (?:extra )?usage\b/i;
const NON_LIMIT_STATUSES = new Set(["allowed", "allowed_warning"]);

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function oneLine(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function fromRateLimitEvent(event: Json): UsageLimitHit | null {
  const info = isRecord(event.rate_limit_info) ? event.rate_limit_info : event;
  const status = typeof info.status === "string" ? info.status : null;
  if (!status || NON_LIMIT_STATUSES.has(status)) return null;
  const parts = [status];
  if (typeof info.rateLimitType === "string") parts.unshift(info.rateLimitType);
  if (typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt)) {
    const ms = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
    parts.push(`resets ${new Date(ms).toISOString()}`);
  }
  return { source: "rate_limit_event", detail: parts.join(" ") };
}

function fromErrorResult(event: Json): UsageLimitHit | null {
  if (event.is_error !== true) return null;
  const texts: string[] = [];
  if (typeof event.result === "string") texts.push(event.result);
  if (typeof event.subtype === "string") texts.push(event.subtype);
  if (Array.isArray(event.errors)) {
    for (const e of event.errors) if (typeof e === "string") texts.push(e);
  }
  if (isRecord(event.error) && typeof event.error.message === "string") {
    texts.push(event.error.message);
  }
  const hit = texts.find((t) => LIMIT_TEXT_RE.test(t));
  return hit ? { source: "result", detail: oneLine(hit) } : null;
}

/** codex `exec --json`: `turn.failed` `{error:{message}}` or a top-level `error` `{message}`. */
function fromCodexError(event: Json): UsageLimitHit | null {
  const message =
    isRecord(event.error) && typeof event.error.message === "string"
      ? event.error.message
      : typeof event.message === "string"
        ? event.message
        : "";
  return LIMIT_TEXT_RE.test(message) ? { source: "result", detail: oneLine(message) } : null;
}

const PRIORITY: Record<UsageLimitHit["source"], number> = {
  rate_limit_event: 3,
  result: 2,
  stderr: 1,
};

/**
 * Usage-limit signal in one tick log, or null. The most structured source
 * wins (a `rate_limit_event` carries the window and reset time), then the
 * last signal of that source.
 */
export function detectUsageLimit(logText: string): UsageLimitHit | null {
  let last: UsageLimitHit | null = null;
  const take = (hit: UsageLimitHit) => {
    if (!last || PRIORITY[hit.source] >= PRIORITY[last.source]) last = hit;
  };
  for (const raw of logText.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("{")) {
      if (LIMIT_TEXT_RE.test(line)) take({ source: "stderr", detail: oneLine(line) });
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    const hit =
      event.type === "rate_limit_event"
        ? fromRateLimitEvent(event)
        : event.type === "result"
          ? fromErrorResult(event)
          : event.type === "turn.failed" ||
              event.type === "error" ||
              (event.jsonrpc === "2.0" && isRecord(event.error))
            ? fromCodexError(event)
            : null;
    if (hit) take(hit);
  }
  return last;
}

/**
 * How a one-shot dispatch (`agent-kit run <slash>`, `run-plan-all`) ended,
 * when the end needs naming: a vendor usage limit, or a non-zero exit with
 * no limit. Null for exit 0 and for a run that ended on a HITL or operator
 * stop (that stop already has its own record). ADR 2026-10-08
 * headless-vendor-limit-stop amend 2026-12-08.
 */
export type DispatchStop =
  | { kind: "usage-limit"; limit: UsageLimitHit }
  | { kind: "backend-unavailable"; detail: string }
  | { kind: "exit"; exitCode: number };

export function classifyDispatchEnd(input: {
  backendId: string;
  /** The child's own exit code (before any HITL stop code). */
  exitCode: number;
  /** True when the run ended on a HITL gate or operator stop. */
  hitlStopped: boolean;
  /**
   * The session's last `result` was an error (true), a success (false), or
   * there was none / the backend reports none (undefined).
   */
  lastResultIsError?: boolean;
  /** The (already redacted) session log. */
  logText: string;
}): DispatchStop | null {
  if (input.hitlStopped) return null;
  // A session that exited 0 without ending on an error result finished
  // cleanly: a limit signal earlier in a long session (a rejected window the
  // vendor then recovered from) is not how it ended.
  if (input.exitCode === 0 && input.lastResultIsError !== true) return null;
  // Same rule as the tick loop (run-loop.ts): a local model has no vendor
  // usage limit and its log is whatever the model printed (ADR 2026-11-28
  // local backend point 2).
  const limit = input.backendId === "local" ? null : detectUsageLimit(input.logText);
  if (limit) return { kind: "usage-limit", limit };
  if (input.exitCode !== 0) return { kind: "exit", exitCode: input.exitCode };
  return null;
}

/**
 * The line for a backend whose model went away mid-run (today `local`: the
 * server was shut down or died out of memory). Same class as a usage limit:
 * a hard stop, never a switch to another engine.
 */
export function formatBackendUnavailable(
  backendId: string,
  detail: string,
  relLog: string,
): string {
  return `${backendId} model unavailable (${detail}) - stopping. The plan is unchanged: start the model again (\`agent-kit models\` shows its state), then run again; the run never moves to another engine. See log: ${relLog}`;
}

/** The terminal / log line for a named dispatch stop (the tick loop's wording for a limit). */
export function formatDispatchStop(backendId: string, stop: DispatchStop, relLog: string): string {
  if (stop.kind === "backend-unavailable") {
    return formatBackendUnavailable(backendId, stop.detail, relLog);
  }
  if (stop.kind === "usage-limit") {
    return `${backendId} stopped on a usage limit (${stop.limit.detail}) - stopping. The plan is unchanged: run again after the reset, or with --backend <other>. See log: ${relLog}`;
  }
  return `${backendId} exited with code ${stop.exitCode}; see log: ${relLog}`;
}

/** Short Crew Monitor label for a named dispatch stop (`stopped - <label>`). */
export function dispatchStopLabel(stop: DispatchStop): string {
  if (stop.kind === "backend-unavailable") return "model unavailable";
  return stop.kind === "usage-limit" ? "usage limit" : `exit ${stop.exitCode}`;
}

/** `run_end.reason` for a named stop that is not a plain exit (null for `exit`). */
export function dispatchStopReason(backendId: string, stop: DispatchStop | null): string | null {
  if (stop?.kind === "usage-limit") return `usage-limit: ${backendId}`;
  if (stop?.kind === "backend-unavailable") return `backend-unavailable: ${backendId}`;
  return null;
}
