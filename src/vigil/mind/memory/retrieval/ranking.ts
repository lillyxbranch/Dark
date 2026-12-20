/**
 * Pure ranking math for recall.
 *
 * Retrieval fuses ranked lists with reciprocal rank fusion (RRF); the fused
 * candidates are then reranked by the felt importance of a memory:
 * recency × importance × relevance × retention.
 *
 * Retention follows the forgetting curve `R = exp(-Δt / S)`, where the
 * stability `S` grows with importance and with use (access count, with
 * diminishing returns) - so a memory that mattered, or that was recalled
 * before, fades more slowly.
 */

import { clamp01 } from "../../../../shared/text"
import { DAY_MS } from "../../../../shared/time"
import { BEATS_PER_DAY } from "../../rhythm/moment"

/** How quickly recency alone fades, in days. */
export const RECENCY_DECAY_DAYS = 14

/** Stability of a brand-new, unremarkable memory, in days. */
export const STABILITY_BASE_DAYS = 7

/** The usual RRF damping constant. */
export const RRF_K = 60

/**
 * How old a memory is, in the room's local days: beats lived since it was last
 * touched, over the beats in a day. Wall time never enters it.
 */
export const ageInDays = (lastAccessBeat: number, currentBeat: number): number =>
  Math.max(0, (currentBeat - lastAccessBeat) / BEATS_PER_DAY)

/**
 * Age read off the wall clock, for rows written before memory carried beats
 * (or a mind with no beat clock at all). The best estimate those rows allow.
 */
export const wallAgeInDays = (iso: string, now: Date): number =>
  Math.max(0, (now.getTime() - Date.parse(iso)) / DAY_MS)

export const recency = (ageDays: number): number => Math.exp(-ageDays / RECENCY_DECAY_DAYS)

/** Importance on a 0..1 scale: episodes carry 1..10, notes carry strength 0..1. */
export const importanceFactor = (importance: number): number => clamp01(importance)

/** Importance weighs a memory between half and one and a half. */
const IMPORTANCE_BASE = 0.5
const importanceWeight = (importance01: number): number => IMPORTANCE_BASE + clamp01(importance01)

/** Use adds a logarithmically damped factor: each access helps less than the one before. */
const useWeight = (accessCount: number): number => 1 + Math.log1p(Math.max(0, accessCount))

/**
 * Stability from importance and use: important memories fade slower, and each
 * access helps, but less than the one before (logarithmic), so a memory that is
 * recalled constantly can never become immortal and freeze the top of recall.
 */
export const stabilityDays = (importance01: number, accessCount: number): number =>
  STABILITY_BASE_DAYS * importanceWeight(importance01) * useWeight(accessCount)

/**
 * `stabilityDays` as a SQL expression over columns `importance` (0..1) and
 * `access_count`, so the fading scan ranks and limits by the very curve the
 * rerank reports. SQLite spells log1p as `ln(1 + x)`.
 */
export const STABILITY_SQL = `(${STABILITY_BASE_DAYS} * (${IMPORTANCE_BASE} + MIN(1.0, MAX(0.0, importance))) * (1 + ln(1 + MAX(0, access_count))))`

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
