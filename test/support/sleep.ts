import { Effect } from "effect"
import type { DayPage, Episode, FadingMemory } from "../../src/vigil/mind/memory/store/memory"
import type { DayToSleep, ExtractedNote, SleepModel } from "../../src/vigil/mind/sleep/model"

/** A SleepModel with a script, recording every call the harness makes. */
export interface FakeSleepModel extends SleepModel {
  readonly dayPageCalls: DayToSleep[]
  readonly extractCalls: (readonly Episode[])[]
  readonly gistCalls: FadingMemory[]
  readonly reflectCalls: (readonly DayPage[])[]
}

export const fakeSleepModel = (overrides: Partial<SleepModel> = {}): FakeSleepModel => {
  const dayPageCalls: DayToSleep[] = []
  const extractCalls: (readonly Episode[])[] = []
  const gistCalls: FadingMemory[] = []
  const reflectCalls: (readonly DayPage[])[] = []
  return {
    dayPageCalls,
    extractCalls,
    gistCalls,
    reflectCalls,
    dayPage: (input) => {
      dayPageCalls.push(input)
      return overrides.dayPage?.(input) ?? Effect.succeed(`A day: ${input.episodes.map((e) => e.summary).join("; ")}`)
    },
    extract: (episodes) => {
      extractCalls.push(episodes)
      return overrides.extract?.(episodes) ?? Effect.succeed([] satisfies readonly ExtractedNote[])
    },
    gist: (memory) => {
      gistCalls.push(memory)
      return overrides.gist?.(memory) ?? Effect.succeed(memory.text)
    },
    reflect: (pages) => {
      reflectCalls.push(pages)
      return overrides.reflect?.(pages) ?? Effect.succeed(null)
    },
  }
}
