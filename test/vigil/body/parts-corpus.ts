/**
 * The corpus of sources the static sandbox is judged against.
 *
 * VALID_PART_CORPUS holds realistic, well-behaved parts - one of every kind,
 * plus tricky-but-benign code - so an allowlist change that starts refusing
 * ordinary parts is caught as a false positive.
 *
 * ADVERSARIAL_PART_SOURCES holds one source per attack vector a regex/string
 * stripper cannot see through. Each must be refused, and for the stated reason
 * (not merely because it failed to parse).
 */

export interface ValidPartFixture {
  readonly name: string
  readonly kind: "sense" | "actuator" | "prompt-section"
  readonly source: string
}

export interface AdversarialFixture {
  readonly name: string
  readonly source: string
  /** A fragment the refusal reason must mention, proving the vector was understood. */
  readonly reason: string
}

export const VALID_PART_CORPUS: readonly ValidPartFixture[] = [
  {
    name: "prompt-section: nested templates, quotes and optional state",
    kind: "prompt-section",
    source: [
      'import { definePromptSection } from "dark/parts"',
      "",
      "export default definePromptSection({",
      '  name: "daylight",',
      '  key: "daylight",',
      "  order: 10,",
      "  render: (state) => {",
      '    const inbox = state.inbox.length === 0 ? "nothing new" : `${state.inbox.length} letters`',
      '    return `The day is ${state.moment.day} and the inbox holds ${inbox}: "${state.inbox[0] ?? "quiet"}".`',
      "  },",
      "})",
    ].join("\n"),
  },
  {
    name: "actuator: regex shapes, benign loops and banned words in strings",
    kind: "actuator",
    source: [
      'import { Effect } from "effect"',
      'import { createBoundedStore, defineActuator, ok, refuse, textField } from "dark/parts"',
      "",
      "// A regex that looks like the opening of a block comment, and words that only look banned.",
      "const COMMENT_SHAPED = /\\/\\*/",
      'const NOTES = "process.env, eval(), Function() - all just words in here"',
      "",
      "const tally = (text: string): Record<string, number> => {",
      "  const counts: Record<string, number> = {}",
      '  for (const word of text.split(/\\s+/).filter((word) => word.length > 0)) {',
      "    counts[word] = (counts[word] ?? 0) + 1",
      "  }",
      "  return counts",
      "}",
      "",
      "export default defineActuator({",
      '  name: "ledger",',
      "  tools: [",
      "    {",
      '      name: "ledger.count",',
      '      description: "Counts the words in a line of text.",',
      '      fields: [textField("input", "The text to count.", true)],',
      "      handler: (input) =>",
      "        Effect.sync(() => {",
      '          const text = typeof input.input === "string" ? input.input : ""',
      '          if (text.length === 0) return refuse("Nothing to count.")',
      "          const store = createBoundedStore(512)",
      "          const counts = tally(text)",
      "          let distinct = 0",
      "          for (const word in counts) {",
      "            distinct += 1",
      "            store.set(word, counts[word])",
      "          }",
      "          let index = 0",
      "          while (index < 5 && index < text.length) index += 1",
      '          return ok(`${distinct} distinct words in ${text.length} characters: "${text.slice(0, index)}"`)',
      "        }),",
      "    },",
      "  ],",
      "})",
    ].join("\n"),
  },
  {
    name: "sense: the effect compatibility shim's combinators",
    kind: "sense",
    source: [
      'import { Effect } from "effect"',
      'import { defineSense } from "dark/parts"',
      "",
      "export default defineSense({",
      '  name: "heartbeat",',
      "  start: (emit) =>",
      "    Effect.gen(function* () {",
      '      yield* emit("The room breathes.")',
      "    }),",
      "})",
    ].join("\n"),
  },
  {
    name: "actuator: handlers returning plain values and promises",
    kind: "actuator",
    source: [
      'import { defineActuator, ok } from "dark/parts"',
      "",
      "export default defineActuator({",
      '  name: "plain",',
      "  tools: [",
      '    { name: "plain.now", description: "Answer at once.", handler: () => ok("now") },',
      '    { name: "plain.later", description: "Answer eventually.", handler: async () => ok("later") },',
      "  ],",
      "})",
    ].join("\n"),
  },
]

export const ADVERSARIAL_PART_SOURCES: readonly AdversarialFixture[] = [
  {
    name: "constructor chain off an object literal",
    source: "({}).constructor.constructor('return process')()",
    reason: "constructor",
  },
  {
    name: "regex literal holding a comment opener before a banned token",
    source: "const re = /\\/*/; export const leaked = process.env",
    reason: "process",
  },
  {
    name: "unicode escape spelling eval",
    source: 'export const x = \\u0065val("1 + 1")',
    reason: "eval",
  },
  {
    name: "member access reaching Function",
    source: "export const x = ({}).Function",
    reason: "Function",
  },
  {
    name: "unbounded loop hidden behind a constant",
    source: "const spin = true; while (spin) {}",
    reason: "loop",
  },
  {
    name: "unbounded loop whose test is an always-truthy expression",
    source: "while (!![]) {}",
    reason: "loop",
  },
  {
    name: "template expression whose string holds the closing brace",
    source: 'const s = `${"}" + process.env}`',
    reason: "process",
  },
  {
    name: "fiber escape through the effect compatibility shim",
    source: 'import { Effect } from "effect"\nexport const x = Effect.forkDaemon',
    reason: "forkDaemon",
  },
  {
    name: "runtime escape imported by name",
    source: 'import { Runtime } from "effect"',
    reason: "Runtime",
  },
]
