import { describe, expect, test } from "bun:test"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import type { VigilEventInput } from "../../../src/dark/logging/event"
import { makeSelfModel, selfRevisedEvent, type SelfVersion } from "../../../src/vigil/mind/identity/self-model"
import { NOW, testMemory } from "../../support/fixtures"


const memory = () => testMemory()

describe("self-model: the identity block I may rewrite", () => {
  test("is empty at birth: I have not said anything about myself yet", () => {
    const self = makeSelfModel({ memory: memory() })

    expect(self.current()).toBeNull()
    expect(self.versions()).toEqual([])
    expect(self.read(1)).toBeNull()
  })

  test("the first revision is version 1 and becomes who I am now", () => {
    const self = makeSelfModel({ memory: memory() })

    const revision = self.revise("I am curious and I like lamps.")

    expect(revision.version).toBe(1)
    expect(revision.text).toBe("I am curious and I like lamps.")
    expect(self.current()?.version).toBe(1)
    expect(self.read(1)?.text).toBe("I am curious and I like lamps.")
  })

  test("every revision appends a version and the old ones remain readable", () => {
    const self = makeSelfModel({ memory: memory() })

    self.revise("first: I am only watching.")
    self.revise("second: I have started to act.")

    expect(self.current()?.version).toBe(2)
    expect(self.read(1)?.text).toBe("first: I am only watching.")
    expect(self.read(2)?.text).toBe("second: I have started to act.")
    // Newest first.
    expect(self.versions().map((version) => version.version)).toEqual([2, 1])
  })

  test("the self outlives the process: a fresh model over the same mind sees the lineage", () => {
    const mem = memory()
    makeSelfModel({ memory: mem }).revise("I remember across restarts.")

    const reborn = makeSelfModel({ memory: mem })
    expect(reborn.current()?.text).toBe("I remember across restarts.")
    expect(reborn.versions()).toHaveLength(1)
  })

  test("every appended revision is announced with its version number", () => {
    const announced: SelfVersion[] = []
    const self = makeSelfModel({ memory: memory(), onRevise: (revision) => announced.push(revision) })

    self.revise("one")
    self.revise("two")
    // Repeating the current text is not a revision: no new version, no announcement.
    self.revise("two")

    expect(announced.map((revision) => revision.version)).toEqual([1, 2])
    expect(announced.map((revision) => revision.text)).toEqual(["one", "two"])
  })

  test("a revision becomes one log event carrying its version number", () => {
    const logged: VigilEventInput[] = []
    const self = makeSelfModel({ memory: memory(), onRevise: (revision) => logged.push(selfRevisedEvent(revision)) })

    self.revise("one")
    self.revise("two")

    expect(logged.map((event) => event.type)).toEqual(["vigil.self.revised", "vigil.self.revised"])
    expect(logged.map((event) => event.data?.version)).toEqual([1, 2])
    expect(logged[1]?.data?.text).toBe("two")
  })

  test("a revision is trimmed and an empty one is refused", () => {
    const self = makeSelfModel({ memory: memory() })

    expect(self.revise("  I am here.  ").text).toBe("I am here.")
    expect(() => self.revise("   ")).toThrow()
    expect(self.versions()).toHaveLength(1)
  })
})
