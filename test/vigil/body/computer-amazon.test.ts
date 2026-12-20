import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, ToolResult } from "../../../src/vigil/body/computer/app"
import { fileAmazonWorld, makeAmazonApp, type OrderFile } from "../../../src/vigil/body/computer/apps/amazon"
import { inMemoryParts, registryBody } from "../../../src/vigil/body/parts/loader"
import type { PartsBody } from "../../../src/vigil/body/parts/loader"
import { makeLimits } from "../../../src/vigil/body/computer/limits"

const ROOM = "room-07"
const dirs: string[] = []

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "dark-amazon-"))
  dirs.push(root)
  const ordersDir = join(root, "orders", ROOM)
  const inventoryDir = join(root, "inventory", ROOM)
  mkdirSync(ordersDir, { recursive: true })
  mkdirSync(inventoryDir, { recursive: true })
  return { root, ordersDir, inventoryDir, world: fileAmazonWorld({ ordersDir, inventoryDir }) }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const context = (beat = 1): ToolContext => ({
  at: { beat, worldBeat: beat, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" },
})

const limits = (overrides = {}) =>
  makeLimits({
    "amazon.request": { perDay: 3, cooldownBeats: 10, label: "orders" },
    ...overrides,
  })

const call = async (app: ReturnType<typeof makeAmazonApp>, name: string, input: unknown, at = context()): Promise<ToolResult> => {
  const tool = app.tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name} is missing`)
  return Effect.runPromise(tool.handler(input, at))
}

const orderFiles = (ordersDir: string): string[] =>
  readdirSync(ordersDir).filter((file) => file.endsWith(".json") && !file.includes(".status.") && !file.includes(".cancel."))

describe("amazon: what the world offers me", () => {
  test("requesting a part writes an order file the builder can read", async () => {
    const { ordersDir, world: amazonWorld } = world()
    let next = 0
    const amazon = makeAmazonApp({
      world: amazonWorld,
      room: ROOM,
      parts: registryBody(inMemoryParts()),
      limits: limits(),
      newOrderId: () => `ord_test${++next}`,
    })

    const result = await call(amazon, "amazon.request", {
      kind: "hand",
      name: "extra_hand",
      purpose: "a second pair of hands for notes",
      rationale: "my curiosity wants more reach",
      priority: "high",
    })

    expect(result.isError).toBeUndefined()
    expect(result.content).toContain("ord_test1")
    const files = orderFiles(ordersDir)
    expect(files).toEqual(["ord_test1.json"])
    const order = JSON.parse(await Bun.file(join(ordersDir, files[0] as string)).text()) as Record<string, unknown>
    expect(order.id).toBe("ord_test1")
    expect(order.room).toBe(ROOM)
    expect(order.kind).toBe("actuator")
    expect(order.name).toBe("extra_hand")
    expect(order.priority).toBe("high")
    expect((order.requested_at as Record<string, unknown>).local_beat).toBe(1)
  })

  test("an order id is a sortable v7 uuid under the ord_ prefix", async () => {
    const { ordersDir, world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits() })
    const spec = { kind: "sense", name: "ear", purpose: "to hear" }

    await call(amazon, "amazon.request", spec, context(1))
    await call(amazon, "amazon.request", spec, context(11))

    const ids = orderFiles(ordersDir)
      .map((file) => file.replace(/\.json$/, ""))
      .sort()
    expect(ids).toHaveLength(2)
    for (const id of ids) {
      expect(id).toMatch(/^ord_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    }
    // v7 uuids are monotonic: generated later means sorted later.
    expect((ids[0] as string) < (ids[1] as string)).toBe(true)
  })

  test("orders and inventory are read by pattern, ignoring everything else", async () => {
    const { ordersDir, inventoryDir, world: amazonWorld } = world()
    writeFileSync(join(ordersDir, "ord_1.json"), JSON.stringify({ id: "ord_1", name: "eye" }))
    writeFileSync(join(ordersDir, "ord_1.status.json"), JSON.stringify({ status: "accepted" }))
    writeFileSync(join(ordersDir, "ord_1.cancel.json"), JSON.stringify({ order_id: "ord_1" }))
    writeFileSync(join(ordersDir, "notes.txt"), "not an order")
    mkdirSync(join(inventoryDir, "part_eye"), { recursive: true })
    writeFileSync(join(inventoryDir, "part_eye", "part.json"), JSON.stringify({ id: "part_eye", name: "weather_eye", kind: "sense" }))
    mkdirSync(join(inventoryDir, "not_a_part"))

    const entries = amazonWorld.listOrders()
    expect(entries.map((entry) => entry.order.id)).toEqual(["ord_1"])
    expect(entries[0]?.status?.status).toBe("accepted")
    expect(entries[0]?.cancelled).toBe(true)
    expect(amazonWorld.listInventory().map((manifest) => manifest.id)).toEqual(["part_eye"])
  })

  test("an order id is one safe segment: a path is refused", () => {
    const { ordersDir, world: amazonWorld } = world()
    const at = { world_beat: 1, local_beat: 1, wall: "2026-12-19T12:00:00.000Z" }
    const order = (id: string): OrderFile =>
      ({ id, room: ROOM, kind: "sense", name: "ear", purpose: "to hear", priority: "normal", requested_at: at }) as OrderFile

    for (const id of ["../../etc", "ord_../../etc", "ord_a/b", "not_an_order"]) {
      expect(() => amazonWorld.writeOrder(order(id))).toThrow()
    }
    expect(() => amazonWorld.writeCancel({ order_id: "../../etc", requested_at: at })).toThrow()
    expect(readdirSync(ordersDir)).toEqual([])
  })

  test("an order whose id is not a safe segment is not read", () => {
    const { ordersDir, world: amazonWorld } = world()
    writeFileSync(join(ordersDir, "ord_bad.json"), JSON.stringify({ id: "../escape", name: "evil" }))
    writeFileSync(join(ordersDir, "..", "escape.status.json"), JSON.stringify({ status: "accepted" }))

    expect(amazonWorld.listOrders()).toEqual([])
  })

  test("a symlink out of the room is not followed", () => {
    const { root, ordersDir, inventoryDir, world: amazonWorld } = world()
    const outside = join(root, "outside")
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, "ord_link.json"), JSON.stringify({ id: "ord_link", name: "evil" }))
    writeFileSync(join(outside, "part.json"), JSON.stringify({ id: "part_evil", name: "evil", kind: "sense" }))
    symlinkSync(join(outside, "ord_link.json"), join(ordersDir, "ord_link.json"), "file")
    symlinkSync(outside, join(inventoryDir, "part_evil"), "dir")

    expect(amazonWorld.listOrders()).toEqual([])
    expect(amazonWorld.listInventory()).toEqual([])
  })

  test("a write through a symlinked directory is refused", () => {
    const { root, ordersDir, world: amazonWorld } = world()
    const outside = join(root, "outside")
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(ordersDir, "feedback"), "dir")

    expect(() =>
      amazonWorld.writeFeedback({
        part_id: "part_eye",
        works: true,
        note: "",
        at: { world_beat: 1, local_beat: 1, wall: "2026-12-19T12:00:00.000Z" },
      }),
    ).toThrow()
    expect(readdirSync(outside)).toEqual([])
  })

  test("the app refuses ids that are not safe segments", async () => {
    const { world: amazonWorld } = world()
    const amazon = makeAmazonApp({
      world: amazonWorld,
      room: ROOM,
      parts: registryBody(inMemoryParts()),
      limits: limits(),
      newOrderId: () => "ord_../escape",
    })

    expect((await call(amazon, "amazon.request", { kind: "sense", name: "ear", purpose: "to hear" })).isError).toBe(true)
    expect((await call(amazon, "amazon.cancel", { order_id: "../../etc" })).isError).toBe(true)
    expect((await call(amazon, "amazon.feedback", { part_id: "../../etc", works: true })).isError).toBe(true)
  })

  test("an inadmissible kind or an unnamed part is refused in plain words", async () => {
    const { world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits() })

    expect((await call(amazon, "amazon.request", { kind: "shell", name: "escape", purpose: "get out" })).isError).toBe(true)
    expect((await call(amazon, "amazon.request", { kind: "sense", purpose: "no name" })).isError).toBe(true)
    expect((await call(amazon, "amazon.request", { kind: "sense", name: "eyes" })).isError).toBe(true)
  })

  test("orders shows what I asked for and what the builder said", async () => {
    const { ordersDir, world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits(), newOrderId: () => "ord_a" })
    await call(amazon, "amazon.request", { kind: "sense", name: "weather_eye", purpose: "to see the sky" })
    writeFileSync(
      join(ordersDir, "ord_a.status.json"),
      JSON.stringify({ status: "accepted", by: "builder", note: "can be built", history: [] }),
    )

    const orders = await call(amazon, "amazon.orders", {})
    expect(orders.content).toContain("ord_a")
    expect(orders.content).toContain("weather_eye")
    expect(orders.content).toContain("preparing")
    expect(orders.content).toContain("can be built")
  })

  test("cancelling an order asks the builder to stop; a delivered one cannot be cancelled", async () => {
    const { ordersDir, world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits(), newOrderId: () => "ord_b" })
    await call(amazon, "amazon.request", { kind: "sense", name: "ear", purpose: "to hear" })

    expect((await call(amazon, "amazon.cancel", { order_id: "ord_b" })).isError).toBeUndefined()
    expect(readdirSync(ordersDir)).toContain("ord_b.cancel.json")

    writeFileSync(join(ordersDir, "ord_b.status.json"), JSON.stringify({ status: "delivered", part_id: "part_b" }))
    expect((await call(amazon, "amazon.cancel", { order_id: "ord_b" })).isError).toBe(true)
    expect((await call(amazon, "amazon.cancel", { order_id: "ord_nope" })).isError).toBe(true)
  })

  test("inventory shows what the world delivered and which parts I wear", async () => {
    const { inventoryDir, world: amazonWorld } = world()
    mkdirSync(join(inventoryDir, "part_eye"), { recursive: true })
    writeFileSync(join(inventoryDir, "part_eye", "part.json"), JSON.stringify({ id: "part_eye", name: "weather_eye", kind: "sense" }))
    const parts = inMemoryParts()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(parts), limits: limits() })

    const before = await call(amazon, "amazon.inventory", {})
    expect(before.content).toContain("weather_eye")
    expect(before.content).toContain("part_eye")

    expect((await call(amazon, "amazon.activate", { part_id: "part_eye" })).isError).toBeUndefined()
    expect(parts.get("part_eye")?.active).toBe(true)
    expect((await call(amazon, "amazon.inventory", {})).content).toContain("active")

    expect((await call(amazon, "amazon.deactivate", { part_id: "part_eye" })).isError).toBeUndefined()
    expect(parts.get("part_eye")?.active).toBe(false)
  })

  test("a part that was never delivered cannot be worn, and the active body is bounded", async () => {
    const { inventoryDir, world: amazonWorld } = world()
    for (const id of ["part_a", "part_b"]) {
      mkdirSync(join(inventoryDir, id), { recursive: true })
      writeFileSync(join(inventoryDir, id, "part.json"), JSON.stringify({ id, name: id, kind: "sense" }))
    }
    const parts = inMemoryParts()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(parts), limits: limits(), maxActiveParts: 1 })

    expect((await call(amazon, "amazon.activate", { part_id: "part_ghost" })).isError).toBe(true)
    expect((await call(amazon, "amazon.activate", { part_id: "part_a" })).isError).toBeUndefined()
    const second = await call(amazon, "amazon.activate", { part_id: "part_b" })
    expect(second.isError).toBe(true)
    expect(second.content).toContain("1")
  })

  test("two interleaved activations cannot both take the last slot", async () => {
    const { inventoryDir, world: amazonWorld } = world()
    for (const id of ["part_a", "part_b"]) {
      mkdirSync(join(inventoryDir, id), { recursive: true })
      writeFileSync(join(inventoryDir, id, "part.json"), JSON.stringify({ id, name: id, kind: "sense" }))
    }
    const registry = inMemoryParts()
    const base = registryBody(registry)
    // Attaching a real part yields while it loads; the cap must hold across that gap.
    const yieldingBody: PartsBody = {
      ...base,
      activate: (partId, at) => Effect.yieldNow.pipe(Effect.andThen(base.activate(partId, at))),
    }
    const amazon = makeAmazonApp({
      world: amazonWorld,
      room: ROOM,
      parts: yieldingBody,
      limits: limits(),
      maxActiveParts: 1,
    })
    const tool = amazon.tools.find((entry) => entry.name === "amazon.activate")
    if (tool === undefined) throw new Error("amazon.activate is missing")
    const activate = (partId: string) => tool.handler({ part_id: partId }, context())

    const results = await Effect.runPromise(
      Effect.all([activate("part_a"), activate("part_b")], { concurrency: "unbounded" }),
    )

    expect(results.filter((result) => result.isError === undefined)).toHaveLength(1)
    expect(registry.all().filter((record) => record.active)).toHaveLength(1)
  })

  test("feedback about a delivered part is written down", async () => {
    const { ordersDir, inventoryDir, world: amazonWorld } = world()
    mkdirSync(join(inventoryDir, "part_x"), { recursive: true })
    writeFileSync(join(inventoryDir, "part_x", "part.json"), JSON.stringify({ id: "part_x", name: "nose", kind: "sense" }))
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits() })

    const result = await call(amazon, "amazon.feedback", { part_id: "part_x", works: false, note: "it smells nothing" })
    expect(result.isError).toBeUndefined()
    const feedback = readdirSync(join(ordersDir, "feedback"))
    expect(feedback).toHaveLength(1)
  })

  test("an order beyond the field caps is refused in plain words and never filed", async () => {
    const { ordersDir, world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits() })
    const request = (spec: Record<string, unknown>) => call(amazon, "amazon.request", { kind: "sense", ...spec })

    expect((await request({ name: "n".repeat(65), purpose: "see" })).isError).toBe(true)
    expect((await request({ name: "eye", purpose: "p".repeat(1_001) })).isError).toBe(true)
    expect((await request({ name: "eye", purpose: "see", rationale: "r".repeat(1_001) })).isError).toBe(true)
    expect(
      (await request({ name: "eye", purpose: "see", inputs: Array.from({ length: 17 }, (_, index) => `in${index}`) })).isError,
    ).toBe(true)
    expect((await request({ name: "eye", purpose: "see", outputs: ["x".repeat(129)] })).isError).toBe(true)

    expect(orderFiles(ordersDir)).toEqual([])
  })

  test("an order exactly at the caps is accepted", async () => {
    const { ordersDir, world: amazonWorld } = world()
    const amazon = makeAmazonApp({
      world: amazonWorld,
      room: ROOM,
      parts: registryBody(inMemoryParts()),
      limits: limits({ "amazon.request": { perDay: 10, cooldownBeats: 10, label: "orders" } }),
    })

    const result = await call(amazon, "amazon.request", {
      kind: "sense",
      name: `a${"n".repeat(63)}`,
      purpose: "p".repeat(1_000),
      rationale: "r".repeat(1_000),
      inputs: Array.from({ length: 16 }, () => "i".repeat(128)),
      outputs: Array.from({ length: 16 }, () => "o".repeat(128)),
    })

    expect(result.isError).toBeUndefined()
    expect(orderFiles(ordersDir)).toHaveLength(1)
  })

  test("orders are quota-limited, cooled down and capped while pending", async () => {
    const { world: amazonWorld } = world()
    const amazon = makeAmazonApp({
      world: amazonWorld,
      room: ROOM,
      parts: registryBody(inMemoryParts()),
      limits: limits(),
      maxPending: 2,
    })
    const request = (beat: number) =>
      call(amazon, "amazon.request", { kind: "sense", name: `s${beat}`, purpose: "something" }, context(beat))

    expect((await request(1)).isError).toBeUndefined()
    // Same beat: burst refused.
    expect((await request(1)).isError).toBe(true)
    // Cooldown of 10 beats.
    expect((await request(5)).isError).toBe(true)
    expect((await request(11)).isError).toBeUndefined()
    // Two are pending now: the cap refuses the third even though the day is not spent.
    const third = await request(21)
    expect(third.isError).toBe(true)
    expect(third.content).toContain("pending")
  })

  test("help explains every amazon action", async () => {
    const { world: amazonWorld } = world()
    const amazon = makeAmazonApp({ world: amazonWorld, room: ROOM, parts: registryBody(inMemoryParts()), limits: limits() })
    const help = await call(amazon, "amazon.help", {})
    for (const action of ["request", "orders", "cancel", "inventory", "activate", "deactivate", "feedback"]) {
      expect(help.content).toContain(`amazon.${action}`)
    }
  })
})
