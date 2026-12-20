import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { makeEventLog } from "../../src/dark/logging/event-log"
import type { VigilEvent } from "../../src/dark/logging/event"
import { clockTime, kindOf, renderTail, shortPath, summarize } from "../../src/dark/logging/render"
import { memorySink } from "../support/sinks"

const fixedClock = () => new Date("2026-12-19T12:34:56.789Z")

/** Run `check` with the process clock in `zone`, then put the clock back as it was. */
const inTimeZone = (zone: string, check: () => void): void => {
  const before = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = zone
  try {
    check()
  } finally {
    process.env.TZ = before
  }
}

const event = (type: string, data: Record<string, unknown> = {}): VigilEvent => ({
  ts: "2026-12-19T12:34:56.789Z",
  type,
  source: "vigil",
  data,
})

describe("event log", () => {
  test("writes one JSONL line per event that parses back to the event", () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink(), now: fixedClock })

    log.emit({ type: "vigil.boot", source: "vigil", data: { location: "/workspace" } })
    log.emit({ type: "vigil.breath", source: "vigil" })

    const lines = jsonl.lines()
    expect(lines).toHaveLength(2)
    const events = lines.map((line) => JSON.parse(line) as VigilEvent)
    expect(events[0]).toEqual({
      ts: "2026-12-19T12:34:56.789Z",
      type: "vigil.boot",
      source: "vigil",
      data: { location: "/workspace" },
    })
    expect(events[1]?.data).toEqual({})
    // No context, no envelope: a bare log stays a bare event.
    expect(events[0]?.envelope).toBeUndefined()
  })

  test("stamps every event with the log's context, and follows it as it moves", () => {
    const jsonl = memorySink()
    const log = makeEventLog({
      jsonl,
      tail: memorySink(),
      now: fixedClock,
      context: { room: "room-01", boot: 2, tick: 1, traceId: "trace-01" },
    })

    log.emit({ type: "vigil.boot", source: "vigil" })
    // Moving one field keeps the rest: the envelope is the log's, not the call's.
    log.setContext({ tick: 2 })
    log.emit({ type: "vigil.tick", source: "vigil", data: { beat: 2 } })
    // A call may override a field for itself without disturbing the log's context.
    log.emit({ type: "vigil.input", source: "vigil", envelope: { traceId: "caller-trace" } })
    log.emit({ type: "vigil.ready", source: "vigil" })

    const events = jsonl.lines().map((line) => JSON.parse(line) as VigilEvent)
    expect(events[0]?.envelope).toEqual({ room: "room-01", boot: 2, tick: 1, traceId: "trace-01" })
    expect(events[1]?.envelope).toEqual({ room: "room-01", boot: 2, tick: 2, traceId: "trace-01" })
    expect(events[2]?.envelope).toEqual({ room: "room-01", boot: 2, tick: 2, traceId: "caller-trace" })
    expect(events[3]?.envelope).toEqual({ room: "room-01", boot: 2, tick: 2, traceId: "trace-01" })
  })

  test("renders the same events readably, one tail line for short events", () => {
    const jsonl = memorySink()
    const tail = memorySink()
    const log = makeEventLog({ jsonl, tail, now: fixedClock, color: false })

    log.emit({ type: "vigil.ready", source: "vigil" })
    log.emit({ type: "vigil.part", source: "vigil", data: { level: "warn", message: "slow" } })

    const tailLines = tail.lines()
    expect(tailLines).toHaveLength(jsonl.lines().length)
    expect(tailLines[0]).toContain("12:34:56.789")
    expect(tailLines[0]).toContain("ready")
    expect(tailLines[1]).toContain("part")
    expect(tailLines[1]).toContain("message=slow")
  })

  test("renders an identity card as a block: who woke, its world, its drives", () => {
    const block = renderTail(
      event("vigil.identity", {
        name: "Vigil",
        nature: "an autonomous entity",
        world: { name: "Dark", description: "a small room", facts: ["I live in a sealed room"] },
        drives: { curiosity: 0.7 },
      }),
      { color: false, columns: 200 },
    )
    expect(block).toContain("Vigil")
    expect(block).toContain("Dark")
    expect(block).toContain("sealed room")
    expect(block).toContain("curiosity 0.70")
    expect(block.trimEnd().split("\n").length).toBeGreaterThan(1)
  })

  test("formats the clock in UTC, whatever the machine's time zone", () => {
    inTimeZone("Asia/Kolkata", () => {
      expect(clockTime("2026-12-19T12:34:56.789Z")).toBe("12:34:56.789")
      // An offset timestamp names the same instant as its UTC spelling.
      expect(clockTime("2026-12-19T18:04:56.789+05:30")).toBe("12:34:56.789")
    })
  })

  test("names the same instant in the tail and the JSONL", () => {
    inTimeZone("Asia/Kolkata", () => {
      const jsonl = memorySink()
      const tail = memorySink()
      const log = makeEventLog({ jsonl, tail, now: fixedClock, color: false })

      log.emit({ type: "vigil.ready", source: "vigil" })

      const stamped = JSON.parse(jsonl.lines()[0] ?? "") as VigilEvent
      const jsonlTime = stamped.ts.slice(11, 23)
      expect(jsonlTime).toBe("12:34:56.789")
      expect(tail.lines()[0]).toContain(jsonlTime)
    })
  })

  test("names an event by its short kind", () => {
    expect(kindOf("vigil.tick.failed")).toBe("tick failed")
    expect(kindOf("computer.call")).toBe("call")
    expect(kindOf("vigil.self.revised")).toBe("self revised")
  })

  test("abbreviates the home directory in paths", () => {
    expect(shortPath(`${homedir()}/Projects/Dark/world`)).toBe("~/Projects/Dark/world")
    expect(shortPath("/var/tmp/room")).toBe("/var/tmp/room")
  })

  test("wraps a long detail within the terminal width", () => {
    const block = renderTail(
      event("computer.call", { name: "notes.write", ok: true, content: "a long note ".repeat(40) }),
      { color: false, columns: 60 },
    )
    const lines = block.trimEnd().split("\n")
    expect(lines.length).toBeGreaterThan(2)
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(60)
    expect(block).toContain("notes.write")
    expect(block).toContain("ok=true")
  })

  test("paints the tail only when color is enabled", () => {
    const tick = event("vigil.tick", { toolCalls: 2, inputTokens: 10, outputTokens: 4 })
    const plain = renderTail(tick, { color: false })
    const painted = renderTail(tick, { color: true })
    expect(plain).not.toContain("\x1b[")
    expect(painted).toContain("\x1b[")
    expect(painted).toContain("tick")
    expect(painted).toContain("12:34:56.789")
  })

  test("summarizes a tick with its beat, duration, calls, tokens, episode and focus", () => {
    const summary = summarize(
      event("vigil.tick", {
        beat: 7,
        durationMs: 1234,
        toolCalls: 9,
        inputTokens: 13188,
        outputTokens: 1012,
        reasoningTokens: 350,
        episode: "episode:2",
        focus: "thread:4",
        energy: 0.42,
      }),
    )
    expect(summary).toContain("beat 7")
    expect(summary).toContain("1.2s")
    expect(summary).toContain("calls 9")
    expect(summary).toContain("tokens 13188/1012")
    expect(summary).toContain("reasoning 350")
    expect(summary).toContain("episode:2")
    expect(summary).toContain("focus thread:4")
    expect(summary).toContain("need 0.42")
  })

  test("shows the envelope in the tail when the event carries one", () => {
    const block = renderTail(
      { ...event("vigil.input", { sense: "chat", text: "hello" }), envelope: { room: "room-01", tick: 5, boot: 2 } },
      { color: false, columns: 200 },
    )
    expect(block).toContain("room-01")
    expect(block).toContain("t5")
    expect(block).toContain("b2")
  })

  test("distinguishes breath remaining energy and shows tick start", () => {
    const breath = summarize(
      event("vigil.breath", { intervalMs: 202500, idleBeats: 3, spent: 57926, energy: 0.94, day: "2026-12-19" }),
    )
    expect(breath).toContain("next in 203s")
    expect(breath).toContain("left 0.94")

    const start = summarize(event("vigil.tick.start", { beat: 5, inputs: 0, focus: "thread:8", attempt: 1 }))
    expect(start).toBe("beat 5 · inputs 0 · focus thread:8")

    const imp = renderTail(
      event("vigil.importance", {
        text: "Second beat.",
        importance: 7,
        judgedBy: "snap",
        valence: 0.5026630524080247,
        valenceSource: "snap",
      }),
      { color: false, columns: 200 },
    )
    expect(imp).toContain("7/10 (snap) · valence +0.50 (snap)")
    expect(imp).toContain("Second beat.")

    const open = renderTail(
      event("computer.call", { name: "computer.open", input: { app: "notes" }, ok: true, content: "notes opens." }),
      { color: false, columns: 200 },
    )
    expect(open).toContain("computer.open(notes)")
  })

  test("shows a computer call with its content under it", () => {
    const block = renderTail(
      event("computer.call", { name: "computer.power", ok: true, content: "The computer hums to life." }),
      { color: false, columns: 200 },
    )
    expect(block).toContain("computer.power")
    expect(block).toContain("ok=true")
    expect(block).toContain("hums to life")
  })
})
