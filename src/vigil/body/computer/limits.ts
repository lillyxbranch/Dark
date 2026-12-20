import type { WorldTime } from "./app"

/**
 * Quotas and cooldowns: the room's physics for actions.
 *
 * Counters live per action kind and reset with the room's local day;
 * cooldowns count local beats. A call over a limit is refused in one plain
 * line - the app shows no policy, only the wall.
 *
 * The counters are kept in a small store so they survive across ticks and
 * restarts: the room hands in its database-backed store, a test an in-memory
 * one. Nothing here knows what SQLite is.
 */

export interface LimitRule {
  /** Actions of this kind per local day. Unlimited when omitted. */
  readonly perDay?: number
  /** Local beats that must pass between two actions of this kind. */
  readonly cooldownBeats?: number
  /** How the action is called in plain words: "orders", "chat messages". */
  readonly label?: string
}

export interface LimitView {
  readonly key: string
  readonly used: number
  readonly limit: number | null
  readonly remaining: number | null
  /** Beats until the cooldown lifts; 0 when ready. */
  readonly readyInBeats: number
}

export type LimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "quota" | "cooldown" | "burst"; readonly message: string }

/** One action kind's standing for one local day. */
export interface Counted {
  readonly day: string
  readonly used: number
  /** The local beat of the last action, `null` when none happened today. */
  readonly lastBeat: number | null
}

/**
 * What a counter key holds: nothing yet, a usable counter, or damage that only
 * an operator can clear. A damaged counter never reads as a fresh one.
 */
export type CounterReading =
  | { readonly kind: "absent" }
  | { readonly kind: "counted"; readonly counted: Counted }
  | { readonly kind: "corrupt"; readonly raw: string }

/** Where counters live between calls: the room's database in life, a Map in tests. */
export interface LimitCounterStore {
  readonly read: (key: string) => CounterReading
  readonly write: (key: string, counted: Counted) => void
}

/** A store that lives only as long as this value - the default for a bare limits. */
export const inMemoryLimitStore = (): LimitCounterStore => {
  const counters = new Map<string, Counted>()
  return {
    read: (key) => {
      const counted = counters.get(key)
      return counted === undefined ? { kind: "absent" } : { kind: "counted", counted }
    },
    write: (key, counted) => {
      counters.set(key, counted)
    },
  }
}

/**
 * A store over durable key/value storage (the mind's counter table): counters
 * are JSON, and one that cannot be read is reported as damaged, never as fresh.
 */
export interface CounterStorage {
  readonly readCounter: (key: string) => string | null
  readonly writeCounter: (key: string, value: string) => void
}

const isCounted = (value: unknown): value is Counted => {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Partial<Counted>
  return (
    typeof candidate.day === "string" &&
    typeof candidate.used === "number" &&
    Number.isFinite(candidate.used) &&
    candidate.used >= 0 &&
    (candidate.lastBeat === null ||
      candidate.lastBeat === undefined ||
      (typeof candidate.lastBeat === "number" && Number.isFinite(candidate.lastBeat)))
  )
}

export const storedLimitCounters = (storage: CounterStorage): LimitCounterStore => ({
  read: (key) => {
    const raw = storage.readCounter(key)
    if (raw === null) return { kind: "absent" }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { kind: "corrupt", raw }
    }
    if (!isCounted(parsed)) return { kind: "corrupt", raw }
    return {
      kind: "counted",
      counted: {
        day: parsed.day,
        used: Math.floor(parsed.used),
        lastBeat: parsed.lastBeat ?? null,
      },
    }
  },
  write: (key, counted) => storage.writeCounter(key, JSON.stringify(counted)),
})

export interface Limits {
  /**
   * Decide and, when allowed, record the action in one synchronous step. No
   * caller can spend the same allowance twice: the read and the write share a
   * turn, so nothing interleaves between them.
   */
  readonly consumeIfAllowed: (key: string, at: WorldTime) => LimitDecision
  readonly view: (key: string, at: WorldTime) => LimitView
}

export interface LimitsOptions {
  /** A stored counter that cannot be read: reported, left untouched, and refused. */
  readonly onCorrupt?: (key: string, raw: string) => void
}

/**
 * The room's default physics: a few actions a day, spaced in local beats.
 * Notes are bounded by size and the body by its active parts, in their apps.
 */
export const defaultLimitRules: Readonly<Record<string, LimitRule>> = {
  "amazon.request": { perDay: 3, cooldownBeats: 10, label: "orders" },
  "chat.send": { perDay: 10, label: "messages" },
}

export const makeLimits = (
  rules: Readonly<Record<string, LimitRule>> = {},
  store: LimitCounterStore = inMemoryLimitStore(),
  options: LimitsOptions = {},
): Limits => {
  /** Today's counter, or why there is none: a stored one from another day has expired. */
  const counter = (key: string, day: string): CounterReading => {
    const existing = store.read(key)
    if (existing.kind !== "counted") return existing
    return existing.counted.day === day ? existing : { kind: "absent" }
  }

  const fresh = (day: string): Counted => ({ day, used: 0, lastBeat: null })

  return {
    consumeIfAllowed: (key, at) => {
      const rule = rules[key]
      if (rule === undefined) return { allowed: true }
      const label = rule.label ?? key
      const current = counter(key, at.day)

      // A damaged counter is exhausted for this call: refuse, report, and
      // never overwrite it with a fresh quota. An operator clears it.
      if (current.kind === "corrupt") {
        options.onCorrupt?.(key, current.raw)
        return { allowed: false, reason: "quota", message: `No ${label} left today.` }
      }
      const counted = current.kind === "counted" ? current.counted : fresh(at.day)

      if (counted.lastBeat === at.beat) {
        return { allowed: false, reason: "burst", message: `Only one ${label} per beat.` }
      }
      if (rule.perDay !== undefined && counted.used >= rule.perDay) {
        return { allowed: false, reason: "quota", message: `No ${label} left today.` }
      }
      const cooldown = rule.cooldownBeats ?? 0
      if (counted.lastBeat !== null && at.beat - counted.lastBeat < cooldown) {
        const ready = counted.lastBeat + cooldown - at.beat
        return { allowed: false, reason: "cooldown", message: `${label} ready again in ${ready} beats.` }
      }
      store.write(key, { day: at.day, used: counted.used + 1, lastBeat: at.beat })
      return { allowed: true }
    },

    view: (key, at) => {
      const rule = rules[key]
      const limit = rule?.perDay ?? null
      const current = counter(key, at.day)
      if (current.kind === "corrupt") {
        // What is known: nothing. Show it as spent rather than as a fresh quota.
        return { key, used: limit ?? 0, limit, remaining: limit === null ? null : 0, readyInBeats: 0 }
      }
      const counted = current.kind === "counted" ? current.counted : fresh(at.day)
      const readyInBeats =
        counted.lastBeat === null
          ? 0
          : Math.max(0, counted.lastBeat + (rule?.cooldownBeats ?? 0) - at.beat)
      return {
        key,
        used: counted.used,
        limit,
        remaining: limit === null ? null : Math.max(0, limit - counted.used),
        readyInBeats,
      }
    },
  }
}
