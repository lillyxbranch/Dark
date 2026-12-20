import { Clock, Data, Duration, Effect, Result, type Semaphore } from "effect"
import { asNumber, asRecord, asText } from "../../shared/read"
import { estimateUsd } from "./config"

/**
 * The HTTP under SubQ: one error type, one retry policy, and the defensive
 * reading of whatever the API answered.
 *
 * The API's own rules are the source of truth here: `429` carries
 * `Retry-After`, `5xx` is temporary and worth backing off, a `400` is my
 * request's fault and retrying it changes nothing.
 */

/** One failed SubQ call: what the API answered, and what it said. */
export class SubqError extends Data.TaggedError("SubqError")<{
  /** The HTTP status; 0 when the request never got an answer. */
  readonly status: number
  /** The API's machine-readable code (`validation_error`, `rate_limit_exceeded`, ...). */
  readonly code: string
  readonly message: string
  /** For 429: how long the API asked us to wait, from `Retry-After`. */
  readonly retryAfterMs?: number
  /** The request field the API blamed, when it named one. */
  readonly param?: string
  /**
   * Whether trying again can help: a timeout before any response or stream
   * bytes is safe to replay, one after them would duplicate work and spend.
   */
  readonly retryable?: boolean
}> {}

export interface RetryOptions {
  /** How many extra attempts after the first. Defaults to 3. */
  readonly attempts?: number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  /** How long one attempt may wait for the response's first byte. Defaults to 60 s. */
  readonly connectTimeoutMs?: number
  /** Where the waiting happens; tests pass a recorder to stay instant. */
  readonly sleep?: (ms: number) => Effect.Effect<void>
  /** A 0..1 jitter source; deterministic in tests. */
  readonly random?: () => number
}

export const DEFAULT_RETRY_ATTEMPTS = 3
export const DEFAULT_RETRY_BASE_MS = 500
/** A Retry-After longer than this is clamped: a room waits at most a few minutes. */
export const DEFAULT_RETRY_MAX_MS = 60_000
/** How long one attempt may wait for the response's first byte before it is aborted. */
export const CONNECT_TIMEOUT_MS = 60_000

/** A deadline that expired: one error shape wherever the wait was. */
export const timeoutError = (message: string, retryable: boolean): SubqError =>
  new SubqError({ status: 0, code: "timeout", message, retryable })

/**
 * Run one request through the world's limiter, when the world has one: every
 * SubQ call - Savant's turns and generations, Snap's judgments - shares a
 * single semaphore, so a hundred rooms cannot fire at the API at once.
 *
 * The permit is held for the whole request, response body included, and
 * released between retry attempts so backoff never occupies a slot.
 */
export const limited = <A, E, R>(
  limiter: Semaphore.Semaphore | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => (limiter === undefined ? effect : limiter.withPermit(effect))

/**
 * Bound an effect by a deadline, turning the clock's `TimeoutError` into a
 * SubQ timeout. Interrupting the effect aborts whatever it was waiting on.
 */
export const withDeadline = <A, E>(
  effect: Effect.Effect<A, E>,
  duration: Duration.Input,
  onTimeout: () => SubqError,
): Effect.Effect<A, E | SubqError> =>
  effect.pipe(
    Effect.timeout(duration),
    Effect.catchTag("TimeoutError", () => Effect.fail(onTimeout())),
  )

/**
 * `Retry-After` is either a number of seconds or an HTTP date; read it as
 * milliseconds from now. An unreadable header is no instruction.
 */
export const parseRetryAfter = (value: string | null, now: number = Date.now()): number | undefined => {
  if (value === null) return undefined
  const text = value.trim()
  if (text.length === 0) return undefined
  const seconds = Number(text)
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000))
  const at = Date.parse(text)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}

/**
 * Whether a failed call is worth trying again: rate limited, server trouble,
 * or a transient network failure (a dropped connection, a truncated or failed
 * stream, a timeout before anything was received). A missing key or a bad
 * request is never retried: asking again cannot help.
 */
