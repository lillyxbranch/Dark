import { describe, expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import {
  extractionFormat,
  reflectionFormat,
  SLEEP_CALL_TIMEOUT_MS,
  sleepModelFrom,
} from "../../../src/vigil/mind/sleep/model"
import { parseExtractedNotes, parseReflection } from "../../../src/vigil/mind/sleep/prompts"
import { testMemory } from "../../support/fixtures"

const NOW = new Date("2026-12-19T23:00:00.000Z")

describe("sleep: parsing what the model hands back", () => {
  test("sleepModelFrom passes per-job reasoning effort to the generator", async () => {
    const seen: (string | undefined)[] = []
    const model = sleepModelFrom((_prompt, _format, opts) => {
      seen.push(opts?.effort)
      return Effect.succeed("ok")
    })
    const mind = testMemory({ now: () => NOW })
    const ep = mind.writeEpisode({ summary: "A day.", ts: NOW.toISOString() })

    await Effect.runPromise(model.dayPage({ day: "2026-12-19", episodes: [ep] }))
    await Effect.runPromise(model.extract([ep]))
    await Effect.runPromise(model.gist({ id: ep.id, type: "episode", text: ep.summary, importance: 0.5, retention: 0.2, compressed: false, archived: false }))
    await Effect.runPromise(model.reflect([]))

    expect(seen).toEqual(["high", "high", "low", "max"])
  })

  test("extracted notes survive fences and junk, and malformed entries are dropped", () => {
    const text = [
      "Here is what I keep:",
      "```json",
      JSON.stringify([
        { kind: "fact", subject: "the lamp", text: "The lamp is dim." },
        { kind: "reflection", subject: "evenings", text: "Evenings feel longer now." },
        { kind: "skill", subject: "lighting the lamp", text: "Check the power before the switch." },
        { kind: "daydream", subject: "nope", text: "Not a sleep kind." },
        { kind: "fact", subject: "", text: "No subject." },
        { kind: "fact", subject: "empty", text: "   " },
        "not an object",
      ]),
      "```",
    ].join("\n")

    expect(parseExtractedNotes(text)).toEqual([
      { kind: "fact", subject: "the lamp", text: "The lamp is dim." },
      { kind: "reflection", subject: "evenings", text: "Evenings feel longer now." },
      { kind: "skill", subject: "lighting the lamp", text: "Check the power before the switch." },
    ])
  })

  test("the structured answers are read too, and malformed ones still parse to nothing", () => {
    expect(
      parseExtractedNotes(
        JSON.stringify({ notes: [{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }] }),
      ),
    ).toEqual([{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }])
    expect(parseExtractedNotes('{"notes": "not a list"}')).toEqual([])
    expect(parseReflection('{"reflection":"I keep circling the lamp."}')).toBe("I keep circling the lamp.")
    expect(parseReflection('{"reflection":null}')).toBeNull()
    expect(parseReflection('{"reflection":"NONE"}')).toBeNull()
  })

  test("extraction keeps the episode indices a note names, cleaned and deduped", () => {
    const text = JSON.stringify({
      notes: [
        {
          kind: "fact",
          subject: "the lamp",
          text: "The lamp is dim.",
          sourceEpisodeIndices: [3, 7, 3, -2, 1.5, "x", 0],
        },
        { kind: "fact", subject: "the road", text: "The road is long." },
      ],
    })

    expect(parseExtractedNotes(text)).toEqual([
      { kind: "fact", subject: "the lamp", text: "The lamp is dim.", sourceEpisodeIndices: [3, 7, 0] },
      { kind: "fact", subject: "the road", text: "The road is long." },
    ])
  })

  test("the extraction contract asks for the episodes each note came from", () => {
    const schema = JSON.stringify(extractionFormat.schema)
    expect(schema).toContain("sourceEpisodeIndices")
  })

  test("nothing to keep parses as nothing", () => {
    expect(parseExtractedNotes("[]")).toEqual([])
    expect(parseExtractedNotes("I found nothing durable.")).toEqual([])
    expect(parseExtractedNotes("[{broken")).toEqual([])
  })

  test("a reflection is trimmed text, and NONE means nothing surfaced", () => {
    expect(parseReflection("  I keep circling the lamp.  ")).toBe("I keep circling the lamp.")
    expect(parseReflection("NONE")).toBeNull()
    expect(parseReflection("none")).toBeNull()
    expect(parseReflection("   ")).toBeNull()
  })
})

describe("sleep: the model adapter", () => {
  test("each kind of sleep work becomes one generation, parsed on the way back", async () => {
    const prompts: string[] = []
    const formats: ({ name: string } | undefined)[] = []
    const answers = [
      "A quiet day: the lamp, then the road.",
      JSON.stringify([{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }]),
      "Lamp, road.",
      "I keep returning to the lamp.",
    ]
    const model = sleepModelFrom((prompt, format) => {
      prompts.push(prompt)
      formats.push(format)
      return Effect.succeed(answers[prompts.length - 1] ?? "")
    })
    const mind = testMemory()
    mind.writeEpisode({ summary: "I found the lamp.", ts: "2026-12-19T08:00:00.000Z" })
    const [episode] = mind.episodesOfDay("2026-12-19")
    if (episode === undefined) throw new Error("expected an episode")
    const [fading] = mind.fadingMemories(1)
    if (fading === undefined) throw new Error("expected a fading memory")

    const page = await Effect.runPromise(model.dayPage({ day: "2026-12-19", episodes: [episode] }))
    const notes = await Effect.runPromise(model.extract([episode]))
    const gist = await Effect.runPromise(model.gist(fading))
    const reflection = await Effect.runPromise(
      model.reflect([{ day: "2026-12-19", page: "A quiet day.", episodeCount: 1, consolidatedAt: null }]),
    )

    expect(page).toContain("A quiet day")
    expect(notes).toEqual([{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }])
    expect(gist).toBe("Lamp, road.")
    expect(reflection).toBe("I keep returning to the lamp.")

    // Each generation carries the material it reasons over.
    expect(prompts[0]).toContain("2026-12-19")
    expect(prompts[0]).toContain("I found the lamp.")
    expect(prompts[1]).toContain("I found the lamp.")
    expect(prompts[1]).toContain("JSON")
    expect(prompts[2]).toContain("I found the lamp.")
    expect(prompts[3]).toContain("A quiet day.")

    // Extraction and reflection ask for structured answers; the prose kinds do not.
    expect(formats.map((format) => format?.name)).toEqual([
      undefined,
      extractionFormat.name,
      undefined,
      reflectionFormat.name,
    ])
  })

  test("self-evolution carries the current self, the day pages and the episodes", async () => {
    const prompts: string[] = []
    const model = sleepModelFrom((prompt) => {
      prompts.push(prompt)
      return Effect.succeed("NONE")
    })
    const mind = testMemory()
    const episode = mind.writeEpisode({ summary: "I found the lamp.", ts: "2026-12-18T08:00:00.000Z" })
    const evolveSelf = model.evolveSelf
    if (evolveSelf === undefined) throw new Error("the sleep model evolves the self")

    const evolved = await Effect.runPromise(
      evolveSelf("I am a watcher.", [episode], [
        { day: "2026-12-17", page: null, episodeCount: 0, consolidatedAt: null },
        {
          day: "2026-12-18",
          page: "The lamp, and the road after it.",
          episodeCount: 1,
          consolidatedAt: "2026-12-19T02:00:00.000Z",
        },
      ]),
    )

    // NONE is the model saying nothing genuinely shifted: no new version.
    expect(evolved).toBeNull()
    expect(prompts[0]).toContain("I am a watcher.")
    expect(prompts[0]).toContain("## 2026-12-18")
    expect(prompts[0]).toContain("The lamp, and the road after it.")
    expect(prompts[0]).toContain("I found the lamp.")
    // A day with no page written yet has nothing to say.
    expect(prompts[0]).not.toContain("## 2026-12-17")
  })

  test("a sleep call that never answers is cut off by its outer deadline", async () => {
    const model = sleepModelFrom(() => Effect.never)

    const program = Effect.gen(function* () {
      const fiber = yield* model
        .gist({ id: "episode:1", type: "episode", text: "A day.", importance: 1, retention: 0.1, compressed: false, archived: false })
        .pipe(Effect.forkChild)
      yield* TestClock.adjust(SLEEP_CALL_TIMEOUT_MS)
      return yield* Fiber.await(fiber)
    })

    const exit = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(Exit.isFailure(exit)).toBe(true)
  })
})
