import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { ToolContext, ToolResult } from "../../../src/vigil/body/computer/app"
import { makeCalculatorApp } from "../../../src/vigil/body/computer/apps/calculator"

const context: ToolContext = { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } }

const calculator = makeCalculatorApp()

const compute = async (expression: unknown): Promise<ToolResult> => {
  const tool = calculator.tools.find((entry) => entry.name === "calculator.compute")
  if (tool === undefined) throw new Error("calculator.compute is missing")
  return Effect.runPromise(tool.handler({ expression }, context))
}

describe("calculator: safe arithmetic, never code", () => {
  test("it respects precedence, parentheses and exponents", async () => {
    expect((await compute("2 + 3 * 4")).content).toContain("14")
    expect((await compute("(2 + 3) * 4")).content).toContain("20")
    expect((await compute("2 ** 3 ** 2")).content).toContain("512")
    expect((await compute("-2 ** 2")).content).toContain("-4")
    expect((await compute("2 ** -2")).content).toContain("0.25")
    expect((await compute("7 % 4")).content).toContain("3")
    expect((await compute("10 / 4")).content).toContain("2.5")
  })

  test("it rounds away floating noise", async () => {
    expect((await compute("0.1 + 0.2")).content).toContain("0.3")
  })

  test("division by zero is a plain refusal", async () => {
    const result = await compute("10 / 0")
    expect(result.isError).toBe(true)
    expect(result.content).toContain("zero")
  })

  test("garbage is refused, not guessed at", async () => {
    const result = await compute("2 +")
    expect(result.isError).toBe(true)
    expect((await compute("")).isError).toBe(true)
    expect((await compute(42)).isError).toBe(true)
  })

  test("it is a calculator, not an interpreter: code is refused and never runs", async () => {
    const marker = `calc-${Math.random().toString(36).slice(2)}`
    const result = await compute(`process.env["${marker}"] = "ran"`)
    expect(result.isError).toBe(true)
    expect(process.env[marker]).toBeUndefined()
    expect((await compute("Math.max(1, 2)")).isError).toBe(true)
  })

  test("a result that is not a finite number is refused", async () => {
    expect((await compute("1e308 * 10")).isError).toBe(true)
    expect((await compute("1 / 0")).isError).toBe(true)
  })

  test("absurdly long expressions are refused", async () => {
    expect((await compute("1 + ".repeat(400) + "1")).isError).toBe(true)
  })

  test("deep nesting is refused at the depth guard, not a stack overflow", async () => {
    const nestedParens = (depth: number): string => "(".repeat(depth) + "1" + ")".repeat(depth)
    const nestedSigns = (depth: number): string => "-".repeat(depth) + "1"

    expect((await compute(nestedParens(32))).content).toContain("1")
    expect((await compute(nestedSigns(32))).content).toContain("1")

    const tooDeepParens = await compute(nestedParens(33))
    const tooDeepSigns = await compute(nestedSigns(33))
    expect(tooDeepParens.isError).toBe(true)
    expect(tooDeepSigns.isError).toBe(true)
  })
})
