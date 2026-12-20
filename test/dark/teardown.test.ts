import { describe, expect, test } from "bun:test"
import { Exit } from "effect"
import { cleanInterruptTeardown } from "../../src/dark/boot/teardown"

/** The exit code the teardown hands back for `exit`. */
const codeFor = (exit: Exit.Exit<unknown, unknown>): number | undefined => {
  let code: number | undefined
  cleanInterruptTeardown(exit, (given) => {
    code = given
  })
  return code
}

describe("cleanInterruptTeardown", () => {
  test("a finished program exits 0", () => {
    expect(codeFor(Exit.succeed(undefined))).toBe(0)
  })

  test("a clean interrupt is a graceful stop, not a signal death", () => {
    expect(codeFor(Exit.interrupt())).toBe(0)
  })

  test("a real failure keeps its exit code", () => {
    expect(codeFor(Exit.fail(new Error("boom")))).toBe(1)
  })
})
