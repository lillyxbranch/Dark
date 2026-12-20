import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Ref, type Scope } from "effect"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { darkMain } from "../../src/dark/boot/dark"
import type { DarkOptions } from "../../src/dark/cli/options"
import type { VigilEvent } from "../../src/dark/logging/event"
import { makeEventLog } from "../../src/dark/logging/event-log"
import { fileSink, type FileSink } from "../../src/dark/logging/sinks"
import { memorySink } from "../support/sinks"

const fixedClock = () => new Date("2026-12-19T12:34:56.789Z")

const nonEmptyLines = (text: string): string[] => text.split("\n").filter((line) => line.length > 0)

const eventsOf = (text: string): VigilEvent[] => nonEmptyLines(text).map((line) => JSON.parse(line) as VigilEvent)

const withTempDir = async (name: string, body: (root: string) => Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), name))
  try {
    await body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("ten thousand events do not block an interleaved tick, and a slow sink keeps their order", async () => {
  await withTempDir("dark-slow-log-", async (root) => {
    const written: string[] = []
    const slowAppend = (_path: string, chunk: string): void => {
      Bun.sleepSync(2)
      written.push(chunk)
    }
    const sink = fileSink(join(root, "events.jsonl"), {
      append: slowAppend,
      flushIntervalMs: 1,
      sliceBytes: 2_000,
    })
    const tail = memorySink()
    const log = makeEventLog({ jsonl: sink, tail })

    let writtenAtTick = -1
    const tick = setTimeout(() => {
      writtenAtTick = nonEmptyLines(written.join("")).length
    }, 0)

    for (let i = 0; i < 10_000; i++) log.emit({ type: "vigil.tick", source: "vigil", data: { i } })

    // The emit loop only buffered the file: the slow sink has not been touched yet.
    expect(written).toHaveLength(0)
    // The readable tail stays synchronous: stderr has every line already.
    expect(tail.lines()).toHaveLength(10_000)

    await Bun.sleep(50)
    clearTimeout(tick)
    // The tick ran while the slow sink was still draining, not after it.
    expect(writtenAtTick).toBeGreaterThanOrEqual(0)
    expect(writtenAtTick).toBeLessThan(10_000)

    await sink.close()
    const events = eventsOf(written.join(""))
    expect(events).toHaveLength(10_000)
    expect(events.map((event) => event.data.i)).toEqual(Array.from({ length: 10_000 }, (_, i) => i))
  })
})

test("rotation creates a new file at the size threshold", async () => {
  await withTempDir("dark-rotate-", async (root) => {
    const path = join(root, "events.jsonl")
    const sink = fileSink(path, { maxBytes: 300, keep: 2, flushIntervalMs: 60_000, now: fixedClock })
    const log = makeEventLog({ jsonl: sink, tail: memorySink(), now: fixedClock })

    for (let i = 0; i < 20; i++) {
      log.emit({ type: "vigil.tick", source: "vigil", data: { i, pad: "x".repeat(60) } })
    }
    await sink.close()

    const files = readdirSync(root).sort()
    const rotated = files.filter((name) => name !== "events.jsonl")
    // Rotation happened, and retention is bounded.
    expect(rotated.length).toBe(2)
    // The newest events are in the live file.
    const current = eventsOf(readFileSync(path, "utf8"))
    expect(current.at(-1)?.data.i).toBe(19)
    // Every file holds whole JSONL lines, none beyond the threshold.
    for (const name of files) {
      const text = readFileSync(join(root, name), "utf8")
      expect(eventsOf(text).length).toBeGreaterThan(0)
      if (name !== "events.jsonl") expect(Buffer.byteLength(text)).toBeLessThanOrEqual(300)
      for (const line of nonEmptyLines(text)) expect(() => JSON.parse(line)).not.toThrow()
    }
  })
})

test("rotation follows the date: a new day starts a new file", async () => {
  await withTempDir("dark-rotate-date-", async (root) => {
    let today = new Date("2026-12-19T23:59:00")
    const sink = fileSink(join(root, "events.jsonl"), {
      maxBytes: 1_000_000,
      keep: 5,
      flushIntervalMs: 60_000,
      now: () => today,
    })
    const log = makeEventLog({ jsonl: sink, tail: memorySink(), now: () => today })

    log.emit({ type: "vigil.tick", source: "vigil", data: { day: 1 } })
    await sink.flush()
    today = new Date("2026-12-20T00:01:00")
    log.emit({ type: "vigil.tick", source: "vigil", data: { day: 2 } })
    await sink.close()

    const files = readdirSync(root).sort()
    expect(files).toHaveLength(2)
    // Nothing was lost across the day boundary.
    const all = files.flatMap((name) => eventsOf(readFileSync(join(root, name), "utf8")))
    expect(all.map((event) => event.data.day)).toEqual([1, 2])
  })
})

test("the shutdown finalizer writes the last events", async () => {
  await withTempDir("dark-shutdown-log-", async (root) => {
    const options: DarkOptions = {
      worldDir: root,
      rooms: ["room-a"],
      capacity: 10,
      maxConcurrentRequests: 4,
      amazon: false,
      onlyAmazon: false,
      once: false,
      notes: [],
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Ref.make(false)
        const world = yield* darkMain(options, {
          room: () =>
            Effect.gen(function* () {
              yield* Ref.set(started, true)
              yield* Effect.never
            }),
        }).pipe(Effect.forkChild)
        while (!(yield* Ref.get(started))) yield* Effect.sleep(5)
        yield* Fiber.interrupt(world)
      }),
    )

    const lines = eventsOf(readFileSync(join(root, "logs", "dark.jsonl"), "utf8"))
    expect(lines.map((line) => line.type)).toContain("dark.boot")
    expect(lines.at(-1)?.type).toBe("dark.shutdown")
  })
})

test("one writer owns dark.jsonl, and world and Amazon events arrive in order", async () => {
  await withTempDir("dark-one-writer-", async (root) => {
    const opened: FileSink[] = []
    const written: string[] = []
    // The seam the world opens its log file through: count the writers, and
    // keep every drained chunk instead of touching the disk.
    const logFile = (path: string): FileSink => {
      const sink = fileSink(path, {
        append: (_path, chunk) => written.push(chunk),
        flushIntervalMs: 60_000,
      })
      opened.push(sink)
      return sink
    }
    const options: DarkOptions = {
      worldDir: root,
      rooms: ["room-a"],
      capacity: 10,
      maxConcurrentRequests: 4,
      amazon: true,
      onlyAmazon: false,
      once: false,
      notes: [],
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const room = (): Effect.Effect<void, never, Scope.Scope> =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, void 0)
            yield* Effect.never
          })
        const world = yield* darkMain(options, { room, logFile }).pipe(Effect.forkChild)
        // The room starts after Amazon is ready, so every boot event is out.
        yield* Deferred.await(started)
        yield* Fiber.interrupt(world)
      }),
    )

    // The world log and the Amazon log are views over one writer, not two.
    expect(opened).toHaveLength(1)
    // And that one writer kept world and Amazon events in the order they
    // were emitted: boot (world), Amazon ready (Amazon), shutdown (world).
    expect(eventsOf(written.join("")).map((event) => event.type)).toEqual([
      "dark.boot",
      "amazon.ready",
      "dark.shutdown",
    ])
  })
})
