import { Effect } from "effect"
import type { Decide, DecisionAnswer, DecisionQuestion } from "../brain/subconscious"
import { asNumber, asRecord, asText } from "../shared/read"
import {
  metadataOf,
  parseRetryAfter,
  SubqError,
  withRetry,
  type RequestMetadata,
  type RetryOptions,
} from "./http"
import { SNAP_MODEL, SUBQ_BASE_URL, subqApiKey } from "./model"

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
  | { readonly type: "noul"; readonly instructions: string }
  | {
      readonly type: "choice"
      readonly instructions: string
      readonly criteria: Readonly<Record<string, string | null>>
    }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] }

/**
 * The brain's question as the API asks it: a predicate is a noul, a pick lists
 * its options (with no descriptions), a score keeps its ordered levels.
 */
export const snapQuestion = (question: DecisionQuestion): SnapQuestion => {
  switch (question.type) {
    case "predicate":
      return { type: "noul", instructions: question.instructions }
    case "choice":
      return {
        type: "choice",
        instructions: question.instructions,
        criteria: Object.fromEntries(question.options.map((option) => [option, null])),
      }
    case "score":
      return { type: "score", instructions: question.instructions, criteria: question.levels }
  }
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
      return score === undefined
        ? { type: "error", name, reason: "unreadable score" }
        : { type: "score", name, score, confidence: asNumber(answer.confidence) ?? 0 }
    }
    case "choice": {
      const choice = asText(answer.choice)
      return choice === undefined
        ? { type: "error", name, reason: "unreadable choice" }
        : { type: "choice", name, choice, confidence: asNumber(answer.confidence) ?? 0 }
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
}

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

/** The Decisions API's error out of its `detail` object, keeping status and Retry-After. */
export const decisionError = (response: Response, text: string): SubqError => {
  let detail: Record<string, unknown> | null = null
  try {
    detail = asRecord(asRecord(JSON.parse(text) as unknown)?.detail)
  } catch {
    detail = null
  }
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

  return (request) =>
    withRetry(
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

        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetchImpl(`${baseUrl}/systemone`, {
              method: "POST",
              headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
              body: JSON.stringify({
                model,
                state: request.input.join("\n\n"),
                questions,
                ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
              }),
              signal,
            }),
          catch: (cause) => new SubqError({ status: 0, code: "network_error", message: describe(cause) }),
        })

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
        return request.questions.map((question) => snapAnswer(question.name, answers[question.name]))
      }),
      options,
    )
}
