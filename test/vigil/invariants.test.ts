import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { VAGUE_UNAVAILABLE_NOTES } from "../../src/dark/services/amazon/admissibility"
import { makeChatHub } from "../../src/dark/services/chat/bus"
import type { OrderStatusFile } from "../../src/dark/services/orders/watcher"
import { toolJsonSchema, type ToolDefinition } from "../../src/vigil/body/computer/app"
import {
  displayOrderStatus,
  makeAmazonApp,
  type AmazonWorld,
  type OrderEntry,
} from "../../src/vigil/body/computer/apps/amazon"
import { makeCalculatorApp } from "../../src/vigil/body/computer/apps/calculator"
import { inMemoryChatLog, makeChatApp } from "../../src/vigil/body/computer/apps/chat"
import { inMemoryNotes, makeNotesApp } from "../../src/vigil/body/computer/apps/notes"
import { makeComputer } from "../../src/vigil/body/computer/computer"
import { defaultLimitRules, makeLimits } from "../../src/vigil/body/computer/limits"
import { inMemoryParts, registryBody } from "../../src/vigil/body/parts/loader"
import { bootstrap, identityCard, initialDrives } from "../../src/vigil/mind/identity/card"
import {
  FOURTH_WALL_WORDS,
  filingLeaks,
  filingPrompt,
  fourthWallLeaks,
} from "../../src/vigil/mind/tick/filing"
import type { TurnFiling } from "../../src/vigil/mind/tick/ports"
import { assembleWorkingMemory, renderWorkingMemory } from "../../src/vigil/mind/tick/working-memory"

/**
 * Core experiment invariants - deterministic checks enforcing:
 * 1. The fourth wall: Vigil never learns it is in a simulation, an AI, watched
 *    by an operator, or bounded by a builder/harness/sandbox. Only the surfaces
 *    Vigil can read are checked: the identity card, working memory, every app's
 *    prompt, tool descriptions, schemas, help, refusals and answers, and what
 *    the filer leaves in memory. Dark's own prompts, logs and source comments
 *    speak the machinery's language freely.
 * 2. Pure autonomic subconscious: Vigil never receives conscious brain-CRUD
 *    tools (`memory`, `goals`, `journal`, `self`, `rest`) or numeric HUD meters.
 */

const BANNED_BRAIN_TOOLS = /^(memory|goals|goal|journal|self|rest)(\.|$)/i

/** One Vigil-facing stretch of text and what it is. */
type Surface = readonly [label: string, text: string]

/** Every machinery word in every surface, as `label: word` lines. */
const leaksIn = (surfaces: readonly Surface[]): readonly string[] =>
  surfaces.flatMap(([label, text]) => fourthWallLeaks(text).map((word) => `${label}: ${word}`))

/** Everything one tool shows Vigil: its name, description, schema, values and help. */
const toolSurfaces = (tool: ToolDefinition): readonly Surface[] => [
  [`${tool.name} name`, tool.name],
  [`${tool.name} description`, tool.description],
  [`${tool.name} schema`, JSON.stringify(toolJsonSchema(tool.fields))],
  ...(tool.fields ?? []).flatMap((field): Surface[] => [
    [`${tool.name}.${field.name} name`, field.name],
    [`${tool.name}.${field.name} description`, field.description],
    ...(field.values ?? []).map((value): Surface => [`${tool.name}.${field.name} value`, value]),
    ...(field.properties ?? []).flatMap((nested): Surface[] => [
      [`${tool.name}.${field.name}.${nested.name} name`, nested.name],
      [`${tool.name}.${field.name}.${nested.name} description`, nested.description],
    ]),
  ]),
]

const requestedAt = { world_beat: 1, local_beat: 1, wall: "2026-12-20T05:00:00.000Z" }

const status = (name: OrderStatusFile["status"], note?: string): OrderStatusFile => ({
  status: name,
  ...(note === undefined ? {} : { note }),
})

/** Every kind of order and answer the Amazon app can show back, plus one unknown kind. */
const orderEntries: readonly OrderEntry[] = [
  {
    order: { id: "ord_1", room: "room-01", requested_at: requestedAt, kind: "sense", name: "weather_eye", purpose: "feel the air", priority: "normal" },
    status: status("delivered", "Delivered."),
    cancelled: false,
  },
  {
    order: { id: "ord_2", room: "room-01", requested_at: requestedAt, kind: "prompt-section", name: "mood", purpose: "a mood line", priority: "normal" },
    status: status("rejected", "Item currently unavailable."),
    cancelled: false,
  },
  {
    order: { id: "ord_3", room: "room-01", requested_at: requestedAt, kind: "actuator", name: "hand", purpose: "touch", priority: "normal" },
    status: status("building", "Preparing your order."),
    cancelled: true,
  },
]

const amazonWorld: AmazonWorld = {
  listOrders: () => orderEntries,
  writeOrder: () => {},
  writeCancel: () => {},
  listInventory: () => [
    { id: "part_eye", name: "weather_eye", kind: "sense" },
    { id: "part_mood", name: "mood", kind: "prompt-section" },
    { id: "part_strange", name: "oddity", kind: "mystery" },
  ],
  writeFeedback: () => {},
}

