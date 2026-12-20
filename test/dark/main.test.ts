import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { startProcess, type RoomProcess } from "../support/room-process"

const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts")

/** The room's data directory as the args select it (the runner's default otherwise). */
const dataDirOf = (root: string, args: readonly string[]): string => {
  const index = args.indexOf("--data")
  const given = index >= 0 ? args[index + 1] : undefined
  if (given === undefined) return join(root, "world", "rooms", "room-01")
  return isAbsolute(given) ? given : join(root, given)
}

/** Runs the real room process, with its own XDG roots inside `root`. */
const startRoom = (root: string, args: readonly string[], env: Record<string, string> = {}): RoomProcess =>
  startProcess({
    cmd: [process.execPath, "run", MAIN, ...args],
    cwd: root,
    logFile: join(dataDirOf(root, args), "logs", "events.jsonl"),
    env: {
      ...process.env,
      // The room's first beat runs at once: with no key it fails fast and
      // offline instead of calling the real API from a test.
      SUBQ_API_KEY_ALT: "",
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      ...env,
    },
  })

test(
  "SIGINT interrupts the daemon cleanly: finalizers run and it exits like a signal",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-sigint-"))
    const room = startRoom(root, [])
    try {
      await room.waitFor('"type":"vigil.ready"')
      const { code, stderr } = await room.stop("SIGINT")

      // A graceful stop exits 0: SIGINT is how the daemon is meant to end.
      expect(code).toBe(0)
      expect(room.log()).toContain('"type":"vigil.shutdown"')
      expect(stderr).toContain("shutdown")
      expect(room.log()).not.toContain('"type":"error"')
      // With no arguments the default room made its default volumes.
      expect(existsSync(join(root, "world", "rooms", "room-01", "orders"))).toBe(true)
      expect(existsSync(join(root, "world", "rooms", "room-01", "vigil.db"))).toBe(true)
      expect(existsSync(join(root, "world", "rooms", "room-01", "logs", "events.jsonl"))).toBe(true)
    } finally {
      room.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 240_000 },
)

test(
  "starts a room with its world and data directories, and SIGTERM stops it gracefully",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-room-process-"))
    const room = startRoom(root, ["--room", "room-a", "--world", join(root, "world"), "--data", join(root, "rooms", "a")])

    try {
      await room.waitFor('"type":"vigil.ready"')

      // The room announced itself and its volumes in the mind's log.
      expect(room.log()).toContain('"type":"vigil.room"')
      expect(room.log()).toContain('"room":"room-a"')
      // Its shelves in the world, its own volume, its mind.
      expect(existsSync(join(root, "world", "rooms", "room-a", "orders"))).toBe(true)
      expect(existsSync(join(root, "world", "rooms", "room-a", "inventory"))).toBe(true)
      expect(existsSync(join(root, "rooms", "a", "vigil.db"))).toBe(true)

      const { code, stderr } = await room.stop("SIGTERM")

      // A graceful stop is not an error: finalizers ran, the room said goodbye.
      expect(code).toBe(0)
      expect(room.log()).toContain('"type":"vigil.shutdown"')
      expect(stderr).toContain("shutdown")
    } finally {
      room.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 240_000 },
)

test(
  "two rooms run side by side with separate ids and volumes",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-two-rooms-"))
    const world = join(root, "world")
    const first = startRoom(root, ["--room", "room-01", "--world", world, "--data", join(root, "rooms", "01")])
    const second = startRoom(root, ["--room", "room-02", "--world", world, "--data", join(root, "rooms", "02")])

    try {
      await Promise.all([first.waitFor('"type":"vigil.ready"'), second.waitFor('"type":"vigil.ready"')])

      expect(first.log()).toContain('"room":"room-01"')
      expect(second.log()).toContain('"room":"room-02"')

      for (const [room, id] of [
        ["01", "room-01"],
        ["02", "room-02"],
      ] as const) {
        expect(existsSync(join(world, "rooms", id, "orders"))).toBe(true)
        expect(existsSync(join(root, "rooms", room, "vigil.db"))).toBe(true)
      }

      const [a, b] = await Promise.all([first.stop("SIGINT"), second.stop("SIGINT")])
      expect(a.code).toBe(0)
      expect(b.code).toBe(0)
      expect(first.log()).toContain('"type":"vigil.shutdown"')
      expect(second.log()).toContain('"type":"vigil.shutdown"')
    } finally {
      first.proc.kill("SIGKILL")
      second.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 240_000 },
)

test(
  "booting more rooms than capacity is refused as a usage error, before anything is created",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-over-capacity-"))
    const room = startRoom(root, ["--rooms", "room-a,room-b,room-c", "--capacity", "2", "--no-amazon"])
    try {
      const { code, stderr } = await room.finish()
      expect(code).toBe(2)
      expect(stderr).toContain("capacity 2")
      expect(existsSync(join(root, "world"))).toBe(false)
    } finally {
      room.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 60_000 },
)

test(
  "an invalid room id is refused before anything is created",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-bad-room-"))
    const room = startRoom(root, ["--room", "../escape"])
    try {
      const { code, stderr } = await room.finish()
      expect(code).not.toBe(0)
      expect(stderr).toContain("invalid room id")
      expect(existsSync(join(root, "world"))).toBe(false)
    } finally {
      room.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 60_000 },
)
