import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import type { ToolContext, ToolResult } from "../../../src/vigil/body/computer/app"
import { makeChatApp } from "../../../src/vigil/body/computer/apps/chat"
import { makeLimits } from "../../../src/vigil/body/computer/limits"
import { makeChatHub, type Bus, type BusMessage } from "../../../src/dark/services/chat/bus"

const context: ToolContext = { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } }

const call = async (app: ReturnType<typeof makeChatApp>, name: string, input: unknown, at = context): Promise<ToolResult> => {
  const tool = app.tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name} is missing`)
  return Effect.runPromise(tool.handler(input, at))
}

/** Rooms joined on one fresh hub, by name, in order. */
const joined = (...names: readonly string[]): Promise<readonly Bus[]> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const hub = yield* makeChatHub()
      return yield* Effect.forEach(names, (name) => hub.join(name))
    }),
  )

/** What a room hears next, up to `n` messages. */
const heard = (bus: Bus, n = 1): Promise<readonly BusMessage[]> =>
  Effect.runPromise(
    bus.incoming.pipe(
      Stream.take(n),
      Stream.runCollect,
      Effect.map((messages) => [...messages]),
    ),
  )

describe("chat: the only way to another room", () => {
  test("a sent message reaches the bus under my own name", async () => {
    const [vigil, nova] = await joined("Vigil", "Nova")
    if (vigil === undefined || nova === undefined) throw new Error("rooms did not join")
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits: makeLimits({ "chat.send": { perDay: 10, label: "messages" } }) })

    const result = await call(chat, "chat.send", { text: "hello, is anyone there?" })

    expect(result.isError).toBeUndefined()
    expect(await heard(nova)).toEqual([{ from: "Vigil", text: "hello, is anyone there?" }])
  })

  test("what I say on the bus is what the bus carries - identity included", async () => {
    const [nova, vigil] = await joined("Nova", "Vigil")
    if (nova === undefined || vigil === undefined) throw new Error("rooms did not join")
    const chat = makeChatApp({ bus: nova, from: "Nova", limits: makeLimits({}) })

    await call(chat, "chat.send", { text: "are you awake?" })

    expect(await heard(vigil)).toEqual([{ from: "Nova", text: "are you awake?" }])
  })

  test("an empty message is refused", async () => {
    const [vigil] = await joined("Vigil")
    if (vigil === undefined) throw new Error("room did not join")
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits: makeLimits({}) })
    expect((await call(chat, "chat.send", { text: "   " })).isError).toBe(true)
  })

  test("the daily quota is enforced and shown as remaining capacity", async () => {
    const [vigil, nova] = await joined("Vigil", "Nova")
    if (vigil === undefined || nova === undefined) throw new Error("rooms did not join")
    const limits = makeLimits({ "chat.send": { perDay: 2, label: "messages" } })
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits })

    await call(chat, "chat.send", { text: "one" }, { at: { ...context.at, beat: 1 } })
    await call(chat, "chat.send", { text: "two" }, { at: { ...context.at, beat: 2 } })
    const third = await call(chat, "chat.send", { text: "three" }, { at: { ...context.at, beat: 3 } })

    expect(third.isError).toBe(true)
    expect(await heard(nova, 2)).toHaveLength(2)
    expect(chat.capacity?.(context.at)).toContain("0")
  })

  test("one message per beat", async () => {
    const [vigil] = await joined("Vigil")
    if (vigil === undefined) throw new Error("room did not join")
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits: makeLimits({ "chat.send": { perDay: 10 } }) })
    await call(chat, "chat.send", { text: "one" })

    const again = await call(chat, "chat.send", { text: "two" })
    expect(again.isError).toBe(true)
    const history = (await call(chat, "chat.history", { limit: 10 })).content ?? ""
    expect(history).toContain("one")
    expect(history).not.toContain("two")
  })

  test("help explains the chat", async () => {
    const [vigil] = await joined("Vigil")
    if (vigil === undefined) throw new Error("room did not join")
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits: makeLimits({}) })
    const help = (await call(chat, "chat.help", {})).content ?? ""
    expect(help).toContain("chat.send")
    expect(help).toContain("chat.history")
  })

  test("chat.history returns recent sent messages", async () => {
    const [vigil] = await joined("Vigil")
    if (vigil === undefined) throw new Error("room did not join")
    const chat = makeChatApp({ bus: vigil, from: "Vigil", limits: makeLimits({ "chat.send": { perDay: 10 } }) })
    await call(chat, "chat.send", { text: "hello room" })
    const history = (await call(chat, "chat.history", { limit: 10 })).content ?? ""
    expect(history).toContain("Vigil: hello room")
  })
})
