import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseDarkArgs, parseRoomArgs } from "../../src/dark/cli/options"
import { prepareRoom, roomLayout } from "../../src/dark/rooms/layout"

describe("parseRoomArgs", () => {
  test("with nothing given, starts the default room under world/rooms/<room>/", () => {
    expect(parseRoomArgs({ args: [], env: {} })).toEqual({
      kind: "room",
      options: { roomId: "room-01", worldDir: "world", dataDir: join("world", "rooms", "room-01"), capacity: 100, notes: [] },
    })
  })

  test("room id is configurable and carries its own default room directory", () => {
    expect(parseRoomArgs({ args: ["--room", "room-02"], env: {} })).toEqual({
      kind: "room",
      options: { roomId: "room-02", worldDir: "world", dataDir: join("world", "rooms", "room-02"), capacity: 100, notes: [] },
    })
  })

  test("world and data directories are configurable, with --flag=value accepted", () => {
    expect(
      parseRoomArgs({
        args: ["--room=room-07", "--world=/srv/dark/world", "--data", "/srv/dark/rooms/07"],
        env: {},
      }),
    ).toEqual({
      kind: "room",
      options: {
        roomId: "room-07",
        worldDir: "/srv/dark/world",
        dataDir: "/srv/dark/rooms/07",
        capacity: 100,
        notes: [],
      },
    })
  })

  test("the environment configures a room, and flags win over it", () => {
    const env = {
      DARK_ROOM_ID: "room-env",
      DARK_WORLD_DIR: "/env/world",
      DARK_DATA_DIR: "/env/data",
      DARK_ROOM_CAPACITY: "12",
    }
    expect(parseRoomArgs({ args: [], env })).toEqual({
      kind: "room",
      options: { roomId: "room-env", worldDir: "/env/world", dataDir: "/env/data", capacity: 12, notes: [] },
    })
    expect(parseRoomArgs({ args: ["--room", "room-flag", "--capacity", "3"], env })).toEqual({
      kind: "room",
      options: { roomId: "room-flag", worldDir: "/env/world", dataDir: "/env/data", capacity: 3, notes: [] },
    })
  })

  test("an explicit data flag wins even when only the room id comes from a flag", () => {
    expect(
      parseRoomArgs({
        args: ["--room", "room-flag"],
        env: { DARK_DATA_DIR: "/env/data" },
      }),
    ).toEqual({
      kind: "room",
      options: { roomId: "room-flag", worldDir: "world", dataDir: "/env/data", capacity: 100, notes: [] },
    })
  })

  test("capacity is a positive whole number, from flag or environment", () => {
    for (const bad of ["0", "-1", "1.5", "many", ""]) {
      expect(parseRoomArgs({ args: ["--capacity", bad], env: {} }).kind).toBe("error")
      expect(parseRoomArgs({ args: [], env: { DARK_ROOM_CAPACITY: bad } }).kind).toBe("error")
    }
    const parsed = parseRoomArgs({ args: [], env: { DARK_ROOM_CAPACITY: "250" } })
    if (parsed.kind !== "room") throw new Error("expected a room")
    expect(parsed.options.capacity).toBe(250)
  })

  test.each(["", ".", "..", "a/b", "room 1", "room\\1", "-room"])(
    "rejects %p as a room id: it would escape or confuse its volumes",
    (roomId) => {
      const parsed = parseRoomArgs({ args: ["--room", roomId], env: {} })
      expect(parsed.kind).toBe("error")
    },
  )

  test("rejects an unknown option instead of silently ignoring it", () => {
    expect(parseRoomArgs({ args: ["--bogus", "x"], env: {} })).toEqual({
      kind: "error",
      message: "unknown option: --bogus",
    })
  })

  test("rejects an option that is missing its value", () => {
    expect(parseRoomArgs({ args: ["--room"], env: {} })).toEqual({
      kind: "error",
      message: "option --room needs a value",
    })
    expect(parseRoomArgs({ args: ["--data="], env: {} })).toEqual({
      kind: "error",
      message: "option --data needs a value",
    })
  })

  test("accepts dotted room ids, but not ones too long to be a sensible name", () => {
    expect(parseRoomArgs({ args: ["--room", "room.v1"], env: {} }).kind).toBe("room")
    expect(parseRoomArgs({ args: ["--room", "r".repeat(65)], env: {} }).kind).toBe("error")
  })

  test("--note is repeatable and carries the operator's words", () => {
    const parsed = parseRoomArgs({ args: ["--note", "the lamp arrived", "--note=water the plant"], env: {} })
    if (parsed.kind !== "room") throw new Error("expected a room")
    expect(parsed.options.notes).toEqual(["the lamp arrived", "water the plant"])
  })

  test("--help asks for usage rather than starting a room", () => {
    expect(parseRoomArgs({ args: ["--help"], env: {} }).kind).toBe("help")
    expect(parseRoomArgs({ args: ["-h"], env: {} }).kind).toBe("help")
  })
})

