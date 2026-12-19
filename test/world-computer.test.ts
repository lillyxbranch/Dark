import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeComputer } from "../src/world/computer"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

describe("computer: the room's machine, off until it is not", () => {
  test("starts off: no power, no apps discovered, notifications off", async () => {
    const view = await run(
      Effect.gen(function* () {
        const computer = yield* makeComputer()
        return yield* computer.view()
      }),
    )

    expect(view).toEqual({ powered: false, discovered: [], notifications: false })
  })

  test("an app is discovered only while the computer is on", async () => {
    const result = await run(
      Effect.gen(function* () {
        const computer = yield* makeComputer()
        const whileOff = yield* computer.discover("chat")
        yield* computer.setPower(true)
        const whileOn = yield* computer.discover("chat")
        return {
          whileOff,
          whileOn,
          view: yield* computer.view(),
          available: yield* computer.appAvailable("chat"),
          undiscovered: yield* computer.appAvailable("amazon"),
        }
      }),
    )

    expect(result.whileOff).toBe(false)
    expect(result.whileOn).toBe(true)
    expect(result.view.discovered).toEqual(["chat"])
    expect(result.available).toBe(true)
    expect(result.undiscovered).toBe(false)
  })

  test("powering off keeps what was discovered but makes apps unavailable", async () => {
    const result = await run(
      Effect.gen(function* () {
        const computer = yield* makeComputer()
        yield* computer.setPower(true)
        yield* computer.discover("notes")
        yield* computer.setPower(false)
        return {
          available: yield* computer.appAvailable("notes"),
          discovered: (yield* computer.view()).discovered,
        }
      }),
    )

    expect(result.available).toBe(false)
    expect(result.discovered).toEqual(["notes"])
  })

  test("notifications are a toggle, off by default", async () => {
    const result = await run(
      Effect.gen(function* () {
        const computer = yield* makeComputer()
        const atBoot = yield* computer.notificationsEnabled()
        yield* computer.setNotifications(true)
        const on = yield* computer.notificationsEnabled()
        yield* computer.setNotifications(false)
        const off = yield* computer.notificationsEnabled()
        return { atBoot, on, off }
      }),
    )

    expect(result).toEqual({ atBoot: false, on: true, off: false })
  })
})
