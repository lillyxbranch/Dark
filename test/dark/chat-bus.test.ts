import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeChatHub, type Bus, type BusMessage, type DroppedMessage } from "../../src/dark/services/chat/bus"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

/** Everything the room hears next, up to `n` messages. */
const take = (bus: Bus, n: number): Effect.Effect<readonly BusMessage[]> =>
  bus.incoming.pipe(
    Stream.take(n),
    Stream.runCollect,
    Effect.map((heard) => [...heard]),
  )

describe("the chat hub: one line per room, every word to every other room", () => {
  test("with three rooms joined, A sends and B and C each hear it exactly once while A does not", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub()
        const a = yield* hub.join("A")
        const b = yield* hub.join("B")
        const c = yield* hub.join("C")

        yield* a.send("first")
        yield* a.send("second")

        const atB = yield* take(b, 2)
        const atC = yield* take(c, 2)
        // A's own line carries only what others say: B's reply, never A's words.
        yield* b.send("reply")
        const backAtA = yield* take(a, 1)
        return { atB, atC, backAtA }
      }),
    )

    expect(heard.atB).toEqual([
      { from: "A", text: "first" },
      { from: "A", text: "second" },
    ])
    expect(heard.atC).toEqual(heard.atB)
    expect(heard.backAtA).toEqual([{ from: "B", text: "reply" }])
  })

  test("a room whose chat app is off does not consume B's or C's messages", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub({ capacity: 1 })
        // Joined, but nothing reads its line - the chat app is off.
        const quiet = yield* hub.join("quiet")
        const b = yield* hub.join("B")
        const c = yield* hub.join("C")

        yield* b.send("one")
        yield* b.send("two")
        yield* c.send("three")

        return { atB: yield* take(b, 1), leftForQuiet: yield* take(quiet, 1) }
      }),
    )

    expect(heard.atB).toEqual([{ from: "C", text: "three" }])
    expect(heard.leftForQuiet).toEqual([{ from: "B", text: "one" }])
  })

  test("a full queue in one room neither blocks the others nor the sender", async () => {
    const dropped: DroppedMessage[] = []
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub({ capacity: 1, onDrop: (drop) => dropped.push(drop) })
        const sender = yield* hub.join("sender")
        const slow = yield* hub.join("slow")
        const fast = yield* hub.join("fast")

        yield* sender.send("one")
        const fastOne = yield* take(fast, 1)
        yield* sender.send("two")
        const fastTwo = yield* take(fast, 1)
        yield* sender.send("three")
        const fastThree = yield* take(fast, 1)
        const slowHeard = yield* take(slow, 1)
        return { fast: [...fastOne, ...fastTwo, ...fastThree], slowHeard }
      }),
    )

    expect(heard.fast.map((message) => message.text)).toEqual(["one", "two", "three"])
    // The slow room keeps the oldest copy and drops the rest - never the sender's words.
    expect(heard.slowHeard.map((message) => message.text)).toEqual(["one"])
    expect(dropped.map((drop) => ({ to: drop.to, text: drop.message.text }))).toEqual([
      { to: "slow", text: "two" },
      { to: "slow", text: "three" },
    ])
  })

  test("ten thousand sends leave memory bounded", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub({ capacity: 4 })
        const sender = yield* hub.join("sender")
        const slow = yield* hub.join("slow")

        for (let index = 0; index < 10_000; index++) yield* sender.send(`message ${index}`)

        // Only the first four fit; the other 9,996 were dropped, not stored.
        const first = yield* take(slow, 4)
        yield* sender.send("last")
        const next = yield* take(slow, 1)
        return { first, next }
      }),
    )

    expect(heard.first.map((message) => message.text)).toEqual([
      "message 0",
      "message 1",
      "message 2",
      "message 3",
    ])
    expect(heard.next.map((message) => message.text)).toEqual(["last"])
  })
})
