import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { momentAt } from "../../../src/vigil/mind/rhythm/moment"
import { TickError, type Clock, type Model, type TickPorts, type ToolCall } from "../../../src/vigil/mind/tick/ports"
import { liveTick, lostAnnouncement, lostBeats, passBeat, reconcile, tickOnce, tickWork, wake } from "../../../src/vigil/mind/rhythm/survival"
import { applyTickCommit, runTick } from "../../../src/vigil/mind/tick/tick"
import { MAX_INBOX } from "../../../src/vigil/mind/tick/working-memory"
import type { LifeRecord } from "../../../src/vigil/mind/memory/store/memory"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { initialDrives } from "../../../src/vigil/mind/identity/card"
import { fixedClock, fixedWorld, scriptedModel } from "../../support/ports"
import { DAY, NOW, emptyCommit, emptyFiling, testMemory } from "../../support/fixtures"
import { faultyMemory } from "../../support/faults"

const life = (patch: Partial<LifeRecord> = {}): LifeRecord => ({
  bornAt: "2026-12-19T10:00:00.000Z",
  worldBeats: 120,
  livedTicks: 100,
  boots: 1,
  lastSeenAt: "2026-12-19T11:59:00.000Z",
  ...patch,
})

describe("memory: the life record", () => {
  test("a life is written once, read back, and replaced - never duplicated", () => {
    const memory = testMemory()
    expect(memory.life()).toBeNull()

    memory.saveLife(life())
    expect(memory.life()).toEqual(life())

    memory.saveLife(life({ boots: 2, worldBeats: 130 }))
    expect(memory.life()?.boots).toBe(2)
    expect(memory.life()?.worldBeats).toBe(130)
  })
})

describe("memory: the durable inbox", () => {
  test("inputs wait in the inbox until they are consumed, and never come back after", () => {
    const memory = testMemory()
    const first = memory.enqueueInbox({ item: "the operator left a note" })
    const second = memory.enqueueInbox({ item: "a knock at the door", source: "chat" })

    expect(memory.pendingInbox().map((entry) => entry.id)).toEqual([first.id, second.id])
    expect(memory.pendingInbox(1).map((entry) => entry.id)).toEqual([first.id])
    expect(second.source).toBe("chat")

    memory.consumeInbox([first.id])
    expect(memory.pendingInbox().map((entry) => entry.id)).toEqual([second.id])

    // Consuming again changes nothing: the input stays gone.
    memory.consumeInbox([first.id])
    expect(memory.pendingInbox().map((entry) => entry.id)).toEqual([second.id])
  })
})

describe("memory: one episode per work", () => {
  test("writing the same work twice keeps the first episode and counts it once", () => {
    const memory = testMemory()

    const first = memory.writeEpisode({ summary: "I found the lamp.", workKey: "tick:7" })
    const second = memory.writeEpisode({ summary: "I found the lamp again.", workKey: "tick:7" })

    expect(second.id).toBe(first.id)
    expect(second.summary).toBe("I found the lamp.")
    expect(memory.dayPage("2026-12-19")?.episodeCount).toBe(1)
  })

  test("different work and keyless episodes are never merged", () => {
    const memory = testMemory()

    memory.writeEpisode({ summary: "one", workKey: "tick:7" })
    memory.writeEpisode({ summary: "two", workKey: "tick:8" })
    memory.writeEpisode({ summary: "quiet" })
    memory.writeEpisode({ summary: "quiet" })

    expect(memory.dayPage("2026-12-19")?.episodeCount).toBe(4)
  })
})

