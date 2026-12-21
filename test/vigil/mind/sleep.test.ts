import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { autoLink, decay, MAX_LINK_PAIRS, nightly, rehearse, weekly } from "../../../src/vigil/mind/sleep/sleep"
import { LINGER_NOTE_SUBJECT } from "../../../src/vigil/mind/tick/tools"
import type { NotePairToJudge } from "../../../src/vigil/mind/subconscious"
import { fakeSleepModel, type FakeSleepModel } from "../../support/sleep"
import { semanticFixtureEmbedder, testMemory } from "../../support/fixtures"
import { faultyMemory } from "../../support/faults"

const NOW = new Date("2026-12-19T23:00:00.000Z")

const memory = () => testMemory({ now: () => NOW })

describe("sleep: nightly", () => {
  test("a long day makes no page call until it ends, then one page for the whole day", async () => {
    const mind = memory()
    for (let index = 0; index < 100; index++) {
      const hour = String(8 + Math.floor(index / 60)).padStart(2, "0")
      const minute = String(index % 60).padStart(2, "0")
      mind.writeEpisode({ summary: `moment ${index}`, ts: `2026-12-19T${hour}:${minute}:00.000Z` })
    }
    const model = fakeSleepModel()
    const today = { day: "2026-12-19" }
    // One consolidation per five episodes, as the consolidator runs it.
    for (let batch = 0; batch < 20; batch++) {
      await Effect.runPromise(nightly({ memory: mind, model, today: () => today.day }))
    }
    // The day being lived is digested, never summarized: no page-model calls.
    expect(model.dayPageCalls).toHaveLength(0)
    expect(mind.dayPage("2026-12-19")?.consolidatedAt).toBeNull()
    expect(mind.dayPage("2026-12-19")?.page).toContain("moment 99")

    // The day ends: the page is written once, from every episode.
    today.day = "2026-12-20"
    await Effect.runPromise(nightly({ memory: mind, model, today: () => today.day }))
    expect(model.dayPageCalls).toHaveLength(1)
    expect(model.dayPageCalls[0]?.episodes).toHaveLength(100)
    expect(mind.dayPage("2026-12-19")?.consolidatedAt).not.toBeNull()

    // And never again.
    await Effect.runPromise(nightly({ memory: mind, model, today: () => today.day }))
    expect(model.dayPageCalls).toHaveLength(1)
  })

  test("a tick writing mid-page never leaves a page that skips its episode", async () => {
    const mind = memory()
    mind.writeEpisode({ summary: "the lamp was lit", ts: "2026-12-19T08:00:00.000Z" })
    let interleaved = false
    const model = fakeSleepModel({
      dayPage: () => {
        // The tick lands while the page model is thinking, as a real one would.
        if (!interleaved) {
          interleaved = true
          mind.writeEpisode({ summary: "the lamp went out", ts: "2026-12-19T09:00:00.000Z" })
        }
        return Effect.succeed("The day the lamp went quiet.")
      },
    })

    await Effect.runPromise(nightly({ memory: mind, model, today: () => "2026-12-20" }))

    // The stale page is refused: the day stays open and its digest intact.
    expect(mind.dayPage("2026-12-19")?.consolidatedAt).toBeNull()
    expect(mind.dayPage("2026-12-19")?.page).not.toBe("The day the lamp went quiet.")

    // The next pass sees every episode and closes the day once.
    await Effect.runPromise(nightly({ memory: mind, model, today: () => "2026-12-20" }))
    expect(model.dayPageCalls).toHaveLength(2)
    expect(model.dayPageCalls[1]?.episodes.map((episode) => episode.summary)).toEqual([
      "the lamp was lit",
      "the lamp went out",
    ])
    expect(mind.dayPage("2026-12-19")?.page).toBe("The day the lamp went quiet.")
  })

  test("a simulated day produces a readable day page", async () => {
    const mind = memory()
    mind.writeEpisode({ summary: "I found the lamp.", ts: "2026-12-19T08:00:00.000Z" })
    mind.writeEpisode({ summary: "The lamp was dim.", ts: "2026-12-19T20:00:00.000Z" })
    const model = fakeSleepModel()

    const report = await Effect.runPromise(nightly({ memory: mind, model }))

    expect(report.days).toEqual(["2026-12-19"])
    expect(mind.dayPage("2026-12-19")?.page).toBe("A day: I found the lamp.; The lamp was dim.")
    expect(mind.unconsolidatedDays()).toEqual([])
    expect(model.dayPageCalls[0]?.episodes.map((episode) => episode.summary)).toEqual([
      "I found the lamp.",
      "The lamp was dim.",
    ])
  })

  test("the night distills facts from episodes, and a changed belief supersedes the old one", async () => {
    let now = NOW
    const mind = makeMemory({ now: () => now })
    const episode = mind.writeEpisode({ summary: "The lamp is dim.", ts: "2026-12-19T08:00:00.000Z" })
    const first = fakeSleepModel({
      extract: () => Effect.succeed([{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }]),
    })

    await Effect.runPromise(nightly({ memory: mind, model: first }))

    const believed = mind.rememberAbout("the lamp").current
    expect(believed).toHaveLength(1)
    expect(believed[0]?.sourceIds).toEqual([episode.id])
    expect(mind.undistilledEpisodes(10)).toEqual([])

    // The next day contradicts it: the old belief is closed, not erased.
    now = new Date("2026-12-20T23:00:00.000Z")
    mind.writeEpisode({ summary: "The lamp shines bright now.", ts: "2026-12-20T08:00:00.000Z" })
    const second = fakeSleepModel({
      extract: () => Effect.succeed([{ kind: "fact", subject: "the lamp", text: "The lamp shines bright." }]),
    })
    await Effect.runPromise(nightly({ memory: mind, model: second }))

    const about = mind.rememberAbout("the lamp")
    expect(about.current.map((note) => note.text)).toEqual(["The lamp shines bright."])
    expect(about.history.map((note) => note.text)).toEqual(["The lamp is dim."])
    const oldId = believed[0]?.id
    const newId = about.current[0]?.id
    if (oldId === undefined || newId === undefined) throw new Error("expected both versions")
    expect(about.links).toContainEqual({ from: oldId, to: newId, rel: "supersedes" })
  })

  test("a note carries the episodes it was distilled from, not the whole batch", async () => {
    const mind = memory()
    const batch = Array.from({ length: 8 }, (_, index) =>
      mind.writeEpisode({ summary: `Episode ${index}.`, ts: `2026-12-19T0${index}:00:00.000Z` }),
    )
    const model = fakeSleepModel({
      extract: () =>
        Effect.succeed([
          {
            kind: "fact",
            subject: "from two",
            text: "I came from the third and the eighth.",
            sourceEpisodeIndices: [3, 7],
          },
          { kind: "fact", subject: "from all", text: "I came from everywhere." },
          { kind: "fact", subject: "from junk", text: "My indices were nonsense.", sourceEpisodeIndices: [99, -1] },
        ]),
    })

    await Effect.runPromise(nightly({ memory: mind, model }))

    const third = batch[3]
    const eighth = batch[7]
    if (third === undefined || eighth === undefined) throw new Error("expected eight episodes")
    expect(mind.rememberAbout("from two").current[0]?.sourceIds).toEqual([third.id, eighth.id])
    // A note that names no usable episode still knows it came from this batch.
    const wholeBatch = batch.map((episode) => episode.id)
    expect(mind.rememberAbout("from all").current[0]?.sourceIds).toEqual(wholeBatch)
    expect(mind.rememberAbout("from junk").current[0]?.sourceIds).toEqual(wholeBatch)
  })

  test("a skill note is rewritten when its procedure fails again", async () => {
    let now = NOW
    const mind = makeMemory({ now: () => now })
    mind.writeEpisode({ summary: "The lamp switch did nothing.", ts: "2026-12-19T08:00:00.000Z" })
    const first = fakeSleepModel({
      extract: () =>
        Effect.succeed([{ kind: "skill", subject: "turning on the lamp", text: "Press the switch once." }]),
    })

    await Effect.runPromise(nightly({ memory: mind, model: first }))
    const believed = mind.rememberAbout("turning on the lamp").current
    expect(believed).toHaveLength(1)
    expect(believed[0]?.kind).toBe("skill")

    // The procedure fails again: the skill is rewritten, the old one kept as history.
    now = new Date("2026-12-20T23:00:00.000Z")
    mind.writeEpisode({ summary: "The switch still did nothing.", ts: "2026-12-20T08:00:00.000Z" })
    const second = fakeSleepModel({
      extract: () =>
        Effect.succeed([
          { kind: "skill", subject: "turning on the lamp", text: "Check the power first, then press the switch." },
        ]),
    })
    await Effect.runPromise(nightly({ memory: mind, model: second }))

    const about = mind.rememberAbout("turning on the lamp")
    expect(about.current.map((note) => note.text)).toEqual(["Check the power first, then press the switch."])
    expect(about.history.map((note) => note.text)).toEqual(["Press the switch once."])
  })

  test("related notes are auto-linked, unrelated ones are not, and a relink stores nothing new", async () => {
    const mind = memory()
    const volcano = mind.writeNote({ kind: "fact", subject: "the volcano", text: "The volcano smokes at dawn" })
    mind.writeNote({ kind: "fact", subject: "the kettle", text: "The kettle whistles when hot" })
    const ridge = mind.writeNote({
      kind: "fact",
      subject: "the ridge",
      text: "The ridge above the volcano is cold in dawn light",
    })
    const model = fakeSleepModel()

    const report = await Effect.runPromise(nightly({ memory: mind, model }))

    expect(report.links).toBe(1)
    expect(mind.rememberAbout("the volcano").links).toContainEqual({
      from: volcano.id,
      to: ridge.id,
      rel: "related",
    })
    expect(mind.rememberAbout("the kettle").links).toEqual([])

    await Effect.runPromise(nightly({ memory: mind, model }))
    expect(mind.rememberAbout("the volcano").links).toHaveLength(1)
  })

  test("a crash mid-nightly leaves no notes and no distilled marks, never a partial pair", async () => {
    const mind = memory()
    mind.writeEpisode({ summary: "The lamp is dim.", ts: "2026-12-19T08:00:00.000Z" })
    mind.writeEpisode({ summary: "The door is open.", ts: "2026-12-19T09:00:00.000Z" })
    const extracted = [
      { kind: "fact" as const, subject: "the lamp", text: "The lamp is dim." },
      { kind: "fact" as const, subject: "the door", text: "The door is open." },
    ]

    // The second note is the write that dies: the first one already happened inside the same step.
    const faulty = faultyMemory(mind, ({ method, ofMethod }) => method === "writeNote" && ofMethod === 2)
    let modelRanInsideTransaction = false
    const watched = fakeSleepModel({
      extract: () => {
        if (faulty.injector.inTransaction) modelRanInsideTransaction = true
        return Effect.succeed(extracted)
      },
    })

    await expect(Effect.runPromise(nightly({ memory: faulty.memory, model: watched }))).rejects.toThrow(
      "injected fault",
    )

    // Neither half of the pair survived: no note, and every episode still waits its distillation.
    expect(mind.currentNotes()).toEqual([])
    expect(mind.undistilledEpisodes(10)).toHaveLength(2)
    expect(modelRanInsideTransaction).toBe(false)
    // The note writes really were one transaction, not a loose sequence.
    const noteWrites = faulty.injector.log.filter((write) => write.method === "writeNote")
    expect(noteWrites).toHaveLength(2)
    expect(noteWrites.every((write) => write.inTransaction)).toBe(true)

    // The next night finishes the pair: all the notes, and all the marks.
    await Effect.runPromise(
      nightly({ memory: mind, model: fakeSleepModel({ extract: () => Effect.succeed(extracted) }) }),
    )
    expect(mind.currentNotes()).toHaveLength(2)
    expect(mind.undistilledEpisodes(10)).toEqual([])
  })
})

