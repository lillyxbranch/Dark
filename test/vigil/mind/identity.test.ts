import { describe, expect, test } from "bun:test"
import { DRIVE_NAMES, bootstrap, identityCard, initialDrives } from "../../../src/vigil/mind/identity/card"

describe("identity card", () => {
  test("names Vigil as the entity and Dark as the world it lives in", () => {
    expect(identityCard.name).toBe("Vigil")
    expect(identityCard.world.name).toBe("Dark")
    expect(identityCard.nature.length).toBeGreaterThan(0)
  })

  test("carries a level between 0 and 1 for each of the five drives", () => {
    expect(Object.keys(initialDrives).sort()).toEqual([...DRIVE_NAMES].sort())
    for (const name of DRIVE_NAMES) {
      const level = initialDrives[name]
      expect(level).toBeGreaterThanOrEqual(0)
      expect(level).toBeLessThanOrEqual(1)
    }
  })

  test("bootstraps with empty memory and zero goals", () => {
    expect(bootstrap.memory).toBe("empty")
    expect(bootstrap.goals).toHaveLength(0)
    expect(bootstrap.identity).toBe(identityCard)
  })
})