describe("survival: waking after a restart", () => {
  test("the first boot is born now: nothing to account for", () => {
    const waking = reconcile({ remembered: null, now: NOW, beat: "1 minute" })

    expect(waking.firstBoot).toBe(true)
    expect(waking.missedBeats).toBe(0)
    expect(waking.life).toEqual({
      bornAt: NOW.toISOString(),
      worldBeats: 0,
      livedTicks: 0,
      boots: 1,
      lastSeenAt: NOW.toISOString(),
    })
  })

  test("time that passed while I was down is existed, not lived", () => {
    const remembered = life({ worldBeats: 120, livedTicks: 100, boots: 1, lastSeenAt: "2026-12-19T11:50:00.000Z" })

    const waking = reconcile({ remembered, now: NOW, beat: "1 minute" })

    expect(waking.firstBoot).toBe(false)
    expect(waking.missedBeats).toBe(10)
    expect(waking.life.worldBeats).toBe(130)
    expect(waking.life.livedTicks).toBe(100)
    expect(waking.life.boots).toBe(2)
    expect(waking.life.lastSeenAt).toBe(NOW.toISOString())
    expect(lostBeats(waking.life)).toBe(30)
  })

  test("partial beats do not count, and a clock that went backwards never loses time", () => {
    const justBefore = life({ lastSeenAt: "2026-12-19T11:59:30.000Z" })
    expect(reconcile({ remembered: justBefore, now: NOW, beat: "1 minute" }).missedBeats).toBe(0)

    const fromTheFuture = life({ lastSeenAt: "2026-12-19T12:05:00.000Z" })
    expect(reconcile({ remembered: fromTheFuture, now: NOW, beat: "1 minute" }).missedBeats).toBe(0)
  })

  test("living a tick advances existed and lived together; a bare beat only existed", () => {
    const before = life({ worldBeats: 120, livedTicks: 100 })

    const lived = liveTick(before, NOW)
    expect(lived.worldBeats).toBe(121)
    expect(lived.livedTicks).toBe(101)
    expect(lived.lastSeenAt).toBe(NOW.toISOString())

    const passed = passBeat(before, NOW)
    expect(passed.worldBeats).toBe(121)
    expect(passed.livedTicks).toBe(100)
  })

  test("a tick's work identity holds until that tick is lived", () => {
    const before = life({ livedTicks: 100 })

    expect(tickWork(before)).toBe("tick:101")
    // A failed or interrupted beat is not lived: its retry is the same work.
    expect(tickWork(passBeat(before, NOW))).toBe("tick:101")
    expect(tickWork(liveTick(before, NOW))).toBe("tick:102")
  })
})

describe("survival: the boot", () => {
  test("waking reconciles the life against the clock, saves it, and hands back the waiting inbox", async () => {
    const memory = testMemory()
    memory.enqueueInbox({ item: "a note from the operator" })

    const first = await Effect.runPromise(wake({ memory, clock: fixedClock(NOW), beat: "1 minute" }))
    expect(first.firstBoot).toBe(true)
    expect(first.missedBeats).toBe(0)
    expect(first.backlog.map((entry) => entry.item)).toEqual(["a note from the operator"])
    expect(memory.life()?.boots).toBe(1)

    // The same mind wakes ten minutes later: the gap is existed time, not lived.
    const later = new Date("2026-12-19T12:10:00.000Z")
    const again = await Effect.runPromise(wake({ memory, clock: fixedClock(later), beat: "1 minute" }))
    expect(again.firstBoot).toBe(false)
    expect(again.missedBeats).toBe(10)
    expect(again.life.worldBeats).toBe(10)
    expect(again.life.livedTicks).toBe(0)
    expect(memory.life()?.boots).toBe(2)
  })

  test("advancing life consumes its inputs in the same durable step", () => {
    const memory = testMemory()
    const waiting = memory.enqueueInbox({ item: "a knock" })

    const next = memory.advanceLife({ consumed: [waiting.id], life: life({ livedTicks: 101, worldBeats: 121 }) })

    expect(next.livedTicks).toBe(101)
    expect(memory.life()?.worldBeats).toBe(121)
    expect(memory.pendingInbox()).toEqual([])
  })
})

