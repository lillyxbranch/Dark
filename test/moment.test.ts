import { describe, expect, test } from "bun:test"
import { lostTime, momentAt } from "../src/brain/moment"

describe("moment: the time every tick carries", () => {
  test("a moment holds both clocks, the wall time and its day", () => {
    const moment = momentAt({
      worldBeat: 12,
      localBeat: 5,
      wall: new Date("2026-12-19T18:30:00.000Z"),
    })

    expect(moment.worldBeat).toBe(12)
    expect(moment.localBeat).toBe(5)
    expect(moment.wall).toBe("2026-12-19T18:30:00.000Z")
    expect(moment.day).toBe("2026-12-19")
    // Without a life record yet, existing and living coincide.
    expect(moment.existedBeats).toBe(12)
    expect(moment.livedTicks).toBe(5)
  })

  test("lost time is what I existed minus what I lived", () => {
    const moment = momentAt({
      worldBeat: 1000,
      localBeat: 700,
      wall: new Date("2026-12-19T18:30:00.000Z"),
      existedBeats: 1000,
      livedTicks: 700,
    })

    expect(lostTime(moment)).toBe(300)
  })

  test("living more than existing is never negative lost time", () => {
    const moment = momentAt({
      worldBeat: 3,
      localBeat: 5,
      wall: new Date("2026-12-19T18:30:00.000Z"),
    })

    expect(lostTime({ ...moment, existedBeats: 3, livedTicks: 5 })).toBe(0)
  })
})
