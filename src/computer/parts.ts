/**
 * The parts I wear.
 *
 * The world builds parts and delivers them to inventory; whether one is
 * attached to me is my own decision, recorded here (in the room's database,
 * in a full build) so the body survives a restart.
 */

export interface PartRecord {
  readonly partId: string
  readonly active: boolean
  /** ISO timestamp of the last activation, `null` when never activated. */
  readonly activatedAt: string | null
}

export interface PartsRegistry {
  readonly all: () => readonly PartRecord[]
  readonly get: (partId: string) => PartRecord | undefined
  readonly set: (partId: string, active: boolean, at: string) => void
}

/** The registry a fresh room starts with; a full build persists it. */
export const inMemoryParts = (initial: readonly PartRecord[] = []): PartsRegistry => {
  const records = new Map(initial.map((record) => [record.partId, record]))
  return {
    all: () => [...records.values()],
    get: (partId) => records.get(partId),
    set: (partId, active, at) => {
      const prior = records.get(partId)
      records.set(partId, {
        partId,
        active,
        activatedAt: active ? at : (prior?.activatedAt ?? null),
      })
    },
  }
}
