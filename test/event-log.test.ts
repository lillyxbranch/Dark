import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { makeEventLog } from "../src/logging/event-log"
import type { VigilEvent } from "../src/logging/event"
import { clockTime, kindOf, renderTail, shortPath, summarize } from "../src/logging/render"
import { memorySink } from "./support/sinks"

const fixedClock = () => new Date("2026-12-19T12:34:56.789Z")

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

  test("formats a local clock time from the timestamp", () => {
    const iso = new Date(2026, 11, 19, 8, 5, 4, 32).toISOString()
    expect(clockTime(iso)).toBe("08:05:04.032")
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

  test("summarizes a tick with its calls, tokens, episode and focus", () => {
    const summary = summarize(
      event("vigil.tick", {
        toolCalls: 9,
        inputTokens: 13188,
        outputTokens: 1012,
        episode: "episode:2",
        focus: "thread:4",
        energy: 0.42,
      }),
    )
    expect(summary).toContain("calls 9")
    expect(summary).toContain("tokens 13188/1012")
    expect(summary).toContain("episode episode:2")
    expect(summary).toContain("focus thread:4")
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