describe("survival: one heartbeat with bookkeeping", () => {
  test("a tick consumes only the inputs it carried; the rest wait for the next tick", async () => {
    const memory = testMemory()
    for (let index = 0; index < MAX_INBOX + 5; index++) memory.enqueueInbox({ item: `input ${index}` })

    let carried: readonly { readonly source: string; readonly text: string }[] = []
    const lived = await Effect.runPromise(
      tickOnce({
        memory,
        clock: fixedClock(NOW),
        life: life(),
        tick: (input) =>
          Effect.sync(() => {
            carried = input.inbox ?? []
            return {
              filing: emptyFiling,
              commit: emptyCommit,
              focus: null,
              toolCalls: 0,
              drives: initialDrives,
              durationMs: 0,
            }
          }),
      }),
    )

    expect(carried).toHaveLength(MAX_INBOX)
    expect(carried[0]?.text).toBe("input 0")
    expect(memory.pendingInbox().map((entry) => entry.item)).toEqual(
      Array.from({ length: 5 }, (_, index) => `input ${MAX_INBOX + index}`),
    )
    expect(lived.life.livedTicks).toBe(101)
  })

  test("a completed tick consumes its backlog and is lived; a failed one leaves the backlog and only passes a beat", async () => {
    const memory = testMemory()
    memory.enqueueInbox({ item: "a knock" })
    const before = life({ worldBeats: 120, livedTicks: 100 })

    const completed = await Effect.runPromise(
      tickOnce({
        memory,
        clock: fixedClock(NOW),
        life: before,
        tick: (input) =>
          runTick(input, {
            model: scriptedModel({ text: "I answered it." }),
            memory,
            world: fixedWorld(momentAt({ worldBeat: 120, localBeat: 100, wall: NOW })),
            clock: fixedClock(NOW),
          }),
      }),
    )

    expect(completed.written.episode?.summary).toBe("I answered it.")
    expect(completed.life.livedTicks).toBe(101)
    expect(completed.life.worldBeats).toBe(121)
    expect(memory.pendingInbox()).toEqual([])

    // A new input arrives, but the next tick fails: nothing is consumed, nothing is lived.
    memory.enqueueInbox({ item: "another knock" })
    const failed = await Effect.runPromise(
      Effect.flip(
        tickOnce({
          memory,
          clock: fixedClock(NOW),
          life: completed.life,
          tick: () =>
            Effect.fail(new TickError({ reason: "model", message: "The model failed." })),
        }),
      ),
    )

    expect(failed.reason).toBe("model")
    expect(memory.pendingInbox().map((entry) => entry.item)).toEqual(["another knock"])
    expect(memory.life()?.livedTicks).toBe(101)
    expect(memory.life()?.worldBeats).toBe(122)
  })

  test("a retried tick under a fake clock drifts once for the whole gap and is felt from its start", async () => {
    // The drives were last felt at the start; twenty minutes pass in two
    // attempts - the first fails after ten, the retry runs ten more.
    let at = NOW
    const clock: Clock = { now: () => Effect.succeed(at) }
    const memory = makeMemory({ now: () => at })
    memory.writeDrives(initialDrives)
    const failedAt = new Date(NOW.getTime() + 10 * 60_000)
    const retryAt = new Date(NOW.getTime() + 20 * 60_000)
    const retryEnd = new Date(retryAt.getTime() + 10 * 60_000)

    await Effect.runPromise(
      Effect.flip(
        tickOnce({
          memory,
          clock,
          life: life(),
          tick: () =>
            Effect.sync(() => {
              at = failedAt
            }).pipe(
              Effect.andThen(
                Effect.fail(new TickError({ reason: "model", message: "The model failed." })),
              ),
            ),
        }),
      ),
    )
    // The failed attempt kept nothing: the drives are still felt from the start.
    expect(memory.drives()?.updatedAt).toBe(NOW.toISOString())

    // The retry wakes ten minutes later and its own turn takes ten minutes.
    at = retryAt
    const slow: Model = {
      turn: () =>
        Effect.sync(() => {
          at = retryEnd
          return { text: "I answered it." }
        }),
    }
    const retried = await Effect.runPromise(
      tickOnce({
        memory,
        clock,
        life: life(),
        tick: (input) =>
          runTick(input, {
            model: slow,
            memory,
            world: fixedWorld(momentAt({ worldBeat: 120, localBeat: 100, wall: retryAt })),
            clock,
          }),
      }),
    )

    // One control that never failed: drives felt at the start, the same tick run
    // at the retry's wake. Equal drives mean the whole gap drifted exactly once
    // and the relief was applied exactly once.
    const control = makeMemory({ now: () => NOW })
    control.writeDrives(initialDrives)
    const lived = await Effect.runPromise(
      runTick(
        {},
        {
          model: scriptedModel({ text: "I answered it." }),
          memory: control,
          world: fixedWorld(momentAt({ worldBeat: 120, localBeat: 100, wall: retryAt })),
          clock: fixedClock(retryAt),
        },
      ),
    )
    expect(retried.outcome.commit.drives).toEqual(lived.commit.drives)

    // And the retry is felt from when it woke, not when it ended: the ten
    // minutes of its own turn are still ahead of the next drift, never lost.
    expect(memory.drives()?.updatedAt).toBe(retryAt.toISOString())
  })

  test("a commit that dies midway leaves nothing behind, and the retry lives the same work once", async () => {
    const memory = testMemory()
    memory.enqueueInbox({ item: "a knock" })
    const start = life({ worldBeats: 120, livedTicks: 100 })
    const clock = fixedClock(NOW)
    const world = fixedWorld(momentAt({ worldBeat: 120, localBeat: 5, wall: NOW }))
    const ports = (model: Model, mem: Memory): TickPorts => ({ model, memory: mem, world, clock })

    const faulty = faultyMemory(memory, ({ method }) => method === "writeDrives")
    let modelRanInsideTransaction = false
    const watched: Model = {
      turn: () => {
        if (faulty.injector.inTransaction) modelRanInsideTransaction = true
        return Effect.succeed({ text: "I answered it." })
      },
    }

    await expect(
      Effect.runPromise(
        tickOnce({
          memory: faulty.memory,
          clock,
          life: start,
          tick: (input) => runTick(input, ports(watched, faulty.memory)),
        }),
      ),
    ).rejects.toThrow("injected fault")

    // The half-applied commit rolled back whole: no episode, no drives, no consumed input, no lived tick.
    expect(memory.dayPage(DAY)?.episodeCount ?? 0).toBe(0)
    expect(memory.drives()).toBeNull()
    expect(memory.pendingInbox().map((entry) => entry.item)).toEqual(["a knock"])
    expect(memory.life()).toBeNull()
    expect(modelRanInsideTransaction).toBe(false)
    // Every write of the commit really was inside one transaction.
    expect(faulty.injector.log.length).toBeGreaterThan(0)
    expect(faulty.injector.log.every((write) => write.inTransaction)).toBe(true)

    // The retry is the same work: it lives exactly once...
    const retried = await Effect.runPromise(
      tickOnce({
        memory,
        clock,
        life: start,
        tick: (input) => runTick(input, ports(scriptedModel({ text: "I answered it." }), memory)),
      }),
    )

    // ...with one episode, drives advanced once, and the inbox consumed once.
    const control = testMemory()
    control.enqueueInbox({ item: "a knock" })
    await Effect.runPromise(
      tickOnce({
        memory: control,
        clock,
        life: start,
        tick: (input) => runTick(input, ports(scriptedModel({ text: "I answered it." }), control)),
      }),
    )

    expect(memory.dayPage(DAY)?.episodeCount).toBe(1)
    expect(retried.written.episode).not.toBeNull()
    expect(memory.drives()?.levels).toEqual(control.drives()?.levels)
    expect(memory.pendingInbox()).toEqual([])
    expect(memory.life()?.livedTicks).toBe(101)
    expect(control.life()?.livedTicks).toBe(101)
  })
})

