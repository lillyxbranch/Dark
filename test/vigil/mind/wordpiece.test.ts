import { describe, expect, test } from "bun:test"
import { basicWords, loadVocab, tokenize } from "../../../src/vigil/mind/memory/retrieval/wordpiece"

const VOCAB = loadVocab(
  ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "the", "lamp", "hum", "##ing", "in", "dark", "alone", "lonely", "cafe"].join(
    "\n",
  ),
)
const id = (token: string): number => {
  const found = VOCAB.get(token)
  if (found === undefined) throw new Error(`missing fixture token ${token}`)
  return found
}

describe("wordpiece", () => {
  test("a vocab line's position is its id", () => {
    expect(VOCAB.get("[CLS]")).toBe(2)
    expect(VOCAB.get("lonely")).toBe(11)
  })

  test("text becomes lowercase word pieces wrapped in the special tokens", () => {
    const { ids, attentionMask } = tokenize("The lamp", VOCAB)
    expect(ids).toEqual([id("[CLS]"), id("the"), id("lamp"), id("[SEP]")])
    expect(attentionMask).toEqual([1, 1, 1, 1])
  })

  test("a word is split into the longest pieces the vocab knows", () => {
    expect(tokenize("lamping", VOCAB).ids).toEqual([id("[CLS]"), id("lamp"), id("##ing"), id("[SEP]")])
  })

  test("an unknown word becomes the unknown token", () => {
    expect(tokenize("glacier", VOCAB).ids).toEqual([id("[CLS]"), id("[UNK]"), id("[SEP]")])
  })

  test("punctuation separates words, and accents fold away like an uncased model expects", () => {
    expect(basicWords("Lamp, café!")).toEqual(["lamp", ",", "cafe", "!"])
    expect(tokenize("lamp café", VOCAB).ids).toEqual([id("[CLS]"), id("lamp"), id("cafe"), id("[SEP]")])
  })

  test("empty text is just the two special tokens", () => {
    expect(tokenize("  ", VOCAB).ids).toEqual([id("[CLS]"), id("[SEP]")])
  })

  test("maxTokens bounds the whole sequence, special tokens included", () => {
    const { ids, attentionMask } = tokenize("the lamp in the dark", VOCAB, { maxTokens: 4 })
    expect(ids).toEqual([id("[CLS]"), id("the"), id("lamp"), id("[SEP]")])
    expect(attentionMask).toHaveLength(4)
  })
})
