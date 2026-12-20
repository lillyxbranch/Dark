/**
 * Vigil's models, pinned here as facts about Vigil.
 *
 * Every model call in the harness goes to the SubQ API directly - there is no
 * agent framework in between: the tick reasons with Savant and the
 * subconscious's cheap judgments use Snap. The IDs are code constants, never
 * taken from configuration, and the API key comes from the environment.
 */

/** Where every SubQ call goes: the API's base URL. */
export const SUBQ_BASE_URL = "https://api.subq.ai/v1"

/** The tick's reasoning model. */
export const SAVANT_MODEL = "subq-savant-1.4"

/** The subconscious decision model, for cheap per-input judgments. */
export const SNAP_MODEL = "subq-snap-1.3"

/** How much Savant can read and write in one request: input and output share it. */
export const SAVANT_CONTEXT_WINDOW = 4_000_000

/** The output cap the harness asks for on a tick: room for reasoning and the answer. */
export const SAVANT_TICK_MAX_TOKENS = 32_000

/** What a model charges, in USD per million tokens. */
export interface ModelPrice {
  readonly input: number
  readonly output: number
  /** Cached input is usually cheaper; defaults to the input price. */
  readonly cached?: number
}

/**
 * SubQ's prices by model. Empty until the API publishes them: a provider.call
 * event carries a USD estimate only when the model has a known price, never a
 * guess - what matters is latency and usage, not an invented cost.
 */
export const SUBQ_PRICES: Readonly<Record<string, ModelPrice>> = {}

/**
 * The USD estimate of one call, or undefined when the model's price is
 * unknown. `prices` defaults to the published table; a test may pass its own.
 */
export const estimateUsd = (
  model: string,
  usage: { readonly input: number; readonly output: number; readonly cached?: number },
  prices: Readonly<Record<string, ModelPrice>> = SUBQ_PRICES,
): number | undefined => {
  const price = prices[model]
  if (price === undefined) return undefined
  const cached = Math.min(usage.cached ?? 0, usage.input)
  const fresh = usage.input - cached
  return (fresh * price.input + cached * (price.cached ?? price.input) + usage.output * price.output) / 1_000_000
}

/** The environment variable holding the API key (never committed). */
export const SUBQ_API_KEY_ENV = "SUBQ_API_KEY_ALT"

/** The key as the environment has it, or undefined when the room has none. */
export const subqApiKey = (value?: string): string | undefined => {
  const key = value ?? Bun.env[SUBQ_API_KEY_ENV]
  return key === undefined || key.length === 0 ? undefined : key
}
