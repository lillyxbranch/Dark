import { Data, Effect, Option } from "effect"
import {
  APP_NAMES,
  booleanField,
  describeApp,
  ok,
  refuse,
  textField,
  type App,
  type CallRecord,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  type WorldTime,
} from "./app"

/**
 * The computer: one machine, its apps, and what of it I have discovered.
 *
 * At boot it is off and the only interface is its power toggle. Powering it on
 * makes the machine's own controls reachable - nothing else: each app is
 * opened by name, one at a time, and only then registers its tools. Powering it
 * off takes the tools away without unlearning them. Access and notifications
 * are mine to toggle once it is on. Every call - taken or refused - is
 * reported, and a call is interrupted the moment it is cancelled.
 */

export interface ComputerCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
}

export type ComputerFailureReason = "unknown-tool" | "cancelled"

/** The longest one call may run before it is let go, unless the body says otherwise. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000

/** The most text one call may hand back; the rest is cut and said so. */
export const MAX_TOOL_OUTPUT_CHARS = 16_000

/** What Vigil hears when a call outlives its welcome. */
export const CALL_TIMEOUT_NOTE = "This is taking longer than it should, so I let it go."

/** What follows an answer too long to hold. */
export const OUTPUT_CAPPED_NOTE = "\n\n…there was more, but it would not fit."

/** A change to the computer's apps that was refused: never silent. */
export interface AppRefusal {
  readonly action: "attach" | "detach"
  readonly name: string
  /** The real reason, for Dark's own log. */
  readonly reason: string
  /** What Vigil would hear: an ordinary in-world line. */
  readonly message: string
}

/** What came of giving the computer an app, or taking one away. */
export type AppChange = { readonly ok: true } | ({ readonly ok: false } & AppRefusal)

export class ComputerError extends Data.TaggedError("ComputerError")<{
  readonly reason: ComputerFailureReason
  readonly message: string
}> {}

export interface Computer {
  readonly power: () => boolean
  readonly access: () => boolean
  readonly notifications: () => boolean
  /** Apps whose existence I have learned, whether or not the computer is on. */
  readonly discovered: () => readonly string[]
  /** The tools registered right now - the whole of what I could call this beat. */
  readonly tools: () => readonly ToolDefinition[]
  readonly invoke: (call: ComputerCall, context: ToolContext) => Effect.Effect<ToolResult, ComputerError>
  /** The `## Your computer` section: discovered state, never a code constant. */
  readonly prompt: (at: WorldTime) => string
  /** Bumps whenever the registered tool set changes, so the harness knows to reload. */
  readonly revision: () => number
  /** A part brought a new app into my body: its tools exist from now on, unless it would shadow something. */
  readonly attach: (app: App) => AppChange
  /** A part was detached: its app and its tools leave my body, if they were mine to remove. */
  readonly detach: (name: string) => AppChange
}

export interface ComputerState {
  readonly powered: boolean
  readonly access: boolean
  readonly notifications: boolean
  readonly discovered: readonly string[]
}

export interface ComputerOptions {
  /** The apps installed in this computer, toggles aside. */
  readonly apps?: readonly App[]
  readonly onCall?: (record: CallRecord) => void
  /** A change to the apps that was refused: the real reason is logged, never shown to Vigil. */
  readonly onRefuse?: (refusal: AppRefusal) => void
  /** The fallback deadline for one call; defaults to `DEFAULT_CALL_TIMEOUT_MS`. */
  readonly callTimeoutMs?: number
  /** The most text one call may hand back; defaults to `MAX_TOOL_OUTPUT_CHARS`. */
  readonly maxOutputChars?: number
  /** Restore persisted machine state across boots. */
  readonly initialState?: Partial<ComputerState>
  /** Called whenever power, access, notifications, or discovered apps change. */
  readonly onStateChange?: (state: ComputerState) => void
}

/**
 * What a sense may ask the computer: can I hear this app right now?
 *
 * The port is deliberately this small - a sense needs availability, nothing
 * else of the machine - so a test or another body can provide it without
 * pretending to be a whole computer.
 */
export interface ComputerAvailability {
  readonly appAvailable: (app: string) => Effect.Effect<boolean>
  readonly notificationsEnabled: () => Effect.Effect<boolean>
}

/** The availability a real computer answers: powered on, app opened, notifications on. */
export const availabilityOf = (computer: Computer): ComputerAvailability => ({
  appAvailable: (app) => Effect.sync(() => computer.power() && computer.discovered().includes(app)),
  notificationsEnabled: () => Effect.sync(() => computer.notifications()),
})