describe("parseDarkArgs", () => {
  test("--max-concurrent-requests bounds SubQ requests across the whole world", () => {
    const parsed = parseDarkArgs({ args: ["--max-concurrent-requests", "8"], env: {} })
    if (parsed.kind !== "dark") throw new Error("expected the world")
    expect(parsed.options.maxConcurrentRequests).toBe(8)

    const fromEnv = parseDarkArgs({ args: [], env: { DARK_MAX_CONCURRENT_REQUESTS: "3" } })
    if (fromEnv.kind !== "dark") throw new Error("expected the world")
    expect(fromEnv.options.maxConcurrentRequests).toBe(3)

    // The flag wins over the environment.
    const both = parseDarkArgs({ args: ["--max-concurrent-requests=2"], env: { DARK_MAX_CONCURRENT_REQUESTS: "3" } })
    if (both.kind !== "dark") throw new Error("expected the world")
    expect(both.options.maxConcurrentRequests).toBe(2)

    // A world with no setting still has a bounded default.
    const defaulted = parseDarkArgs({ args: [], env: {} })
    if (defaulted.kind !== "dark") throw new Error("expected the world")
    expect(defaulted.options.maxConcurrentRequests).toBe(32)

    for (const bad of ["0", "-1", "1.5", "many", ""]) {
      expect(parseDarkArgs({ args: ["--max-concurrent-requests", bad], env: {} }).kind).toBe("error")
      expect(parseDarkArgs({ args: [], env: { DARK_MAX_CONCURRENT_REQUESTS: bad } }).kind).toBe("error")
    }
  })
})

describe("roomLayout", () => {
  test("a room owns its order and inventory shelves and its mind", () => {
    const layout = roomLayout({ roomId: "room-03", worldDir: "/w", dataDir: "/d", capacity: 100 }, "/cwd")
    expect(layout).toEqual({
      id: "room-03",
      capacity: 100,
      world: "/w",
      roomDir: join("/w", "rooms", "room-03"),
      orders: join("/w", "rooms", "room-03", "orders"),
      inventory: join("/w", "rooms", "room-03", "inventory"),
      data: "/d",
      database: join("/d", "vigil.db"),
      logs: join("/d", "logs"),
    })
  })

  test("relative directories resolve against the directory the room was started from", () => {
    const layout = roomLayout(
      { roomId: "room-01", worldDir: "world", dataDir: join("world", "rooms", "room-01"), capacity: 100 },
      "/srv/dark",
    )
    expect(layout.world).toBe("/srv/dark/world")
    expect(layout.data).toBe("/srv/dark/world/rooms/room-01")
    expect(layout.orders).toBe("/srv/dark/world/rooms/room-01/orders")
    expect(layout.database).toBe("/srv/dark/world/rooms/room-01/vigil.db")
  })
})

describe("prepareRoom", () => {
  test("creates the world shelves and the room's data directory before it boots", () => {
    const root = mkdtempSync(join(tmpdir(), "dark-room-"))
    try {
      const layout = prepareRoom(
        { roomId: "room-09", worldDir: join(root, "world"), dataDir: join(root, "data"), capacity: 100 },
        root,
      )

      expect(statSync(layout.orders).isDirectory()).toBe(true)
      expect(statSync(layout.inventory).isDirectory()).toBe(true)
      expect(statSync(layout.data).isDirectory()).toBe(true)

      // Idempotent: booting the same room again is a no-op, not an error.
      expect(
        prepareRoom(
          { roomId: "room-09", worldDir: join(root, "world"), dataDir: join(root, "data"), capacity: 100 },
          root,
        ),
      ).toEqual(layout)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a room shelf that escapes the room is refused at boot", () => {
    const root = mkdtempSync(join(tmpdir(), "dark-room-"))
    try {
      const world = join(root, "world")
      const roomDir = join(world, "rooms", "room-09")
      mkdirSync(roomDir, { recursive: true })
      const outside = join(root, "outside")
      mkdirSync(outside)
      symlinkSync(outside, join(roomDir, "orders"), "dir")

      expect(() =>
        prepareRoom({ roomId: "room-09", worldDir: world, dataDir: join(root, "data"), capacity: 100 }, root),
      ).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
