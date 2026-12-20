/**
 * WordPiece tokenization for the local dense embedder: BERT-style basic
 * tokenization (lowercase, accent folding, punctuation and CJK splits) and
 * greedy longest-match subwords, with no dependency beyond the vocab file.
 */

const CLS = "[CLS]"
const SEP = "[SEP]"
const UNK = "[UNK]"
const MAX_CHARS_PER_WORD = 100

export interface Tokenized {
  readonly ids: readonly number[]
  readonly attentionMask: readonly number[]
}

export interface TokenizeOptions {
  /** Ceiling for the whole sequence, special tokens included. */
  readonly maxTokens?: number
}

/** Parse a vocab.txt (one token per line) into token to id. */
export const loadVocab = (text: string): Map<string, number> => {
  const vocab = new Map<string, number>()
  text
    .split(/\r?\n/)
    .forEach((token, index) => {
      // A trailing newline is not a token; the file's last line may be empty.
      if (token.length === 0 && index > 0) return
      vocab.set(token, index)
    })
  return vocab
}

const isWhitespace = (char: string): boolean => /\s/u.test(char)
const isControl = (char: string): boolean => /\p{Cc}/u.test(char)
const isPunctuation = (char: string): boolean => /[\p{P}\p{S}]/u.test(char)
const isCjk = (char: string): boolean => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)

/** The words of a text after the basic tokenizer: cleaned, split, lowercased. */
export const basicWords = (text: string): readonly string[] => {
  const cleaned = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC")
  const words: string[] = []
  let current = ""
  const flush = (): void => {
    if (current.length > 0) words.push(current)
    current = ""
  }
  for (const char of cleaned) {
    if (isWhitespace(char) || isControl(char)) {
      flush()
    } else if (isPunctuation(char) || isCjk(char)) {
      flush()
      words.push(char)
    } else {
      current += char
    }
  }
  flush()
  return words
}

/** Split one word into the longest vocab pieces, `##` marking continuations. */
export const wordPieces = (word: string, vocab: ReadonlyMap<string, number>): readonly string[] => {
  const chars = [...word]
  if (chars.length > MAX_CHARS_PER_WORD) return [UNK]
  const pieces: string[] = []
  let start = 0
  while (start < chars.length) {
    let end = chars.length
    let piece: string | null = null
    while (start < end) {
      const candidate = chars.slice(start, end).join("")
      const subword = start > 0 ? `##${candidate}` : candidate
      if (vocab.has(subword)) {
        piece = subword
        break
      }
      end--
    }
    if (piece === null) return [UNK]
    pieces.push(piece)
    start = end
  }
  return pieces
}

/** Token ids and attention mask for one text, ready for a BERT-style encoder. */
export const tokenize = (
  text: string,
  vocab: ReadonlyMap<string, number>,
  options: TokenizeOptions = {},
): Tokenized => {
  const maxTokens = Math.max(2, Math.floor(options.maxTokens ?? 256))
  const unk = vocab.get(UNK) ?? 0
  const ids: number[] = [vocab.get(CLS) ?? 0]
  for (const word of basicWords(text)) {
    if (ids.length >= maxTokens - 1) break
    for (const piece of wordPieces(word, vocab)) {
      if (ids.length >= maxTokens - 1) break
      ids.push(vocab.get(piece) ?? unk)
    }
  }
  ids.push(vocab.get(SEP) ?? 0)
  return { ids, attentionMask: ids.map(() => 1) }
}
