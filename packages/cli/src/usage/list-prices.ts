/**
 * List prices of Claude models, for the "list-price equivalent" of
 * `agent-kit usage` (ADR 2026-08-14_mc-idle-session-token-cost-no-go, amend
 * 2026-12-24, point 4). Copied from the vendor's price page, never inferred:
 * a model, speed or service tier that is not listed here has no price and the
 * command prints `unknown`.
 *
 * To refresh: re-read both sources, edit the rows and set LIST_PRICE_DATE.
 */

/** The day the rows below were read from {@link LIST_PRICE_SOURCE}. */
export const LIST_PRICE_DATE = "2026-12-24";
export const LIST_PRICE_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";
/** Where the model ids were confirmed, same day. */
export const LIST_PRICE_MODEL_IDS_SOURCE =
  "https://platform.claude.com/docs/en/about-claude/model-deprecations";

/** US$ per million tokens. */
export interface TokenPrices {
  input: number;
  write5m: number;
  write1h: number;
  read: number;
  output: number;
}

interface ModelPrices {
  standard: TokenPrices;
  /** Fast mode; the page applies the cache multipliers on top of its input price. */
  fast?: TokenPrices;
  /** Prices of a request whose whole prompt (cache included) is over `above` tokens. */
  longPrompt?: { above: number; prices: TokenPrices };
}

const row = (
  input: number,
  write5m: number,
  write1h: number,
  read: number,
  output: number,
): TokenPrices => ({ input, write5m, write1h, read, output });

const FABLE_5_2: ModelPrices = {
  standard: row(8, 10, 16, 0.2, 40),
  fast: row(16, 20, 32, 0.4, 80),
};
const FABLE_5_1: ModelPrices = { standard: row(10, 12.5, 20, 0.25, 50) };
const FABLE_5: ModelPrices = { standard: row(10, 12.5, 20, 1, 50) };
const OPUS_5_5: ModelPrices = { standard: row(4, 5, 8, 0.2, 20), fast: row(8, 10, 16, 0.4, 40) };
const OPUS_4_5_TO_4_8: ModelPrices = { standard: row(5, 6.25, 10, 0.5, 25) };
const OPUS_4: ModelPrices = { standard: row(15, 18.75, 30, 1.5, 75) };
const SONNET_5_5: ModelPrices = { standard: row(2, 2.5, 4, 0.1, 10) };
const SONNET_4: ModelPrices = { standard: row(3, 3.75, 6, 0.3, 15) };
const HAIKU_4_5: ModelPrices = { standard: row(1, 1.25, 2, 0.1, 5) };

const MODELS = new Map<string, ModelPrices>([
  ["claude-fable-5-2", FABLE_5_2],
  ["claude-mythos-5-2", FABLE_5_2],
  ["claude-fable-5-1", FABLE_5_1],
  ["claude-mythos-5-1", FABLE_5_1],
  ["claude-fable-5", FABLE_5],
  ["claude-mythos-5", FABLE_5],
  ["claude-opus-5-6", OPUS_5_5],
  ["claude-opus-5-5", OPUS_5_5],
  ["claude-opus-5", { standard: row(5, 6.25, 10, 0.5, 25), fast: row(10, 12.5, 20, 1, 50) }],
  ["claude-opus-4-8", OPUS_4_5_TO_4_8],
  ["claude-opus-4-7", OPUS_4_5_TO_4_8],
  ["claude-opus-4-6", OPUS_4_5_TO_4_8],
  ["claude-opus-4-5", OPUS_4_5_TO_4_8],
  ["claude-opus-4-5-20251101", OPUS_4_5_TO_4_8],
  ["claude-opus-4-1-20250805", OPUS_4],
  ["claude-opus-4-20250514", OPUS_4],
  ["claude-sonnet-5-6", SONNET_5_5],
  ["claude-sonnet-5-5", SONNET_5_5],
  ["claude-sonnet-5", { standard: row(2, 2.5, 4, 0.2, 10) }],
  ["claude-sonnet-4-6", SONNET_4],
  ["claude-sonnet-4-5", SONNET_4],
  ["claude-sonnet-4-5-20250929", SONNET_4],
  ["claude-sonnet-4-20250514", SONNET_4],
  [
    "claude-haiku-5-5",
    {
      standard: row(0.1, 0.125, 0.2, 0.01, 0.5),
      longPrompt: { above: 100_000, prices: row(0.5, 0.625, 1, 0.05, 2.5) },
    },
  ],
  ["claude-haiku-4-5", HAIKU_4_5],
  ["claude-haiku-4-5-20251001", HAIKU_4_5],
]);

/** True when the table has a row for this exact model id. */
export const hasListPrice = (model: string | null): boolean => model !== null && MODELS.has(model);

/**
 * Prices of one request, or null when the table does not cover it: another
 * model, a service tier other than `standard`, or a speed without a price.
 */
export function listPrices(request: {
  model: string | null;
  serviceTier: string | null;
  speed: string | null;
  promptTokens: number;
}): TokenPrices | null {
  const model = request.model === null ? undefined : MODELS.get(request.model);
  if (!model || request.serviceTier !== "standard") return null;
  if (request.speed === "fast") return model.fast ?? null;
  if (request.speed !== "standard") return null;
  if (model.longPrompt && request.promptTokens > model.longPrompt.above) {
    return model.longPrompt.prices;
  }
  return model.standard;
}
