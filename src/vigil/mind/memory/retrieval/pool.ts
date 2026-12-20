import type { RecallHit } from "../types"

/**
 * One recall shared fairly across cues.
 *
 * Each cue gets its own ranked list, and the pool interleaves them round-robin
 * - every cue's best hit, then every cue's second, and so on - so a single
 * talkative cue cannot fill every slot. A memory found by more than one cue is
 * kept once, at its first (best-ranked) appearance; the slot it would have
 * taken goes to the next cue instead. Blank cues are ignored.
 */
export const recallPool = (
  cues: readonly string[],
  perCue: number,
  total: number,
  recall: (cue: string, k: number) => readonly RecallHit[],
): readonly RecallHit[] => {
  if (perCue <= 0 || total <= 0) return []
  const unique = [...new Set(cues.map((cue) => cue.trim()).filter((cue) => cue.length > 0))]
  const ranked = unique.map((cue) => recall(cue, perCue))
  const pooled: RecallHit[] = []
  const seen = new Set<string>()
  for (let rank = 0; rank < perCue && pooled.length < total; rank++) {
    for (const hits of ranked) {
      const hit = hits[rank]
      if (hit === undefined || seen.has(hit.id)) continue
      seen.add(hit.id)
      pooled.push(hit)
      if (pooled.length >= total) return pooled
    }
  }
  return pooled
}
