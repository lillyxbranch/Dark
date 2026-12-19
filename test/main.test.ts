import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startProcess, type RoomProcess } from "./support/room-process"

const MAIN = join(import.meta.dir, "..", "src", "main.ts")

/** Runs the real room process, with its own XDG roots inside `root`. */
const startRoom = (root: string, args: readonly string[], env: Record<string, string> = {}): RoomProcess =>
  startProcess({
    cmd: [process.execPath, "run", MAIN, ...args],
    cwd: root,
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
      const { code, stdout, stderr } = await room.stop("SIGINT")

      // A graceful stop exits 0: SIGINT is how the daemon is meant to end.
      expect(code).toBe(0)
      expect(stdout).toContain('"type":"vigil.shutdown"')
      expect(stderr).toContain("vigil.shutdown")
      expect(stdout).not.toContain('"type":"error"')
      // With no arguments the default room made its default volumes.
      expect(existsSync(join(root, "world", "orders", "room-01"))).toBe(true)
      expect(existsSync(join(root, "data", "room-01", "vigil.db"))).toBe(true)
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

      // The room announced itself and its volumes.
      expect(room.stdout()).toContain('"type":"vigil.room"')
      expect(room.stdout()).toContain('"room":"room-a"')
      // Its shelves in the world, its own volume, its mind.
      expect(existsSync(join(root, "world", "orders", "room-a"))).toBe(true)
      expect(existsSync(join(root, "world", "inventory", "room-a"))).toBe(true)
      expect(existsSync(join(root, "rooms", "a", "vigil.db"))).toBe(true)

      const { code, stdout, stderr } = await room.stop("SIGTERM")

      // A graceful stop is not an error: finalizers ran, the room said goodbye.
      expect(code).toBe(0)
      expect(stdout).toContain('"type":"vigil.shutdown"')
      expect(stderr).toContain("vigil.shutdown")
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

      expect(first.stdout()).toContain('"room":"room-01"')
      expect(second.stdout()).toContain('"room":"room-02"')

      for (const [room, id] of [
        ["01", "room-01"],
        ["02", "room-02"],
      ] as const) {
        expect(existsSync(join(world, "orders", id))).toBe(true)
        expect(existsSync(join(root, "rooms", room, "vigil.db"))).toBe(true)
      }

      const [a, b] = await Promise.all([first.stop("SIGINT"), second.stop("SIGINT")])
      expect(a.code).toBe(0)
      expect(b.code).toBe(0)
      expect(a.stdout).toContain('"type":"vigil.shutdown"')
      expect(b.stdout).toContain('"type":"vigil.shutdown"')
    } finally {
      first.proc.kill("SIGKILL")
      second.proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 240_000 },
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