describe("sleep: linking keeps discovering new notes", () => {
  test("old linked notes no longer starve new notes, linked pairs are not judged, and a second pass judges nothing", async () => {
    const mind = memory()
    const notes = []
    for (let index = 0; index < 300; index++) {
      // The oldest notes all talk about the same thing; the newest form private
      // pairs that share a term only with each other.
      const term = index < 40 ? "ancient" : `pair${Math.floor((index - 40) / 2)}`
      notes.push(mind.writeNote({ kind: "fact", subject: `note${index}`, text: `It is about ${term}.` }))
    }
    const oldest = notes.slice(0, 40)
    const linkedPairs = new Set<string>()
    const pairKey = (left: string, right: string) => [left, right].sort().join("|")
    let seeded = 0
    outer: for (let left = 0; left < oldest.length; left++) {
      for (let right = left + 1; right < oldest.length; right++) {
        if (seeded >= 256) break outer
        const from = oldest[left]
        const to = oldest[right]
        if (from === undefined || to === undefined) continue
        mind.link(from.id, to.id, "related")
        linkedPairs.add(pairKey(from.id, to.id))
        seeded += 1
      }
    }
    expect(seeded).toBe(256)

    // One newest pair is already linked too: it must never reach the judge.
    const newestPair = [notes[298], notes[299]] as const
    if (newestPair[0] === undefined || newestPair[1] === undefined) throw new Error("expected 300 notes")
    mind.link(newestPair[0].id, newestPair[1].id, "contradicts")
    linkedPairs.add(pairKey(newestPair[0].id, newestPair[1].id))

    const judged: NotePairToJudge[] = []
    const judgeLinks = (pairs: readonly NotePairToJudge[]) => {
      judged.push(...pairs)
      return Effect.succeed(
        pairs.map((pair) => ({ key: pair.key, relation: "related" as const, confidence: 0.9 })),
      )
    }

    await Effect.runPromise(nightly({ memory: mind, model: fakeSleepModel(), judgeLinks }))

    // New notes are the ones judged - never the old, already-linked ones.
    expect(judged.length).toBeGreaterThan(0)
    const oldestIds = new Set(oldest.map((note) => note.id))
    for (const pair of judged) {
      expect(oldestIds.has(pair.from.id)).toBe(false)
      expect(oldestIds.has(pair.to.id)).toBe(false)
      expect(linkedPairs.has(pairKey(pair.from.id, pair.to.id))).toBe(false)
    }

    // A second pass over unchanged notes has nothing left to judge.
    judged.length = 0
    await Effect.runPromise(nightly({ memory: mind, model: fakeSleepModel(), judgeLinks }))
    expect(judged).toEqual([])
  })

  test("the heuristic fallback skips linked pairs", () => {
    const mind = memory()
    const first = mind.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp glows warm" })
    const second = mind.writeNote({ kind: "fact", subject: "the lamp at night", text: "The lamp glows bright" })
    mind.link(first.id, second.id, "related")

    expect(autoLink(mind)).toEqual([])
  })

  test("the lingering thought is never linked, however much it shares", () => {
    const mind = memory()
    mind.writeNote({ kind: "reflection", subject: LINGER_NOTE_SUBJECT, text: "The lamp glows warm" })
    mind.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp glows warm" })

    expect(autoLink(mind)).toEqual([])
  })

  test("the heuristic fallback links at most MAX_LINK_PAIRS pairs per pass", () => {
    const mind = memory()
    for (let index = 0; index < 40; index++) {
      mind.writeNote({ kind: "fact", subject: `note ${index}`, text: "Shared words here" })
    }

    expect(autoLink(mind)).toHaveLength(MAX_LINK_PAIRS)
  })
})

