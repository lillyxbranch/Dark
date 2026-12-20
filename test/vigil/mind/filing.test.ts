import { describe, expect, test } from "bun:test"
import { filingPrompt, heuristicFiling } from "../../../src/vigil/mind/tick/filing"
import type { TurnAction, TurnFilerInput } from "../../../src/vigil/mind/tick/ports"

const filingInput = (actions: readonly TurnAction[]): TurnFilerInput => ({
  thought: "",
  actions,
  inbox: [],
  openLoops: [],
  currentFocus: null,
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
})
