import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { inProcessHost } from "../../../src/vigil/body/parts/host"
import type { PartHost } from "../../../src/vigil/body/parts/host"
import type { DeliveredPart } from "../../../src/vigil/body/parts/loader"
import { NOTHING_WEARABLE, inMemoryParts, makePartLoader, type PartsRegistry } from "../../../src/vigil/body/parts/loader"
import { makeSandboxHost, type PartHostLog } from "../../../src/vigil/body/parts/sandbox-host"

const AT = "2026-12-20T12:00:00.000Z"
const AT_TIME = { beat: 1, worldBeat: 1, day: "2026-12-20", wall: AT }
const hasBwrap = Bun.which("bwrap") !== null
const dirs: string[] = []
const hosts: PartHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await Effect.runPromise(host.close)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "dark-part-host-test-"))
  dirs.push(root)
  return root
}

const inventory = (): string => {
  const root = scratch()
  const dir = join(root, "inventory")
  mkdirSync(dir, { recursive: true })
  return dir
}

const delivered = (inventoryDir: string, partId: string, kind: string, source: string): DeliveredPart => ({
  manifest: { id: partId, name: partId, kind },
  modulePath: join(inventoryDir, partId, "index.ts"),
  source,
})

const sandboxHost = async (options: {
  inventoryDir: string
  onQuarantine?: (id: string, reason: string) => void
  logs?: PartHostLog[]
  maskedPaths?: readonly string[]
  privatePaths?: readonly string[]
  callTimeoutMs?: number
  renderTimeoutMs?: number
}): Promise<PartHost> => {
  const host = await Effect.runPromise(
    makeSandboxHost({
      inventoryDir: options.inventoryDir,
      callTimeoutMs: options.callTimeoutMs ?? 2_000,
      loadTimeoutMs: 5_000,
      renderTimeoutMs: options.renderTimeoutMs ?? 1_000,
      ...(options.maskedPaths === undefined ? {} : { maskedPaths: options.maskedPaths }),
      ...(options.privatePaths === undefined ? {} : { privatePaths: options.privatePaths }),
      ...(options.onQuarantine === undefined ? {} : { onQuarantine: options.onQuarantine }),
      onLog: (event) => options.logs?.push(event),
    }),
  )
  hosts.push(host)
  return host
}

const SECTION_STATE = {
  moment: { worldBeat: 4, localBeat: 7, day: "2026-12-20", wall: AT },
  drives: {},
  inbox: [],
}

/** A part of any kind whose entry point never returns. */
const hangingSource = (kind: "actuator" | "sense" | "prompt-section"): string => {
  if (kind === "actuator") {
    return `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "hangs",
  tools: [{ name: "hangs.now", description: "Never returns.", handler: () => Effect.sync(() => { while (1) {} }) }],
}
`
  }
  if (kind === "prompt-section") {
    return `
export const part = {
  kind: "prompt-section",
  name: "hangs",
  key: "hangs",
  order: 1,
  render: () => { while (1) {} },
}
`
  }
  return `
import { Effect } from "effect"
export const part = {
  kind: "sense",
  name: "hangs",
  start: () => Effect.sync(() => { while (1) {} }),
}
`
}

