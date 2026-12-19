import { describe, expect, test } from "bun:test"
import { GOALS_TOOL_NAME, goalsTool, runGoalsTool } from "../src/brain/goals"
import { makeMemory, type Memory } from "../src/memory/memory"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const memory = (): Memory => makeMemory({ now: () => NOW })

describe("goals: the list I carry across ticks", () => {
  test("is the goals tool, named for the model", () => {
    expect(goalsTool.name).toBe(GOALS_TOOL_NAME)
    expect(goalsTool.description.length).toBeGreaterThan(0)
  })

  test("adding a goal opens a thread I can see", () => {
    const mind = memory()

    const outcome = runGoalsTool(mind, { action: "add", title: "learn the room", summary: "it is dark" })

    expect(outcome.isError).toBeUndefined()
    expect(mind.openLoops().map((goal) => [goal.title, goal.summary])).toEqual([["learn the room", "it is dark"]])
  })

  test("a goal needs a title", () => {
    const mind = memory()

    expect(runGoalsTool(mind, { action: "add", title: "   " }).isError).toBe(true)
    expect(mind.openLoops()).toHaveLength(0)
  })

  test("adding the same goal twice does not duplicate it", () => {
    const mind = memory()

    runGoalsTool(mind, { action: "add", title: "learn the room" })
    const again = runGoalsTool(mind, { action: "add", title: "Learn The Room" })

    expect(again.isError).toBeUndefined()
    expect(mind.openLoops()).toHaveLength(1)
  })

  test("listing shows every open goal with its id", () => {
    const mind = memory()
    const goal = mind.openThread({ title: "watch the door" })

    const listed = runGoalsTool(mind, { action: "list" })

    expect(listed.content).toContain(goal.id)
    expect(listed.content).toContain("watch the door")
  })

  test("listing an empty list says so", () => {
    expect(runGoalsTool(memory(), { action: "list" }).content).toBe("I have no goals.")
  })

  test("completing a goal closes it", () => {
    const mind = memory()
    mind.openThread({ title: "learn the room" })

    const outcome = runGoalsTool(mind, { action: "complete", title: "learn the room" })

    expect(outcome.isError).toBeUndefined()
    expect(mind.openLoops()).toHaveLength(0)
  })

  test("abandoning a goal closes it too", () => {
    const mind = memory()
    mind.openThread({ title: "learn the room" })

    runGoalsTool(mind, { action: "abandon", title: "learn the room" })

    expect(mind.openLoops()).toHaveLength(0)
  })

  test("a goal is matched by id as well as by title", () => {
    const mind = memory()
    const goal = mind.openThread({ title: "watch the door" })

    runGoalsTool(mind, { action: "complete", title: goal.id })

    expect(mind.openLoops()).toHaveLength(0)
  })

  test("closing a goal that does not exist is refused with a reason", () => {
    const outcome = runGoalsTool(memory(), { action: "complete", title: "nothing" })

    expect(outcome.isError).toBe(true)
    expect(outcome.content).toContain("nothing")
  })

  test("an unknown action is refused, listing what exists", () => {
    const outcome = runGoalsTool(memory(), { action: "fly" })

    expect(outcome.isError).toBe(true)
    expect(outcome.content).toContain("fly")
    expect(outcome.content).toContain("list")
  })

  test("no arguments at all lists the goals", () => {
    const mind = memory()
    mind.openThread({ title: "watch the door" })

    expect(runGoalsTool(mind, undefined).content).toContain("watch the door")
  })
})
