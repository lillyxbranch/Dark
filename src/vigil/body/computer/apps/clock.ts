import { Effect } from "effect"
import { describeApp, ok, refuse, type App, type ToolDefinition } from "../app"

/**
 * The clock: exact time, only when I choose to look.
 *
 * Every beat already carries a light and a vague sense of how long it has
 * been; this app is the deliberate act that turns that belief into a reading.
 * It shows the date and the time of day the room's own day model gives it -
 * never a beat, never the wall clock - and hands each reading back so the
 * sense of time can correct itself to what was seen.
 */

/** One look at the clock, as the mind receives it. */
export interface ClockReading {
  /** The local beat the look happened on: state for the mind, never shown. */
  readonly beat: number
  /** The in-world date the clock showed. */
  readonly day: string
  /** The time of day it showed, `HH:MM`. */
  readonly timeOfDay: string
}

export interface ClockOptions {
  /** Called with every reading, so the sense of time can correct to it. */
  readonly onRead?: (reading: ClockReading) => void
}

export const makeClockApp = (options: ClockOptions = {}): App => {
  const read: ToolDefinition = {
    name: "clock.read",
    description: "Look at the clock: the date and the time of day.",
    handler: (_input, context) =>
      Effect.sync(() => {
        const { beat, day, timeOfDay } = context.at
        if (timeOfDay === undefined) return refuse("The clock's face is dark; I cannot make out the time.")
        options.onRead?.({ beat, day, timeOfDay })
        return ok(`The clock reads ${timeOfDay}. The date is ${day}.`)
      }),
  }

  const help: ToolDefinition = {
    name: "clock.help",
    description: "What the clock can do.",
    handler: () =>
      Effect.sync(() => ok(describeApp({ name: "clock", summary: "the time of day, when I look", tools: [read, help] }))),
  }

  return { name: "clock", summary: "the time of day, when I look", tools: [read, help] }
}