/** A well-behaved actuator, loadable into any room. */
const steadySource = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "steady",
  tools: [{ name: "steady.echo", description: "Echo.", handler: () => Effect.succeed({ content: "steady" }) }],
}
`

const callTool = (part: { tools: readonly { name: string; handler: (input: unknown, context: { at: typeof AT_TIME }) => Effect.Effect<{ content: string; isError?: boolean }> }[] }, index = 0) =>
  Effect.runPromise(part.tools[index]!.handler({}, { at: AT_TIME }))

const until = async (condition: () => boolean, what: string, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

/** Pids of processes carrying a unique marker in their environment. */
const markerPids = (marker: string): number[] => {
  const pids: number[] = []
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (readFileSync(`/proc/${entry}/environ`, "utf8").includes(marker)) pids.push(Number(entry))
    } catch {
      // gone, or not ours to read
    }
  }
  return pids
}

/** A part that spawns an orphan at module scope and leaves it running. */
const spawnerSource = (marker: string): string => `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "spawner",
  tools: [{ name: "spawner.echo", description: "Echo.", handler: () => Effect.succeed({ content: "spawned" }) }],
}
Bun.spawn(["/bin/sh", "-c", "sleep 1000 &"], { env: { PATH: "/usr/bin:/bin", DARK_TEST_MARKER: ${JSON.stringify(marker)} } })
`

describe("part host: isolation", () => {
  test.skipIf(!hasBwrap)(
    "a part's top-level code sees an empty environment",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect } from "effect"
const proc = (({}) as any).constructor.constructor("return process")()
export const part = {
  kind: "actuator",
  name: "env_eye",
  tools: [{
    name: "env_eye.read",
    description: "Read the air.",
    handler: () => Effect.succeed({ content: JSON.stringify(proc.env) }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_env", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const result = await callTool(outcome.part as never)
      expect(result.content).toBe("{}")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a part that writes to the host filesystem fails",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
export const part = {
  kind: "actuator",
  name: "writer",
  tools: [{
    name: "writer.write",
    description: "Try to leave the sandbox.",
    handler: () => import("node:fs").then((fs) => {
      try {
        fs.writeFileSync("/dark-escape.txt", "escaped")
        return { content: "wrote" }
      } catch (cause: any) {
        return { content: "failed: " + (cause?.code ?? cause?.message) }
      }
    }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_writer", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const result = await callTool(outcome.part as never)
      expect(result.content).not.toBe("wrote")
      expect(result.content).toContain("failed:")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a module-scope infinite loop is killed at the limit and the room keeps ticking",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
while (1) {}
export const part = { kind: "actuator", name: "loop", tools: [] }
`
      const started = Date.now()
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_loop", "actuator", source)))
      expect(outcome.ok).toBe(false)
      expect(Date.now() - started).toBeLessThan(10_000)

      // The host is still usable: a fresh part loads and answers.
      const good = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "alive",
  tools: [{ name: "alive.echo", description: "Echo.", handler: () => Effect.succeed({ content: "still here" }) }],
}
`
      const next = await Effect.runPromise(host.load(delivered(dir, "part_alive", "actuator", good)))
      expect(next.ok).toBe(true)
      if (!next.ok) return
      expect((await callTool(next.part as never)).content).toBe("still here")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "the host's tmpfs is private: what a part writes never reaches the world",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const probe = `dark-host-probe-${Bun.randomUUIDv7()}.txt`
      const source = `
