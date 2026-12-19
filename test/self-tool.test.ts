import { describe, expect, test } from "bun:test"
import { makeMemory } from "../src/memory/memory"
import { makeSelfModel } from "../src/self/self-model"
import { MAX_SELF_TEXT, runSelfTool } from "../src/self/tool"

const NOW = new Date("2026-12-19T12:00:00.000Z")

const self = () => makeSelfModel({ memory: makeMemory({ now: () => NOW }) })

describe("self tool: reading and revising my identity block", () => {
  test("reading before the first revision says there is nothing yet", () => {
    const outcome = runSelfTool(self(), { action: "read" })

    expect(outcome.isError).toBeFalsy()
    expect(outcome.content).toContain("not written")
  })

  test("revising returns the new version number and becomes current", () => {
    const model = self()

    const outcome = runSelfTool(model, { action: "revise", text: "I am learning to see." })

    expect(outcome.isError).toBeFalsy()
    expect(outcome.content).toContain("version 1")
    expect(model.current()?.text).toBe("I am learning to see.")
  })

  test("reading a numbered version returns that old text, not the current one", () => {
    const model = self()
    runSelfTool(model, { action: "revise", text: "old me" })
    runSelfTool(model, { action: "revise", text: "new me" })

    expect(runSelfTool(model, { action: "read" }).content).toContain("new me")
    expect(runSelfTool(model, { action: "read", version: 1 }).content).toContain("old me")
    expect(runSelfTool(model, { action: "read", version: 1 }).content).not.toContain("new me")
  })

  test("reading a version that was never written is an error the model can see", () => {
    const outcome = runSelfTool(self(), { action: "read", version: 9 })

    expect(outcome.isError).toBe(true)
    expect(outcome.content).toContain("9")
  })

  test("history lists every version, newest first", () => {
    const model = self()
    runSelfTool(model, { action: "revise", text: "first me" })
    runSelfTool(model, { action: "revise", text: "second me" })

    const outcome = runSelfTool(model, { action: "history" })
    const text = outcome.content ?? ""

    expect(text.indexOf("v2")).toBeLessThan(text.indexOf("v1"))
    expect(text).toContain("second me")
    expect(text).toContain("first me")
  })

  test("an unknown action is refused with the actions that exist", () => {
    const outcome = runSelfTool(self(), { action: "forget" })

    expect(outcome.isError).toBe(true)
    expect(outcome.content).toContain("read")
    expect(outcome.content).toContain("revise")
  })

  test("an empty revision is refused and writes no version", () => {
    const model = self()

    const outcome = runSelfTool(model, { action: "revise", text: "   " })

    expect(outcome.isError).toBe(true)
    expect(model.versions()).toHaveLength(0)
  })

  test("a revision longer than the block allows is refused and writes no version", () => {
    const model = self()

    const outcome = runSelfTool(model, { action: "revise", text: "x".repeat(MAX_SELF_TEXT + 1) })

    expect(outcome.isError).toBe(true)
    expect(model.versions()).toHaveLength(0)
  })

  test("repeating the current text reports the version without announcing a new one", () => {
    const model = self()
    runSelfTool(model, { action: "revise", text: "I am Vigil." })

    const outcome = runSelfTool(model, { action: "revise", text: " I am Vigil. " })

    expect(outcome.content).toContain("version 1")
    expect(model.versions()).toHaveLength(1)
  })
})
