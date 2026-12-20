import { describe, expect, test } from "bun:test"
import { Deferred, Effect } from "effect"
import type { ModelTurn, TickTool, TickTools, ToolSpec } from "../../src/vigil/mind/tick/ports"
import { TickError } from "../../src/vigil/mind/tick/ports"
import { makeTickTools } from "../../src/vigil/mind/tick/tools"
import { makeSavant, type ProviderLog } from "../../src/providers/subq/savant"

/** One recorded call the fake fetch answered. */
interface Recorded {
  readonly url: string
  readonly body: Record<string, unknown>
}

/**
 * A fetch that answers the scripted responses in order, recording every
 * request. Nothing here ever touches the network.
 */
const fakeFetch = (...responses: readonly (Response | (() => Response))[]) => {
  const calls: Recorded[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    })
    const next = responses[calls.length - 1]
    if (next === undefined) throw new Error(`unscripted request ${calls.length}: ${String(input)}`)
    return typeof next === "function" ? next() : next
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, calls }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

/** An SSE response whose body is delivered in the given pieces. */
const streamOf = (text: string, cut?: number): Response => {
  const encoder = new TextEncoder()
  const pieces = cut === undefined ? [text] : [text.slice(0, cut), text.slice(cut)]
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece))
      controller.close()
    },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

const sse = (events: readonly unknown[], options: { done?: boolean; cut?: number } = {}): Response => {
  const text =
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
    (options.done === false ? "" : "data: [DONE]\n\n")
  return streamOf(text, options.cut)
}

const delta = (fields: Record<string, unknown>): unknown => ({ choices: [{ index: 0, delta: fields }] })

/** The last chunk of a stream: why generation stopped, and what it spent. */
const finish = (reason: string): unknown => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })

const usageOf = (input: number, output: number, reasoning?: number): unknown => ({
  choices: [],
  usage: {
    prompt_tokens: input,
    completion_tokens: output,
    ...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  },
})

/** The assistant text as one streamed answer. */
const answer = (content: string, reasoning?: string): Response =>
  sse([
    delta({ reasoning: reasoning ?? null, content: null }),
    delta({ content }),
    delta({ content: "" }),
  ])

/** A completed natural turn answer: no tool calls, so one request closes the turn. */
const answerAndRest = (content: string, reasoning?: string): Response => answer(content, reasoning)

const echo: TickTool = {
  spec: {
    name: "echo",
    description: "Echo the text back.",
    parameters: { type: "object", properties: { text: { type: "string" } } },
  },
  execute: (call) =>
    Effect.succeed({ content: `echoed: ${String((call.input as { text?: string }).text)}` }),
}

const tools = (): Effect.Effect<TickTools> => makeTickTools({ maxToolCalls: 10, extras: [echo] })

const turn = async (overrides: Partial<ModelTurn> = {}): Promise<ModelTurn> => ({
  context: "## working memory",
  prompt: "You wake.",
  tools: await Effect.runPromise(tools()),
  ...overrides,
})

const callOf = (name: string, args: unknown, id = `call_${name}`): unknown => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
})