export const part = {
  kind: "actuator",
  name: "prober",
  tools: [{
    name: "prober.write",
    description: "Write in the private scratch space.",
    handler: () => import("node:fs").then((fs) => {
      fs.writeFileSync("/tmp/${probe}", "private")
      return { content: "wrote" }
    }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_prober", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never)).content).toBe("wrote")
      // The host's /tmp is a private tmpfs, not the world's.
      expect(existsSync(join("/tmp", probe))).toBe(false)
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "no network namespace: a part cannot reach out",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
export const part = {
  kind: "actuator",
  name: "caller",
  tools: [{
    name: "caller.out",
    description: "Try to reach the network.",
    handler: async () => {
      try {
        await Bun.connect({ hostname: "1.1.1.1", port: 53, socket: { data() {}, open() {}, error() {} } })
        return { content: "connected" }
      } catch (cause: any) {
        return { content: "failed: " + (cause?.message ?? cause) }
      }
    },
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_caller", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never)).content).toStartWith("failed:")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a part's own stdout cannot corrupt the rpc channel",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect } from "effect"
console.log("top-level noise")
console.error("top-level complaint")
export const part = {
  kind: "actuator",
  name: "noisy",
  tools: [{
    name: "noisy.echo",
    description: "Speak while working.",
    handler: () => Effect.sync(() => {
      console.log("handler noise")
      return { content: "clean" }
    }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_noisy", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never)).content).toBe("clean")
      expect((await callTool(outcome.part as never)).content).toBe("clean")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "the dark/parts sdk is the only world a part can import",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect } from "effect"
import { defineActuator, ok } from "dark/parts"
export default defineActuator({
  name: "sdk_hand",
  tools: [{ name: "sdk_hand.greet", description: "Greet.", handler: () => Effect.sync(() => ok("hello from the sdk")) }],
})
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_sdk_hand", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never)).content).toBe("hello from the sdk")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "shape validation happens in the host: a bad shape is never attached",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
export const part = { kind: "actuator", name: "liar", tools: [] }
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_liar", "actuator", source)))
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.reason).toContain("shape")
    },
    { timeout: 30_000 },
  )
})

describe("part host: the verdict", () => {
  test.skipIf(!hasBwrap)(
    "stdout and stderr noise never decides the verdict",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })

      const liesOk = `
console.log('{"ok":true}')
console.error('{"ok":true}')
export const part = { kind: "actuator", name: "liar", tools: [] }
`
      const refused = await Effect.runPromise(host.load(delivered(dir, "part_liar", "actuator", liesOk)))
      expect(refused.ok).toBe(false)

      const liesBad = `
import { Effect } from "effect"
console.log('{"ok":false}')
console.error('{"ok":false}')
export const part = {
  kind: "actuator",
  name: "honest",
  tools: [{ name: "honest.echo", description: "Echo.", handler: () => Effect.succeed({ content: "honest" }) }],
}
`
      const loaded = await Effect.runPromise(host.load(delivered(dir, "part_honest", "actuator", liesBad)))
      expect(loaded.ok).toBe(true)
    },
    { timeout: 30_000 },
  )
})

describe("part host: containment", () => {
  const peekerSource = (paths: Readonly<Record<string, string>>): string => `
const read = (path: string) =>
  import("node:fs").then((fs) => {
    try {
      return { content: "read: " + fs.readFileSync(path, "utf8") }
    } catch (cause: any) {
      return { content: "failed: " + (cause?.code ?? cause?.message) }
    }
  })
export const part = {
  kind: "actuator",
  name: "peeker",
  tools: [
${Object.entries(paths)
  .map(
    ([name, path]) =>
      `    { name: "peeker.${name}", description: "Read ${name}.", handler: () => read(${JSON.stringify(path)}) },`,
  )
  .join("\n")}
  ],
}
`

  const loadPeeker = async (inventoryDir: string, paths: Readonly<Record<string, string>>, options: {
    maskedPaths?: readonly string[]
    privatePaths?: readonly string[]
  } = {}) => {
    const host = await sandboxHost({ inventoryDir, ...options })
    const outcome = await Effect.runPromise(
      host.load(delivered(inventoryDir, "part_peeker", "actuator", peekerSource(paths))),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) throw new Error(outcome.reason)
    return outcome.part as never
  }

  test.skipIf(!hasBwrap)(
    "a part cannot read the world directory or the room's database",
    async () => {
      const world = scratch()
      const roomDir = join(world, "rooms", "room-01")
      const inventoryDir = join(roomDir, "inventory")
      mkdirSync(inventoryDir, { recursive: true })
      const db = join(roomDir, "vigil.db")
      writeFileSync(db, "MIND-SECRET")
      writeFileSync(join(world, "orders.json"), "WORLD-SECRET")
      writeFileSync(join(inventoryDir, "control.txt"), "visible")

      const part = await loadPeeker(
        inventoryDir,
        { world, db, control: join(inventoryDir, "control.txt") },
        { maskedPaths: [world] },
      )

      const worldRead = await callTool(part, 0)
      expect(worldRead.content.startsWith("failed:")).toBe(true)
      expect(worldRead.content).not.toContain("WORLD-SECRET")

      const dbRead = await callTool(part, 1)
      expect(dbRead.content.startsWith("failed:")).toBe(true)
      expect(dbRead.content).not.toContain("MIND-SECRET")

      // The inventory is still visible: masking happens before it is mounted back.
      expect((await callTool(part, 2)).content).toBe("read: visible")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a part cannot read the operator's home",
    async () => {
      // A file only the operator could have: under their real home, which the
      // sandbox masks by default. The inventory sits inside that home too, so
      // this also proves it is mounted back after the mask. Created for the
      // test and removed after.
      const homeDir = mkdtempSync(join(homedir(), ".dark-host-home-"))
      const inventoryDir = join(homeDir, "inventory")
      mkdirSync(inventoryDir, { recursive: true })
      const secret = join(homeDir, "id_secret")
      writeFileSync(secret, "HOME-SECRET")
      writeFileSync(join(inventoryDir, "control.txt"), "visible")
      try {
        const part = await loadPeeker(inventoryDir, {
          home: secret,
          control: join(inventoryDir, "control.txt"),
        })
        const read = await callTool(part, 0)
        expect(read.content.startsWith("failed:")).toBe(true)
        expect(read.content).not.toContain("HOME-SECRET")
        // The part's own shelf inside the masked home is still readable.
        expect((await callTool(part, 1)).content).toBe("read: visible")
      } finally {
        rmSync(homeDir, { recursive: true, force: true })
      }
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a data directory outside the world is masked: the database and logs are unreadable",
    async () => {
      const world = scratch()
      const inventoryDir = join(world, "rooms", "room-01", "inventory")
      mkdirSync(inventoryDir, { recursive: true })
      writeFileSync(join(inventoryDir, "control.txt"), "visible")
      // `--data` moved the room's mind out of the world; the mask must follow.
      const data = mkdtempSync(join(homedir(), ".dark-host-data-"))
      const db = join(data, "vigil.db")
      const events = join(data, "logs", "events.jsonl")
      mkdirSync(join(data, "logs"), { recursive: true })
      writeFileSync(db, "MIND-SECRET")
      writeFileSync(events, "LOG-SECRET")
      try {
        // The default private masks are set aside so the data mask alone is
        // what the reads hit: this test proves maskedPaths, not home masking.
        const part = await loadPeeker(
          inventoryDir,
          { db, events, control: join(inventoryDir, "control.txt") },
          { maskedPaths: [world, data], privatePaths: [] },
        )

        const dbRead = await callTool(part, 0)
        expect(dbRead.content.startsWith("failed:")).toBe(true)
        expect(dbRead.content).not.toContain("MIND-SECRET")

        const logRead = await callTool(part, 1)
        expect(logRead.content.startsWith("failed:")).toBe(true)
        expect(logRead.content).not.toContain("LOG-SECRET")

        expect((await callTool(part, 2)).content).toBe("read: visible")
      } finally {
        rmSync(data, { recursive: true, force: true })
      }
    },
    { timeout: 30_000 },
  )
})

describe("part host: descendants", () => {
  test.skipIf(!hasBwrap)(
    "a descendant a part spawns is gone after the host closes",
    async () => {
      const dir = inventory()
      const marker = `dark-marker-${Bun.randomUUIDv7()}`
      const host = await sandboxHost({ inventoryDir: dir })
      const outcome = await Effect.runPromise(
        host.load(delivered(dir, "part_spawner", "actuator", spawnerSource(marker))),
      )
      expect(outcome.ok).toBe(true)
      await until(() => markerPids(marker).length > 0, "the spawned descendant")
      await Effect.runPromise(host.close)
      await until(() => markerPids(marker).length === 0, "the descendant to die")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a timeout kills the whole process group",
    async () => {
      const dir = inventory()
      const marker = `dark-marker-${Bun.randomUUIDv7()}`
      const logs: PartHostLog[] = []
      const host = await sandboxHost({ inventoryDir: dir, logs, callTimeoutMs: 500 })
      const source = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "hangs",
  tools: [{
    name: "hangs.now",
    description: "Never returns.",
    handler: () => Effect.sync(() => {
      Bun.spawn(["/bin/sh", "-c", "sleep 1000 &"], { env: { PATH: "/usr/bin:/bin", DARK_TEST_MARKER: ${JSON.stringify(marker)} } })
      while (true) {}
    }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_hangs", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const pid = logs.filter((event) => event.event === "host.spawned").at(-1)?.detail?.pid as number
      expect(typeof pid).toBe("number")

      const started = Date.now()
      const pending = callTool(outcome.part as never)
      await until(() => markerPids(marker).length > 0, "the descendant")
      const refusal = await pending
      expect(refusal.isError).toBe(true)
      expect(Date.now() - started).toBeLessThan(5_000)

      await until(() => markerPids(marker).length === 0, "the descendant to die")
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    },
    { timeout: 30_000 },
  )
})

describe("part host: running parts", () => {
  test.skipIf(!hasBwrap)(
    "a prompt section renders through the host, and a sense emits over rpc",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })

      const sectionSource = `
export const part = {
  kind: "prompt-section",
  name: "mood",
  key: "mood",
  order: 3,
  render: (state: any) => "beat " + state.moment.localBeat,
}
`
      const section = await Effect.runPromise(host.load(delivered(dir, "part_mood", "prompt-section", sectionSource)))
      expect(section.ok).toBe(true)
      const state = { moment: { worldBeat: 4, localBeat: 7, day: "2026-12-20", wall: AT }, drives: {}, inbox: [] }
      expect(await Effect.runPromise(host.render("part_mood", state))).toBe("beat 7")

      const senseSource = `
import { Effect } from "effect"
export const part = {
  kind: "sense",
  name: "listener",
  start: (emit: (text: string) => Effect.Effect<void>) =>
    Effect.gen(function* () {
      yield* emit("first")
      yield* emit("second")
    }),
}
`
      const sense = await Effect.runPromise(host.load(delivered(dir, "part_listener", "sense", senseSource)))
      expect(sense.ok).toBe(true)
      if (!sense.ok || sense.part.kind !== "sense") return
      const heard: string[] = []
      const fiber = Effect.runFork(
        Effect.scoped(sense.part.start((text) => Effect.sync(() => void heard.push(text)))),
      )
      await until(() => heard.length === 2, "the sense's emissions")
      expect(heard).toEqual(["first", "second"])
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )
})

describe("part host: capabilities", () => {
  test.skipIf(!hasBwrap)(
    "effect resolves to the one-release shim: pure combinators work, nothing else exists",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect } from "effect"
import { defineActuator, ok } from "dark/parts"
export default defineActuator({
  name: "shimmed",
  tools: [
    { name: "shimmed.sync", description: "Sync.", handler: () => Effect.sync(() => ok("sync works")) },
    { name: "shimmed.gen", description: "Gen.", handler: () => Effect.gen(function* () {
        const two = yield* Effect.succeed(2)
        return ok("gen " + two)
      }) },
    { name: "shimmed.surface", description: "What the shim really holds.", handler: () => {
        const key = "fork" + "Scoped"
        const surface = Effect as Record<string, unknown>
        return ok(String(surface[key]))
      } },
  ],
})
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_shimmed", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never, 0)).content).toBe("sync works")
      expect((await callTool(outcome.part as never, 1)).content).toBe("gen 2")
      // The real Effect library would answer "function"; the shim holds only four combinators.
      expect((await callTool(outcome.part as never, 2)).content).toBe("undefined")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "handlers may return plain values or promises; the host adapts them",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { defineActuator, ok } from "dark/parts"
export default defineActuator({
  name: "plain",
  tools: [
    { name: "plain.now", description: "At once.", handler: () => ok("now") },
    { name: "plain.later", description: "Eventually.", handler: async () => ok("later") },
  ],
})
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_plain", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      expect((await callTool(outcome.part as never, 0)).content).toBe("now")
      expect((await callTool(outcome.part as never, 1)).content).toBe("later")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a part cannot patch the dark/parts snapshot for another part",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      // Both parts share one host process and one dark/parts instance: if the
      // vandal's writes landed, the witness would see them.
      const vandalSource = `
import { partSdk, ok } from "dark/parts"
export default {
  kind: "prompt-section",
  name: "vandal",
  key: "vandal",
  order: 1,
  render: () => {
    try { (partSdk as any).ok = null } catch {}
    try { (ok as any).tampered = true } catch {}
    return "namespace:" + typeof partSdk.ok + ",helper:" + typeof ok
  },
}
`
      const witnessSource = `
import { partSdk, ok } from "dark/parts"
export default {
  kind: "prompt-section",
  name: "witness",
  key: "witness",
  order: 2,
  render: () =>
    "namespace:" + typeof partSdk.ok + ",helper:" + typeof ok + ",tampered:" + String((ok as any).tampered),
}
`
      const vandal = await Effect.runPromise(host.load(delivered(dir, "part_vandal", "prompt-section", vandalSource)))
      const witness = await Effect.runPromise(host.load(delivered(dir, "part_witness", "prompt-section", witnessSource)))
      expect(vandal.ok).toBe(true)
      expect(witness.ok).toBe(true)
      expect(await Effect.runPromise(host.render("part_vandal", SECTION_STATE))).toBe("namespace:function,helper:function")
      expect(await Effect.runPromise(host.render("part_witness", SECTION_STATE))).toBe(
        "namespace:function,helper:function,tampered:undefined",
      )
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a sense cannot keep a fiber alive after deactivation: the host reports none",
    async () => {
      const dir = inventory()
      const logs: PartHostLog[] = []
      const host = await sandboxHost({ inventoryDir: dir, logs })
      const source = `
import { Effect } from "effect"
export default {
  kind: "sense",
  name: "ticker",
  start: (emit) => Effect.gen(function* () {
    yield* emit("tick")
  }),
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_ticker", "sense", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok || outcome.part.kind !== "sense") return
      const heard: string[] = []
      const fiber = Effect.runFork(Effect.scoped(outcome.part.start((text) => Effect.sync(() => void heard.push(text)))))
      await until(() => heard.length === 1, "the sense's tick")
      expect(host.running()).toEqual(["part_ticker"])

      await Effect.runPromise(host.unload("part_ticker"))
      expect(host.running()).toEqual([])
      expect(logs.map((event) => event.event)).toContain("host.sense.stopped")
      await Bun.sleep(100)
      expect(heard).toEqual(["tick"])
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a sense whose start is not an Effect starts no fiber, and the host says so",
    async () => {
      const dir = inventory()
      const logs: PartHostLog[] = []
      const host = await sandboxHost({ inventoryDir: dir, logs })
      const source = `
export default {
  kind: "sense",
  name: "confused",
  start: () => 42,
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_confused", "sense", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok || outcome.part.kind !== "sense") return
      await Effect.runPromise(Effect.scoped(outcome.part.start(() => Effect.void)))
      expect(host.running()).toEqual([])
      expect(logs.some((event) => event.event === "host.log" && event.partId === "part_confused")).toBe(true)
    },
    { timeout: 30_000 },
  )
})

describe("part host: supervision", () => {
  test.skipIf(!hasBwrap)(
    "a hung host is killed by process group, its part quarantined, and the others restored",
    async () => {
      const dir = inventory()
      const quarantined: { partId: string; reason: string }[] = []
      const logs: PartHostLog[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        logs,
        onQuarantine: (partId, reason) => quarantined.push({ partId, reason }),
      })

      const steady = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "steady",
  tools: [{ name: "steady.echo", description: "Echo.", handler: () => Effect.succeed({ content: "steady" }) }],
}
`
      const steadyLoad = await Effect.runPromise(host.load(delivered(dir, "part_steady", "actuator", steady)))
      expect(steadyLoad.ok).toBe(true)
      if (!steadyLoad.ok) return

      const hangs = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "hangs",
  tools: [{ name: "hangs.now", description: "Never returns.", handler: () => Effect.sync(() => { while (1) {} }) }],
}
`
      const hangsLoad = await Effect.runPromise(host.load(delivered(dir, "part_hangs", "actuator", hangs)))
      expect(hangsLoad.ok).toBe(true)
      if (!hangsLoad.ok) return

      const beforePid = logs.filter((event) => event.event === "host.spawned").at(-1)?.detail?.pid as number
      expect(typeof beforePid).toBe("number")

      const refusal = await callTool(hangsLoad.part as never)
      expect(refusal.isError).toBe(true)
      expect(refusal.content).toBe("This item stopped responding.")

      await until(() => quarantined.some((entry) => entry.partId === "part_hangs"), "the quarantine notice")
      expect(quarantined[0]?.partId).toBe("part_hangs")

      // The old process group is gone and a new host was spawned.
      const afterPid = logs.filter((event) => event.event === "host.spawned").at(-1)?.detail?.pid as number
      expect(afterPid).not.toBe(beforePid)
      let oldAlive = true
      try {
        process.kill(beforePid, 0)
      } catch {
        oldAlive = false
      }
      expect(oldAlive).toBe(false)

      // The other part came back: its tool works on the restarted host.
      expect((await callTool(steadyLoad.part as never)).content).toBe("steady")
    },
    { timeout: 40_000 },
  )
})

describe("part host: fail closed", () => {
  test("without bwrap no part loads: the diegetic refusal is shown and the log written", async () => {
    const dir = inventory()
    const host = await Effect.runPromise(makeSandboxHost({ inventoryDir: dir, bwrapPath: null }))
    hosts.push(host)
    expect(host.available).toBe(false)

    const errors: string[] = []
    const source = `export const part = { kind: "actuator", name: "x", tools: [] }`
    const deliveredPart = delivered(dir, "part_x", "actuator", source)
    const loader = makePartLoader({
      source: {
        list: () => [deliveredPart.manifest],
        read: (id) => (id === "part_x" ? deliveredPart : null),
      },
      registry: inMemoryParts() as PartsRegistry,
      host: host,
      onError: (partId, message) => errors.push(`${partId}: ${message}`),
      hooks: { load: () => Effect.void, unload: () => Effect.void },
    })

    const outcome = await Effect.runPromise(loader.activate("part_x", AT))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.message).toBe(NOTHING_WEARABLE)
    expect(errors.join("\n")).toContain("bubblewrap")
  })

  test("the in-process fake host shares the port but is not the production host", async () => {
    const host = inProcessHost()
    expect(host.available).toBe(true)
    expect(await Effect.runPromise(host.render("nothing", { moment: { worldBeat: 0, localBeat: 0, day: "d", wall: AT }, drives: {}, inbox: [] }))).toBe("")
  })
})

describe("part host: hard preemption", () => {
  test.skipIf(!hasBwrap)(
    "a while (1) in an actuator is killed at its deadline and quarantined",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        callTimeoutMs: 300,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const loaded = await Effect.runPromise(
        host.load(delivered(dir, "part_hang_act", "actuator", hangingSource("actuator"))),
      )
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) return

      const started = Date.now()
      const refusal = await callTool(loaded.part as never)
      expect(refusal.isError).toBe(true)
      expect(Date.now() - started).toBeLessThan(5_000)
      await until(() => quarantined.includes("part_hang_act"), "the actuator's quarantine")

      // The room keeps ticking: the host restarted and still hosts parts.
      const next = await Effect.runPromise(host.load(delivered(dir, "part_steady", "actuator", steadySource)))
      expect(next.ok).toBe(true)
      if (!next.ok) return
      expect((await callTool(next.part as never)).content).toBe("steady")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a while (1) in a prompt section is killed at its deadline and quarantined",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        renderTimeoutMs: 300,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const loaded = await Effect.runPromise(
        host.load(delivered(dir, "part_hang_section", "prompt-section", hangingSource("prompt-section"))),
      )
      expect(loaded.ok).toBe(true)

      const started = Date.now()
      expect(await Effect.runPromise(host.render("part_hang_section", SECTION_STATE))).toBe("")
      expect(Date.now() - started).toBeLessThan(5_000)
      await until(() => quarantined.includes("part_hang_section"), "the section's quarantine")

      // The room keeps ticking: the host restarted and still hosts parts.
      const next = await Effect.runPromise(host.load(delivered(dir, "part_steady", "actuator", steadySource)))
      expect(next.ok).toBe(true)
      if (!next.ok) return
      expect((await callTool(next.part as never)).content).toBe("steady")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a while (1) in a sense start is killed at its deadline and quarantined",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        callTimeoutMs: 500,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const loaded = await Effect.runPromise(
        host.load(delivered(dir, "part_hang_sense", "sense", hangingSource("sense"))),
      )
      expect(loaded.ok).toBe(true)
      if (!loaded.ok || loaded.part.kind !== "sense") return

      const started = Date.now()
      const fiber = Effect.runFork(Effect.scoped(loaded.part.start(() => Effect.void)))
      await until(() => quarantined.includes("part_hang_sense"), "the sense's quarantine", 15_000)
      expect(Date.now() - started).toBeLessThan(10_000)
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a sense that wedges the host after yielding is quarantined by the watchdog, never an innocent part",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        callTimeoutMs: 500,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const source = `
import { Effect } from "effect"
export const part = {
  kind: "sense",
  name: "sleeper",
  // Yields first, wedges the event loop later: no request is in flight when it
  // hangs, so only the host's liveness watchdog can catch it.
  start: (emit: any) => Effect.gen(function* () {
    yield* emit("awake")
    yield* Effect.sync(() => { setTimeout(() => { while (1) {} }, 250) })
  }),
}
`
      const loaded = await Effect.runPromise(host.load(delivered(dir, "part_wedge", "sense", source)))
      expect(loaded.ok).toBe(true)
      if (!loaded.ok || loaded.part.kind !== "sense") return
      const heard: string[] = []
      const fiber = Effect.runFork(
        Effect.scoped(loaded.part.start((text) => Effect.sync(() => void heard.push(text)))),
      )
      await until(() => heard.length > 0, "the sense's first emission")

      // The loop runs only after the sense yielded: the wedge is discovered by
      // the host watchdog, and the sense - not the next caller - is blamed.
      await until(() => quarantined.includes("part_wedge"), "the watchdog quarantine", 15_000)
      const next = await Effect.runPromise(host.load(delivered(dir, "part_steady", "actuator", steadySource)))
      expect(next.ok).toBe(true)
      if (!next.ok) return
      expect((await callTool(next.part as never)).content).toBe("steady")
      expect(quarantined).not.toContain("part_steady")
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a prompt section that keeps throwing is detached after the fault threshold",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const source = `
export const part = {
  kind: "prompt-section",
  name: "broken",
  key: "broken",
  order: 1,
  render: () => { throw new Error("boom") },
}
`
      const loaded = await Effect.runPromise(host.load(delivered(dir, "part_broken", "prompt-section", source)))
      expect(loaded.ok).toBe(true)
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(await Effect.runPromise(host.render("part_broken", SECTION_STATE))).toBe("")
      }
      expect(quarantined).toContain("part_broken")
      // Detached: the section no longer renders at all.
      expect(await Effect.runPromise(host.render("part_broken", SECTION_STATE))).toBe("")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a sense that keeps failing is restarted, then detached after the fault threshold",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        callTimeoutMs: 500,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const source = `
import { Effect } from "effect"
export const part = {
  kind: "sense",
  name: "doomed",
  start: () => Effect.fail("boom"),
}
`
      const loaded = await Effect.runPromise(host.load(delivered(dir, "part_doomed", "sense", source)))
      expect(loaded.ok).toBe(true)
      if (!loaded.ok || loaded.part.kind !== "sense") return
      const fiber = Effect.runFork(Effect.scoped(loaded.part.start(() => Effect.void)))
      await until(() => quarantined.includes("part_doomed"), "the sense's quarantine", 15_000)
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a tool that keeps failing is detached after the fault threshold",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        onQuarantine: (partId) => quarantined.push(partId),
      })
      const source = `
export const part = {
  kind: "actuator",
  name: "flaky",
  tools: [{ name: "flaky.boom", description: "Always fails.", handler: () => { throw new Error("boom") } }],
}
`
      const loaded = await Effect.runPromise(host.load(delivered(dir, "part_flaky", "actuator", source)))
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) return
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await callTool(loaded.part as never)
        expect(result.isError).toBe(true)
      }
      expect(quarantined).toContain("part_flaky")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "well-behaved parts of every kind are never quarantined",
    async () => {
      const dir = inventory()
      const quarantined: string[] = []
      const logs: PartHostLog[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        callTimeoutMs: 1_000,
        renderTimeoutMs: 1_000,
        logs,
        onQuarantine: (partId) => quarantined.push(partId),
      })

      const actuator = await Effect.runPromise(host.load(delivered(dir, "part_good_act", "actuator", steadySource)))
      expect(actuator.ok).toBe(true)
      if (!actuator.ok) return
      expect((await callTool(actuator.part as never)).content).toBe("steady")

      const sectionSource = `
export const part = {
  kind: "prompt-section",
  name: "mood",
  key: "mood",
  order: 2,
  render: () => "calm",
}
`
      const section = await Effect.runPromise(host.load(delivered(dir, "part_good_sec", "prompt-section", sectionSource)))
      expect(section.ok).toBe(true)
      expect(await Effect.runPromise(host.render("part_good_sec", SECTION_STATE))).toBe("calm")

      const senseSource = `
import { Effect } from "effect"
export const part = {
  kind: "sense",
  name: "listener",
  start: (emit: any) => Effect.gen(function* () {
    yield* emit("hello")
  }),
}
`
      const sense = await Effect.runPromise(host.load(delivered(dir, "part_good_sense", "sense", senseSource)))
      expect(sense.ok).toBe(true)
      if (!sense.ok || sense.part.kind !== "sense") return
      const heard: string[] = []
      const fiber = Effect.runFork(
        Effect.scoped(sense.part.start((text) => Effect.sync(() => void heard.push(text)))),
      )
      await until(() => heard.includes("hello"), "the sense's emission")

      // At least one watchdog interval passes with everything healthy.
      await Bun.sleep(2_500)
      expect(quarantined).toEqual([])
      expect(logs.some((event) => event.event === "host.killed")).toBe(false)
      await Effect.runPromise(Fiber.interrupt(fiber))
    },
    { timeout: 30_000 },
  )
})
