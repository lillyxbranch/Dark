import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import {
  FILER_TIMEOUT_MS,
  FOURTH_WALL_RULE,
  FOURTH_WALL_WORDS,
  filingLeaks,
  filingPrompt,
  fourthWallLeakEvent,
  heuristicFiling,
  makeTurnFiler,
  parseTurnFiling,
  type FourthWallLeak,
} from "../../../src/vigil/mind/tick/filing"
import type { TurnAction, TurnFilerInput } from "../../../src/vigil/mind/tick/ports"

const input: TurnFilerInput = {
  thought: "The lamp would not turn on, so I left it be.",
  actions: [{ name: "lamp.switch", input: { on: false }, result: "the switch clicked" }],
  inbox: ["a knock at the door"],
  openLoops: [{ id: "loop-1", title: "fix the lamp", summary: "the bulb may be loose" }],
  currentFocus: "loop-1",
  recalls: [{ id: "episode:7", text: "the lamp flickered last night" }],
}

const filingInput = (actions: readonly TurnAction[]): TurnFilerInput => ({
  thought: "",
  actions,
  inbox: [],
  openLoops: [],
  currentFocus: null,
  recalls: [],
})

const actionLine = (prompt: string, name: string): string =>
  prompt.split("\n").find((line) => line.startsWith(`- ${name}(`)) ?? ""

describe("filing: the prompt the quiet filer reads", () => {
  test("an action renders as name(input) -> result", () => {
    const prompt = filingPrompt(
      filingInput([
        {
          name: "notes.write",
          input: { title: "lamp", text: "the lamp hums" },
          result: "I wrote it down: lamp.",
        },
      ]),
    )

    expect(prompt).toContain('- notes.write({"title":"lamp","text":"the lamp hums"}) -> I wrote it down: lamp.')
  })

  test("a 10 KB input is ellipsized at 500 characters on one line", () => {
    const prompt = filingPrompt(
      filingInput([
        {
          name: "notes.write",
          input: `${"x".repeat(5_000)}\n${"y".repeat(5_000)}`,
          result: "done",
        },
      ]),
    )

    const line = actionLine(prompt, "notes.write")
    const input = line.slice("- notes.write(".length, line.indexOf(") -> "))
    expect(input.length).toBe(500)
    expect(input.endsWith("…")).toBe(true)
    expect(input).not.toContain("\n")
  })

  test("an over-cap result is ellipsized at 400", () => {
    const prompt = filingPrompt(
      filingInput([{ name: "notes.read", input: { title: "lamp" }, result: "z".repeat(10_000) }]),
    )

    const line = actionLine(prompt, "notes.read")
    const result = line.slice(line.indexOf(") -> ") + ") -> ".length)
    expect(result.length).toBe(400)
    expect(result.endsWith("…")).toBe(true)
  })

  test("a turn with no actions renders (none)", () => {
    expect(filingPrompt(filingInput([]))).toContain("External actions Vigil took:\n(none)")
  })

  test("the heuristic filer summarizes the input too", () => {
    const filing = heuristicFiling(
      filingInput([
        { name: "notes.write", input: { title: "lamp", text: "the lamp hums" }, result: "I wrote it down: lamp." },
      ]),
    )

    expect(filing.episode).toContain("notes.write")
    expect(filing.episode).toContain("the lamp hums")
  })

  test("recalls are shown with their stable ids so the filing can name the used ones", () => {
    const prompt = filingPrompt({
      ...filingInput([]),
      recalls: [{ id: "episode:7", text: "the lamp flickered last night" }],
    })

    expect(prompt).toContain("- episode:7: the lamp flickered last night")
    expect(prompt).toContain("usedRecalls")
  })

  test("a filing parses used recall ids; a reply from before them means none", () => {
    const base = { episode: null, linger: null, openLoops: { add: [], complete: [], abandon: [] }, focus: null }
    expect(parseTurnFiling(JSON.stringify({ ...base, usedRecalls: ["episode:7", "note:2"] }))?.usedRecalls).toEqual([
      "episode:7",
      "note:2",
    ])
    expect(parseTurnFiling(JSON.stringify(base))?.usedRecalls).toEqual([])
  })
})

const filingReply = (episode: string): string =>
  JSON.stringify({
    episode,
    linger: null,
    openLoops: { add: [], complete: [], abandon: [] },
    focus: null,
    usedRecalls: [],
  })

describe("filing: the quiet filer speaks Vigil's language", () => {
  test("the prompt carries the fourth-wall rule naming every machinery word", () => {
    const prompt = filingPrompt(input)

    expect(prompt).toContain(FOURTH_WALL_RULE)
    for (const word of FOURTH_WALL_WORDS) {
      expect(prompt).toContain(`"${word}"`)
    }
  })

  test("a reply that speaks the machinery's language is reported, and kept as filed", async () => {
    const leaks: FourthWallLeak[] = []
    const reply = filingReply("I finished my open loops after three beats with the tools.")
    const filer = makeTurnFiler(
      () => Effect.succeed(reply),
      (leak) => leaks.push(leak),
    )

    const filed = await Effect.runPromise(filer.file(input))

    expect(leaks).toEqual([
      { terms: ["open loop", "beat", "tool"], text: "I finished my open loops after three beats with the tools." },
    ])
    // Diagnostic only: the memory is filed exactly as the model wrote it.
    expect(filed.episode).toBe("I finished my open loops after three beats with the tools.")
    expect(fourthWallLeakEvent(leaks[0]!)).toEqual({
      type: "fourth-wall",
      source: "vigil",
      data: {
        surface: "filer",
        terms: "open loop, beat, tool",
        text: "I finished my open loops after three beats with the tools.",
      },
    })
  })

  test("every stretch a filing leaves behind is watched, not just the episode", () => {
    const leaks = filingLeaks({
      episode: "The lamp was warm.",
      linger: "I should check the prompt again.",
      openLoops: { add: [{ title: "read the system page", summary: "" }], complete: [], abandon: [] },
      focus: null,
      usedRecalls: [],
    })

    expect(leaks.map((leak) => leak.terms)).toEqual([["prompt"], ["system"]])
  })

  test("a clean reply reports nothing", async () => {
    const leaks: FourthWallLeak[] = []
    const filer = makeTurnFiler(
      () => Effect.succeed(filingReply("The lamp was warm and the room was quiet.")),
      (leak) => leaks.push(leak),
    )

    await Effect.runPromise(filer.file(input))

    expect(leaks).toEqual([])
  })
})

describe("filing: the autonomic pass never blocks the beat", () => {
  test("a filer that never answers times out and falls back to heuristic filing", async () => {
    const filer = makeTurnFiler(() => Effect.never)

    const program = Effect.gen(function* () {
      const fiber = yield* filer.file(input).pipe(Effect.forkChild)
      yield* TestClock.adjust(FILER_TIMEOUT_MS)
      const filed = yield* Fiber.join(fiber)
      const at = yield* TestClock.testClockWith((clock) =>
        Effect.sync(() => clock.currentTimeMillisUnsafe()),
      )
      return { filed, at }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(result.filed).toEqual(heuristicFiling(input))
    expect(result.at).toBe(FILER_TIMEOUT_MS)
  })
})
