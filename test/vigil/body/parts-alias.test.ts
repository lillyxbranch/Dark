import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import * as partsSdkViaAlias from "dark/parts"
import { registerPartsSdkPlugin } from "../../../src/vigil/body/parts/loader"
import { PART_SDK_EXPORTS } from "../../../src/vigil/body/parts/sandbox"
import * as partsSdk from "../../../src/vigil/body/parts/sdk"

const root = resolve(import.meta.dir, "../../..")

describe("parts: the dark/parts alias", () => {
  test("the tsconfig path agrees with the package export on the real SDK", () => {
    const tsconfig = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> }
    }
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      exports: Record<string, string>
    }

    const aliased = resolve(root, tsconfig.compilerOptions.paths["dark/parts"]?.[0] ?? "")
    expect(aliased).toBe(resolve(root, manifest.exports["./parts"] ?? ""))
    expect(aliased.endsWith(join("src", "vigil", "body", "parts", "sdk.ts"))).toBe(true)
  })

  test("a deliberate import through dark/parts resolves to the same module the runtime plugin serves", async () => {
    // The static import above is the deliberate one: it is resolved through
    // the `dark/parts` tsconfig path (and the package export) at load time.
    registerPartsSdkPlugin()
    const viaRuntimePlugin = await import("dark/parts")

    const alias = partsSdkViaAlias as unknown as Record<string, unknown>
    const plugin = viaRuntimePlugin as unknown as Record<string, unknown>
    const sdk = partsSdk as unknown as Record<string, unknown>

    for (const name of PART_SDK_EXPORTS) {
      expect(alias[name]).toBe(sdk[name])
      expect(plugin[name]).toBe(sdk[name])
    }
  })
})