export const isRetryable = (error: SubqError): boolean =>
  error.status === 429 ||
  error.status >= 500 ||
  (error.status === 0 &&
    (error.code === "network_error" ||
      error.code === "stream_truncated" ||
      error.code === "stream_failed" ||
      // A timeout is replayed only when nothing was received yet: after
      // stream bytes a retry would duplicate the work and the spend.
      (error.code === "timeout" && error.retryable === true)))

/**
 * How long to wait before the next attempt (1-based): the API's own
 * `Retry-After` when it gave one, else exponential backoff with jitter so
 * many rooms retrying together do not knock in lockstep.
 */
export const retryDelayMs = (error: SubqError, attempt: number, options: RetryOptions = {}): number => {
  const max = options.maxDelayMs ?? DEFAULT_RETRY_MAX_MS
  if (error.retryAfterMs !== undefined) return Math.min(max, Math.max(0, error.retryAfterMs))
  const base = options.baseDelayMs ?? DEFAULT_RETRY_BASE_MS
  const cap = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
  const jitter = options.random?.() ?? Math.random()
  // 50%..100% of the cap: jittered, but never longer than the backoff says.
  return Math.round(cap * (0.5 + jitter / 2))
}

/** One finished attempt of a retried call: its 1-based number, how long it ran, and how it ended. */
export interface AttemptOutcome<A> {
  readonly attempt: number
  readonly totalMs: number
  readonly outcome: Result.Result<A, SubqError>
}

/**
 * Run a call, retrying only what the API says is temporary. A retryable
 * failure waits and tries again up to `attempts` times; anything else - a
 * bad request, a bad key - fails at once, because asking again cannot help.
 *
 * Every attempt is reported to `onAttempt` as it finishes, success or not:
 * the attempt number and its latency are the raw material of `provider.call`.
 */
export const withRetry = <A>(
  call: Effect.Effect<A, SubqError>,
  options: RetryOptions = {},
  onAttempt?: (attempt: AttemptOutcome<A>) => void,
): Effect.Effect<A, SubqError> =>
  Effect.gen(function* () {
    const attempts = options.attempts ?? DEFAULT_RETRY_ATTEMPTS
    const wait = options.sleep ?? ((ms: number) => Effect.sleep(Duration.millis(ms)))
    let attempt = 0
    while (true) {
      attempt += 1
      const started = yield* Clock.currentTimeMillis
      const result = yield* Effect.result(call)
      const totalMs = (yield* Clock.currentTimeMillis) - started
      if (onAttempt !== undefined) yield* Effect.sync(() => onAttempt({ attempt, totalMs, outcome: result }))
      if (Result.isSuccess(result)) return result.success
      if (!isRetryable(result.failure) || attempt > attempts) return yield* Effect.fail(result.failure)
      yield* wait(retryDelayMs(result.failure, attempt, options))
    }
  })

/** Tokens one call spent, as the API reported them. */
export interface CallUsage {
  readonly input: number
  readonly output: number
  /** Billed as output, and already counted inside `output`. */
  readonly reasoning?: number
  /** Prompt tokens served from SubQ's prefix cache. */
  readonly cached?: number
}

/**
 * One provider attempt, as the event log records it: what was called, how it
 * went, how long it took and what it spent. Never a prompt, a key or anything
 * Vigil said or saw.
 */
export interface ProviderCall {
  readonly model: string
  /** What the call was for: the tick's `turn`, a one-shot `generate`, or a `snap` judgment. */
  readonly role: string
  /** 1-based: the first try is 1, each retry adds one. */
  readonly attempt: number
  /** The HTTP status; 0 when the request never got an answer. */
  readonly status: number
  /** The API's error code, or `ok` when the attempt finished. */
  readonly code: string
  /** Milliseconds until the response's first byte; a failed attempt reports how long it waited. */
  readonly ttfbMs: number
  /** Milliseconds the whole attempt took, body included. */
  readonly totalMs: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly reasoningTokens?: number
  readonly cachedTokens?: number
  /** Estimated USD, only when the model's price is known. */
  readonly usd?: number
}

