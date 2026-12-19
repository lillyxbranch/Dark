import { describe, expect, test } from "bun:test"
import { makeEventLog } from "../src/logging/event-log"
import type { VigilEvent } from "../src/logging/event"
import { clockTime, padColumns, renderJsonl, renderTail, summarize } from "../src/logging/render"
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

  test("a short event is one tail line", () => {
    const line = renderTail(
      {
        ts: "2026-12-19T12:34:56.789Z",
        type: "vigil.tick",
        source: "vigil",
        data: { message: "multi\nline\nmessage" },
      },
      { columns: 120 },
    )
    expect(line.endsWith("\n")).toBe(true)
    expect(line.trimEnd().split("\n")).toHaveLength(1)
  })

  test("a long event wraps within the terminal width, hanging under the summary", () => {
    const event: VigilEvent = {
      ts: "2026-12-19T12:34:56.789Z",
      type: "computer.call",
      source: "vigil",
      data: { name: "MARK", ok: true, content: `long ${"x".repeat(200)}` },
    }
    const line = renderTail(event, { columns: 80, color: false })
    const lines = line.trimEnd().split("\n")

    expect(lines.length).toBeGreaterThan(1)
    for (const wrapped of lines) expect(Bun.stringWidth(wrapped)).toBeLessThanOrEqual(80)
    const first = lines[0] as string
    const indent = Bun.stringWidth(first.slice(0, first.indexOf("MARK")))
    for (const wrapped of lines.slice(1)) expect(wrapped.startsWith(" ".repeat(indent))).toBe(true)

    // The JSONL view of the same event is untouched: one line, still valid JSON.
    const jsonl = renderJsonl(event)
    expect(jsonl.endsWith("\n")).toBe(true)
    expect(jsonl.trimEnd().split("\n")).toHaveLength(1)
    expect(JSON.parse(jsonl)).toMatchObject({ type: "computer.call" })
  })

  test("pads by display width, not string length", () => {
    expect(padColumns("👋", 4)).toBe("👋  ")
    expect(Bun.stringWidth(padColumns("👋", 4))).toBe(4)
    expect(padColumns("ab", 1)).toBe("ab")
  })

  test("paints the tail only when color is enabled", () => {
    const event: VigilEvent = {
      ts: "2026-12-19T12:34:56.789Z",
      type: "vigil.tick",
      source: "vigil",
      data: { toolCalls: 2, inputTokens: 10, outputTokens: 4 },
    }
    const plain = renderTail(event, { color: false })
    const painted = renderTail(event, { color: true })
    expect(plain).not.toContain("\x1b[")
    expect(painted).toContain("\x1b[")
    expect(painted).toContain("vigil.tick")
    expect(painted).toContain("12:34:56.789")
    expect(Bun.stripANSI(painted)).toBe(plain)
  })

  test("summarizes a tick with its calls, tokens, episode and focus", () => {
    const summary = summarize({
      ts: "2026-12-19T12:34:56.789Z",
      type: "vigil.tick",
      source: "vigil",
      data: { toolCalls: 9, inputTokens: 13188, outputTokens: 1012, episode: "episode:2", focus: "thread:4", energy: 0.42 },
    })
    expect(summary).toContain("calls=9")
    expect(summary).toContain("tokens=13188/1012")
    expect(summary).toContain("episode=episode:2")
    expect(summary).toContain("focus=thread:4")
  })

  test("summarizes a computer call with its content", () => {
    const summary = summarize({
      ts: "2026-12-19T12:34:56.789Z",
      type: "computer.call",
      source: "vigil",
      data: { name: "computer.power", ok: true, content: "The computer hums to life." },
    })
    expect(summary).toContain("computer.power")
    expect(summary).toContain("ok=true")
    expect(summary).toContain("hums to life")
  })
})
