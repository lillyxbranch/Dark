import { expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startLife } from "../../src/dark/boot/life"
import { makeEventLog } from "../../src/dark/logging/event-log"
import type { Savant } from "../../src/providers/subq/savant"
import { makeMemory } from "../../src/vigil/mind/memory/store/memory"
import { sourceHash } from "../../src/vigil/body/parts/loader"
import type { Cron } from "../../src/vigil/mind/sleep/schedule"
import { NOW } from "../support/fixtures"
import { scriptedModel } from "../support/ports"
import { memorySink } from "../support/sinks"

const hasBwrap = Bun.which("bwrap") !== null

test.skipIf(!hasBwrap)(
  "a worn prompt-section part renders through the sandboxed host into the tick",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-life-parts-"))
    const partDir = join(world, "rooms", "room-test", "inventory", "part_mood")
    mkdirSync(partDir, { recursive: true })
    const source = `export const part = {
  kind: "prompt-section",
  name: "mood",
  key: "mood",
  order: 2,
  render: () => "The room feels calm.",
}`
    writeFileSync(join(partDir, "index.ts"), source)
    writeFileSync(
      join(partDir, "part.json"),
      JSON.stringify({ id: "part_mood", name: "mood", kind: "prompt-section", source_hash: sourceHash(source) }),
    )
    // The mind remembers wearing it, so the boot restores it.
    memory.setPart("part_mood", true, new Date(NOW).toISOString())

    const cron: Cron = { schedule: () => ({ stop: () => {} }) }
    const scripted = scriptedModel({ text: "I sit quietly and listen." })
    const savant: Savant = {
      ...scripted,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I sat quietly.",
            linger: "Keep listening.",
            openLoops: { add: [], complete: [], abandon: [] },
          }),
        ),
    }

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            model: savant,
            decide: () => Effect.succeed([]),
            cron,
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 90_000
          while (!jsonl.text().includes('"type":"vigil.tick"')) {
            if (Date.now() > deadline) throw new Error(`the room never lived:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    // The part's section reached the model through the host.
    expect(scripted.turns[0]?.context).toContain("The room feels calm.")
    const events = jsonl.lines().map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
    expect(events.some((event) => event.type === "vigil.part" && event.data.part === "part_mood" && event.data.active === true)).toBe(
      true,
    )
    expect(events.some((event) => event.type === "vigil.part.failed")).toBe(false)
  },
  { timeout: 120_000 },
)
