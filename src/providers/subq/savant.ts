import { Clock, Deferred, Effect, Result, type Semaphore } from "effect"
import type {
  Model,
  ModelTurn,
  ReasoningEffort,
  TickError,
  TickTools,
  TokenUsage,
  ToolSpec,
  TurnReport,
} from "../../vigil/mind/tick/ports"
import { TickError as TickFailure } from "../../vigil/mind/tick/ports"
import { asRecord, asText, parseJson } from "../../shared/read"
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
import { SAVANT_CONTEXT_WINDOW, SAVANT_MODEL, SUBQ_BASE_URL, subqApiKey } from "./config"

/**
 * Savant: the tick's mind, over SubQ's Chat Completions API.
 *
 * This client owns the one model loop of the brain: it sends working memory and
 * the turn's tools, runs the tool calls the model asks for through the turn's
 * own executor, sends their results back, and repeats until rest closes the
 * turn (or the turn's budget does). Reasoning comes back encrypted and is
 * replayed unchanged on the next request; only `content` is ever read as an
 * answer.
 */

/** A function tool in the nested OpenAI shape Chat Completions wants. */
export interface FunctionTool {
  readonly type: "function"
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
    /** The API validates the arguments against the schema exactly. */
    readonly strict: true
  }
}

/** One tool call as the assistant message carries it back. */
export interface AssistantToolCall {
  readonly id: string
  readonly type: "function"
  readonly function: {
    readonly name: string
    readonly arguments: string
  }
}

/** One message of the conversation sent to the API. */
export type ChatMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | {
      readonly role: "assistant"
      readonly content: string | null
      /** The API's encrypted reasoning, replayed byte for byte. */
      readonly reasoning?: string
      readonly tool_calls?: readonly AssistantToolCall[]
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string }

/**
 * The turn's tools as the API's nested function shape. Every tool is strict:
 * the API then holds the model to the schema it was given.
 */
export const functionTools = (specs: readonly ToolSpec[]): readonly FunctionTool[] =>
  specs.map((spec) => ({
    type: "function",
    function: {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      strict: true,
    },
  }))

/** A JSON Schema the answer must match, for the API's structured outputs. */
export interface ResponseFormat {
  /** What the schema describes; the API names the response format with it. */
  readonly name: string
  readonly schema: Record<string, unknown>
}

/**
 * Where the client reports what happened inside a call: the harness's event
 * log, structurally. A provider never imports the world that owns one.
 */
export interface ProviderLog {
  readonly emit: (event: {
    readonly type: string
    readonly source: "world"
    readonly data?: Readonly<Record<string, unknown>>
  }) => void
}

export interface SavantOptions extends RetryOptions {
  /** Defaults to the environment's `SUBQ_API_KEY_ALT`. */
  readonly apiKey?: string
  readonly baseUrl?: string
  readonly model?: string
  /** The platform fetch; tests hand in a fake and never touch the network. */
  readonly fetch?: typeof fetch
  /**
   * The base key for this Vigil's requests. Each role appends its own suffix -
   * the turn `:turn`, one-shot generation `:generate` - so a sleep or filing
   * request never evicts the turn's shared prefix.
   */
  readonly promptCacheKey?: string
  /**
   * The default output cap. Omitted by default: reasoning and the answer share
   * it, and the API recommends a large cap or none.
   */
  readonly maxTokens?: number
  /** A few tracing facts (room, tick, boot) attached to every request. */
  readonly metadata?: RequestMetadata
  /** How long an SSE stream may sit silent between chunks. Defaults to 30 s. */
  readonly streamIdleTimeoutMs?: number
  /**
   * The world's request limiter. Every SubQ client in the world shares it;
   * omitted (a lone room or a test) means requests are not gated.
   */
  readonly limiter?: Semaphore.Semaphore
  /** Where technical trouble inside a call is reported; silent when absent. */
  readonly log?: ProviderLog
  /** Where each attempt is reported: the room or world event log. */
  readonly onProviderCall?: ProviderCallObserver
}

/** How long an SSE stream may sit silent between chunks before it is aborted. */
export const STREAM_IDLE_TIMEOUT_MS = 30_000

/** The total budget of one turn request: the tick's own ten minutes. */
export const TURN_TIMEOUT_MS = 10 * 60_000

/** The total budget of one one-shot generation: filing, extraction, sleep work. */
export const GENERATE_TIMEOUT_MS = 5 * 60_000

