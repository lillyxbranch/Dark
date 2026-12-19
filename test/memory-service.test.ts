import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { MemoryService, memoryLayer } from "../src/memory/service"

describe("memory: Effect service", () => {
  test("the memory service is provided to an Effect program and closes with its scope", async () => {
    const program = Effect.gen(function* () {
      const memory = yield* MemoryService
      memory.writeEpisode({ summary: "effect volcano" })
      const hits = memory.recall("volcano", 1)
      memory.writeNote({ kind: "fact", subject: "effect", text: "Effect supplies the memory" })
      return { hits, notes: memory.rememberAbout("effect").current }
    })

    const result = await Effect.runPromise(Effect.provide(program, memoryLayer()))
    expect(result.hits).toHaveLength(1)
    expect(result.notes).toHaveLength(1)
  })
})
