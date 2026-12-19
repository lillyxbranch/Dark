/**
 * Pure ranking math for recall.
 *
 * Retrieval fuses ranked lists with reciprocal rank fusion (RRF); the fused
 * candidates are then reranked by the felt importance of a memory:
 * recency × importance × relevance × retention.
 *
 * Retention follows the forgetting curve `R = exp(-Δt / S)`, where the
 * stability `S` grows with importance and with use (access count) - so a memory
 * that mattered, or that was recalled before, fades more slowly.
 */

export const DAY_MS = 86_400_000

/** How quickly recency alone fades, in days. */
export const RECENCY_DECAY_DAYS = 14

/** Stability of a brand-new, unremarkable memory, in days. */
export const STABILITY_BASE_DAYS = 7

/** The usual RRF damping constant. */
export const RRF_K = 60

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

export const ageInDays = (iso: string, now: Date): number => Math.max(0, (now.getTime() - Date.parse(iso)) / DAY_MS)

export const recency = (ageDays: number): number => Math.exp(-ageDays / RECENCY_DECAY_DAYS)

/** Importance on a 0..1 scale: episodes carry 1..10, notes carry strength 0..1. */
export const importanceFactor = (importance: number): number => clamp01(importance)

export const stabilityDays = (importance01: number, accessCount: number): number =>
  STABILITY_BASE_DAYS * (0.5 + clamp01(importance01)) * (1 + Math.max(0, accessCount))

export const retention = (ageDays: number, stability: number): number =>
  stability <= 0 ? 0 : Math.exp(-ageDays / stability)

export const reciprocalRank = (rank: number): number => 1 / (RRF_K + rank)

export interface RerankFactors {
  readonly recency: number
  readonly importance: number
  readonly relevance: number
  readonly retention: number
}

/** The felt weight of a candidate: all four factors multiply. */
export const rerankScore = (factors: RerankFactors): number =>
  factors.recency * factors.importance * factors.relevance * factors.retention