/** Savant as the harness uses it: the tick's Model, and one-shot generation for sleep. */
export interface Savant extends Model {
  /** One request with no tools: the sleep work's single-shot language, as its text. */
  readonly generate: (
    prompt: string,
    options?: {
      readonly system?: string
      readonly effort?: ReasoningEffort
      /** Constrain the answer to this schema (structured outputs). */
      readonly responseFormat?: ResponseFormat
    },
  ) => Effect.Effect<string, SubqError>
}

/** How many requests one turn may make before it gives up (the tool budget binds first). */
export const MAX_TURN_REQUESTS = 24

/** Room left under the context window when a cap grows: never ask for the whole window. */
export const CONTEXT_MARGIN = 1_000

/**
 * The larger output cap to retry a truncated answer with, bounded by what the
 * context can still hold; undefined when there is no meaningful room to grow.
 */
export const grownCap = (cap: number, promptTokens?: number): number | undefined => {
  const room = SAVANT_CONTEXT_WINDOW - (promptTokens ?? 0) - CONTEXT_MARGIN
  const grown = Math.min(cap * 2, room)
  return grown > cap ? grown : undefined
}

/** A context overflow: the request was bigger than the window, and can be shed. */
export const isContextOverflow = (error: SubqError): boolean =>
  error.status === 400 && error.code === "context_length_exceeded"

/**
 * Shed the oldest tool-call exchanges (the assistant message that asked and the
 * tool results it got), keeping the newest `keep`: the freshest observations
 * matter most, and an exchange is never split from its results.
 */
export const shedOldestToolExchanges = (
  messages: readonly ChatMessage[],
  keep = 1,
): readonly ChatMessage[] => {
  const starts: number[] = []
  messages.forEach((message, index) => {
    if (message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0) starts.push(index)
  })
  if (starts.length <= keep) return messages

  const dropped = new Set<number>()
  for (const start of starts.slice(0, starts.length - keep)) {
    dropped.add(start)
    for (let index = start + 1; index < messages.length; index++) {
      if (messages[index]?.role !== "tool") break
      dropped.add(index)
    }
  }
  return messages.filter((_, index) => !dropped.has(index))
}

/** One streamed or complete assistant message, accumulated. */
interface Reply {
  content: string | null
  reasoning: string | null
  toolCalls: { id: string; name: string; arguments: string }[]
  finishReason: string | null
  usage?: TokenUsage
}

const emptyReply = (): Reply => ({
  content: null,
  reasoning: null,
  toolCalls: [],
  finishReason: null,
})

/** The first choice of a non-streaming answer, or null. */
const firstChoice = (raw: unknown): Record<string, unknown> | null => {
  const choices = asRecord(raw)?.choices
  return Array.isArray(choices) ? asRecord(choices[0]) : null
}

/** A complete (non-streaming) assistant message as a Reply. */
const replyFromMessage = (raw: unknown): Reply => {
  const choice = firstChoice(raw)
  const message = asRecord(choice?.message) ?? {}
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  const usage = usageFrom(asRecord(raw)?.usage)
  return {
    content: typeof message.content === "string" ? message.content : null,
    reasoning: asText(message.reasoning) ?? null,
    finishReason: asText(choice?.finish_reason) ?? null,
    toolCalls: calls.flatMap((call) => {
      const record = asRecord(call)
      const fn = asRecord(record?.function)
      const name = asText(fn?.name)
      if (record === null || name === undefined) return []
      return [
        {
          id: asText(record.id) ?? `call_${name}`,
          name,
          arguments: typeof fn?.arguments === "string" ? fn.arguments : "{}",
        },
      ]
    }),
    ...(usage === undefined ? {} : { usage }),
  }
}

/**
 * The stable id a call that never named itself is given: its request and its
 * index in that request's answer, so ids stay unique across a whole turn.
 */
const fallbackCallId = (request: number, index: number): string => `call_${request}_${index}`

/**
 * Fold one streamed chunk into the reply. Tool calls arrive in fragments keyed
 * by index; reasoning arrives whole, as an encrypted string never to be
 * parsed; content arrives in pieces; the finish reason arrives last.
 */
