import type { Memory } from "../../src/vigil/mind/memory/store/memory"

/** One write a fault-injecting memory saw: which method, and its ordinal overall and per method. */
export interface FaultWrite {
  readonly method: string
  /** 1-based across every counted write. */
  readonly index: number
  /** 1-based within this method. */
  readonly ofMethod: number
  /** Whether this write ran inside a memory transaction. */
  readonly inTransaction: boolean
}

export interface FaultInjector {
  /** Every counted write attempt, in order, including the one that failed. */
  readonly log: readonly FaultWrite[]
  /** True while a memory transaction body is running. */
  readonly inTransaction: boolean
}

export interface FaultyMemory {
  readonly memory: Memory
  readonly injector: FaultInjector
}

/**
 * Methods whose calls count as writes. Reads pass straight through, and the
 * handful of writes a commit or a night makes are each one countable step.
 */
const WRITE_METHODS = [
  "writeEpisode",
  "writeNote",
  "openThread",
  "updateThread",
  "touch",
  "writeDrives",
  "markDistilled",
  "writeDayPage",
  "link",
  "advanceLife",
] as const

/**
 * A memory that records its writes and can throw at a chosen one, like a
 * process dying mid-step. `failOn` decides which write dies; everything
 * before it really happened, everything after it never runs, and the outer
 * transaction rolls the whole step back.
 */
export const faultyMemory = (
  base: Memory,
  failOn: (write: FaultWrite) => boolean = () => false,
): FaultyMemory => {
  const log: FaultWrite[] = []
  const perMethod = new Map<string, number>()
  let depth = 0

  const guarded: Record<string, (...args: unknown[]) => unknown> = {}
  for (const method of WRITE_METHODS) {
    const original = base[method] as unknown as (...args: unknown[]) => unknown
    guarded[method] = (...args: unknown[]) => {
      const ofMethod = (perMethod.get(method) ?? 0) + 1
      perMethod.set(method, ofMethod)
      const entry = { method, index: log.length + 1, ofMethod, inTransaction: depth > 0 }
      log.push(entry)
      if (failOn(entry)) throw new Error(`injected fault at write ${entry.index}: ${method}`)
      return original.apply(base, args)
    }
  }

  const memory = {
    ...base,
    ...guarded,
    transaction: <A>(body: () => A): A => {
      depth += 1
      try {
        return base.transaction(body)
      } finally {
        depth -= 1
      }
    },
  } as Memory

  return {
    memory,
    injector: {
      log,
      get inTransaction() {
        return depth > 0
      },
    },
  }
}
