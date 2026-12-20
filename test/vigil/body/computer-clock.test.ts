import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { toolJsonSchema, type WorldTime } from "../../../src/vigil/body/computer/app"
import { makeClockApp, type ClockReading } from "../../../src/vigil/body/computer/apps/clock"
import { makeComputer, type Computer } from "../../../src/vigil/body/computer/computer"
import { timeOfDayOf } from "../../../src/vigil/mind/rhythm/daylight"
import { fourthWallLeaks } from "../../../src/vigil/mind/tick/filing"

/** The room at one beat: the clock's face comes from the same pure day model. */
const at = (beat: number, day = "2026-12-20"): WorldTime => ({
  beat,
  worldBeat: beat,
  day,
  wall: "2026-12-20T05:00:00.000Z",
  timeOfDay: timeOfDayOf(beat),
})

/** A computer with the clock installed and already opened. */
const openedClock = (onRead?: (reading: ClockReading) => void): Computer =>
  makeComputer({
    apps: [makeClockApp(onRead === undefined ? {} : { onRead })],
    initialState: { powered: true, access: true, discovered: ["clock"] },
  })

const call = (computer: Computer, name: string, input: unknown, world = at(0)) =>
  Effect.runPromise(
    computer.invoke({ id: `call-${name}`, name, input }, { at: world }).pipe(
      // An app that is not open yet refuses at the machine's door: same shape.
      Effect.catchTag("ComputerError", (error) => Effect.succeed({ content: error.message, isError: true })),
    ),
  )

describe("the clock: exact time only when I look", () => {
  test("a look returns the date and the time of day, and corrects the sense of time", async () => {
    const readings: ClockReading[] = []
    const computer = openedClock((reading) => readings.push(reading))

    const result = await call(computer, "clock.read", {}, at(13))

    expect(result.content).toBe("The clock reads 12:30. The date is 2026-12-20.")
    expect(result.isError).toBeUndefined()
    expect(readings).toEqual([{ beat: 13, day: "2026-12-20", timeOfDay: "12:30" }])
  })

  test("what the clock says never names the beat behind it", async () => {
    const computer = openedClock()
    const result = await call(computer, "clock.read", {}, at(37))
    expect(result.content).not.toMatch(/\bbeats?\b|\bticks?\b|\blived\b/i)
    // 37 is the beat; 00:30 is what the face shows. The number itself never leaks.
    expect(result.content).not.toContain("37")
    expect(result.content).toContain("00:30")
  })

  test("a clock with no face refuses in-world instead of inventing a time", async () => {
    const computer = openedClock()
    const faceless: WorldTime = { beat: 13, worldBeat: 13, day: "2026-12-20", wall: "2026-12-20T05:00:00.000Z" }

    const result = await call(computer, "clock.read", {}, faceless)

    expect(result.isError).toBe(true)
    expect(fourthWallLeaks(result.content)).toEqual([])
  })

  test("opening the app on the computer is what makes the clock reachable", async () => {
    const computer = makeComputer({ apps: [makeClockApp()], initialState: { access: true } })
    const power = await call(computer, "computer.power", { on: true })
    expect(power.isError).toBeUndefined()
    const before = await call(computer, "clock.read", {})
    expect(before.isError).toBe(true)

    const opened = await call(computer, "computer.open", { app: "clock" })
    expect(opened.isError).toBeUndefined()
    const after = await call(computer, "clock.read", {})
    expect(after.isError).toBeUndefined()
    expect(after.content).toContain("06:00")
  })

  test("every surface it shows me passes the fourth wall", async () => {
    const computer = openedClock()
    const surfaces: string[] = []
    for (const tool of computer.tools()) {
      surfaces.push(tool.name, tool.description, JSON.stringify(toolJsonSchema(tool.fields)))
      if (tool.name.endsWith(".help")) {
        surfaces.push((await Effect.runPromise(tool.handler(undefined, { at: at(3) }))).content)
      }
    }
    surfaces.push(computer.prompt(at(3)))
    surfaces.push((await call(computer, "clock.read", {}, at(3))).content)
    expect(surfaces.flatMap((surface) => fourthWallLeaks(surface))).toEqual([])
  })
})
