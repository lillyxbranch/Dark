import { expect, test } from "bun:test"
import type { VigilEvent } from "../src/logging/event"
import { makeEventLog } from "../src/logging/event-log"
import { openCodeEventRecorder } from "../src/plugin/vigil"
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
