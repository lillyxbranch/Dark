import { Clock, Effect, Result, type Semaphore } from "effect"
import type { Decide, DecisionAnswer, DecisionQuestion } from "../../vigil/mind/subconscious"
import { asNumber, asRecord, asText, parseJson } from "../../shared/read"
import {
  CONNECT_TIMEOUT_MS,
  limited,
  metadataOf,
  parseRetryAfter,
  providerCall,
  SubqError,
  timeoutError,
  usageFrom,
  withDeadline,
  withRetry,
  type ProviderCallObserver,
  type RequestMetadata,
  type RetryOptions,
} from "./http"
import { SNAP_MODEL, SUBQ_BASE_URL, subqApiKey } from "./config"

/**
 * Snap: the subconscious's decision model, over SubQ's Decisions API.
 *
 * It answers typed questions about one state - a yes/no gate as a probability,
 * a rating as a probability-weighted score - and never generates text. The
 * brain's `Decide` port is what this implements; the harness falls back to its
 * deterministic heuristics whenever a call cannot answer.
 */

/** A question in the Decisions API's own shape: `noul`, `choice` or `score`. */
export type SnapQuestion =
  | {
      readonly type: "noul"
      readonly instructions: string
      readonly criteria?: { readonly true: string; readonly false: string }
    }
  | {
      readonly type: "choice"
      readonly instructions: string
      readonly criteria: Readonly<Record<string, string | null>>
    }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }

/**
 * The brain's question as the API asks it: a predicate is a noul (with optional
 * true/false criteria), a pick lists its options with optional descriptions, a
 * score keeps its ordered levels.
 */
export const snapQuestion = (question: DecisionQuestion): SnapQuestion => {
  switch (question.type) {
    case "predicate":
      return {
        type: "noul",
        instructions: question.instructions,
        ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
      }
    case "choice":
      return {
        type: "choice",
        instructions: question.instructions,
        criteria: Object.fromEntries(
          question.options.map((option) => [option, question.optionDescriptions?.[option] ?? null]),
        ),
      }
    case "score":
      return { type: "score", instructions: question.instructions, criteria: question.levels }
  }
}

