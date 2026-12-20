import { describe, expect, test } from "bun:test"
import { makeLimits, storedLimitCounters } from "../../../src/vigil/body/computer/limits"
import type { WorldTime } from "../../../src/vigil/body/computer/app"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"

const at = (beat: number, day = "2026-12-19"): WorldTime => ({
  beat,
  day,
  wall: `${day}T12:00:00.000Z`,
})

describe("limits: the room's physics for actions", () => {
  test("an action is allowed until its daily quota is spent, then refused plainly", () => {
    const limits = makeLimits({ "amazon.request": { perDay: 2, label: "orders" } })

    expect(limits.check("amazon.request", at(1)).allowed).toBe(true)
    limits.consume("amazon.request", at(1))
    limits.consume("amazon.request", at(2))

    const decision = limits.check("amazon.request", at(3))
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) {
      expect(decision.reason).toBe("quota")
      expect(decision.message).toContain("orders")
    }
    expect(limits.view("amazon.request", at(3)).remaining).toBe(0)
  })

  test("a quota is per local day: a new day starts full", () => {
    const limits = makeLimits({ "chat.send": { perDay: 1, label: "messages" } })
    limits.consume("chat.send", at(5))
    expect(limits.check("chat.send", at(6)).allowed).toBe(false)

    expect(limits.check("chat.send", at(6, "2026-12-20")).allowed).toBe(true)
    expect(limits.view("chat.send", at(6, "2026-12-20")).used).toBe(0)
  })

  test("a cooldown counts local beats between actions of a kind", () => {
    const limits = makeLimits({ "amazon.request": { cooldownBeats: 10, label: "orders" } })
    limits.consume("amazon.request", at(5))

    const early = limits.check("amazon.request", at(9))
    expect(early.allowed).toBe(false)
    if (!early.allowed) {
      expect(early.reason).toBe("cooldown")
      expect(early.message).toContain("6")
    }
    expect(limits.check("amazon.request", at(15)).allowed).toBe(true)
  })

  test("at most one action of a kind per beat", () => {
    const limits = makeLimits({ "chat.send": { perDay: 10, label: "messages" } })
    limits.consume("chat.send", at(5))

    const again = limits.check("chat.send", at(5))
    expect(again.allowed).toBe(false)
    if (!again.allowed) expect(again.reason).toBe("burst")
  })

  test("an action with no rule is unlimited", () => {
    const limits = makeLimits({})
    expect(limits.check("notes.read", at(1)).allowed).toBe(true)
    expect(limits.view("notes.read", at(1)).remaining).toBeNull()
  })

  test("counters in the mind survive a restart and still reset with the local day", () => {
    const memory = makeMemory()
    const rules = { "amazon.request": { perDay: 1, cooldownBeats: 10, label: "orders" } }

    const first = makeLimits(rules, storedLimitCounters(memory))
    expect(first.check("amazon.request", at(1)).allowed).toBe(true)
    first.consume("amazon.request", at(1))

    // A new process over the same mind remembers today's order...
    const restarted = makeLimits(rules, storedLimitCounters(memory))
    expect(restarted.check("amazon.request", at(2)).allowed).toBe(false)
    expect(restarted.view("amazon.request", at(2)).remaining).toBe(0)
    expect(restarted.check("amazon.request", at(2)).allowed).toBe(false)

    // ...but a new local day starts full again.
    expect(restarted.check("amazon.request", at(2, "2026-12-20")).allowed).toBe(true)
    expect(restarted.view("amazon.request", at(2, "2026-12-20")).remaining).toBe(1)
  })
})