/** Where a provider client reports its calls: the room or world event log. */
export type ProviderCallObserver = (call: ProviderCall) => void

/** One attempt's facts before the usage they carry is folded in. */
export interface ProviderCallFields {
  readonly model: string
  readonly role: string
  readonly attempt: number
  readonly status: number
  readonly code: string
  readonly ttfbMs: number
  readonly totalMs: number
  readonly usage?: CallUsage
}

/**
 * One `provider.call` event: flat fields, tokens only when the API reported
 * them, and a USD estimate only when the model has a price.
 */
export const providerCall = (fields: ProviderCallFields): ProviderCall => {
  const usage = fields.usage
  const usd = usage === undefined ? undefined : estimateUsd(fields.model, usage)
  return {
    model: fields.model,
    role: fields.role,
    attempt: fields.attempt,
    status: fields.status,
    code: fields.code,
    ttfbMs: fields.ttfbMs,
    totalMs: fields.totalMs,
    ...(usage === undefined
      ? {}
      : {
          inputTokens: usage.input,
          outputTokens: usage.output,
          ...(usage.reasoning === undefined ? {} : { reasoningTokens: usage.reasoning }),
          ...(usage.cached === undefined ? {} : { cachedTokens: usage.cached }),
        }),
    ...(usd === undefined ? {} : { usd }),
  }
}

/** Parse a body as JSON; anything else stays as its text. */
export const jsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

/**
 * The API's own error out of either shape it uses: Chat Completions nests it
 * under `error`, the Decisions API under `detail`.
 */
export const errorFromResponse = (
  status: number,
  body: string,
  retryAfter: string | null = null,
): SubqError => {
  const parsed = asRecord(jsonOrText(body))
  const detail = asRecord(parsed?.detail)
  const error = asRecord(parsed?.error)
  const code =
    asText(detail?.error_type) ?? asText(error?.code) ?? asText(error?.type) ?? `http_${status}`
  const message =
    asText(detail?.message) ?? asText(error?.message) ?? (body.trim().length > 0 ? body.trim() : `HTTP ${status}`)
  const param = asText(error?.param)
  const waited = parseRetryAfter(retryAfter)
  return new SubqError({
    status,
    code,
    message,
    ...(waited === undefined ? {} : { retryAfterMs: waited }),
    ...(param === undefined ? {} : { param }),
  })
}

/**
 * What a caller attaches to a request for tracing: a few facts about where the
 * call came from. Never prompts, keys or anything Vigil said or saw.
 */
export type RequestMetadata = () => Readonly<Record<string, string | number | undefined>>

/** The API's metadata limits: at most 16 pairs, keys 64 and values 512 characters. */
export const MAX_METADATA_PAIRS = 16

/** Render metadata within the API's limits, dropping what was not given. */
export const metadataOf = (
  fields: Readonly<Record<string, string | number | undefined>>,
): Record<string, string> => {
  const metadata: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    if (Object.keys(metadata).length >= MAX_METADATA_PAIRS) break
    metadata[key.slice(0, 64)] = String(value).slice(0, 512)
  }
  return metadata
}

/** A response body's usage, when it reported one. */
export const usageFrom = (raw: unknown): CallUsage | undefined => {
  const usage = asRecord(raw)
  if (usage === null) return undefined
  const input = asNumber(usage.prompt_tokens) ?? asNumber(usage.input_tokens)
  const output = asNumber(usage.completion_tokens) ?? asNumber(usage.output_tokens)
  if (input === undefined && output === undefined) return undefined
  const reasoning = asNumber(asRecord(usage.completion_tokens_details)?.reasoning_tokens)
  const cached =
    asNumber(asRecord(usage.prompt_tokens_details)?.cached_tokens) ??
    asNumber(asRecord(usage.input_tokens_details)?.cached_tokens)
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(cached === undefined ? {} : { cached }),
  }
}
