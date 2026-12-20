import { describe, expect, test } from "bun:test"
import { BEATS_PER_DAY, localDayIndex, localDayName, lostTime, momentAt } from "../../../src/vigil/mind/rhythm/moment"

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
    // The first local day is named after the day I was born.
    expect(moment.day).toBe("2026-12-19")
    // Without a life record yet, existing and living coincide.
    expect(moment.existedBeats).toBe(12)
    expect(moment.livedTicks).toBe(5)
  })

  test("the day rolls over by local beats, not at a wall-clock midnight", () => {
    const bornAt = new Date("2026-12-19T23:59:00.000Z")

    // The wall clock crosses midnight, but no whole local day has been lived.
    const before = momentAt({ worldBeat: 1, localBeat: BEATS_PER_DAY - 1, wall: new Date("2026-12-20T00:01:00.000Z"), bornAt })
    // The wall clock has not moved a day, but a day of beats has been lived.
    const after = momentAt({ worldBeat: 1, localBeat: BEATS_PER_DAY, wall: new Date("2026-12-20T00:01:00.000Z"), bornAt })

    expect(before.day).toBe("2026-12-19")
    expect(after.day).toBe("2026-12-20")
  })

  test("local days are a count of beats from birth", () => {
    expect(localDayIndex(0)).toBe(0)
    expect(localDayIndex(BEATS_PER_DAY - 1)).toBe(0)
    expect(localDayIndex(BEATS_PER_DAY)).toBe(1)
    expect(localDayIndex(3 * BEATS_PER_DAY + 7)).toBe(3)

    expect(localDayName("2026-12-19T12:00:00.000Z", 0)).toBe("2026-12-19")
    expect(localDayName("2026-12-19T12:00:00.000Z", 2 * BEATS_PER_DAY)).toBe("2026-12-21")
    // A backwards or unreadable beat is the first day, never a negative one.
    expect(localDayIndex(-5)).toBe(0)
    expect(localDayIndex(Number.NaN)).toBe(0)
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

  test("the lost time a moment carries is only what is news, never the whole gap", () => {
    const wall = new Date("2026-12-19T18:30:00.000Z")
    // The gap since birth is 300 beats, but only 10 of them have not been spoken.
    const news = momentAt({ worldBeat: 1000, localBeat: 700, wall, lostDelta: 10 })
    expect(lostTime(news)).toBe(300)
    expect(news.lostDelta).toBe(10)

    // A moment with nothing new says nothing, however old the gap is.
    expect(momentAt({ worldBeat: 1000, localBeat: 700, wall }).lostDelta).toBe(0)
    // A backwards count is never negative news.
    expect(momentAt({ worldBeat: 1000, localBeat: 700, wall, lostDelta: -3 }).lostDelta).toBe(0)
  })
})