describe("experiment invariants: fourth wall & pure emergence", () => {
  test("the leak list catches a fixture containing each machinery word", () => {
    const missed = FOURTH_WALL_WORDS.filter((word) => fourthWallLeaks(`the ${word}`).length === 0)
    expect(missed).toEqual([])
  })

  test("birth identity card contains no fourth-wall leaks or assigned goals", () => {
    const surface = [
      identityCard.name,
      identityCard.nature,
      identityCard.world.name,
      identityCard.world.description,
      ...identityCard.world.facts,
    ].join("\n")

    expect(fourthWallLeaks(surface)).toEqual([])
    expect(bootstrap.goals).toEqual([])
  })

  test("computer and built-in apps expose no fourth-wall leaks and no conscious brain-CRUD tools", async () => {
    const surfaces = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* makeChatHub()
          const bus = yield* hub.join("Vigil")
          // A room's physics with a cooldown on chat too, so both capacity lines
          // show their waiting branch: a real configuration, just not the default.
          const limits = makeLimits({
            ...defaultLimitRules,
            "chat.send": { perDay: 10, cooldownBeats: 5, label: "messages" },
          })
          const at = { beat: 3, worldBeat: 3, day: "2026-12-20", wall: requestedAt.wall }
          limits.consumeIfAllowed("amazon.request", { ...at, beat: 1 })
          limits.consumeIfAllowed("chat.send", { ...at, beat: 1 })

          const computer = makeComputer({
            apps: [
              makeCalculatorApp(),
              makeNotesApp({ store: inMemoryNotes() }),
              makeChatApp({ bus, from: "Vigil", limits, log: inMemoryChatLog() }),
              makeAmazonApp({ world: amazonWorld, room: "room-01", parts: registryBody(inMemoryParts()), limits }),
            ],
            initialState: {
              powered: true,
              access: true,
              discovered: ["calculator", "notes", "chat", "amazon"],
            },
          })

          const collected: Surface[] = []
          const names: string[] = []
          for (const tool of computer.tools()) {
            names.push(tool.name)
            collected.push(...toolSurfaces(tool))
            if (!tool.name.endsWith(".help")) continue
            const result = yield* tool.handler(undefined, { at })
            collected.push([`help ${tool.name}`, result.content])
          }
          collected.push(["computer prompt", computer.prompt(at)])

          // Real answers and refusals, not just the static text.
          const call = (name: string, input: unknown) =>
            Effect.gen(function* () {
              const tool = computer.tools().find((candidate) => candidate.name === name)
              if (tool === undefined) return ""
              return (yield* tool.handler(input, { at })).content
            })
          collected.push(["amazon.orders", yield* call("amazon.orders", { filter: "all" })])
          collected.push(["amazon.inventory", yield* call("amazon.inventory", {})])
          collected.push(["amazon.request unknown kind", yield* call("amazon.request", { kind: "shell", name: "x", purpose: "y" })])
          collected.push(["amazon.request cooldown", yield* call("amazon.request", { kind: "sense", name: "ear", purpose: "hear" })])
          collected.push(["chat.send cooldown", yield* call("chat.send", { text: "hello" })])
          collected.push(["computer.open unknown app", yield* call("computer.open", { app: "nothing" })])

          return { collected, names }
        }),
      ),
    )

    expect(surfaces.collected.length).toBeGreaterThan(0)
    for (const name of surfaces.names) expect(BANNED_BRAIN_TOOLS.test(name)).toBe(false)
    expect(leaksIn(surfaces.collected)).toEqual([])
  })

  test("Amazon refusal notes and Vigil-facing order statuses stay strictly diegetic", () => {
    for (const note of VAGUE_UNAVAILABLE_NOTES) {
      expect(fourthWallLeaks(note)).toEqual([])
      expect(/\b(room|escape|forbidden|policy|rule)\b/i.test(note)).toBe(false)
    }

    const statuses = ["accepted", "building", "delivered", "rejected", "failed", "cancelled", null] as const
    for (const raw of statuses) {
      const shown = displayOrderStatus(raw)
      expect(["pending", "preparing", "delivered", "unavailable", "cancelled"]).toContain(shown)
      expect(fourthWallLeaks(shown)).toEqual([])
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
        lostDelta: 0,
        day: "2026-12-20",
        wall: "2026-12-20T05:00:00.000Z",
      },
      memory: {
        openLoops: () => [],
        dayPage: () => null,
        contradictions: () => [],
        recentEpisodes: () => [],
        readState: () => null,
      },
    })
    const rendered = renderWorkingMemory(working)

    expect(fourthWallLeaks(rendered)).toEqual([])
    expect(/\b(survival|energy|curiosity|coherence|social)\s*[:=]\s*0\.\d+/i.test(rendered)).toBe(false)
  })

  test("the filer's prompt forbids the machinery's words and its prose is watched for them", () => {
    const prompt = filingPrompt({
      thought: "",
      actions: [],
      inbox: [],
      openLoops: [],
      currentFocus: null,
      recalls: [],
    })

    // The prompt names every word it forbids, so the filer cannot mistake silence for a gap.
    for (const word of FOURTH_WALL_WORDS) {
      expect(prompt).toContain(`"${word}"`)
    }

    // What the filer writes back is Vigil's memory: harness jargon in it is a leak.
    expect(fourthWallLeaks("I filed my open loops after three beats using the tools.")).toEqual([
      "open loop",
      "beat",
      "tool",
    ])
    expect(fourthWallLeaks("The lamp was warm and the room was quiet.")).toEqual([])
  })

  test("a sample of filer outputs is clean, and a filing carrying each term is caught", () => {
    const lived: TurnFiling = {
      episode: "I woke to a quiet room and the lamp was warm.",
      linger: "I want to look at the door again.",
      openLoops: {
        add: [{ title: "watch the door", summary: "something moved near it" }],
        complete: ["fix the lamp"],
        abandon: [],
      },
      focus: "watch the door",
      usedRecalls: ["episode:7"],
    }
    expect(filingLeaks(lived)).toEqual([])

    const machinery: TurnFiling = {
      ...lived,
      episode: FOURTH_WALL_WORDS.join(" and "),
    }
    const caught = new Set(filingLeaks(machinery).flatMap((leak) => leak.terms))
    expect([...caught].sort()).toEqual([...FOURTH_WALL_WORDS].sort())
  })
})