export const applyChunk = (reply: Reply, chunk: unknown, request = 0): Reply => {
  const record = asRecord(chunk)
  const choices = record?.choices
  const choice = Array.isArray(choices) ? asRecord(choices[0]) : null
  const delta = asRecord(choice?.delta) ?? {}
  const next: Reply = { ...reply, toolCalls: [...reply.toolCalls] }

  if (typeof delta.content === "string" && delta.content.length > 0) {
    next.content = (reply.content ?? "") + delta.content
  }
  if (typeof delta.reasoning === "string") next.reasoning = (reply.reasoning ?? "") + delta.reasoning
  if (typeof choice?.finish_reason === "string") next.finishReason = choice.finish_reason

  const fragments = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
  for (const fragment of fragments) {
    const part = asRecord(fragment)
    if (part === null) continue
    const index = typeof part.index === "number" ? part.index : next.toolCalls.length
    // Fragments may name a later index first: keep the list dense, never holed.
    while (next.toolCalls.length < index) {
      const hole = next.toolCalls.length
      next.toolCalls.push({ id: fallbackCallId(request, hole), name: "", arguments: "" })
    }
    const fn = asRecord(part.function)
    // A call that never named itself still gets an id: a tool result must
    // answer a call that exists, or the next request is malformed.
    const existing = next.toolCalls[index] ?? {
      id: fallbackCallId(request, index),
      name: "",
      arguments: "",
    }
    next.toolCalls[index] = {
      id: asText(part.id) ?? existing.id,
      name: existing.name + (asText(fn?.name) ?? ""),
      arguments: existing.arguments + (typeof fn?.arguments === "string" ? fn.arguments : ""),
    }
  }

  const usage = usageFrom(record?.usage)
  if (usage !== undefined) next.usage = usage
  return next
}

const describe = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const streamTruncated = (): SubqError =>
  new SubqError({
    status: 0,
    code: "stream_truncated",
    message: "The stream ended before [DONE]: the answer is incomplete.",
  })

/** What one streamed request knows: its number in the turn, and where trouble is reported. */
interface StreamContext {
  readonly request: number
  readonly log?: ProviderLog
}

/**
 * Read one SSE body to its `[DONE]`, folding every data event into the reply.
 * A stream that ends early is a failure, never a short answer; one that sits
 * silent between chunks is aborted at the idle deadline. A chunk that is not
 * JSON is skipped and reported, never silently swallowed.
 */
const readStream = (
  response: Response,
  reply: Reply,
  idleTimeoutMs: number,
  context: StreamContext,
): Effect.Effect<Reply, SubqError> =>
  Effect.gen(function* () {
    if (response.body === null) return yield* Effect.fail(streamTruncated())
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let folded = reply
    let done = false
    let received = false
    let parseErrors = 0

    const handle = (line: string): void => {
      if (!line.startsWith("data:")) return
      const data = line.slice(5).trim()
      if (data === "[DONE]") {
        done = true
        return
      }
      if (data.length === 0) return
      let chunk: unknown
      try {
        chunk = JSON.parse(data) as unknown
      } catch (cause) {
        parseErrors += 1
        context.log?.emit({
          type: "provider.stream_parse_error",
          source: "world",
          data: { request: context.request, count: parseErrors, message: describe(cause) },
        })
        return
      }
      folded = applyChunk(folded, chunk, context.request)
    }

    yield* Effect.gen(function* () {
      while (!done) {
        const next = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: (cause) => new SubqError({ status: 0, code: "stream_failed", message: describe(cause) }),
        }).pipe(
          Effect.timeout(idleTimeoutMs),
          Effect.catchTag("TimeoutError", () =>
            Effect.fail(
              timeoutError(
                received
                  ? "The stream stopped sending mid-answer."
                  : "The stream did not start sending in time.",
                // Nothing arrived yet: the request can be replayed safely.
                !received,
              ),
            ),
          ),
        )
        if (next.done) break
        if (next.value !== undefined && next.value.length > 0) received = true
        buffer += decoder.decode(next.value, { stream: true })
        let newline = buffer.indexOf("\n")
        while (newline >= 0 && !done) {
          handle(buffer.slice(0, newline).replace(/\r$/, ""))
          buffer = buffer.slice(newline + 1)
          newline = buffer.indexOf("\n")
        }
      }
      if (!done && buffer.trim().length > 0) handle(buffer.trim())
    }).pipe(Effect.ensuring(Effect.promise(() => reader.cancel().catch(() => {}))))

    if (!done) return yield* Effect.fail(streamTruncated())
    return folded
  })

/** The JSON of a response body, defensively read. */
const readJson = (response: Response): Effect.Effect<unknown, SubqError> =>
  Effect.tryPromise({
    try: () => response.text(),
    catch: (cause) =>
      new SubqError({ status: response.status, code: "unreadable_body", message: describe(cause) }),
  }).pipe(
    Effect.map((text) => {
      try {
        return JSON.parse(text) as unknown
      } catch {
        return text
      }
    }),
  )

