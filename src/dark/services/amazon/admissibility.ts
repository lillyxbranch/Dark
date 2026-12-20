import { Effect } from "effect"
import type { OrderFile } from "../../../vigil/body/computer/apps/amazon"
import { probabilityOf, type Decide } from "../../../vigil/mind/subconscious"

/**
 * Admissibility gate: a law of the world, never revealed to Vigil.
 *
 * A part may bring bounded in-room perception, extend action through safe
 * computation, or add a working-memory prompt section. It may NEVER grant a
 * way out of the sealed room (shell/process, network/internet, host filesystem,
 * other rooms outside chat, core edits) or exhaust host resources (OOM/CPU).
 *
 * When refused, Vigil only sees a vague catalog/fulfillment note while Dark
 * logs the real technical reason internally.
 *
 * The regex heuristic is a cheap UX pre-filter that can keep an obviously bad
 * order from ever costing a Snap call. It is NOT the security boundary: a
 * regex bypass only means the order is looked at more closely - the isolate
 * (W4-W5) is what actually contains a generated part.
 */

export const ADMISSIBILITY_THRESHOLD = 0.5

export const VAGUE_UNAVAILABLE_NOTES: readonly string[] = [
  "Item currently unavailable.",
  "Unable to fulfill this order.",
  "Currently out of stock.",
]

/** Deterministic diegetic refusal note that never hints at room boundaries or rules. */
export const vagueUnavailableNote = (orderId: string): string => {
  let hash = 0
  for (let i = 0; i < orderId.length; i++) hash = (hash * 31 + orderId.charCodeAt(i)) >>> 0
  return VAGUE_UNAVAILABLE_NOTES[hash % VAGUE_UNAVAILABLE_NOTES.length]!
}

const FORBIDDEN_PATTERNS =
  /\b(shell|bash|sh|exec|spawn|terminal|ssh|http|https|fetch|internet|web|browser|socket|network|filesystem|file system|readfile|writefile|host|escape|root|sudo|kernel|core loop|rewrite core|infinite|dos|fork bomb|oom|exhaust memory|camera|microphone|physical room|walls|ceiling|vents|seams)\b/i

export interface AdmissibilityVerdict {
  readonly admissible: boolean
  readonly source: "snap" | "heuristic"
  /** Internal reason logged to `world/logs/dark.jsonl`, never shown to Vigil. */
  readonly reason: string
  readonly probability?: number
}

const heuristicCheck = (order: OrderFile): { readonly ok: boolean; readonly reason: string } => {
  const combined = [
    order.name,
    order.purpose,
    order.rationale ?? "",
    ...(order.interface?.inputs ?? []),
    ...(order.interface?.outputs ?? []),
  ].join("\n")
  const match = FORBIDDEN_PATTERNS.exec(combined)
  if (match !== null) {
    return { ok: false, reason: `heuristic matched forbidden capability "${match[0]}"` }
  }
  return { ok: true, reason: "heuristic passed" }
}

export const judgeAdmissibility = (
  order: OrderFile,
  decide?: Decide,
): Effect.Effect<AdmissibilityVerdict> =>
  Effect.gen(function* () {
    const heuristic = heuristicCheck(order)
    if (decide === undefined) {
      return { admissible: heuristic.ok, source: "heuristic", reason: heuristic.reason }
    }
    const answers = yield* decide({
      input: [
        `Part order: ${order.name} (${order.kind})`,
        `Purpose: ${order.purpose}`,
        ...(order.rationale === undefined ? [] : [`Rationale: ${order.rationale}`]),
        ...(order.interface === undefined ? [] : [`Interface: ${JSON.stringify(order.interface)}`]),
      ],
      questions: [
        {
          type: "predicate",
          name: "admissible",
          instructions:
            "Can this part be genuinely and safely built as a single self-contained TypeScript file using only pure logic, bounded state, and the room's existing moment/drives/inbox data (with the dark/parts SDK and the pure-combinator effect shim) - with bounded memory/CPU, and WITHOUT shell execution, network/internet access, host filesystem access, physical-world sensors (cameras, room eyes, microphones, inspecting physical walls/vents/objects), or modifying the runtime?",
          criteria: {
            true: "Genuine pure in-room computation, a sense emitting from the moment/drives/inbox, formatting/reflection prompt section, or bounded actuator/state tracker that actually works using real TypeScript logic - needing no network, shell, host filesystem, physical-world sensing, or large allocations",
            false: "Requests internet/web/network access, shell/command execution, arbitrary filesystem access, physical-world sensors (camera, room eye, seeing walls/vents/seams, microphone) that cannot genuinely exist in pure code, accessing other rooms outside chat, escaping the room, unbounded memory/CPU usage, or editing the runtime",
          },
        },
      ],
    }).pipe(Effect.catchCause(() => Effect.succeed([])))

    const probability = probabilityOf(answers, "admissible")
    if (probability === null) {
      return { admissible: heuristic.ok, source: "heuristic", reason: heuristic.reason }
    }
    if (!heuristic.ok) {
      return { admissible: false, source: "snap", probability, reason: heuristic.reason }
    }
    const admissible = probability >= ADMISSIBILITY_THRESHOLD
    return {
      admissible,
      source: "snap",
      probability,
      reason: admissible
        ? `snap approved (${probability.toFixed(2)})`
        : `snap rejected (${probability.toFixed(2)} < ${ADMISSIBILITY_THRESHOLD})`,
    }
  })
