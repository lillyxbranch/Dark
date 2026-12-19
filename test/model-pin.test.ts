import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SAVANT, SAVANT_ID, SNAP, SNAP_ID, pinVigilModel } from "../src/models/model"

describe("model: Vigil's mind is pinned in harness code", () => {
  test("both models live on the subq-alt provider, never another one", () => {
    expect(SAVANT_ID).toBe("subq-alt/subq-savant-1.4")
    expect(SNAP_ID).toBe("subq-alt/subq-snap-1.3")
    expect(String(SAVANT.providerID)).toBe("subq-alt")
    expect(String(SNAP.providerID)).toBe("subq-alt")
    expect(SAVANT_ID.startsWith("subq/")).toBe(false)
    expect(SNAP_ID.startsWith("subq/")).toBe(false)
    expect(SAVANT_ID.startsWith("opencode/")).toBe(false)
    expect(SNAP_ID.startsWith("opencode/")).toBe(false)
  })

  test("pinning the session requests Savant exactly, never a configured model", async () => {
    const requested: Array<{ providerID: string; id: string }> = []

    await Effect.runPromise(
      pinVigilModel((model) =>
        Effect.sync(() => {
          requested.push({ providerID: String(model.providerID), id: String(model.id) })
        }),
      ),
    )

    expect(requested).toEqual([{ providerID: "subq-alt", id: "subq-savant-1.4" }])
  })
})
