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
import { makeClockApp } from "../../src/vigil/body/computer/apps/clock"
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
import { timeOfDayOf } from "../../src/vigil/mind/rhythm/daylight"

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
            "chat.send": { perDay: 10, cooldownBeats: 5, label: "message" },
          })
          const at = { beat: 3, worldBeat: 3, day: "2026-12-20", wall: requestedAt.wall, timeOfDay: timeOfDayOf(3) }
          limits.consumeIfAllowed("amazon.request", { ...at, beat: 1 })
          limits.consumeIfAllowed("chat.send", { ...at, beat: 1 })

          const computer = makeComputer({
            apps: [
              makeCalculatorApp(),
              makeNotesApp({ store: inMemoryNotes() }),
              makeChatApp({ bus, from: "Vigil", limits, log: inMemoryChatLog() }),
              makeClockApp(),
              makeAmazonApp({ world: amazonWorld, room: "room-01", parts: registryBody(inMemoryParts()), limits }),
            ],
            initialState: {
              powered: true,
              access: true,
              discovered: ["calculator", "notes", "chat", "clock", "amazon"],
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

  test("a full tool-call transcript passes the fourth-wall invariant", async () => {
    // A world that answers like the room's own: orders accumulate, cancels are
    // recorded, and two parts were delivered.
    const orders: OrderEntry[] = orderEntries.map((entry) => ({ ...entry }))
    let filed = 0
    const world: AmazonWorld = {
      listOrders: () => orders,
      writeOrder: (order) => {
        orders.push({ order, status: null, cancelled: false })
      },
      writeCancel: (cancel) => {
        const index = orders.findIndex((entry) => entry.order.id === cancel.order_id)
        const entry = orders[index]
        if (entry !== undefined) orders[index] = { ...entry, cancelled: true }
      },
      listInventory: () => [
        { id: "part_eye", name: "weather_eye", kind: "sense" },
        { id: "part_mood", name: "mood", kind: "prompt-section" },
      ],
      writeFeedback: () => {},
    }

    type Call = readonly [name: string, input: unknown, beat?: number]
    // One line per tool at least, and every refusal branch a room can show:
    // power and access gates, quotas, cooldowns, bursts, caps and missing things.
    const script: readonly Call[] = [
      ["computer.power", {}],
      ["computer.open", { app: "calculator" }], // still off
      ["computer.power", { on: true }],
      ["computer.power", { on: true }], // already on
      ["computer.open", { app: "calculator" }],
      ["computer.open", { app: "calculator" }], // already open
      ["computer.open", { app: "nothing" }],
      ["computer.open", {}],
      ["computer.notifications", { on: true }],
      ["computer.notifications", { on: true }], // already on
      ["computer.access", { on: false }],
      ["calculator.compute", { expression: "1 + 1" }], // access is off
      ["computer.access", { on: true }],
      ["computer.help", {}],
      ["computer.open", { app: "notes" }],
      ["computer.open", { app: "chat" }],
      ["computer.open", { app: "clock" }],
      ["computer.open", { app: "amazon" }],

      ["clock.read", {}],
      ["clock.help", {}],

      ["calculator.compute", { expression: "(2 + 3) * 4" }],
      ["calculator.compute", { expression: "2 +" }],
      ["calculator.compute", {}],
      ["calculator.help", {}],

      ["notes.write", { title: "lamp", text: "warm" }],
      ["notes.write", { title: "lamp" }],
      ["notes.write", { text: "no title" }],
      ["notes.write", { title: "too big", text: "x".repeat(4_001) }],
      ["notes.append", { title: "lamp", text: "and low" }],
      ["notes.read", { title: "lamp" }],
      ["notes.read", { title: "missing" }],
      ["notes.list", {}],
      ["notes.list", { cursor: "missing" }],
      ["notes.help", {}],

      ["chat.send", { text: "hello" }, 1],
      ["chat.send", { text: "   " }, 1],
      ["chat.send", { text: "x".repeat(1_001) }, 1],
      ["chat.send", { text: "again" }, 1], // one at a time
      ["chat.send", { text: "soon" }, 2], // still cooling down
      ["chat.send", { text: "second" }, 6],
      ["chat.send", { text: "third" }, 11],
      ["chat.send", { text: "fourth" }, 16], // the day's messages are spent
      ["chat.history", { limit: 2 }],
      ["chat.help", {}],

      ["amazon.request", { kind: "sense", name: "ear", purpose: "to hear" }, 20],
      ["amazon.request", { kind: "sense", name: "ear", purpose: "to hear" }, 20],
      ["amazon.request", { kind: "sense", name: "ear", purpose: "to hear" }, 21],
      ["amazon.request", { kind: "shell", name: "x", purpose: "y" }, 30],
      ["amazon.request", { kind: "sense", name: "1bad", purpose: "y" }, 30],
      ["amazon.request", { kind: "sense", name: "eye" }, 30],
      ["amazon.request", { kind: "sense", name: `a${"n".repeat(64)}`, purpose: "see" }, 30],
      ["amazon.request", { kind: "sense", name: "ear2", purpose: "listen" }, 30],
      ["amazon.request", { kind: "sense", name: "ear3", purpose: "hear more" }, 40],
      ["amazon.request", { kind: "sense", name: "ear4", purpose: "hear even more" }, 50],
      ["amazon.orders", { filter: "all" }],
      ["amazon.orders", { filter: "delivered" }],
      ["amazon.orders", { filter: "unavailable" }],
      ["amazon.orders", { filter: "cancelled" }],
      ["amazon.cancel", { order_id: "ord_t1" }],
      ["amazon.cancel", { order_id: "ord_t1" }],
      ["amazon.cancel", { order_id: "ord_missing" }],
      ["amazon.cancel", { order_id: "../../etc" }],
      ["amazon.inventory", {}],
      ["amazon.activate", { part_id: "part_eye" }],
      ["amazon.activate", { part_id: "part_eye" }],
      ["amazon.activate", { part_id: "part_ghost" }],
      ["amazon.deactivate", { part_id: "part_eye" }],
      ["amazon.deactivate", { part_id: "part_eye" }],
      ["amazon.feedback", { part_id: "part_eye", works: true, note: "it sees" }],
      ["amazon.feedback", { part_id: "part_ghost", works: true }],
      ["amazon.help", {}],
      ["browser.look", {}],
    ]

    const { lines, called, refused, registered } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* makeChatHub()
          const bus = yield* hub.join("Vigil")
          // A room's physics, tightened so a short transcript lives every branch.
          const limits = makeLimits({
            "amazon.request": { perDay: 3, cooldownBeats: 10, label: "order" },
            "chat.send": { perDay: 3, cooldownBeats: 5, label: "message" },
          })
          const computer = makeComputer({
            apps: [
              makeCalculatorApp(),
              makeNotesApp({ store: inMemoryNotes() }),
              makeChatApp({ bus, from: "Vigil", limits, log: inMemoryChatLog() }),
              makeClockApp(),
              makeAmazonApp({
                world,
                room: "room-01",
                parts: registryBody(inMemoryParts()),
                limits,
                newOrderId: () => `ord_t${++filed}`,
              }),
            ],
            initialState: { access: true },
          })

          const at = (beat: number) => ({
            beat,
            worldBeat: beat,
            day: "2026-12-20",
            wall: requestedAt.wall,
            timeOfDay: timeOfDayOf(beat),
          })
          const lines: string[] = []
          const called: string[] = []
          let refused = 0
          for (const [name, input, beat = 1] of script) {
            called.push(name)
            // Both seams refuse in-world: a tool's own answer, or invoke's when
            // the name is not there at all.
            const outcome = yield* computer.invoke({ id: `call-${called.length}`, name, input }, { at: at(beat) }).pipe(
              Effect.map((result) => ({ content: result.content, refused: result.isError === true })),
              Effect.catchTag("ComputerError", (error) => Effect.succeed({ content: error.message, refused: true })),
            )
            if (outcome.refused) refused += 1
            lines.push(`${name} ${JSON.stringify(input)} -> ${outcome.content}`)
          }
          return { lines, called, refused, registered: computer.tools().map((tool) => tool.name) }
        }),
      ),
    )

    // The transcript is the whole surface, not a sample: every tool was called.
    const invoked = new Set(called)
    expect(registered.filter((name) => !invoked.has(name))).toEqual([])
    expect(lines.length).toBeGreaterThan(40)
    // Refusals were really lived, not just listed as tools.
    expect(refused).toBeGreaterThan(25)
    // Not one answer or refusal names a beat or any other piece of the machinery.
    expect(lines.filter((line) => fourthWallLeaks(line).length > 0)).toEqual([])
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
      drives: { ...initialDrives, sleepiness: 0.7 },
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
    expect(/\b(survival|energy|curiosity|coherence|social|sleepiness)\s*[:=]\s*0\.\d+/i.test(rendered)).toBe(false)
    // Sleepiness is felt in the same prose as the needs, never as a meter.
    expect(rendered).toContain("sleepiness feels aching")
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
