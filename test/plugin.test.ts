import { expect, test } from "bun:test"
import type { VigilEvent } from "../src/logging/event"
import { makeEventLog } from "../src/logging/event-log"
import { makeMemory } from "../src/memory/memory"
import { openCodeEventRecorder, toolIdOf } from "../src/plugin/host"
import { enqueueOperatorNotes } from "../src/plugin/vigil"
import { memorySink } from "./support/sinks"

test("forwards an OpenCode event into the shared log under its own type", () => {
  const jsonl = memorySink()
  const log = makeEventLog({
    jsonl,
    tail: memorySink(),
    now: () => new Date("2026-12-19T12:00:00.000Z"),
  })

  openCodeEventRecorder(log)({
    id: "evt_1",
    type: "session.updated",
    data: { sessionID: "ses_1" },
  })

  const [event] = jsonl.lines().map((line) => JSON.parse(line) as VigilEvent)
  expect(event?.type).toBe("session.updated")
  expect(event?.source).toBe("opencode")
  expect(event?.data.id).toBe("evt_1")
  expect((event?.data.data as { sessionID?: string } | undefined)?.sessionID).toBe("ses_1")
})

test("a tool's host id folds punctuation into underscores", () => {
  expect(toolIdOf("computer.power")).toBe("computer_power")
  expect(toolIdOf("amazon.request")).toBe("amazon_request")
  expect(toolIdOf("rest")).toBe("rest")
})

test("operator notes become durable inbox inputs, not a conversation", () => {
  const memory = makeMemory()

  expect(enqueueOperatorNotes(memory, ["the lamp arrived", "water the plant"])).toBe(2)
  expect(memory.pendingInbox().map((entry) => ({ item: entry.item, source: entry.source }))).toEqual([
    { item: "the lamp arrived", source: "operator" },
    { item: "water the plant", source: "operator" },
  ])
  // No notes, nothing queued.
  expect(enqueueOperatorNotes(memory, [])).toBe(0)
  expect(memory.pendingInbox()).toHaveLength(2)
})
