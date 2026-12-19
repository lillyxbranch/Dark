import { Model, Provider } from "@opencode/plugin/effect"
import type { Effect } from "effect"

/**
 * Vigil's models, pinned here as facts about Vigil.
 *
 * Every model call in the harness goes through the `subq-alt` provider: the
 * tick reasons with Savant and cheap judgments use Snap. Both are passed
 * explicitly by the code that needs them - never taken from a catalog default,
 * and never `subq/...` or `opencode/...`.
 */
const subq = (id: string): Model.Ref => ({
  providerID: Provider.ID.make("subq-alt"),
  id: Model.ID.make(id),
})

/** The tick's reasoning model. */
export const SAVANT = subq("subq-savant-1.4")

/** The subconscious decision model, for cheap per-input judgments. */
export const SNAP = subq("subq-snap-1.3")

export const SAVANT_ID = `${String(SAVANT.providerID)}/${String(SAVANT.id)}`
export const SNAP_ID = `${String(SNAP.providerID)}/${String(SNAP.id)}`

/** Select the tick's model on Vigil's session, whatever configuration says. */
export const pinVigilModel = <E>(
  select: (model: Model.Ref) => Effect.Effect<void, E>,
): Effect.Effect<void, E> => select(SAVANT)
