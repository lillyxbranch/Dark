import type { WorldTime } from "./app"

/**
 * Quotas and cooldowns: the room's physics for actions.
 *
 * Counters live per action kind and reset with the room's local day;
 * cooldowns count local beats. A call over a limit is refused in one plain
 * line - the app shows no policy, only the wall.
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

export interface Limits {
  readonly check: (key: string, at: WorldTime) => LimitDecision
  /** Record one completed action. */
  readonly consume: (key: string, at: WorldTime) => void
  readonly view: (key: string, at: WorldTime) => LimitView
  /** Every action kind that has a rule, in declaration order. */
  readonly keys: () => readonly string[]
}

/**
 * The room's default physics: a few actions a day, spaced in local beats.
 * Notes are bounded by size and the body by its active parts, in their apps.
 */
export const defaultLimitRules: Readonly<Record<string, LimitRule>> = {
  "amazon.request": { perDay: 3, cooldownBeats: 10, label: "orders" },
  "chat.send": { perDay: 10, label: "messages" },
}

interface Counted {
  day: string
  used: number
  lastBeat: number | null
}

export const makeLimits = (rules: Readonly<Record<string, LimitRule>> = {}): Limits => {
  const counters = new Map<string, Counted>()
  const keys = Object.keys(rules)

  /** The counter for this day, lazily rolled over when the day turns. */
  const counter = (key: string, day: string): Counted => {
    const existing = counters.get(key)
    if (existing !== undefined && existing.day === day) return existing
    const fresh: Counted = { day, used: 0, lastBeat: null }
    counters.set(key, fresh)
    return fresh
  }

  return {
    check: (key, at) => {
      const rule = rules[key]
      if (rule === undefined) return { allowed: true }
      const label = rule.label ?? key
      const counted = counter(key, at.day)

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
      return { allowed: true }
    },

    consume: (key, at) => {
      const counted = counter(key, at.day)
      counted.used += 1
      counted.lastBeat = at.beat
    },

    view: (key, at) => {
      const rule = rules[key]
      const counted = counter(key, at.day)
      const limit = rule?.perDay ?? null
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

    keys: () => keys,
  }
}