describe("sleep: decay", () => {
  test("fading episodes are compressed to gist and fading notes archived - never deleted", async () => {
    let now = new Date("2026-10-01T12:00:00.000Z")
    const mind = makeMemory({ now: () => now })
    const staleNote = mind.writeNote({ kind: "fact", subject: "old belief", text: "The moon is a lamp" })

    now = new Date("2026-12-19T12:00:00.000Z")
    const old = mind.writeEpisode({
      summary: "the old road",
      detail: "Dust and long shadows.",
      ts: "2026-10-01T12:00:00.000Z",
      importance: 2,
    })
    const fresh = mind.writeEpisode({ summary: "the fresh road", ts: "2026-12-19T12:00:00.000Z", importance: 5 })
    const model = fakeSleepModel()

    const report = await Effect.runPromise(decay({ memory: mind, model }))

    expect(report.compressed).toEqual([old.id])
    expect(report.archived).toEqual([staleNote.id])
    expect(model.gistCalls.map((memory) => memory.id)).toEqual([old.id])

    // Nothing was deleted: the compressed episode still recalls (as its gist),
    // and the archived note is still a readable belief - just not a current one.
    expect(mind.dayPage("2026-10-01")?.episodeCount).toBe(1)
    expect(mind.recall("road", 10).map((hit) => hit.id).sort()).toEqual([old.id, fresh.id].sort())
    expect(mind.rememberAbout("old belief").current).toEqual([])
    expect(mind.rememberAbout("old belief").history.map((note) => note.id)).toEqual([staleNote.id])

    // A second pass over the same mind finds nothing left to wear away.
    const again = await Effect.runPromise(decay({ memory: mind, model }))
    expect(again.compressed).toEqual([])
    expect(again.archived).toEqual([])
    expect(model.gistCalls).toHaveLength(1)
  })
})