/** The tool result a call with unreadable arguments gets: the model can fix it and retry. */
const UNREADABLE_ARGUMENTS = "the call's arguments were unreadable; try again"

/** The arguments as JSON, or why they cannot be handed to a tool. */
type ParsedArguments = { readonly ok: true; readonly value: unknown } | { readonly ok: false }

/**
 * Parse a call's arguments. An empty string is the API's way of saying "no
 * arguments", which is `{}`; anything else that is not JSON is unreadable.
 */
const parseArguments = (raw: string): ParsedArguments => {
  const text = raw.trim()
  if (text.length === 0) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

const runTool = (
  tools: TickTools,
  call: { id: string; name: string; arguments: string },
): Effect.Effect<string, TickError> =>
  Effect.gen(function* () {
    // Half-parsed arguments are never handed to a tool as a raw string: the
    // model is told they were unreadable and may call again with better ones.
    const parsed = parseArguments(call.arguments)
    if (!parsed.ok) return UNREADABLE_ARGUMENTS
    const result = yield* tools
      .execute({ id: call.id, name: call.name, input: parsed.value })
      .pipe(Effect.result)
    if (Result.isSuccess(result)) {
      const outcome = result.success
      if (outcome.content !== undefined) return outcome.content
      return outcome.output === undefined ? "Done." : JSON.stringify(outcome.output)
    }
    // A refusal the model can recover from is fed back as the tool's result;
    // a budget stop has already aborted the turn.
    if (yield* Deferred.isDone(tools.aborted)) return yield* Effect.fail(yield* Deferred.await(tools.aborted))
    return result.failure.message
  })

const addUsage = (
  total: { input: number; output: number; reasoning: number; cached: number },
  usage: TokenUsage,
): void => {
  total.input += usage.input
  total.output += usage.output
  total.reasoning += usage.reasoning ?? 0
  total.cached += usage.cached ?? 0
}

const reportOf = (
  measured: boolean,
  total: { input: number; output: number; reasoning: number; cached: number },
  spoken?: readonly string[],
): TurnReport => {
  const text = spoken?.map((chunk) => chunk.trim()).filter((chunk) => chunk.length > 0).join("\n\n")
  return {
    ...(measured
      ? {
          usage: {
            input: total.input,
            output: total.output,
            ...(total.reasoning === 0 ? {} : { reasoning: total.reasoning }),
            ...(total.cached === 0 ? {} : { cached: total.cached }),
          },
        }
      : {}),
    ...(text && text.length > 0 ? { text } : {}),
  }
}

/**
 * The Savant client. Calls go to the SubQ API with the key from the
 * environment; every failure is a `SubqError`, retried only when the API says
 * it is temporary.
 */
export const makeSavant = (options: SavantOptions = {}): Savant => {
  const fetchImpl = options.fetch ?? fetch
  const baseUrl = options.baseUrl ?? SUBQ_BASE_URL
  const model = options.model ?? SAVANT_MODEL
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const idleTimeoutMs = options.streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS
  // A cache key is per role, never shared: the turn's long-lived prefix and a
  // one-shot generation must not compete for the same cache bucket.
  const cacheKeyOf = (role: "turn" | "generate"): string | undefined =>
    options.promptCacheKey === undefined ? undefined : `${options.promptCacheKey}:${role}`

  const post = (body: Record<string, unknown>): Effect.Effect<Response, SubqError> =>
    Effect.gen(function* () {
      const apiKey = subqApiKey(options.apiKey)
      if (apiKey === undefined) {
        return yield* new SubqError({
          status: 0,
          code: "missing_api_key",
          message: "No SubQ API key: set SUBQ_API_KEY_ALT in the environment.",
        })
      }
      const response = yield* withDeadline(
        Effect.tryPromise({
          try: (signal) =>
            fetchImpl(`${baseUrl}/chat/completions`, {
              method: "POST",
              headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
              body: JSON.stringify(body),
              signal,
            }),
          catch: (cause) => new SubqError({ status: 0, code: "network_error", message: describe(cause) }),
        }),
        connectTimeoutMs,
        () => timeoutError("SubQ did not start answering in time.", true),
      )
      if (response.ok) return response
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) =>
          new SubqError({ status: response.status, code: "unreadable_body", message: describe(cause) }),
      })
      return yield* Effect.fail(chatError(response, text))
    })

  const ask = (
    messages: readonly ChatMessage[],
    shape: {
      readonly tools?: readonly FunctionTool[]
      readonly effort?: ReasoningEffort
      readonly stream: boolean
      readonly maxTokens?: number
      readonly responseFormat?: ResponseFormat
      /** The role's cache key; omitted means no caching hint is sent. */
      readonly cacheKey?: string
    },
    totalTimeoutMs: number,
    role: "turn" | "generate",
    /** The request's number in the turn: names synthesized tool-call ids. */
    request = 0,
  ): Effect.Effect<Reply, SubqError> =>
    withRetry(
      limited(
        options.limiter,
        Effect.gen(function* () {
          const metadata = options.metadata === undefined ? {} : metadataOf(options.metadata())
          const started = yield* Clock.currentTimeMillis
          const response = yield* post({
            model,
            messages,
            ...(shape.stream ? { stream: true } : {}),
            ...(shape.tools === undefined || shape.tools.length === 0
              ? {}
              : { tools: shape.tools, tool_choice: "auto" }),
            ...(shape.effort === undefined ? {} : { reasoning_effort: shape.effort }),
            ...(shape.maxTokens === undefined ? {} : { max_tokens: shape.maxTokens }),
            ...(shape.responseFormat === undefined
              ? {}
              : {
                  response_format: {
                    type: "json_schema",
                    json_schema: {
                      name: shape.responseFormat.name,
                      strict: true,
                      schema: shape.responseFormat.schema,
                    },
                  },
                }),
            ...(shape.cacheKey === undefined ? {} : { prompt_cache_key: shape.cacheKey }),
            ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
          })
          // Headers are the response's first bytes: the wait for them is TTFB.
          const ttfbMs = (yield* Clock.currentTimeMillis) - started
          const streaming = (response.headers.get("content-type") ?? "").includes("text/event-stream")
          if (streaming) {
            const reply = yield* readStream(response, emptyReply(), idleTimeoutMs, { request, log: options.log })
            return { reply, status: response.status, ttfbMs }
          }
          const raw = yield* readJson(response)
          return { reply: replyFromMessage(raw), status: response.status, ttfbMs }
        }),
      ),
      options,
      (attempt) => {
        const observe = options.onProviderCall
        if (observe === undefined) return
        if (Result.isSuccess(attempt.outcome)) {
          const { reply, status, ttfbMs } = attempt.outcome.success
          observe(
            providerCall({
              model,
              role,
              attempt: attempt.attempt,
              status,
              code: "ok",
              ttfbMs,
              totalMs: attempt.totalMs,
              ...(reply.usage === undefined ? {} : { usage: reply.usage }),
            }),
          )
          return
        }
        const error = attempt.outcome.failure
        // A failed attempt has no finished first byte: report how long it waited.
        observe(
          providerCall({
            model,
            role,
            attempt: attempt.attempt,
            status: error.status,
            code: error.code,
            ttfbMs: attempt.totalMs,
            totalMs: attempt.totalMs,
          }),
        )
      },
    ).pipe(
      Effect.map((finished) => finished.reply),
      Effect.timeout(totalTimeoutMs),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(timeoutError("The SubQ call ran past its total deadline.", false)),
      ),
    )

  const turn = (input: ModelTurn): Effect.Effect<TurnReport, TickError> =>
    Effect.gen(function* () {
      let messages: readonly ChatMessage[] = [
        { role: "system", content: input.context },
        { role: "user", content: input.prompt },
      ]
      const total = { input: 0, output: 0, reasoning: 0, cached: 0 }
      const spoken: string[] = []
      let measured = false
      // One retry each: more room for a truncated answer, less material for an
      // oversized request. Both are bounded - a second failure is final.
      let cap = options.maxTokens
      let lengthened = false
      let shed = false

      for (let request = 0; request < MAX_TURN_REQUESTS; request++) {
        // Re-read live tool specs before each step so tools unlocked mid-tick
        // (computer.power, computer.open, amazon.activate) are usable immediately.
        const tools = functionTools(input.tools.specs)
        const attempt = yield* Effect.result(
          ask(
            messages,
            {
              tools,
              stream: true,
              cacheKey: cacheKeyOf("turn"),
              ...(cap === undefined ? {} : { maxTokens: cap }),
              ...(input.reasoningEffort === undefined ? {} : { effort: input.reasoningEffort }),
            },
            TURN_TIMEOUT_MS,
            "turn",
            request,
          ),
        )

        if (Result.isFailure(attempt)) {
          const error = attempt.failure
          // The request was bigger than the window: shed what is oldest and
          // least anchored - tool exchanges first, the cued recalls too - and
          // try the same request once more.
          if (isContextOverflow(error) && !shed) {
            const first = messages[0]
            const second = messages[1]
            const currentContext = first?.role === "system" ? first.content : undefined
            const currentPrompt = second?.role === "user" ? second.content : undefined
            const trimmedContext =
              input.trimmedContext !== undefined && input.trimmedContext !== currentContext
                ? input.trimmedContext
                : undefined
            const trimmedPrompt =
              input.trimmedPrompt !== undefined && input.trimmedPrompt !== currentPrompt
                ? input.trimmedPrompt
                : undefined
            const shorter = shedOldestToolExchanges(messages)
            if (trimmedContext !== undefined || trimmedPrompt !== undefined || shorter.length !== messages.length) {
              shed = true
              messages = shorter.map((msg, index) => {
                if (index === 0 && trimmedContext !== undefined) return { role: "system", content: trimmedContext }
                if (index === 1 && trimmedPrompt !== undefined) return { role: "user", content: trimmedPrompt }
                return msg
              })
              continue
            }
          }
          return yield* Effect.fail(
            new TickFailure({
              reason: isContextOverflow(error) ? "context" : "model",
              message: `${error.code}: ${error.message}`,
            }),
          )
        }

        const reply = attempt.success
        if (reply.usage !== undefined) {
          measured = true
          addUsage(total, reply.usage)
        }

        // The cap ran out before the answer did (or reasoning ate it all):
        // retry once with more room, bounded by the context.
        if (reply.finishReason === "length") {
          const grown = cap === undefined ? undefined : grownCap(cap, reply.usage?.input)
          if (!lengthened && grown !== undefined) {
            lengthened = true
            cap = grown
            continue
          }
          return { ...reportOf(measured, total, spoken), truncated: true }
        }

        if (typeof reply.content === "string" && reply.content.trim().length > 0) {
          spoken.push(reply.content.trim())
        }

        // Fragments are merged by index; a call that never named itself is not a call.
        const calls = reply.toolCalls.filter((call) => call.name.length > 0)
        messages = [
          ...messages,
          {
            role: "assistant",
            content: reply.content,
            ...(reply.reasoning === null ? {} : { reasoning: reply.reasoning }),
            ...(calls.length === 0
              ? {}
              : {
                  tool_calls: calls.map((call) => ({
                    id: call.id,
                    type: "function" as const,
                    function: { name: call.name, arguments: call.arguments },
                  })),
                }),
          },
        ]

        // Natural turn ending: when Vigil finishes speaking/acting without calling
        // further tools, the beat ends cleanly (no mandatory rest tool).
        if (calls.length === 0) break

        for (const call of calls) {
          const result = yield* runTool(input.tools, call)
          messages = [...messages, { role: "tool", tool_call_id: call.id, content: result }]
        }

        if (yield* Deferred.isDone(input.tools.aborted)) {
          return yield* Effect.fail(yield* Deferred.await(input.tools.aborted))
        }
      }

      return reportOf(measured, total, spoken)
    })

  const generate: Savant["generate"] = (prompt, generateOptions) =>
    Effect.gen(function* () {
      const messages: ChatMessage[] = [
        ...(generateOptions?.system === undefined
          ? []
          : [{ role: "system" as const, content: generateOptions.system }]),
        { role: "user", content: prompt },
      ]
      // Streamed like the ticks: a long extraction may outlast a quiet connection.
      const reply = yield* ask(
        messages,
        {
          stream: true,
          cacheKey: cacheKeyOf("generate"),
          ...(generateOptions?.effort === undefined ? {} : { effort: generateOptions.effort }),
          ...(generateOptions?.responseFormat === undefined
            ? {}
            : { responseFormat: generateOptions.responseFormat }),
          ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
        },
        GENERATE_TIMEOUT_MS,
        "generate",
      )
      return reply.content ?? ""
    })

  return { turn, generate }
}

/** The Chat Completions error out of its `error` object, keeping status and Retry-After. */
function chatError(response: Response, text: string): SubqError {
  const error = asRecord(asRecord(parseJson(text))?.error)
  const code = asText(error?.code) ?? asText(error?.type) ?? `http_${response.status}`
  const message = asText(error?.message) ?? (text.trim().length > 0 ? text.trim() : `HTTP ${response.status}`)
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"))
  const param = asText(error?.param)
  return new SubqError({
    status: response.status,
    code,
    message,
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
    ...(param === undefined ? {} : { param }),
  })
}
