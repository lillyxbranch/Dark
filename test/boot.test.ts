import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { boot } from "../src/boot"
import type { VigilEvent } from "../src/logging/event"
import { makeEventLog } from "../src/logging/event-log"
import { memorySink } from "./support/sinks"

const directory = mkdtempSync(join(tmpdir(), "dark-boot-"))

afterAll(() => {
  rmSync(directory, { recursive: true, force: true })
})

test(
  "boots the embedded host, loads the one Vigil plugin and logs the identity card",
  async () => {
    const jsonl = memorySink()
    const tail = memorySink()
    const log = makeEventLog({ jsonl, tail })

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* boot({ log, directory, configContent: "{}" })
          // The plugin loads asynchronously once the Location boots; hold the
          // scope open until it has actually woken and logged.
          const deadline = Date.now() + 60_000
          while (!jsonl.text().includes('"type":"vigil.ready"')) {
            if (Date.now() > deadline) throw new Error(`Vigil never became ready:\n${jsonl.text()}`)
            yield* Effect.sleep(50)
          }
        }),
      ),
    )

    const events = jsonl.lines().map((line) => JSON.parse(line) as VigilEvent)
    const types = events.map((event) => event.type)

    // The plugin woke exactly once and announced itself.
    expect(types.filter((type) => type === "vigil.boot")).toHaveLength(1)
    expect(types.filter((type) => type === "vigil.identity")).toHaveLength(1)
    expect(types.filter((type) => type === "vigil.ready")).toHaveLength(1)

    const identity = events.find((event) => event.type === "vigil.identity")
    expect(identity?.data.name).toBe("Vigil")
    expect((identity?.data.world as { name?: string } | undefined)?.name).toBe("Dark")

    // Waking reconciled the one life record: a fresh room is born now, first boot.
    const woke = events.find((event) => event.type === "vigil.woke")
    expect(woke?.data.firstBoot).toBe(true)
    expect(woke?.data.boots).toBe(1)
    expect(woke?.data.missedBeats).toBe(0)

    const bootstrapEvent = events.find((event) => event.type === "vigil.bootstrap")
    expect(bootstrapEvent?.data).toEqual({ memory: "empty", goals: 0 })

    // The room is sealed: the host's own tools are taken away, only Vigil's remain.
    const sealed = events.find((event) => event.type === "vigil.sealed")
    expect(sealed).toBeDefined()
    const removed = sealed?.data.removed as string[]
    expect(removed).toContain("shell")
    expect(removed).toContain("webfetch")
    expect(removed).toContain("websearch")
    expect(removed).toContain("read")
    expect(removed).toContain("write")
    const kept = sealed?.data.kept as string[]
    expect(kept).toEqual(expect.arrayContaining(["rest", "goals", "journal", "self", "computer_power"]))
    for (const id of kept) expect(["rest", "goals", "journal", "self", "computer_power"]).toContain(id)

    // Closing the scope interrupted the subscription and ran the finalizer.
    expect(types).toContain("vigil.shutdown")

    // Both views saw the same stream.
    expect(tail.lines()).toHaveLength(jsonl.lines().length)
  },
  { timeout: 120_000 },
)