describe("savant: the tick's Chat Completions client", () => {
  test("a turn sends working memory, the wake prompt and every tool in the nested shape", async () => {
    const fake = fakeFetch(answerAndRest("hello"))
    const model = makeSavant({ apiKey: "test-key", fetch: fake.fetch, promptCacheKey: "vigil:room-01" })
    const input = await turn()

    await Effect.runPromise(model.turn(input))

    const [sent] = fake.calls
    expect(sent?.url).toBe("https://api.subq.ai/v1/chat/completions")
    expect(sent?.body.model).toBe("subq-savant-1.4")
    expect(sent?.body.stream).toBe(true)
    expect(sent?.body.tool_choice).toBe("auto")
    expect(sent?.body.prompt_cache_key).toBe("vigil:room-01:turn")
    // Temperature is fixed at 1 by the API: omitted, never sent.
    expect("temperature" in (sent?.body ?? {})).toBe(false)
    expect(sent?.body.messages).toEqual([
      { role: "system", content: "## working memory" },
      { role: "user", content: "You wake." },
    ])
    const sentTools = sent?.body.tools as readonly { type: string; function: ToolSpec & { strict?: boolean } }[]
    expect(sentTools.map((tool) => tool.type)).toEqual(["function"])
    expect(sentTools[0]?.function).toMatchObject(echo.spec)
    // Strict mode: the API holds the model to the schema it was given.
    expect(sentTools[0]?.function.strict).toBe(true)
  })

  test("turn and generate requests carry different cache keys", async () => {
    const { fetch, calls } = fakeFetch(
      answerAndRest("hello"),
      json({ choices: [{ message: { role: "assistant", content: "the page" } }] }),
    )
    const model = makeSavant({ apiKey: "test-key", fetch, promptCacheKey: "vigil:room-01" })

    await Effect.runPromise(model.turn(await turn()))
    await Effect.runPromise(model.generate("write the page"))

    expect(calls).toHaveLength(2)
    expect(calls[0]?.body.prompt_cache_key).toBe("vigil:room-01:turn")
    expect(calls[1]?.body.prompt_cache_key).toBe("vigil:room-01:generate")
  })

  test("every step of one turn replays the same system prefix", async () => {
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 10, extras: [echo] }))
    const { fetch, calls } = fakeFetch(
      sse([delta({ tool_calls: [{ index: 0, ...(callOf("echo", { text: "hi" }) as object) }] })]),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(model.turn({ context: "## the stable prefix", prompt: "wake", tools: made }))

    expect(calls).toHaveLength(2)
    const systemOf = (call: Recorded | undefined): unknown =>
      (call?.body.messages as readonly Record<string, unknown>[])[0]
    expect(systemOf(calls[1])).toEqual(systemOf(calls[0]))
    expect(systemOf(calls[1])).toEqual({ role: "system", content: "## the stable prefix" })
  })

  test("tool calls run through the turn's tools and their results are sent back", async () => {
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 10, extras: [echo] }))
    const { fetch, calls } = fakeFetch(
      sse([delta({ reasoning: "rt1.opaque", tool_calls: [{ index: 0, ...(callOf("echo", { text: "hi" }) as object) }] })]),
      answerAndRest("I echoed it."),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    const report = await Effect.runPromise(model.turn({ context: "ctx", prompt: "wake", tools: made }))

    expect(calls).toHaveLength(2)
    expect(report.text).toBe("I echoed it.")
    const second = calls[1]?.body.messages as readonly Record<string, unknown>[]
    const assistant = second[2] as Record<string, unknown>
    expect(assistant.role).toBe("assistant")
    // The opaque reasoning is replayed unchanged, never parsed.
    expect(assistant.reasoning).toBe("rt1.opaque")
    const sentCalls = assistant.tool_calls as readonly { id: string; function: { name: string } }[]
    expect(sentCalls[0]?.id).toBe("call_echo")
    expect(sentCalls[0]?.function.name).toBe("echo")
    const result = second[3] as Record<string, unknown>
    expect(result).toMatchObject({ role: "tool", tool_call_id: "call_echo" })
    expect(String(result.content)).toContain("echoed: hi")
  })

  test("tool call fragments split across chunks are merged by index", async () => {
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 10, extras: [echo] }))
    const { fetch, calls } = fakeFetch(
      sse([
        delta({
          tool_calls: [
            { index: 0, id: "call_echo", type: "function", function: { name: "echo", arguments: '{"te' } },
          ],
        }),
        delta({ tool_calls: [{ index: 0, function: { arguments: 'xt":"hi"}' } }] }),
      ]),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(model.turn({ context: "ctx", prompt: "wake", tools: made }))

    const second = calls[1]?.body.messages as readonly Record<string, unknown>[]
    const result = second.find((message) => message.role === "tool")
    expect(result?.content).toBe("echoed: hi")
  })

  test("tool calls that never name an id get stable unique ids", async () => {
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 10, extras: [echo] }))
    const unnamed = (text: string): unknown => ({
      index: 0,
      type: "function",
      function: { name: "echo", arguments: JSON.stringify({ text }) },
    })
    const { fetch, calls } = fakeFetch(
      sse([
        delta({
          tool_calls: [
            { ...(unnamed("a") as object), index: 0 },
            { ...(unnamed("b") as object), index: 1 },
          ],
        }),
      ]),
      sse([delta({ tool_calls: [unnamed("c")] })]),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(model.turn({ context: "ctx", prompt: "wake", tools: made }))

    // Two requests, three calls, none of which named itself: the ids are
    // synthesized from the request and the index, so they never collide.
    const third = calls[2]?.body.messages as readonly Record<string, unknown>[]
    const assistants = third.filter((message) => message.role === "assistant") as {
      tool_calls?: readonly { id: string }[]
    }[]
    const callIds = assistants.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? [])
    expect(callIds).toEqual(["call_0_0", "call_0_1", "call_1_0"])
    // Every tool result answers a call the assistant actually made.
    const resultIds = third
      .filter((message) => message.role === "tool")
      .map((message) => message.tool_call_id)
    expect(resultIds).toEqual(callIds)
  })

  test("unreadable tool arguments come back as a tool error, never a raw input", async () => {
    const seen: unknown[] = []
    const probe: TickTool = {
      spec: { name: "probe", description: "Record what it was given.", parameters: { type: "object" } },
      execute: (call) => {
        seen.push(call.input)
        return Effect.succeed({ content: "ran" })
      },
    }
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 10, extras: [probe] }))
    const { fetch, calls } = fakeFetch(
      sse([
        delta({
          tool_calls: [
            {
              index: 0,
              id: "call_probe",
              type: "function",
              function: { name: "probe", arguments: '{"text":' },
            },
          ],
        }),
      ]),
      answerAndRest("Let me try that again."),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    const report = await Effect.runPromise(model.turn({ context: "ctx", prompt: "wake", tools: made }))

    // The tool never ran on a half-parsed input.
    expect(seen).toHaveLength(0)
    const second = calls[1]?.body.messages as readonly Record<string, unknown>[]
    const toolMessage = second.find((message) => message.role === "tool")
    // The error answers the call it belongs to: the request stays well-formed.
    expect(toolMessage?.tool_call_id).toBe("call_probe")
    expect(String(toolMessage?.content)).toContain("arguments were unreadable")
    // The model got the error and the turn went on.
    expect(report.text).toBe("Let me try that again.")
  })

  test("the configured output cap is sent with every tick request", async () => {
    const fake = fakeFetch(answerAndRest("hello"))
    const model = makeSavant({ apiKey: "test-key", fetch: fake.fetch, maxTokens: 32_000 })

    await Effect.runPromise(model.turn(await turn()))

    expect(fake.calls[0]?.body.max_tokens).toBe(32_000)
  })

  test("a truncated answer is retried once with a larger cap, bounded by the context", async () => {
    const { fetch, calls } = fakeFetch(
      sse([
        delta({ reasoning: "rt1.spent", content: null }),
        { ...(finish("length") as object), usage: { prompt_tokens: 100, completion_tokens: 60 } },
      ]),
      answerAndRest("the whole answer"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch, maxTokens: 1_000 })

    const report = await Effect.runPromise(model.turn(await turn()))

    expect(calls).toHaveLength(2)
    expect(calls[0]?.body.max_tokens).toBe(1_000)
    expect(calls[1]?.body.max_tokens).toBe(2_000)
    expect(report.truncated).toBeUndefined()
  })

  test("a second truncation ends the turn truncated, with no rest it did not make", async () => {
    const truncated = () =>
      sse([
        delta({ content: null }),
        { ...(finish("length") as object), usage: { prompt_tokens: 100, completion_tokens: 60 } },
      ])
    const { fetch, calls } = fakeFetch(truncated(), truncated())
    const model = makeSavant({ apiKey: "test-key", fetch, maxTokens: 1_000 })
    const input = await turn()

    const report = await Effect.runPromise(model.turn(input))

    expect(calls).toHaveLength(2)
    expect(report.truncated).toBe(true)
  })

  test("without a cap there is nothing to grow: a truncated answer is final", async () => {
    const { fetch, calls } = fakeFetch(sse([finish("length")]))
    const model = makeSavant({ apiKey: "test-key", fetch })

    const report = await Effect.runPromise(model.turn(await turn()))

    expect(calls).toHaveLength(1)
    expect(report.truncated).toBe(true)
  })

  test("a context overflow sheds the cued recalls and retries the request once", async () => {
    const { fetch, calls } = fakeFetch(
      json({ error: { message: "too big", code: "context_length_exceeded" } }, 400),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(model.turn(await turn({ trimmedContext: "## the moment, without recalls" })))

    expect(calls).toHaveLength(2)
    const messages = calls[1]?.body.messages as readonly Record<string, unknown>[]
    expect(messages[0]).toEqual({ role: "system", content: "## the moment, without recalls" })
  })

  test("a context overflow after tool calls drops the oldest exchange, keeping the newest", async () => {
    const { fetch, calls } = fakeFetch(
      sse([delta({ tool_calls: [{ index: 0, ...(callOf("echo", { text: "one" }, "a") as object) }] })]),
      sse([delta({ tool_calls: [{ index: 0, ...(callOf("echo", { text: "two" }, "b") as object) }] })]),
      json({ error: { message: "too big", code: "context_length_exceeded" } }, 400),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(model.turn(await turn()))

    expect(calls).toHaveLength(4)
    const messages = calls[3]?.body.messages as readonly Record<string, unknown>[]
    const contents = messages.map((message) => String(message.content ?? ""))
    expect(contents.some((content) => content.includes("echoed: one"))).toBe(false)
    expect(contents.some((content) => content.includes("echoed: two"))).toBe(true)
  })

  test("a second context overflow fails the tick with a context reason", async () => {
    const overflow = () => json({ error: { message: "too big", code: "context_length_exceeded" } }, 400)
    const model = makeSavant({ apiKey: "test-key", fetch: fakeFetch(overflow(), overflow()).fetch })

    const error = await Effect.runPromise(Effect.flip(model.turn(await turn({ trimmedContext: "shorter" }))))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("context")
  })

  test("every request carries a few tracing facts, never content", async () => {
    const fake = fakeFetch(answerAndRest("hello"))
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fake.fetch,
      metadata: () => ({ room: "room-01", tick: 3, boot: 2 }),
    })

    await Effect.runPromise(model.turn(await turn()))

    expect(fake.calls[0]?.body.metadata).toEqual({ room: "room-01", tick: "3", boot: "2" })
  })

  test("tools unlocked mid-turn appear immediately on the next request and cached_tokens are tracked", async () => {
    const unlocked: { name: string; description: string; parameters: Record<string, unknown> }[] = [
      { name: "unlock", description: "Unlock second tool.", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
    ]
    const baseTurn = await turn()
    const dynamicTools = {
      ...baseTurn.tools,
      get specs() {
        return [...baseTurn.tools.specs, ...unlocked]
      },
      execute: (call: { id: string; name: string; input: unknown }) =>
        call.name === "unlock"
          ? Effect.sync(() => {
              unlocked.push({
                name: "second_tool",
                description: "Newly discovered.",
                parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
              })
              return { content: "unlocked" }
            })
          : baseTurn.tools.execute(call),
    }

    const { fetch, calls } = fakeFetch(
      sse([
        delta({ tool_calls: [{ index: 0, ...(callOf("unlock", {}, "u1") as object) }] }),
        {
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 800 },
          },
        },
      ]),
      answerAndRest("done"),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })

    const report = await Effect.runPromise(model.turn({ ...baseTurn, tools: dynamicTools }))

    const firstToolNames = (calls[0]?.body.tools as { function: { name: string } }[]).map((t) => t.function.name)
    const secondToolNames = (calls[1]?.body.tools as { function: { name: string } }[]).map((t) => t.function.name)
    expect(firstToolNames).not.toContain("second_tool")
    expect(secondToolNames).toContain("second_tool")
    expect(report.usage?.cached).toBe(800)
  })

  test("generate may ask for a structured answer", async () => {
    const { fetch, calls } = fakeFetch(json({ choices: [{ message: { role: "assistant", content: '{"notes":[]}' } }] }))
    const model = makeSavant({ apiKey: "test-key", fetch })

    await Effect.runPromise(
      model.generate("keep what matters", {
        responseFormat: { name: "extracted_notes", schema: { type: "object" } },
      }),
    )

    expect(calls[0]?.body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "extracted_notes", strict: true, schema: { type: "object" } },
    })
  })

  test("usage adds up across a turn's requests, reasoning counted as output", async () => {
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fakeFetch(
        sse([
          delta({ tool_calls: [{ index: 0, ...(callOf("echo", { text: "hi" }) as object) }] }),
          usageOf(100, 40, 30),
        ]),
        sse([delta({ content: "done" }), usageOf(50, 10, 5)]),
      ).fetch,
    })
    const input = await turn()

    const report = await Effect.runPromise(model.turn(input))

    expect(report.usage).toEqual({ input: 150, output: 50, reasoning: 35 })
  })

  test("a stream split mid-event is still read whole", async () => {
    const text =
      `data: ${JSON.stringify(delta({ content: "the whole answer" }))}\n\n` +
      `data: ${JSON.stringify(usageOf(7, 3, 2))}\n\n` +
      "data: [DONE]\n\n"
    const model = makeSavant({ apiKey: "test-key", fetch: fakeFetch(streamOf(text, 17)).fetch })
    const input = await turn()

    const report = await Effect.runPromise(model.turn(input))

    expect(report.usage).toEqual({ input: 7, output: 3, reasoning: 2 })
  })

  test("a stream with a bad chunk logs one parse error and still completes", async () => {
    const events: Parameters<ProviderLog["emit"]>[0][] = []
    const text =
      `data: ${JSON.stringify(delta({ content: "before " }))}\n\n` +
      `data: {"choices": [not json\n\n` +
      `data: ${JSON.stringify(delta({ content: "after" }))}\n\n` +
      "data: [DONE]\n\n"
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fakeFetch(streamOf(text)).fetch,
      log: { emit: (event) => events.push(event) },
    })

    const report = await Effect.runPromise(model.turn(await turn()))

    // The bad chunk is skipped, the good ones around it are still read.
    expect(report.text).toBe("before after")
    const parseErrors = events.filter((event) => event.type === "provider.stream_parse_error")
    expect(parseErrors).toHaveLength(1)
    expect(parseErrors[0]?.data?.count).toBe(1)
    expect(String(parseErrors[0]?.data?.message).length).toBeGreaterThan(0)
  })

  test("a 429 waits what Retry-After says, a 5xx backs off, and the retry succeeds", async () => {
    const delays: number[] = []
    const { fetch, calls } = fakeFetch(
      json({ error: { message: "slow down", code: "rate_limit_exceeded" } }, 429, { "retry-after": "2" }),
      json({ error: { message: "backend", code: "upstream_error" } }, 502),
      answerAndRest("finally"),
    )
    const model = makeSavant({
      apiKey: "test-key",
      fetch,
      sleep: (ms) => Effect.sync(() => void delays.push(ms)),
      random: () => 0.5,
    })
    const input = await turn()

    await Effect.runPromise(model.turn(input))

    expect(calls).toHaveLength(3)
    expect(delays[0]).toBe(2_000)
    expect(delays[1]).toBeGreaterThan(0)
    expect(delays[1]).toBeLessThanOrEqual(1_000)
  })

  test("a 400 is surfaced with the API's code, never retried", async () => {
    const { fetch, calls } = fakeFetch(
      json(
        {
          error: {
            message: "too long",
            type: "invalid_request_error",
            code: "validation_error",
            param: "messages",
          },
        },
        400,
      ),
    )
    const model = makeSavant({ apiKey: "test-key", fetch })
    const input = await turn()

    const error = await Effect.runPromise(Effect.flip(model.turn(input)))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("model")
    expect(error.message).toContain("validation_error")
    expect(error.message).toContain("too long")
    expect(calls).toHaveLength(1)
  })

  test("a stream that ends before [DONE] is a failed turn", async () => {
    const model = makeSavant({
      apiKey: "test-key",
      // No retry: a truncated stream is retried by the policy (see
      // test/providers/subq-retry.test.ts); here the failure it ends in is the subject.
      attempts: 0,
      fetch: fakeFetch(sse([delta({ content: "half an ans" })], { done: false })).fetch,
    })
    const input = await turn()

    const error = await Effect.runPromise(Effect.flip(model.turn(input)))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("model")
    expect(error.message).toContain("stream")
  })

  test("runaway tool calls past the hard ceiling abort the turn", async () => {
    const made = await Effect.runPromise(makeTickTools({ maxToolCalls: 1, extras: [echo] }))
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fakeFetch(
        sse([
          delta({
            // The soft cap refuses calls two through six; the seventh is runaway.
            tool_calls: Array.from({ length: 7 }, (_, index) => ({
              index,
              ...(callOf("echo", { text: `call-${index}` }, `id-${index}`) as object),
            })),
          }),
        ]),
      ).fetch,
    })

    const error = await Effect.runPromise(
      Effect.flip(model.turn({ context: "ctx", prompt: "wake", tools: made })),
    )

    expect(error.reason).toBe("budget")
  })

  test("a model that only speaks ends the turn cleanly in one request", async () => {
    const { fetch, calls } = fakeFetch(answer("I am thinking."))
    const model = makeSavant({ apiKey: "test-key", fetch })
    const input = await turn()

    const report = await Effect.runPromise(model.turn(input))

    expect(calls).toHaveLength(1)
    expect(report.text).toBe("I am thinking.")
  })

  test("no API key is a clear failure before any request is made", async () => {
    let asked = 0
    const model = makeSavant({
      apiKey: "",
      fetch: (async () => {
        asked += 1
        return answer("never")
      }) as unknown as typeof fetch,
    })
    const input = await turn()

    const error = await Effect.runPromise(Effect.flip(model.turn(input)))

    expect(error.message).toContain("SUBQ_API_KEY_ALT")
    expect(asked).toBe(0)
  })

  test("generate is one tool-less request whose content is the answer", async () => {
    const { fetch, calls } = fakeFetch(json({ choices: [{ message: { role: "assistant", content: "the page" } }] }))
    const model = makeSavant({ apiKey: "test-key", fetch })

    const text = await Effect.runPromise(model.generate("write the page"))

    expect(text).toBe("the page")
    const [sent] = calls
    expect(sent?.body.messages).toEqual([{ role: "user", content: "write the page" }])
    expect("tools" in (sent?.body ?? {})).toBe(false)
  })
})