describe("survival: a kill and a restart", () => {
    const T0 = new Date("2026-12-19T12:00:00.000Z")
  const T1 = new Date("2026-12-19T13:10:00.000Z")

  test("missed time is accounted, backlogged inputs survive, and retried work writes no second episode", async () => {
    const room = mkdtempSync(join(tmpdir(), "dark-survival-"))
    const file = join(room, "vigil.db")
    const moment = (wall: Date) => momentAt({ worldBeat: 0, localBeat: 0, wall })
    try {
      // First life: wake, an input arrives, a tick writes its episode - then the
      // process dies before the tick can be checkpointed.
      const first = makeMemory({ filename: file, now: () => T0 })
      const waking1 = await Effect.runPromise(wake({ memory: first, clock: fixedClock(T0), beat: "1 minute" }))
      first.enqueueInbox({ item: "a note left while I was out" })
      const crashed = await Effect.runPromise(
        runTick(
          { inbox: [{ source: "operator", text: "a note left while I was out" }], workKey: tickWork(waking1.life) },
          {
            model: scriptedModel({ text: "I read the note." }),
            memory: first,
            world: fixedWorld(moment(T0)),
            clock: fixedClock(T0),
          },
        ),
      )
      // The commit landed, then the process died before the tick was checkpointed.
      expect(applyTickCommit(first, crashed.commit).episode).not.toBeNull()
      first.close()

      // Second life, seventy minutes later. The gap is existed time, not lived time...
      const second = makeMemory({ filename: file, now: () => T1 })
      const waking2 = await Effect.runPromise(wake({ memory: second, clock: fixedClock(T1), beat: "1 minute" }))
      expect(waking2.firstBoot).toBe(false)
      expect(waking2.missedBeats).toBe(70)
      expect(waking2.life.worldBeats).toBe(70)
      expect(waking2.life.livedTicks).toBe(0)
      expect(lostBeats(waking2.life)).toBe(70)

      // ...the unhandled input is still in front of me...
      expect(waking2.backlog.map((entry) => entry.item)).toEqual(["a note left while I was out"])

      // ...and retrying it is the same work: its episode is found, never written twice.
      const retried = await Effect.runPromise(
        runTick(
          {
            inbox: waking2.backlog.map((entry) => ({ source: entry.source, text: entry.item, ts: entry.receivedAt })),
            workKey: tickWork(waking2.life),
          },
          {
            model: scriptedModel({ text: "I read it again." }),
            memory: second,
            world: fixedWorld(moment(T1)),
            clock: fixedClock(T1),
          },
        ),
      )
      expect(applyTickCommit(second, retried.commit).episode?.summary).toBe("I read the note.")
      expect(second.dayPage(DAY)?.episodeCount).toBe(1)
      second.close()
    } finally {
      rmSync(room, { recursive: true, force: true })
    }
  })
})