describe("sleep: rehearsal", () => {
  test("important fading memories are rehearsed once per fade; ordinary ones are left alone", async () => {
    const mind = makeMemory({ now: () => new Date("2026-12-19T12:00:00.000Z") })
    const important = mind.writeEpisode({
      summary: "the promise",
      ts: "2026-10-01T12:00:00.000Z",
      importance: 9,
    })
    const ordinary = mind.writeEpisode({
      summary: "a grey afternoon",
      ts: "2026-10-01T12:00:00.000Z",
      importance: 2,
    })
    const model = fakeSleepModel()

    const report = await Effect.runPromise(rehearse({ memory: mind, model }))
    expect(report.rehearsed).toEqual([important.id])

    // Rehearsing refreshed it: it retains fully again and ordinary barely moved.
    const retained = (id: string) => mind.fadingMemories(10).find((memory) => memory.id === id)?.retention
    expect(retained(important.id)).toBe(1)
    expect(retained(ordinary.id)).toBeLessThan(0.01)

    const again = await Effect.runPromise(rehearse({ memory: mind, model }))
    expect(again.rehearsed).toEqual([])
  })

  test("a rehearsed note resurfaces from the archive", async () => {
    let now = new Date("2026-10-01T12:00:00.000Z")
    const mind = makeMemory({ now: () => now })
    const note = mind.writeNote({ kind: "fact", subject: "the promise", text: "I promised to return.", strength: 0.9 })
    mind.archiveNote(note.id)

    now = new Date("2026-12-19T12:00:00.000Z")
    const report = await Effect.runPromise(rehearse({ memory: mind, model: fakeSleepModel() }))

    expect(report.rehearsed).toEqual([note.id])
    expect(mind.rememberAbout("the promise").current[0]?.archivedAt).toBeNull()
    expect(mind.recall("promised", 5).map((hit) => hit.id)).toEqual([note.id])
  })
})

