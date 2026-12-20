import { Effect } from "effect"
import {
  describeApp,
  ok,
  refuse,
  textField,
  type App,
  type ToolDefinition,
} from "../app"

/**
 * The calculator: arithmetic on one line.
 *
 * It is a parser and evaluator over numbers and operators - never `eval` -
 * so an expression can compute but can never run code. Anything it does not
 * understand is refused, and a result that is not a finite number is no result.
 */

/** Longest expression it will read: a calculator, not a program. */
export const MAX_EXPRESSION = 500

/** How deep parentheses and unary signs may nest before the parser refuses. */
export const MAX_DEPTH = 32

type Token =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "op"; readonly value: "+" | "-" | "*" | "/" | "%" | "**" }
  | { readonly kind: "(" }
  | { readonly kind: ")" }

const tokenize = (source: string): Token[] | null => {
  const tokens: Token[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index] as string
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === "(" || char === ")") {
      tokens.push(char === "(" ? { kind: "(" } : { kind: ")" })
      index += 1
      continue
    }
    if ("+-*/%".includes(char)) {
      const next = source[index + 1]
      if (char === "*" && next === "*") {
        tokens.push({ kind: "op", value: "**" })
        index += 2
      } else {
        tokens.push({ kind: "op", value: char as "+" | "-" | "*" | "/" | "%" })
        index += 1
      }
      continue
    }
    if (/[0-9.]/.test(char)) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(index))
      if (match === null) return null
      const value = Number(match[0])
      if (!Number.isFinite(value)) return null
      tokens.push({ kind: "number", value })
      index += match[0].length
      continue
    }
    return null
  }
  return tokens
}

class ParseError extends Error {}
class ArithmeticError extends Error {}

/** Recursive descent: unary → power → product → sum, exponent right-associative. */
const evaluate = (tokens: readonly Token[]): number => {
  let position = 0
  let depth = 0
  const peek = (): Token | undefined => tokens[position]
  const take = (): Token => {
    const token = tokens[position]
    if (token === undefined) throw new ParseError("The expression ended early.")
    position += 1
    return token
  }

  /** One level of parser nesting: a parenthesis or a unary sign. */
  const descend = <T>(parse: () => T): T => {
    depth += 1
    try {
      if (depth > MAX_DEPTH) throw new ParseError(`That expression nests deeper than ${MAX_DEPTH} levels.`)
      return parse()
    } finally {
      depth -= 1
    }
  }

  const sum = (): number => {
    let value = product()
    for (;;) {
      const token = peek()
      if (token?.kind !== "op" || (token.value !== "+" && token.value !== "-")) return value
      take()
      const right = product()
      value = token.value === "+" ? value + right : value - right
    }
  }

  const product = (): number => {
    let value = unary()
    for (;;) {
      const token = peek()
      if (token?.kind !== "op" || (token.value !== "*" && token.value !== "/" && token.value !== "%")) return value
      take()
      const right = unary()
      if ((token.value === "/" || token.value === "%") && right === 0) throw new ArithmeticError("Division by zero.")
      value = token.value === "*" ? value * right : token.value === "/" ? value / right : value % right
    }
  }

  const unary = (): number => {
    const token = peek()
    if (token?.kind === "op" && token.value === "-") {
      take()
      return descend(() => -unary())
    }
    if (token?.kind === "op" && token.value === "+") {
      take()
      return descend(() => unary())
    }
    return power()
  }

  const power = (): number => {
    const base = primary()
    const token = peek()
    if (token?.kind === "op" && token.value === "**") {
      take()
      // Right-associative, and the exponent may be signed: 2 ** -2.
      return base ** unary()
    }
    return base
  }

  const primary = (): number => {
    const token = take()
    if (token.kind === "number") return token.value
    if (token.kind === "(") {
      return descend(() => {
        const value = sum()
        const close = take()
        if (close.kind !== ")") throw new ParseError("Expected a closing parenthesis.")
        return value
      })
    }
    throw new ParseError("Expected a number.")
  }

  const value = sum()
  if (position !== tokens.length) throw new ParseError("I did not understand the rest.")
  return value
}

/** Trim floating noise without lying about the magnitude of the number. */
export const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) return String(value)
  const rounded = Number(value.toPrecision(12))
  return String(rounded)
}

export const computeExpression = (expression: string): { readonly value: number } | { readonly error: string } => {
  if (expression.length > MAX_EXPRESSION) return { error: `That expression is longer than ${MAX_EXPRESSION} characters.` }
  const tokens = tokenize(expression)
  if (tokens === null || tokens.length === 0) return { error: "That is not arithmetic I can read." }
  try {
    const value = evaluate(tokens)
    if (!Number.isFinite(value)) return { error: "That result is not a finite number." }
    return { value }
  } catch (error) {
    if (error instanceof ArithmeticError) return { error: error.message }
    if (error instanceof ParseError) return { error: error.message }
    return { error: "That is not arithmetic I can read." }
  }
}

export const makeCalculatorApp = (): App => {
  const compute: ToolDefinition = {
    name: "calculator.compute",
    description: "Compute an arithmetic expression: + - * / % **, parentheses and numbers.",
    fields: [
      {
        name: "expression",
        type: "string",
        description: "What to compute, e.g. (2 + 3) * 4",
        required: true,
      },
    ],
    handler: (input) =>
      Effect.sync(() => {
        const expression = textField(input, "expression")
        if (expression === undefined) return refuse("I need an expression to compute.")
        const result = computeExpression(expression)
        return "error" in result ? refuse(result.error) : ok(`= ${formatNumber(result.value)}`)
      }),
  }

  const help: ToolDefinition = {
    name: "calculator.help",
    description: "What the calculator can do.",
    handler: () =>
      Effect.sync(() =>
        ok(describeApp({ name: "calculator", summary: "arithmetic on one line", tools: [compute, help] })),
      ),
  }

  return { name: "calculator", summary: "arithmetic on one line", tools: [compute, help] }
}
