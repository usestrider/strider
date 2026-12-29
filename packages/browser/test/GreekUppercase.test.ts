import { assert, describe, it } from "@effect/vitest"
import * as Engine from "../src/internal/engine.ts"

// V8's Greek mapping, which Chromium applies, is the reference: Firefox's scripts have none.
const native = (text: string): string => text.toLocaleUpperCase("el")

const range = (first: number, last: number): Array<string> =>
  Array.from({ length: last - first + 1 }, (_, index) => String.fromCodePoint(first + index))

/** Every code point of the two Greek blocks, and the ohm sign, which is mapped as an omega. */
const greek = [...range(0x370, 0x3ff), ...range(0x1f00, 0x1fff), "\u2126"]

/** The marks a letter's accents, breathings, length, dialytika, and iota subscript are written with, and others. */
const marks = [
  "\u0300",
  "\u0301",
  "\u0302",
  "\u0303",
  "\u0304",
  "\u0306",
  "\u0307",
  "\u0308",
  "\u0311",
  "\u0313",
  "\u0314",
  "\u0323",
  "\u0340",
  "\u0341",
  "\u0342",
  "\u0343",
  "\u0344",
  "\u0345",
  "\u037a"
]

const mismatches = (texts: Iterable<string>) => {
  const found: Array<{ text: string; actual: string; expected: string }> = []
  for (const text of texts) {
    const actual = Engine.upperGreek(text)
    const expected = native(text)
    if (actual !== expected) found.push({ text: escape(text), actual: escape(actual), expected: escape(expected) })
  }
  return found.slice(0, 20)
}

const escape = (text: string): string =>
  Array.from(text, (c) => c.codePointAt(0)!.toString(16).padStart(4, "0")).join(" ")

describe("uppercasing Greek", () => {
  it("maps each letter, alone and with one or two marks", () => {
    assert.deepStrictEqual(
      mismatches(function*() {
        for (const letter of greek) {
          yield letter
          for (const first of marks) {
            yield letter + first
            for (const second of marks) yield letter + first + second
          }
        }
      }()),
      []
    )
  })

  it("adds a dialytika to the iota or upsilon after a vowel that loses its accent", () => {
    assert.deepStrictEqual(
      mismatches(function*() {
        for (const letter of greek) {
          for (const mark of ["", ...marks]) {
            for (const next of ["α", "ι", "υ", "ί", "ϊ", "ἰ", "Ι"]) yield letter + mark + next
            for (const before of ["α", "ά", "α\u0301", "ι", "ΐ", "ί\u0308", "β\u0301", "ᾴ"]) {
              yield before + letter + mark
              yield before + letter + mark + "ι"
            }
          }
        }
        for (const separator of [" ", ".", "'", "-", "\u00ad", "\u200d", "\u0323", "1", "a"]) {
          yield `ά${separator}ι`
        }
      }()),
      []
    )
  })

  it("keeps the accent of an eta that is a word of its own", () => {
    const etas = [
      "η",
      "ή",
      "Ή",
      "ἠ",
      "ἤ",
      "ὴ",
      "ῆ",
      "η\u0301",
      "η\u0300",
      "η\u0342",
      "η\u0341",
      "ἠ\u0301",
      "ή\u0308",
      "η\u0301\u0308",
      "ή\u0345",
      "ῄ",
      "ή\u0304",
      "ή\u0323",
      "ή\u0307"
    ]
    const edges = [
      "",
      " ",
      ".",
      ",",
      "(",
      ")",
      "-",
      "_",
      "1",
      "α",
      "Α",
      "a",
      "é",
      "ß",
      "ǅ",
      "ʰ",
      "'",
      "ʼ",
      "·",
      ":",
      "\u00ad",
      "\u200d",
      "\u0301",
      "\u0345",
      "\u037a",
      "α'",
      "'α",
      "α.",
      ".α",
      "1'",
      "'1",
      "ή ",
      " ή",
      "𝐀",
      "😀"
    ]
    assert.deepStrictEqual(
      mismatches(function*() {
        for (const eta of etas) {
          for (const before of edges) {
            for (const after of edges) yield before + eta + after
          }
        }
      }()),
      []
    )
  })

  it("maps other text as the language-neutral mapping does", () => {
    const others = [..."aeiyéßﬁŉǰµǅ1 .𐐨𝐀😀ა", "ϣ", "\ud800", ""]
    assert.deepStrictEqual(
      mismatches(function*() {
        for (const other of others) {
          for (const mark of ["", ...marks]) {
            yield other + mark
            yield other + mark + "ι"
            yield "ά" + other + mark
          }
        }
      }()),
      []
    )
  })
})
