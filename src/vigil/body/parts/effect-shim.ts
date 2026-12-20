import { Effect as effect } from "effect"

/**
 * The one-release `effect` compatibility shim.
 *
 * Parts used to import the whole Effect library, fibers and runtime included.
 * SDK v2 gives them no concurrency at all: the host owns every fiber a part
 * could ever want, and a part only describes pure work. For one release
 * `import ... from "effect"` resolves here instead of to the library, so parts
 * written against the pure combinators keep loading while anything that
 * reached for `forkDaemon`, `forkScoped`, `runFork` or `Runtime` finds nothing.
 *
 * It is frozen: a part can neither add a capability for itself nor take one
 * away from another part.
 */
export const Effect = Object.freeze({
  sync: Object.freeze(effect.sync),
  succeed: Object.freeze(effect.succeed),
  fail: Object.freeze(effect.fail),
  gen: Object.freeze(effect.gen),
})
