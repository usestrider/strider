/**
 * What Chromium's adapter sends that the event alone doesn't give: a key's place on the keyboard, and the button a
 * move holds.
 */
import { assert, describe, it } from "@effect/vitest"
import { heldButton, keyLocation } from "../src/internal/cdpAdapter/mapping.ts"

describe("keyLocation", () => {
  it("places the left and right modifiers, the numeric keypad, and every other key as standard", () => {
    const codes = ["ShiftLeft", "MetaLeft", "AltRight", "ControlRight", "Numpad7", "NumpadEnter"]
    assert.deepStrictEqual(codes.map(keyLocation), [1, 1, 2, 2, 3, 3])
    const standard = ["KeyA", "BracketLeft", "BracketRight", "ArrowLeft", "ArrowRight", "Space", ""]
    assert.deepStrictEqual(standard.map(keyLocation), [0, 0, 0, 0, 0, 0, 0])
  })
})

describe("heldButton", () => {
  it("names the first button held, back and forward included", () => {
    assert.deepStrictEqual([0, 1, 2, 4, 8, 16, 24].map(heldButton), [
      "none",
      "left",
      "right",
      "middle",
      "back",
      "forward",
      "back"
    ])
  })
})