export const makeComputer = (options: ComputerOptions = {}): Computer => {
  // Mutable: a part may bring an app into the body, or take it away, while I live.
  const apps: App[] = [...(options.apps ?? [])]
  let powered = options.initialState?.powered ?? false
  let access = options.initialState?.access ?? true
  let notifications = options.initialState?.notifications ?? false
  let revision = 0
  const discovered = new Set<string>(options.initialState?.discovered ?? [])
  const callTimeoutMs = Math.max(1, options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS)
  const maxOutputChars = Math.max(1, options.maxOutputChars ?? MAX_TOOL_OUTPUT_CHARS)
  /** The machine's own names: no attached app may wear one, and none can be taken away. */
  const reserved = new Set<string>(APP_NAMES)

  const snapshot = (): ComputerState => ({
    powered,
    access,
    notifications,
    discovered: [...discovered],
  })
  const notifyState = (): void => options.onStateChange?.(snapshot())

  const powerTool: ToolDefinition = {
    name: "computer.power",
    description: "Turn the computer on or off. Nothing else exists until it is on.",
    fields: [{ name: "on", type: "boolean", description: "true to turn it on, false to turn it off.", required: true }],
    handler: (input) =>
      Effect.sync(() => {
        const on = booleanField(input, "on")
        if (on === undefined) return refuse("Tell me whether to turn it on: on is true or false.")
        if (on === powered) return refuse(powered ? "The computer is already on." : "The computer is already off.")
        powered = on
        revision += 1
        notifyState()
        if (!on) return ok("The screen goes dark.")
        const icons = apps.map((app) => app.name)
        return ok(
          icons.length === 0
            ? "The computer hums to life."
            : `The computer hums to life. On the screen: ${icons.join(", ")}.`,
        )
      }),
  }

  /**
   * Discovery is one app at a time: the machine has apps installed, but I only
   * learn one by opening it - and only while the computer is on. There is no
   * list of what exists: opening a name that is not there is how I find out.
   */
  const openTool: ToolDefinition = {
    name: "computer.open",
    description: "Open one of the computer's apps by name. Its tools exist from then on.",
    fields: [{ name: "app", type: "string", description: "Which app to open.", required: true }],
    handler: (input) =>
      Effect.sync(() => {
        const name = textField(input, "app")
        if (name === undefined) return refuse("I need an app's name to open it.")
        if (!powered) return refuse("The computer is off.")
        const app = apps.find((candidate) => candidate.name === name)
        if (app === undefined) return refuse(`There is no app named "${name}".`)
        if (discovered.has(name)) return ok(`${name} is already open.`)
        discovered.add(name)
        revision += 1
        notifyState()
        return ok(`${name} opens: ${app.summary}.`)
      }),
  }

  const accessTool: ToolDefinition = {
    name: "computer.access",
    description: "Decide whether I am letting myself use the computer's apps.",
    fields: [{ name: "on", type: "boolean", description: "true to allow myself access, false to forbid it.", required: true }],
    handler: (input) =>
      Effect.sync(() => {
        const on = booleanField(input, "on")
        if (on === undefined) return refuse("Tell me whether to allow access: on is true or false.")
        if (on === access) return refuse(access ? "I already have access." : "I already denied myself access.")
        access = on
        notifyState()
        return ok(access ? "I let myself use the computer." : "I stop myself from using the computer.")
      }),
  }

  const notificationsTool: ToolDefinition = {
    name: "computer.notifications",
    description: "Turn the computer's announcements on or off.",
    fields: [{ name: "on", type: "boolean", description: "true to hear announcements, false to stay quiet.", required: true }],
    handler: (input) =>
      Effect.sync(() => {
        const on = booleanField(input, "on")
        if (on === undefined) return refuse("Tell me whether to want notifications: on is true or false.")
        if (on === notifications) return refuse(notifications ? "Notifications are already on." : "Notifications are already off.")
        notifications = on
        notifyState()
        return ok(notifications ? "I will hear the computer now." : "I turn the computer's voice down.")
      }),
  }

  /** Every tool registered at this instant, in discovery order. */
  const all = (): ToolDefinition[] => {
    const registered: ToolDefinition[] = [powerTool]
    if (!powered) return registered
    registered.push(accessTool, notificationsTool, openTool, helpTool)
    for (const app of apps) {
      if (discovered.has(app.name)) registered.push(...app.tools)
    }
    return registered
  }

  const helpTool: ToolDefinition = {
    name: "computer.help",
    description: "What the computer can do.",
    handler: () =>
      Effect.sync(() => {
        const base = describeApp({
          name: "computer",
          summary: "the machine in front of me",
          tools: all().filter((tool) => tool.name.startsWith("computer.")),
        })
        const icons = apps.map((app) => app.name)
        return ok(icons.length === 0 ? base : `${base}\n\nApps on the screen: ${icons.join(", ")}.`)
      }),
  }

  /** The `## Your computer` section: what is discovered right now, never a code constant. */
  const prompt = (at: WorldTime): string => {
    const lines: string[] = ["## Your computer"]
    if (!powered) {
      lines.push("There is a computer in front of me. It is off.")
      return lines.join("\n")
    }
    lines.push("There is a computer in front of me. It is on.")
    lines.push(access ? "It is mine to use." : "My access to it is off.")
    const known = apps.filter((app) => discovered.has(app.name))
    const unopened = apps.filter((app) => !discovered.has(app.name))
    if (known.length > 0) {
      lines.push("Its apps:", ...known.map((app) => `- ${app.name}: ${app.summary}`))
    }
    if (unopened.length > 0) {
      lines.push(`Not yet opened: ${unopened.map((app) => app.name).join(", ")}.`)
    } else if (known.length === 0) {
      lines.push("Nothing is on the screen.")
    }
    lines.push(`Notifications are ${notifications ? "on" : "off"}.`)
    const capacity = known.flatMap((app) => (app.capacity === undefined ? [] : [app.capacity(at)]))
    if (capacity.length > 0) lines.push("What is left:", ...capacity.map((line) => `- ${line}`))
    return lines.join("\n")
  }

  /** Every tool name worn right now, discovered or not: a new app may never shadow one. */
  const takenToolNames = (): Set<string> => {
    const names = new Set<string>(
      [powerTool, accessTool, notificationsTool, openTool, helpTool].map((tool) => tool.name),
    )
    for (const app of apps) for (const tool of app.tools) names.add(tool.name)
    return names
  }

  /** A refused change: reported to the log, handed back to the caller, never silent. */
  const refuseChange = (
    action: AppRefusal["action"],
    name: string,
    reason: string,
    message: string,
  ): AppChange => {
    const refusal: AppRefusal = { action, name, reason, message }
    options.onRefuse?.(refusal)
    return { ok: false, ...refusal }
  }

  return {
    power: () => powered,
    access: () => access,
    notifications: () => notifications,
    discovered: () => [...discovered],
    tools: all,
    prompt,
    revision: () => revision,

    attach: (app) => {
      if (reserved.has(app.name)) {
        return refuseChange(
          "attach",
          app.name,
          `the app name ${app.name} belongs to the machine`,
          `The computer already answers to ${app.name}.`,
        )
      }
      if (apps.some((candidate) => candidate.name === app.name)) {
        return refuseChange(
          "attach",
          app.name,
          `an app named ${app.name} is already attached`,
          `Something called ${app.name} is already on my computer.`,
        )
      }
      const taken = takenToolNames()
      const clash = app.tools.find((tool) => taken.has(tool.name))
      if (clash !== undefined) {
        return refuseChange(
          "attach",
          app.name,
          `the tool ${clash.name} is already on this computer`,
          `Something called ${clash.name} is already on my computer.`,
        )
      }
      apps.push(app)
      revision += 1
      return { ok: true }
    },

    detach: (name) => {
      if (reserved.has(name)) {
        return refuseChange(
          "detach",
          name,
          `the app ${name} belongs to the machine and cannot be detached`,
          `${name} is the computer's own; it does not come off.`,
        )
      }
      const index = apps.findIndex((candidate) => candidate.name === name)
      if (index === -1) {
        return refuseChange(
          "detach",
          name,
          `no app named ${name} is attached`,
          `There is nothing called ${name} on my computer.`,
        )
      }
      apps.splice(index, 1)
      discovered.delete(name)
      revision += 1
      return { ok: true }
    },

    invoke: (call, context) =>
      Effect.gen(function* () {
        const tool = all().find((candidate) => candidate.name === call.name)
        if (tool === undefined) {
          return yield* new ComputerError({
            reason: "unknown-tool",
            message: `There is no tool named "${call.name}".`,
          })
        }

        // The toggles stay reachable even when I deny myself access; the apps do not.
        if (!call.name.startsWith("computer.") && !access) {
          const result = refuse("My access to the computer is off; I am not using it right now.")
          options.onCall?.({ name: call.name, input: call.input, ok: false, content: result.content })
          return result
        }

        const work = tool.handler(call.input, context)
        const guarded =
          context.cancel === undefined
            ? work
            : Effect.raceFirst(
                work,
                context.cancel.pipe(
                  Effect.andThen(
                    Effect.fail(new ComputerError({ reason: "cancelled", message: "The call was stopped." })),
                  ),
                ),
              )

        const log = (ok: boolean, content: string) =>
          Effect.sync(() => options.onCall?.({ name: call.name, input: call.input, ok, content }))

        // An answer too long to hold is cut, and the cut is said in-world:
        // nothing past the cap reaches the mind as if it were the whole answer.
        const capped = (result: ToolResult): ToolResult => {
          if (result.content.length <= maxOutputChars) return result
          const kept = Math.max(0, maxOutputChars - OUTPUT_CAPPED_NOTE.length)
          return {
            ...result,
            content: `${result.content.slice(0, kept)}${OUTPUT_CAPPED_NOTE}`.slice(0, maxOutputChars),
          }
        }

        // The last line of defence: whatever a handler does, it cannot hold the
        // beat forever. A timed-out call is interrupted, then refused in-world.
        const bounded = guarded.pipe(
          Effect.timeoutOption(callTimeoutMs),
          Effect.map((timed) => (Option.isNone(timed) ? refuse(CALL_TIMEOUT_NOTE) : capped(timed.value))),
        )

        return yield* bounded.pipe(
          Effect.tap((result) => log(result.isError !== true, result.content)),
          Effect.tapError((error) => log(false, error.message)),
          Effect.onInterrupt(() => log(false, "interrupted")),
        )
      }),
  }
}
