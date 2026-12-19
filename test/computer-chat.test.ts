import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { ToolContext, ToolResult } from "../src/computer/app"
import { loopbackChat, makeChatApp } from "../src/computer/apps/chat"
import { makeLimits } from "../src/computer/limits"

const context: ToolContext = { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } }

const call = async (app: ReturnType<typeof makeChatApp>, name: string, input: unknown, at = context): Promise<ToolResult> => {
  const tool = app.tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name} is missing`)
  return Effect.runPromise(tool.handler(input, at))
}

describe("chat: the only way to another room", () => {
  test("a sent message reaches the bus under my own name", async () => {
    const bus = loopbackChat()
    const chat = makeChatApp({ bus, from: "Vigil", limits: makeLimits({ "chat.send": { perDay: 10, label: "messages" } }) })

    const result = await call(chat, "chat.send", { text: "hello, is anyone there?" })

    expect(result.isError).toBeUndefined()
    expect(bus.messages()).toHaveLength(1)
    expect(bus.messages()[0]?.from).toBe("Vigil")
    expect(bus.messages()[0]?.text).toBe("hello, is anyone there?")
  })

  test("an empty message is refused", async () => {
    const chat = makeChatApp({ bus: loopbackChat(), from: "Vigil", limits: makeLimits({}) })
    expect((await call(chat, "chat.send", { text: "   " })).isError).toBe(true)
  })

  test("the daily quota is enforced and shown as remaining capacity", async () => {
    const bus = loopbackChat()
    const limits = makeLimits({ "chat.send": { perDay: 2, label: "messages" } })
    const chat = makeChatApp({ bus, from: "Vigil", limits })

    await call(chat, "chat.send", { text: "one" }, { at: { ...context.at, beat: 1 } })
    await call(chat, "chat.send", { text: "two" }, { at: { ...context.at, beat: 2 } })
    const third = await call(chat, "chat.send", { text: "three" }, { at: { ...context.at, beat: 3 } })

    expect(third.isError).toBe(true)
    expect(bus.messages()).toHaveLength(2)
    expect(chat.capacity?.(context.at)).toContain("0")
  })

  test("one message per beat", async () => {
    const bus = loopbackChat()
    const chat = makeChatApp({ bus, from: "Vigil", limits: makeLimits({ "chat.send": { perDay: 10 } }) })
    await call(chat, "chat.send", { text: "one" })

    const again = await call(chat, "chat.send", { text: "two" })
    expect(again.isError).toBe(true)
    expect(bus.messages()).toHaveLength(1)
  })

  test("help explains the chat", async () => {
    const chat = makeChatApp({ bus: loopbackChat(), from: "Vigil", limits: makeLimits({}) })
    expect((await call(chat, "chat.help", {})).content).toContain("chat.send")
  })
})
