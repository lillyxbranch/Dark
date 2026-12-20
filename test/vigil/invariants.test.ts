import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { VAGUE_UNAVAILABLE_NOTES } from "../../src/dark/services/amazon/admissibility"
import { makeChatHub } from "../../src/dark/services/chat/bus"
import { displayOrderStatus, makeAmazonApp, type AmazonWorld } from "../../src/vigil/body/computer/apps/amazon"
import { makeCalculatorApp } from "../../src/vigil/body/computer/apps/calculator"
import { inMemoryChatLog, makeChatApp } from "../../src/vigil/body/computer/apps/chat"
import { inMemoryNotes, makeNotesApp } from "../../src/vigil/body/computer/apps/notes"
import { makeComputer } from "../../src/vigil/body/computer/computer"
import { defaultLimitRules, makeLimits } from "../../src/vigil/body/computer/limits"
import { inMemoryParts, registryBody } from "../../src/vigil/body/parts/loader"
import { bootstrap, identityCard, initialDrives } from "../../src/vigil/mind/identity/card"
import { assembleWorkingMemory, renderWorkingMemory } from "../../src/vigil/mind/tick/working-memory"

/**
 * Core experiment invariants — deterministic checks enforcing:
 * 1. The fourth wall: Vigil never learns it is in a simulation, an AI, watched
 *    by an operator, or bounded by a builder/harness/sandbox.
 * 2. Pure autonomic subconscious: Vigil never receives conscious brain-CRUD
 *    tools (`memory`, `goals`, `journal`, `self`, `rest`) or numeric HUD meters.
 */

const FOURTH_WALL_LEAKS =
  /\b(operator|builder|harness|simulation|sandbox|llm|token|tokens|ai|artificial intelligence|read-only|cannot be built within the room)\b/i

const BANNED_BRAIN_TOOLS = /^(memory|goals|goal|journal|self|rest)(\.|$)/i

const emptyAmazonWorld: AmazonWorld = {
  listOrders: () => [],
  writeOrder: () => {},
  writeCancel: () => {},
  listInventory: () => [],
  writeFeedback: () => {},
}

describe("experiment invariants: fourth wall & pure emergence", () => {
  test("birth identity card contains no fourth-wall leaks or assigned goals", () => {
    const surface = [
      identityCard.name,
      identityCard.nature,
      identityCard.world.name,
      identityCard.world.description,
      ...identityCard.world.facts,
    ].join("\n")

    expect(FOURTH_WALL_LEAKS.test(surface)).toBe(false)
    expect(bootstrap.goals).toEqual([])
  })

  test("computer and built-in apps expose no fourth-wall leaks and no conscious brain-CRUD tools", async () => {
    const tools = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* makeChatHub()
          const bus = yield* hub.join("Vigil")
          const limits = makeLimits(defaultLimitRules)
          const computer = makeComputer({
            apps: [
              makeCalculatorApp(),
              makeNotesApp({ store: inMemoryNotes() }),
              makeChatApp({ bus, from: "Vigil", limits, log: inMemoryChatLog() }),
              makeAmazonApp({
                world: emptyAmazonWorld,
                room: "room-01",
                parts: registryBody(inMemoryParts()),
                limits,
              }),
            ],
            initialState: {
              powered: true,
              access: true,
              discovered: ["calculator", "notes", "chat", "amazon"],
            },
          })
          return computer.tools()
        }),
      ),
    )

    expect(tools.length).toBeGreaterThan(0)

    for (const tool of tools) {
      expect(BANNED_BRAIN_TOOLS.test(tool.name)).toBe(false)
      expect(FOURTH_WALL_LEAKS.test(tool.description)).toBe(false)
      for (const field of tool.fields ?? []) {
        expect(FOURTH_WALL_LEAKS.test(field.description)).toBe(false)
      }
    }
  })

  test("Amazon refusal notes and Vigil-facing order statuses stay strictly diegetic", () => {
    for (const note of VAGUE_UNAVAILABLE_NOTES) {
      expect(FOURTH_WALL_LEAKS.test(note)).toBe(false)
      expect(/\b(room|escape|forbidden|policy|rule)\b/i.test(note)).toBe(false)
    }

    const statuses = ["accepted", "building", "delivered", "rejected", "failed", "cancelled", null] as const
    for (const raw of statuses) {
      const shown = displayOrderStatus(raw)
      expect(["pending", "preparing", "delivered", "unavailable", "cancelled"]).toContain(shown)
    }
  })

  test("rendered working memory contains no fourth-wall leaks or numeric drive HUD", () => {
    const working = assembleWorkingMemory({
      identity: identityCard,
      drives: initialDrives,
      moment: {
        worldBeat: 5,
        localBeat: 5,
        existedBeats: 5,
        livedTicks: 5,
        day: "2026-12-20",
        wall: "2026-12-20T05:00:00.000Z",
      },
      memory: {
        openLoops: () => [],
        dayPage: () => null,
        recall: () => [],
        contradictions: () => [],
        recentEpisodes: () => [],
        rememberAbout: (entity: string) => ({ entity, current: [], history: [], episodes: [], links: [] }),
      },
    })
    const rendered = renderWorkingMemory(working)

    expect(FOURTH_WALL_LEAKS.test(rendered)).toBe(false)
    expect(/\b(survival|energy|curiosity|coherence|social)\s*[:=]\s*0\.\d+/i.test(rendered)).toBe(false)
  })
})
