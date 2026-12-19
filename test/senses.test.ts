import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref, Stream } from "effect"
import { makeInbox } from "../src/brain/inbox"
import {
  chatSense,
  orderStatusSense,
  startSenses,
  type PerceivedInput,
  type Sense,
} from "../src/brain/senses"
import { availabilityOf, makeComputer } from "../src/computer/computer"
import { makeLoopbackBus } from "../src/world/chat"
import { makeOrderStatusFeed } from "../src/world/orders"
import { makeChatApp } from "../src/computer/apps/chat"
import { makeLimits } from "../src/computer/limits"
import { AT, computerCall, nextInput, poweredComputer, stubApp } from "./support/fixtures"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

/** Run `condition` between yields until it holds; the fibers need turns to progress. */
const waitFor = (condition: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (yield* condition) return
      yield* Effect.yieldNow
    }
    throw new Error("condition never became true")
  })

/** Everything one sense lets through from a fixed source. */
const perceived = (sense: Sense): Promise<readonly PerceivedInput[]> =>
  run(sense.inputs.pipe(Stream.runCollect, Effect.map((inputs) => [...inputs])))

const MESSAGE = { from: "Nova", text: "are you awake?" }

describe("senses: what reaches my inbox", () => {
  test("a chat message from another Vigil arrives as perceived input", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, availabilityOf(computer))], inbox)

          yield* bus.send(MESSAGE)
          return yield* nextInput(inbox)
        }),
      ),
    )

    expect(result).toEqual({ sense: "chat", text: "Nova: are you awake?" })
  })

  test("what the chat app says reaches me as perceived input - the bus is both halves", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const bus = yield* makeLoopbackBus()
          const chat = makeChatApp({ bus, from: "Vigil", limits: makeLimits({}) })
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, availabilityOf(computer))], inbox)

          const send = chat.tools.find((tool) => tool.name === "chat.send")
          if (send === undefined) throw new Error("chat.send is missing")
          yield* send.handler({ text: "hello, other rooms" }, { at: AT })
          return yield* nextInput(inbox)
        }),
      ),
    )

    expect(result).toEqual({ sense: "chat", text: "Vigil: hello, other rooms" })
  })

  test("the computer starts off, so chat is not heard until powered and opened", async () => {
    const computer = makeComputer({ apps: [stubApp("chat")] })
    const availability = availabilityOf(computer)
    const messages = Stream.make(MESSAGE)

    const whileOff = await perceived(chatSense(messages, availability))
    await run(computerCall(computer, "computer.power", { on: true }))
    const whileUnopened = await perceived(chatSense(messages, availability))
    await run(computerCall(computer, "computer.open", { app: "chat" }))
    const whenOpened = await perceived(chatSense(messages, availability))

    expect(whileOff).toEqual([])
    expect(whileUnopened).toEqual([])
    expect(whenOpened).toHaveLength(1)
  })

  test("order-status changes are delivered only when notifications are enabled", async () => {
    const computer = await run(poweredComputer([stubApp("amazon")]))
    const changes = Stream.make({ orderId: "ord_1", status: "delivered" as const })

    const notificationsOff = await perceived(orderStatusSense(changes, availabilityOf(computer)))
    await run(computerCall(computer, "computer.notifications", { on: true }))
    const notificationsOn = await perceived(orderStatusSense(changes, availabilityOf(computer)))

    expect(notificationsOff).toEqual([])
    expect(notificationsOn).toEqual([{ sense: "order-status", text: "order ord_1: delivered" }])
  })

  test("an order status change is not heard while the Amazon app is unopened", async () => {
    const computer = await run(poweredComputer([stubApp("amazon")], []))
    await run(computerCall(computer, "computer.notifications", { on: true }))
    const changes = Stream.make({ orderId: "ord_1", status: "building" as const })

    const heard = await perceived(orderStatusSense(changes, availabilityOf(computer)))

    expect(heard).toEqual([])
  })

  test("a burst of chat keeps its order in the inbox", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, availabilityOf(computer))], inbox)

          yield* bus.send({ from: "Nova", text: "one" })
          yield* bus.send({ from: "Nova", text: "two" })
          yield* bus.send({ from: "Nova", text: "three" })
          // Draining waits for the sense, so the order is the order of arrival.
          return yield* waitFor(Effect.map(inbox.size(), (size) => size === 3)).pipe(Effect.andThen(inbox.drain()))
        }),
      ),
    )

    expect(result.map((input) => input.text)).toEqual(["Nova: one", "Nova: two", "Nova: three"])
  })

  test("the order feed's changes reach the inbox when notifications are on", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("amazon")])
          const orders = yield* makeOrderStatusFeed()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([orderStatusSense(orders.changes, availabilityOf(computer))], inbox)

          yield* computerCall(computer, "computer.notifications", { on: true })
          yield* orders.publish({ orderId: "ord_9", status: "accepted", note: "queued for building" })
          return yield* waitFor(Effect.map(inbox.size(), (size) => size === 1)).pipe(Effect.andThen(inbox.drain()))
        }),
      ),
    )

    expect(result).toEqual([
      {
        sense: "order-status",
        text: "order ord_9: accepted - queued for building",
      },
    ])
  })
})

describe("senses: salience before interruption", () => {
  /** A judge that finds "!" salient and everything else quiet, recording what it judged. */
  const scriptedJudge = (judged: string[]) => ({
    judgeInput: (text: string) =>
      Effect.sync(() => {
        judged.push(text)
        const salient = text.includes("!")
        return { interrupt: salient, novelty: salient ? 1 : 0.1, importance: salient ? 9 : 2 }
      }),
  })

  test("every input is judged, and only a salient one wakes the heartbeat", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          const judged: string[] = []
          yield* startSenses([chatSense(bus.incoming, availabilityOf(computer))], inbox, scriptedJudge(judged))

          const woke = yield* Ref.make(false)
          const waiting = yield* inbox
            .awaitInput()
            .pipe(Effect.andThen(Ref.set(woke, true)), Effect.forkChild)

          yield* bus.send({ from: "Nova", text: "the lamp is here" })
          yield* waitFor(Effect.map(inbox.size(), (size) => size === 1))
          const afterQuiet = yield* Ref.get(woke)

          yield* bus.send({ from: "Nova", text: "help!" })
          yield* Fiber.join(waiting)
          return { judged, afterQuiet, afterSalient: yield* Ref.get(woke), kept: yield* inbox.drain() }
        }),
      ),
    )

    expect(result.judged).toEqual(["Nova: the lamp is here", "Nova: help!"])
    expect(result.afterQuiet).toBe(false)
    expect(result.afterSalient).toBe(true)
    expect(result.kept.map((input) => input.text)).toEqual(["Nova: the lamp is here", "Nova: help!"])
  })

  test("a judge that breaks does not lose the input", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, availabilityOf(computer))], inbox, {
            judgeInput: () => Effect.die(new Error("snap exploded")),
          })

          yield* bus.send({ from: "Nova", text: "are you there?" })
          return yield* waitFor(Effect.map(inbox.size(), (size) => size === 1)).pipe(
            Effect.andThen(inbox.drain()),
            Effect.map((inputs) => inputs[0]),
          )
        }),
      ),
    )

    expect(result).toEqual({ sense: "chat", text: "Nova: are you there?" })
  })
})
