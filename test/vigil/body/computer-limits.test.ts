import { describe, expect, test } from "bun:test"
import {
  defaultLimitRules,
  makeLimits,
  storedLimitCounters,
  type CounterStorage,
} from "../../../src/vigil/body/computer/limits"
import type { WorldTime } from "../../../src/vigil/body/computer/app"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"

const at = (beat: number, day = "2026-12-19"): WorldTime => ({
  beat,
  day,
  wall: `${day}T12:00:00.000Z`,
})

/** A raw counter store behind a Map, as the mind's counter table would be. */
const rawStorage = (entries: Record<string, string> = {}) => {
  const counters = new Map<string, string>(Object.entries(entries))
  const storage: CounterStorage = {
    readCounter: (key) => counters.get(key) ?? null,
    writeCounter: (key, value) => {
      counters.set(key, value)
    },
  }
  return { counters, storage }
}

describe("limits: the room's physics for actions", () => {
  test("an action is allowed until its daily quota is spent, then refused plainly", () => {
    const limits = makeLimits({ "amazon.request": { perDay: 2, label: "orders" } })

    expect(limits.consumeIfAllowed("amazon.request", at(1)).allowed).toBe(true)
    expect(limits.consumeIfAllowed("amazon.request", at(2)).allowed).toBe(true)

    const decision = limits.consumeIfAllowed("amazon.request", at(3))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) {
      expect(decision.reason).toBe("quota")
      expect(decision.message).toContain("orders")
    }
    expect(limits.view("amazon.request", at(3)).remaining).toBe(0)
  })

  test("one remaining allowance is spent once, even by interleaved actions", () => {
    const limits = makeLimits({ "amazon.request": { perDay: 1, label: "orders" } })

    // The old split check/consume let both of these pass their check before
    // either spent the allowance; one call now decides and spends together.
    const first = limits.consumeIfAllowed("amazon.request", at(1))
    const second = limits.consumeIfAllowed("amazon.request", at(2))

    expect(first.allowed).toBe(true)
    expect(second.allowed).toBe(false)
    expect(limits.view("amazon.request", at(2)).used).toBe(1)
  })

  test("a quota is per local day: a new day starts full", () => {
    const limits = makeLimits({ "chat.send": { perDay: 1, label: "messages" } })
    expect(limits.consumeIfAllowed("chat.send", at(5)).allowed).toBe(true)
    expect(limits.consumeIfAllowed("chat.send", at(6)).allowed).toBe(false)

    expect(limits.consumeIfAllowed("chat.send", at(6, "2026-12-20")).allowed).toBe(true)
    expect(limits.view("chat.send", at(6, "2026-12-20")).used).toBe(1)
  })

  test("a cooldown counts local beats between actions of a kind", () => {
    const limits = makeLimits({ "amazon.request": { cooldownBeats: 10, label: "orders" } })
    expect(limits.consumeIfAllowed("amazon.request", at(5)).allowed).toBe(true)

    const early = limits.consumeIfAllowed("amazon.request", at(9))
    expect(early.allowed).toBe(false)
    if (!early.allowed) {
      expect(early.reason).toBe("cooldown")
      expect(early.message).toBe("orders: ready again soon.")
    }
    expect(limits.consumeIfAllowed("amazon.request", at(15)).allowed).toBe(true)
  })

  test("at most one action of a kind per beat", () => {
    const limits = makeLimits({ "chat.send": { perDay: 10, label: "messages" } })
    expect(limits.consumeIfAllowed("chat.send", at(5)).allowed).toBe(true)

    const again = limits.consumeIfAllowed("chat.send", at(5))
    expect(again.allowed).toBe(false)
    if (!again.allowed) expect(again.reason).toBe("burst")
  })

  test("the default refusals speak of one order or message, and never of a beat", () => {
    const limits = makeLimits(defaultLimitRules)
    const refusals: string[] = []
    const refused = (key: string, beat: number) => {
      const decision = limits.consumeIfAllowed(key, at(beat))
      expect(decision.allowed).toBe(false)
      if (!decision.allowed) refusals.push(decision.message)
    }

    expect(limits.consumeIfAllowed("amazon.request", at(1)).allowed).toBe(true)
    refused("amazon.request", 1) // the same beat: one at a time
    refused("amazon.request", 2) // still cooling down
    expect(limits.consumeIfAllowed("amazon.request", at(11)).allowed).toBe(true)
    expect(limits.consumeIfAllowed("amazon.request", at(21)).allowed).toBe(true)
    refused("amazon.request", 31) // the day's orders are spent

    expect(limits.consumeIfAllowed("chat.send", at(1)).allowed).toBe(true)
    refused("chat.send", 1)

    // The label is one thing, not a count: "One order at a time", not "one orders".
    expect(refusals[0]).toBe("One order at a time.")
    expect(refusals[1]).toBe("order: ready again soon.")
    expect(refusals[2]).toBe("No order left today.")
    expect(refusals[3]).toBe("One message at a time.")
    for (const message of refusals) expect(message).not.toMatch(/\bbeat/i)
  })

  test("an action with no rule is unlimited", () => {
    const limits = makeLimits({})
    expect(limits.consumeIfAllowed("notes.read", at(1)).allowed).toBe(true)
    expect(limits.view("notes.read", at(1)).remaining).toBeNull()
  })

  test("counters in the mind survive a restart and still reset with the local day", () => {
    const memory = makeMemory()
    const rules = { "amazon.request": { perDay: 1, cooldownBeats: 10, label: "orders" } }

    const first = makeLimits(rules, storedLimitCounters(memory))
    expect(first.consumeIfAllowed("amazon.request", at(1)).allowed).toBe(true)

    // A new process over the same mind remembers today's order...
    const restarted = makeLimits(rules, storedLimitCounters(memory))
    expect(restarted.consumeIfAllowed("amazon.request", at(2)).allowed).toBe(false)
    expect(restarted.view("amazon.request", at(2)).remaining).toBe(0)

    // ...but a new local day starts full again.
    expect(restarted.consumeIfAllowed("amazon.request", at(2, "2026-12-20")).allowed).toBe(true)
    expect(restarted.view("amazon.request", at(2, "2026-12-20")).remaining).toBe(0)
  })

  test("a corrupt stored counter refuses and is reported instead of granting a fresh quota", () => {
    for (const raw of [
      "{not json",
      "null",
      '{"day":"2026-12-19","used":"lots"}',
      '{"day":"2026-12-19","used":-1}',
      '{"day":"2026-12-19","used":1,"lastBeat":"late"}',
    ]) {
      const { counters, storage } = rawStorage({ "amazon.request": raw })
      const reports: { key: string; raw: string }[] = []
      const limits = makeLimits(
        { "amazon.request": { perDay: 3, label: "orders" } },
        storedLimitCounters(storage),
        { onCorrupt: (key, reported) => reports.push({ key, raw: reported }) },
      )

      const decision = limits.consumeIfAllowed("amazon.request", at(1))
      expect(decision.allowed).toBe(false)
      expect(reports).toEqual([{ key: "amazon.request", raw }])

      // The damage is neither overwritten nor forgotten: a later call still refuses.
      expect(limits.consumeIfAllowed("amazon.request", at(2)).allowed).toBe(false)
      expect(counters.get("amazon.request")).toBe(raw)
      expect(limits.view("amazon.request", at(2)).remaining).toBe(0)
    }
  })

  test("a counter from another local day is stale, not corrupt", () => {
    const { storage } = rawStorage({
      "amazon.request": JSON.stringify({ day: "2026-12-18", used: 3, lastBeat: 4 }),
    })
    const reports: string[] = []
    const limits = makeLimits(
      { "amazon.request": { perDay: 3, label: "orders" } },
      storedLimitCounters(storage),
      { onCorrupt: (key) => reports.push(key) },
    )

    expect(limits.consumeIfAllowed("amazon.request", at(1)).allowed).toBe(true)
    expect(reports).toEqual([])
    expect(limits.view("amazon.request", at(1)).used).toBe(1)
  })
})