const readProbabilities = (raw: unknown): Readonly<Record<string, number>> | undefined => {
  const record = asRecord(raw)
  if (record === null) return undefined
  const parsed: Record<string, number> = {}
  for (const [key, value] of Object.entries(record)) {
    const prob = asNumber(value)
    if (prob !== undefined) parsed[key] = prob
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed
}

/** One answer of the API, read back into the brain's vocabulary. */
export const snapAnswer = (name: string, raw: unknown): DecisionAnswer => {
  const answer = asRecord(raw) ?? {}
  switch (answer.type) {
    case "noul": {
      const probability = asNumber(answer.noul)
      return probability === undefined
        ? { type: "error", name, reason: "unreadable noul" }
        : { type: "predicate", name, probability }
    }
    case "score": {
      const score = asNumber(answer.score)
      const probabilities = readProbabilities(answer.probabilities)
      return score === undefined
        ? { type: "error", name, reason: "unreadable score" }
        : {
            type: "score",
            name,
            score,
            confidence: asNumber(answer.confidence) ?? 0,
            ...(probabilities === undefined ? {} : { probabilities }),
          }
    }
    case "choice": {
      const choice = asText(answer.choice)
      const probabilities = readProbabilities(answer.probabilities)
      return choice === undefined
        ? { type: "error", name, reason: "unreadable choice" }
        : {
            type: "choice",
            name,
            choice,
            confidence: asNumber(answer.confidence) ?? 0,
            ...(probabilities === undefined ? {} : { probabilities }),
          }
    }
    default: {
      const reason = asText(answer.reason) ?? "unanswered"
      const message = asText(answer.message)
      return { type: "error", name, reason, ...(message === undefined ? {} : { message }) }
    }
  }
}

export interface SnapOptions extends RetryOptions {
  /** Defaults to the environment's `SUBQ_API_KEY_ALT`. */
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly model?: string
  /** The platform fetch; tests hand in a fake and never touch the network. */
  readonly fetch?: typeof fetch
  /** A few tracing facts (room, tick, boot) attached to every request. */
  readonly metadata?: RequestMetadata
  /**
   * The world's request limiter. Every SubQ client in the world shares it;
   * omitted (a lone room or a test) means requests are not gated.
   */
  readonly limiter?: Semaphore.Semaphore
  /** Where each attempt is reported: the room or world event log. */
  readonly onProviderCall?: ProviderCallObserver
}

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** The total budget of one Snap decision, retries included. */
export const SNAP_TIMEOUT_MS = 2 * 60_000

/** The Decisions API's error out of its `detail` object, keeping status and Retry-After. */
export const decisionError = (response: Response, text: string): SubqError => {
  const detail = asRecord(asRecord(parseJson(text))?.detail)
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"))
  return new SubqError({
    status: response.status,
    code: asText(detail?.error_type) ?? `http_${response.status}`,
    message: asText(detail?.message) ?? (text.trim().length > 0 ? text.trim() : `HTTP ${response.status}`),
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  })
}

/**
 * The Snap client: a Decide that posts one state and its questions to the
 * Decisions API. Failures are `SubqError`s, retried only when the API says
 * they are temporary.
 */
export const makeSnap = (options: SnapOptions = {}): Decide => {
  const fetchImpl = options.fetch ?? fetch
  const baseUrl = options.baseUrl ?? SUBQ_BASE_URL
  const model = options.model ?? SNAP_MODEL
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS

  return (request) =>
    withRetry(
      limited(
        options.limiter,
        Effect.gen(function* () {
          const apiKey = subqApiKey(options.apiKey)
          if (apiKey === undefined) {
            return yield* new SubqError({
              status: 0,
              code: "missing_api_key",
              message: "No SubQ API key: set SUBQ_API_KEY_ALT in the environment.",
            })
          }
          const questions: Record<string, SnapQuestion> = {}
          for (const question of request.questions) questions[question.name] = snapQuestion(question)
          const metadata = options.metadata === undefined ? {} : metadataOf(options.metadata())

          const started = yield* Clock.currentTimeMillis
          const response = yield* withDeadline(
            Effect.tryPromise({
              try: (signal) =>
                fetchImpl(`${baseUrl}/systemone`, {
                  method: "POST",
                  headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
                  body: JSON.stringify({
                    model,
                    state: request.input.length === 1 ? request.input[0] : request.input,
                    questions,
                    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
                  }),
                  signal,
                }),
              catch: (cause) => new SubqError({ status: 0, code: "network_error", message: describe(cause) }),
            }),
            connectTimeoutMs,
            () => timeoutError("SubQ did not start answering in time.", true),
          )
          // Headers are the response's first bytes: the wait for them is TTFB.
          const ttfbMs = (yield* Clock.currentTimeMillis) - started

          if (!response.ok) {
            const text = yield* Effect.tryPromise({
              try: () => response.text(),
              catch: (cause) =>
                new SubqError({ status: response.status, code: "unreadable_body", message: describe(cause) }),
            })
            return yield* Effect.fail(decisionError(response, text))
          }

          const raw = yield* Effect.tryPromise({
            try: () => response.json() as Promise<unknown>,
            catch: (cause) =>
              new SubqError({ status: response.status, code: "unreadable_body", message: describe(cause) }),
          })
          const answers = asRecord(asRecord(raw)?.answers) ?? {}
          const usage = usageFrom(asRecord(raw)?.usage)
          return {
            answers: request.questions.map((question) => snapAnswer(question.name, answers[question.name])),
            status: response.status,
            ttfbMs,
            ...(usage === undefined ? {} : { usage }),
          }
        }),
      ),
      options,
      (attempt) => {
        const observe = options.onProviderCall
        if (observe === undefined) return
        if (Result.isSuccess(attempt.outcome)) {
          const { status, ttfbMs, usage } = attempt.outcome.success
          observe(
            providerCall({
              model,
              role: "snap",
              attempt: attempt.attempt,
              status,
              code: "ok",
              ttfbMs,
              totalMs: attempt.totalMs,
              ...(usage === undefined ? {} : { usage }),
            }),
          )
          return
        }
        const error = attempt.outcome.failure
        // A failed attempt has no finished first byte: report how long it waited.
        observe(
          providerCall({
            model,
            role: "snap",
            attempt: attempt.attempt,
            status: error.status,
            code: error.code,
            ttfbMs: attempt.totalMs,
            totalMs: attempt.totalMs,
          }),
        )
      },
    ).pipe(
      Effect.map((finished) => finished.answers),
      Effect.timeout(SNAP_TIMEOUT_MS),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(timeoutError("The SubQ call ran past its total deadline.", false)),
      ),
    )
}
