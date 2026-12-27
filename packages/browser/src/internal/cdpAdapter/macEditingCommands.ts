/**
 * The editing commands macOS gives keyboard shortcuts, for a Chromium that runs there. Chromium's own key table
 * leaves them to the system, which names a command for a person's key press; an injected key skips the system, so
 * it edits only if the command is sent with it. The chords are those of macOS's standard key bindings and Chrome's
 * Edit menu that Chromium's table lacks on macOS. Each command is named as Chromium's Cocoa view sends it.
 */
import type * as Adapter from "../adapter.ts"

// Each chord's modifiers are in the order `Shift`, `Control`, `Alt`, `Meta`, and a character is in lower case
const commands: ReadonlyMap<string, string> = new Map(Object.entries({
  // Chrome's Edit menu
  "Meta+a": "selectAll",
  "Meta+c": "copy",
  "Meta+v": "paste",
  "Meta+x": "cut",
  "Meta+z": "undo",
  "Shift+Meta+z": "redo",
  "Shift+Meta+v": "pasteAndMatchStyle",
  "Shift+Alt+Meta+v": "pasteAndMatchStyle",
  // Command
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Shift+Meta+Backspace": "deleteToBeginningOfLine",
  "Meta+ArrowLeft": "moveToLeftEndOfLine",
  "Meta+ArrowRight": "moveToRightEndOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Shift+Meta+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Shift+Meta+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "Shift+Meta+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "Shift+Meta+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  // Control
  "Control+a": "moveToBeginningOfParagraph",
  "Control+b": "moveBackward",
  "Control+d": "deleteForward",
  "Control+e": "moveToEndOfParagraph",
  "Control+f": "moveForward",
  "Control+h": "deleteBackward",
  "Control+k": "deleteToEndOfParagraph",
  "Control+n": "moveDown",
  "Control+p": "moveUp",
  "Control+t": "transpose",
  "Control+v": "MovePageDown",
  "Control+y": "yank",
  "Control+Backspace": "deleteBackwardByDecomposingPreviousCharacter",
  "Control+ArrowLeft": "moveToLeftEndOfLine",
  "Control+ArrowRight": "moveToRightEndOfLine",
  "Shift+Control+a": "moveToBeginningOfParagraphAndModifySelection",
  "Shift+Control+b": "moveBackwardAndModifySelection",
  "Shift+Control+e": "moveToEndOfParagraphAndModifySelection",
  "Shift+Control+f": "moveForwardAndModifySelection",
  "Shift+Control+n": "moveDownAndModifySelection",
  "Shift+Control+p": "moveUpAndModifySelection",
  "Shift+Control+v": "MovePageDownAndModifySelection",
  "Shift+Control+Backspace": "deleteBackwardByDecomposingPreviousCharacter",
  "Shift+Control+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Shift+Control+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  // Option
  "Shift+Alt+Backspace": "deleteWordBackward",
  "Shift+Alt+Delete": "deleteWordForward",
  "Shift+Alt+ArrowUp": "moveParagraphBackwardAndModifySelection",
  "Shift+Alt+ArrowDown": "moveParagraphForwardAndModifySelection",
  "Shift+Alt+PageUp": "MovePageUp",
  "Shift+Alt+PageDown": "MovePageDown",
  // Control with Option
  "Control+Alt+b": "moveWordBackward",
  "Control+Alt+f": "moveWordForward",
  "Control+Alt+Backspace": "deleteWordBackward",
  "Shift+Control+Alt+b": "moveWordBackwardAndModifySelection",
  "Shift+Control+Alt+f": "moveWordForwardAndModifySelection",
  "Shift+Control+Alt+Backspace": "deleteWordBackward"
}))

/**
 * The command macOS gives a key held with these modifiers, matched by the character typed, whatever key of the
 * layout typed it.
 */
export const macEditingCommand = (key: string, modifiers: Adapter.Modifiers): string | undefined =>
  commands.get(
    (modifiers.shift ? "Shift+" : "") +
      (modifiers.control ? "Control+" : "") +
      (modifiers.alt ? "Alt+" : "") +
      (modifiers.meta ? "Meta+" : "") +
      (key.length === 1 ? key.toLowerCase() : key)
  )
