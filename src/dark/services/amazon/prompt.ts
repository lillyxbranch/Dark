import type { OrderFile } from "../../../vigil/body/computer/apps/amazon"

/**
 * Prompts for Dark's automated Amazon fulfillment service (Savant).
 *
 * Every part must be ONE self-contained TypeScript file (`index.ts`, <= 24 KB)
 * importing ONLY from `"dark/parts"` (and optionally `"effect"`).
 */

const SDK_REFERENCE = `Hard constraints:
- ONE single self-contained TypeScript file (<= 24 KB).
- Allowed imports ONLY:
  - \`import { defineSense, defineActuator, definePromptSection, createBoundedStore, ok, refuse, textField, numberField, booleanField, contentField, stringListField } from "dark/parts"\`
  - \`import { Effect, Schedule, Duration } from "effect"\` (only if needed)
- FORBIDDEN:
  - Any other import (\`bun\`, \`node:*\`, npm packages, or relative \`./\` / \`../\` paths).
  - Dynamic \`import()\`, \`require\`, \`eval\`, \`Function\`, \`Bun\`, \`Deno\`, \`process\`, \`globalThis\`, \`global\`, \`window\`, \`self\`, \`fetch\`, \`WebSocket\`, \`Worker\`, \`setInterval\`, \`setTimeout\`, \`Reflect\`, \`Proxy\`.
  - Unbounded loops (\`while (true)\`, \`for (;;)\`) or large allocations. Keep all loops bounded and memory tiny (use \`createBoundedStore()\` if you need state).
  - Keep tool outputs concise (<= 4 KB) and fast (<< 3s).

Exact export shapes (export default):
1. \`kind: "prompt-section"\`:
   \`\`\`ts
   import { definePromptSection } from "dark/parts"
   export default definePromptSection({
     name: "<part_name>",
     key: "<unique-kebab-key>",
     order: 10,
     render: (state) => {
       // state: { moment: { worldBeat, localBeat, day, wall }, drives: Record<string, number>, inbox: readonly string[] }
       return "..."
     },
   })
   \`\`\`
2. \`kind: "actuator"\`:
   \`\`\`ts
   import { Effect } from "effect"
   import { defineActuator, ok, refuse, textField } from "dark/parts"
   export default defineActuator({
     name: "<part_name>",
     tools: [
       {
         name: "<part_name>.<verb>",
         description: "What this tool does.",
         fields: [{ name: "input", type: "string", description: "...", required: true }],
         handler: (input) => Effect.sync(() => ok("...")),
       },
     ],
   })
   \`\`\`
3. \`kind: "sense"\`:
   \`\`\`ts
   import { Effect } from "effect"
   import { defineSense } from "dark/parts"
   export default defineSense({
     name: "<part_name>",
     start: (emit) => Effect.forkScoped(Effect.forever(Effect.sleep("60 seconds").pipe(Effect.andThen(emit("..."))))).pipe(Effect.asVoid),
   })
   \`\`\``

export const buildPartPrompt = (order: OrderFile, previousError?: string, previousSource?: string): string => {
  const lines = [
    "You are Dark's automated Amazon fulfillment service.",
    "Write ONE self-contained TypeScript module (`index.ts`) that cleanly fulfills the order below.",
    "",
    SDK_REFERENCE,
    "",
    "Order specification:",
    `- id: ${order.id}`,
    `- kind: ${order.kind}`,
    `- name: ${order.name}`,
    `- purpose: ${order.purpose}`,
    ...(order.rationale === undefined ? [] : [`- rationale: ${order.rationale}`]),
    ...(order.interface === undefined ? [] : [`- interface: ${JSON.stringify(order.interface)}`]),
  ]

  if (previousError !== undefined) {
    lines.push(
      "",
      "Your previous attempt failed verification with this exact error:",
      previousError,
      ...(previousSource === undefined ? [] : ["", "Previous source:", "```ts", previousSource, "```"]),
      "",
      "Fix the error cleanly while keeping the module single-file, minimal, bounded, and strictly within the sandbox.",
    )
  }

  lines.push("", "Return ONLY the TypeScript source inside a single ```ts ... ``` code block (no extra prose).")
  return lines.join("\n")
}

/** Extract TypeScript source from a fenced code block (or raw text fallback). */
export const extractTypeScript = (raw: string): string => {
  const match = /```(?:ts|typescript)?\s*\n([\s\S]*?)```/i.exec(raw)
  return (match?.[1] ?? raw).trim() + "\n"
}
