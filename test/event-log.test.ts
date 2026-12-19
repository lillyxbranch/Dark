import { describe, expect, test } from "bun:test"
import { makeEventLog } from "../src/logging/event-log"
import type { VigilEvent } from "../src/logging/event"
import { clockTime, renderTail, summarize } from "../src/logging/render"
import { memorySink } from "./support/sinks"

const fixedClock = () => new Date("2026-12-19T12:34:56.789Z")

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
  })

  test("renders the same events readably, one tail line each", () => {
    const jsonl = memorySink()
    const tail = memorySink()
    const log = makeEventLog({ jsonl, tail, now: fixedClock })

    log.emit({ type: "vigil.ready", source: "vigil" })
    log.emit({ type: "vigil.part", source: "vigil", data: { level: "warn", message: "slow" } })

    const tailLines = tail.lines()
    expect(tailLines).toHaveLength(jsonl.lines().length)
    expect(tailLines[0]).toContain("12:34:56.789")
    expect(tailLines[0]).toContain("vigil.ready")
    expect(tailLines[1]).toContain("vigil.part")
    expect(tailLines[1]).toContain("message=slow")
  })

  test("summarizes an identity card as who woke, with drive levels", () => {
    const event: VigilEvent = {
      ts: "2026-12-19T12:34:56.789Z",
      type: "vigil.identity",
      source: "vigil",
      data: {
        name: "Vigil",
        nature: "an autonomous entity",
        drives: { curiosity: 0.7 },
      },
    }
    const summary = summarize(event)
    expect(summary).toContain("Vigil")
    expect(summary).toContain("curiosity 0.70")
  })

  test("formats a local clock time from the timestamp", () => {
    const iso = new Date(2026, 11, 19, 8, 5, 4, 32).toISOString()
    expect(clockTime(iso)).toBe("08:05:04.032")
  })

  test("tail rendering never exceeds one line per event", () => {
    const line = renderTail({
      ts: "2026-12-19T12:34:56.789Z",
      type: "vigil.tick",
      source: "vigil",
      data: { message: "multi\nline\nmessage" },
    })
    expect(line.endsWith("\n")).toBe(true)
    expect(line.trimEnd().split("\n")).toHaveLength(1)
  })
})