describe("survival: lost time is announced once", () => {
  test("a restart's new lost beats are news on the first tick, not the next", () => {
    // Twenty older beats were already announced before this sleep; the
    // restart then slept through ten more.
    const remembered = life({ worldBeats: 120, livedTicks: 100, lastSeenAt: "2026-12-19T11:50:00.000Z" })
    const waking = reconcile({ remembered, now: NOW, beat: "1 minute" })
    expect(waking.missedBeats).toBe(10)

    const first = lostAnnouncement(waking.life, 20)
    expect(first.delta).toBe(10)
    expect(first.announced).toBe(30)

    // The next lived tick adds no lost time: nothing new to say.
    const next = lostAnnouncement(liveTick(waking.life, NOW), first.announced)
    expect(next.delta).toBe(0)
  })

  test("a second restart is news again, once", () => {
    const first = lostAnnouncement(life({ worldBeats: 130, livedTicks: 100 }), 20)
    expect(first.delta).toBe(10)

    const second = lostAnnouncement(life({ worldBeats: 140, livedTicks: 101 }), first.announced)
    expect(second.delta).toBe(9)
    expect(lostAnnouncement(life({ worldBeats: 140, livedTicks: 101 }), second.announced).delta).toBe(0)
  })

  test("a clock that went backwards is never news", () => {
    const backwards = lostAnnouncement(life({ worldBeats: 90, livedTicks: 100 }), 30)
    expect(backwards.delta).toBe(0)
    expect(backwards.announced).toBe(30)
  })
})