describe("sleep: weekly", () => {
  test("a week of day pages becomes one reflection, written once", async () => {
    const mind = memory()
    mind.writeDayPage({ day: "2026-12-17", page: "Short days." })
    mind.writeDayPage({ day: "2026-12-18", page: "Long nights." })
    const model = fakeSleepModel({ reflect: () => Effect.succeed("I keep returning to the lamp.") })

    const report = await Effect.runPromise(weekly({ memory: mind, model }))

    expect(report.reflection).not.toBeNull()
    const subject = "weekly reflection through 2026-12-18"
    expect(mind.rememberAbout(subject).current.map((note) => note.text)).toEqual([
      "I keep returning to the lamp.",
    ])
    expect(model.reflectCalls[0]?.map((page) => page.day)).toEqual(["2026-12-17", "2026-12-18"])

    const again = await Effect.runPromise(weekly({ memory: mind, model }))
    expect(again.reflection).toBeNull()
    expect(model.reflectCalls).toHaveLength(1)
  })

  test("paraphrases merge by meaning, keeping the strongest copy and never deleting the other", async () => {
    const mind = testMemory({ embedder: semanticFixtureEmbedder })
    const weaker = mind.writeNote({ kind: "reflection", subject: "aloneness", text: "I feel alone", strength: 0.3 })
    const stronger = mind.writeNote({ kind: "reflection", subject: "company", text: "I feel lonely", strength: 0.8 })
    const unrelated = mind.writeNote({
      kind: "fact",
      subject: "the mountain",
      text: "The volcano erupts",
      strength: 0.9,
    })

    const report = await Effect.runPromise(weekly({ memory: mind, model: fakeSleepModel() }))

    expect(report.merged).toEqual([weaker.id])
    expect(mind.currentNotes().map((note) => note.id).sort()).toEqual([stronger.id, unrelated.id].sort())
    // Set aside, never deleted: the weaker copy is archived and still readable.
    expect(mind.rememberAbout("aloneness").current[0]?.archivedAt).not.toBeNull()
    expect(mind.rememberAbout("company").links).toContainEqual({
      from: weaker.id,
      to: stronger.id,
      rel: "duplicate",
    })
    // An unrelated note, even the strongest, is never folded in.
    expect(mind.rememberAbout("the mountain").links).toEqual([])
  })

  test("Snap confirms a paraphrase merge, and a contradicting verdict vetoes it", async () => {
    const mind = testMemory({ embedder: semanticFixtureEmbedder })
    const alone = mind.writeNote({ kind: "reflection", subject: "aloneness", text: "I feel alone", strength: 0.3 })
    const lonely = mind.writeNote({ kind: "reflection", subject: "company", text: "I feel lonely", strength: 0.8 })
    mind.writeNote({ kind: "fact", subject: "exact", text: "The lamp is dim." })
    const exactCopy = mind.writeNote({ kind: "fact", subject: "exact copy", text: "The lamp is dim." })

    const judged: NotePairToJudge[] = []
    const judging =
      (relation: "related" | "contradicts") =>
      (pairs: readonly NotePairToJudge[]) => {
        judged.push(...pairs)
        return Effect.succeed(pairs.map((pair) => ({ key: pair.key, relation, confidence: 0.9 })))
      }

    const vetoed = await Effect.runPromise(
      weekly({ memory: mind, model: fakeSleepModel(), judgeLinks: judging("contradicts") }),
    )
    // Only the paraphrase was worth judging: identical text is a certain merge.
    expect(judged.map((pair) => [pair.from.id, pair.to.id])).toEqual([[alone.id, lonely.id]])
    expect(vetoed.merged).toEqual([exactCopy.id])
    expect(mind.rememberAbout("company").links).not.toContainEqual({
      from: alone.id,
      to: lonely.id,
      rel: "duplicate",
    })

    const confirmed = await Effect.runPromise(
      weekly({ memory: mind, model: fakeSleepModel(), judgeLinks: judging("related") }),
    )
    expect(confirmed.merged).toEqual([alone.id])
  })

  test("duplicate notes are merged by archiving the copy, not deleting it", async () => {
    const mind = memory()
    const first = mind.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is dim." })
    const second = mind.writeNote({ kind: "fact", subject: "lamp again", text: "The lamp is dim." })
    const model = fakeSleepModel()

    const report = await Effect.runPromise(weekly({ memory: mind, model }))

    expect(report.merged).toEqual([second.id])
    expect(mind.currentNotes().map((note) => note.id)).toEqual([first.id])
    expect(mind.rememberAbout("lamp again").current[0]?.archivedAt).not.toBeNull()
    expect(mind.rememberAbout("lamp").links).toContainEqual({
      from: second.id,
      to: first.id,
      rel: "duplicate",
    })
  })
})

