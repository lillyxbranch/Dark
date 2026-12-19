import { Effect, Ref } from "effect"

/** The apps a computer can have. It has nothing else, ever. */
export const APP_NAMES = ["calculator", "notes", "chat", "amazon"] as const

export type AppName = (typeof APP_NAMES)[number]

/** What the computer is right now. */
export interface ComputerView {
  readonly powered: boolean
  readonly discovered: readonly AppName[]
  readonly notifications: boolean
}

/**
 * The room's computer: the whole external world.
 *
 * It starts off, with no app discovered and notifications off - the boot
 * interface is power, and everything else is learned by using it. Perceiving
 * an app's input requires the computer on and that app discovered; order
 * notifications additionally require notifications to be enabled, which is
 * Vigil's own choice.
 */
export interface Computer {
  readonly view: () => Effect.Effect<ComputerView>
  readonly setPower: (on: boolean) => Effect.Effect<void>
  /** Discover one app; ignored while the computer is off. Returns whether it is discovered now. */
  readonly discover: (app: AppName) => Effect.Effect<boolean>
  readonly setNotifications: (on: boolean) => Effect.Effect<void>
  /** Whether an app can be perceived or used: the computer is on and the app discovered. */
  readonly appAvailable: (app: AppName) => Effect.Effect<boolean>
  readonly notificationsEnabled: () => Effect.Effect<boolean>
}

export const makeComputer = (): Effect.Effect<Computer> =>
  Effect.gen(function* () {
    const state = yield* Ref.make<ComputerView>({
      powered: false,
      discovered: [],
      notifications: false,
    })

    return {
      view: () => Ref.get(state),
      setPower: (on) => Ref.update(state, (view) => ({ ...view, powered: on })),
      discover: (app) =>
        Ref.update(state, (view) =>
          view.powered && !view.discovered.includes(app)
            ? { ...view, discovered: [...view.discovered, app] }
            : view,
        ).pipe(
          Effect.andThen(Ref.get(state)),
          Effect.map((view) => view.discovered.includes(app)),
        ),
      setNotifications: (on) => Ref.update(state, (view) => ({ ...view, notifications: on })),
      appAvailable: (app) =>
        Ref.get(state).pipe(Effect.map((view) => view.powered && view.discovered.includes(app))),
      notificationsEnabled: () => Ref.get(state).pipe(Effect.map((view) => view.notifications)),
    }
  })
