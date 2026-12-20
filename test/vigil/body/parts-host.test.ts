import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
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

const sandboxHost = async (options: { inventoryDir: string; onQuarantine?: (id: string, reason: string) => void; logs?: PartHostLog[] }): Promise<PartHost> => {
  const host = await Effect.runPromise(
    makeSandboxHost({
      inventoryDir: options.inventoryDir,
      callTimeoutMs: 2_000,
      loadTimeoutMs: 5_000,
      renderTimeoutMs: 1_000,
      ...(options.onQuarantine === undefined ? {} : { onQuarantine: options.onQuarantine }),
      onLog: (event) => options.logs?.push(event),
    }),
  )
  hosts.push(host)
  return host
}

const callTool = (part: { tools: readonly { name: string; handler: (input: unknown, context: { at: typeof AT_TIME }) => Effect.Effect<{ content: string; isError?: boolean }> }[] }, index = 0) =>
  Effect.runPromise(part.tools[index]!.handler({}, { at: AT_TIME }))

const until = async (condition: () => boolean, what: string, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

describe("part host: isolation", () => {
  test.skipIf(!hasBwrap)(
    "a part's top-level code sees an empty environment",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect, Fiber } from "effect"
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
import { Effect, Fiber } from "effect"
export const part = {
  kind: "actuator",
  name: "writer",
  tools: [{
    name: "writer.write",
    description: "Try to leave the sandbox.",
    handler: () => Effect.promise(() => import("node:fs").then((fs) => {
      try {
        fs.writeFileSync("/dark-escape.txt", "escaped")
        return { content: "wrote" }
      } catch (cause: any) {
        return { content: "failed: " + (cause?.code ?? cause?.message) }
      }
    })),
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
import { Effect, Fiber } from "effect"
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
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "prober",
  tools: [{
    name: "prober.write",
    description: "Write in the private scratch space.",
    handler: () => Effect.promise(() => import("node:fs").then((fs) => {
      fs.writeFileSync("/tmp/${probe}", "private")
      return { content: "wrote" }
    })),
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
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "caller",
  tools: [{
    name: "caller.out",
    description: "Try to reach the network.",
    handler: () => Effect.promise(() =>
      Promise.race([
        Bun.connect({ hostname: "1.1.1.1", port: 53, socket: { data() {}, open() {}, error() {} } })
          .then(() => "connected")
          .catch((cause) => "failed: " + cause.message),
        new Promise<string>((resolve) => setTimeout(() => resolve("failed: no route"), 500)),
      ]).then((content) => ({ content })),
    ),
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
import { Effect, Fiber } from "effect"
export const part = {
  kind: "sense",
  name: "listener",
  start: (emit: (text: string) => Effect.Effect<void>) =>
    Effect.forkScoped(Effect.gen(function* () {
      yield* emit("first")
      yield* Effect.sleep("20 millis")
      yield* emit("second")
      yield* Effect.never
    })).pipe(Effect.asVoid),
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
import { Effect, Fiber } from "effect"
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
import { Effect, Fiber } from "effect"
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