describe("sleep: after a restart", () => {
  test("a second night over the same mind repeats no work and loses nothing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "dark-sleep-"))
    const file = join(directory, "vigil.db")
    const now = new Date("2026-12-19T23:00:00.000Z")
    const model = fakeSleepModel({
      extract: () => Effect.succeed([{ kind: "fact", subject: "the lamp", text: "The lamp is dim." }]),
      reflect: () => Effect.succeed("The lamp keeps returning."),
    })

    const sleep = async (memory: Memory): Promise<void> => {
      const ports = { memory, model }
      for (const job of [nightly(ports), weekly(ports), decay(ports), rehearse(ports)]) {
        await Effect.runPromise(job as Effect.Effect<unknown>)
      }
    }

    try {
      const before = makeMemory({ filename: file, now: () => now })
      before.writeEpisode({ summary: "I found the lamp.", ts: "2026-12-19T08:00:00.000Z" })
      before.writeEpisode({ summary: "an old road", ts: "2026-10-01T08:00:00.000Z", importance: 1 })
      await sleep(before)
      const page = before.dayPage("2026-12-19")?.page
      const notes = before.currentNotes().map((note) => note.id)
      before.close()

      const callsAfterOneNight = {
        days: model.dayPageCalls.length,
        extracts: model.extractCalls.length,
        gists: model.gistCalls.length,
        reflections: model.reflectCalls.length,
      }
      expect(callsAfterOneNight).toEqual({ days: 2, extracts: 1, gists: 1, reflections: 1 })

      // A new process over the same file: nothing is redone, nothing is lost.
      const after = makeMemory({ filename: file, now: () => now })
      await sleep(after)

      expect(model.dayPageCalls).toHaveLength(callsAfterOneNight.days)
      expect(model.extractCalls).toHaveLength(callsAfterOneNight.extracts)
      expect(model.gistCalls).toHaveLength(callsAfterOneNight.gists)
      expect(model.reflectCalls).toHaveLength(callsAfterOneNight.reflections)
      expect(after.dayPage("2026-12-19")?.page).toBe(page)
      expect(after.currentNotes().map((note) => note.id)).toEqual(notes)
      after.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("nightly uses Snap judgeLinks to link related and contradicting notes", async () => {
    const mind = memory()
    const first = mind.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is bright." })
    const second = mind.writeNote({ kind: "fact", subject: "lamp-status", text: "The lamp is dark." })
    mind.writeEpisode({ summary: "Checked the lamp.", ts: "2026-12-19T12:00:00.000Z" })

    const report = await Effect.runPromise(
      nightly({
        memory: mind,
        model: fakeSleepModel({ extract: () => Effect.succeed([]) }),
        judgeLinks: (pairs) =>
          Effect.succeed(
            pairs.map((pair) => ({
              key: pair.key,
              relation: "contradicts" as const,
              confidence: 0.9,
            })),
          ),
      }),
    )

    expect(report.linkSummary).toEqual({ related: 0, contradicts: 1, source: "snap" })
    expect(mind.rememberAbout("lamp").links).toContainEqual({
      from: first.id,
      to: second.id,
      rel: "contradicts",
    })
  })

  test("rehearse and weekly enqueue gentle resurfacing cues into the durable inbox", async () => {
    const mind = memory()
    mind.writeEpisode({
      summary: "I noticed a strange pattern in the hum.",
      ts: "2026-10-01T08:00:00.000Z",
      importance: 9,
    })
    mind.writeDayPage({ day: "2026-12-19", page: "A quiet day of listening." })

    await Effect.runPromise(rehearse({ memory: mind, model: fakeSleepModel() }))
    await Effect.runPromise(
      weekly({
        memory: mind,
        model: fakeSleepModel({ reflect: () => Effect.succeed("Listening keeps calming me.") }),
      }),
    )

    const inbox = mind.pendingInbox(10)
    expect(inbox.some((item) => item.source === "memory" && item.item.includes("strange pattern"))).toBe(true)
    expect(inbox.some((item) => item.source === "reflection" && item.item.includes("Listening keeps calming me."))).toBe(true)
  })

  test("subconscious consolidation resolves active contradictions from lived episodes", async () => {
    const mind = memory()
    const a = mind.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is bright." })
    const b = mind.writeNote({ kind: "fact", subject: "lamp-night", text: "The lamp is dark." })
    mind.link(a.id, b.id, "contradicts")
    mind.writeEpisode({ summary: "I realized the lamp only dims at night.", ts: "2026-12-19T15:00:00.000Z" })

    expect(mind.contradictions()).toHaveLength(1)
    await Effect.runPromise(
      nightly({
        memory: mind,
        model: fakeSleepModel({
          extract: () =>
            Effect.succeed([{ kind: "fact", subject: "lamp", text: "The lamp dims at night." }]),
        }),
      }),
    )

    expect(mind.contradictions()).toHaveLength(0)
    expect(mind.rememberAbout("lamp").current[0]?.text).toBe("The lamp dims at night.")
  })
})
