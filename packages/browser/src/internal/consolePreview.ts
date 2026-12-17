/**
 * A console argument's text, previewed from what the browser sends with the message, as its devtools print it:
 * `[1, 2, 3]`, `{a: 1}`, `[empty, 1, empty x 2, 2]`, `Map(1) {'k' => 1}`, `div#d.c`, `Window`. Inside a preview, a
 * string is quoted and an object reads as its class (`[Array(2), Object]`). CDP and WebKit send a remote object with
 * a preview of its first properties; BiDi sends the value serialized. Nothing here asks the browser for more.
 */

/** A property in an object's preview, as CDP and WebKit give one; WebKit nests an object's own preview. */
export interface PreviewProperty {
  readonly name: string
  readonly type: string
  readonly subtype?: string | undefined
  readonly value?: string | undefined
  readonly valuePreview?: Preview | undefined
}

/** A map's or set's entry in a preview. */
export interface PreviewEntry {
  readonly key?: Preview | undefined
  readonly value: Preview
}

/** An object's preview, as CDP and WebKit give one. */
export interface Preview {
  readonly type: string
  readonly subtype?: string | undefined
  readonly description?: string | undefined
  readonly overflow?: boolean | undefined
  readonly properties?: ReadonlyArray<PreviewProperty> | undefined
  readonly entries?: ReadonlyArray<PreviewEntry> | undefined
  /** WebKit's length of an array, or size of a map or set, which CDP puts in the description. */
  readonly size?: number | undefined
}

/** A console argument as CDP and WebKit describe one: a `Runtime.RemoteObject`. */
export interface Remote {
  readonly type: string
  readonly subtype?: string | undefined
  readonly className?: string | undefined
  readonly value?: unknown
  readonly unserializableValue?: string | undefined
  readonly description?: string | undefined
  readonly preview?: Preview | undefined
  readonly size?: number | undefined
}

/** A console argument as BiDi serializes one: a `script.RemoteValue`. */
export interface Serialized {
  readonly type: string
  readonly value?: unknown
}

/** How many of an array's items, and of an object's properties or a collection's entries, a BiDi preview shows. */
const items = 100
const properties = 5

const quote = (text: string) => `'${text}'`

/** `Array(2)` from WebKit's `Array` and its length, which CDP's description already has. */
const sized = (text: string, size: number | undefined) =>
  size === undefined || /\(\d+\)$/.test(text) ? text : `${text}(${size})`

const sizeOf = (description: string | undefined, size: number | undefined) =>
  size ?? (description === undefined ? undefined : Number(/\((\d+)\)$/.exec(description)?.[1] ?? Number.NaN))

/** An element as `div#d.c`; another node as its name (`#text`, `#document`). WebKit describes an element as markup. */
const nodeName = (description: string): string => {
  const markup = /^<([^\s>]+)([^>]*)>$/.exec(description)
  if (markup !== null) {
    const id = /\bid="([^"]*)"/.exec(markup[2]!)?.[1]
    const classes = /\bclass="([^"]*)"/.exec(markup[2]!)?.[1]
    return element(markup[1]!, id, classes)
  }
  return description.startsWith("#") ? description.split(" ")[0]! : description
}

const element = (name: string, id: string | undefined, classes: string | undefined) =>
  name + (id === undefined || id === "" ? "" : `#${id}`) +
  (classes ?? "").split(/\s+/).filter((each) => each !== "").map((each) => `.${each}`).join("")

/**
 * The engine whose remote objects a preview reads: V8's, which CDP sends, describes an error as its stack, and
 * WebKit's as its name and message alone.
 */
export type Engine = "v8" | "webkit"

const SEP = "\n    at "

const isDigit = (c: number) => c >= 48 && c <= 57
const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
const isWs = (s: string, i: number) => {
  const c = s.charCodeAt(i)
  return c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(s[i]!))
}

/**
 * Reverse-scans `:\d+:\d+` ending at `end` and checks that the character immediately before it is at `>= minStart` and
 * non-whitespace. Returns that character's index, or `-1`.
 */
const lineColStart = (s: string, minStart: number, end: number): number => {
  let i = end - 1
  const colEnd = i
  while (i >= minStart && isDigit(s.charCodeAt(i))) i--
  if (i === colEnd || i < minStart || s.charCodeAt(i) !== 58) return -1
  i--
  const lineEnd = i
  while (i >= minStart && isDigit(s.charCodeAt(i))) i--
  if (i === lineEnd || i < minStart || s.charCodeAt(i) !== 58) return -1
  i--
  return i >= minStart && !isWs(s, i) ? i : -1
}

/** Reverse-scans `wasm-function[\d+]:0x[0-9a-fA-F]+` ending at `end` within `[minStart, end)`. Returns its start or `-1`. */
const wasmFuncStart = (s: string, minStart: number, end: number): number => {
  let i = end - 1
  const hexEnd = i
  while (i >= minStart && isHex(s.charCodeAt(i))) i--
  if (i === hexEnd || i < minStart + 3) return -1
  if (
    s.charCodeAt(i) !== 120 || s.charCodeAt(i - 1) !== 48 ||
    s.charCodeAt(i - 2) !== 58 || s.charCodeAt(i - 3) !== 93
  ) return -1
  i -= 4
  const numEnd = i
  while (i >= minStart && isDigit(s.charCodeAt(i))) i--
  if (i === numEnd) return -1
  const w = i - 13
  return w >= minStart && s.startsWith("wasm-function[", w) ? w : -1
}

/** Whether `s[start..end)` is a bare WebAssembly location `(?:[^\n]*\S:)?wasm-function[\d+]:0x[0-9a-fA-F]+`. */
const isWasmLocation = (s: string, start: number, end: number): boolean => {
  const w = wasmFuncStart(s, start, end)
  if (w === -1) return false
  if (w === start) return true
  if (w < start + 2 || s.charCodeAt(w - 1) !== 58 || isWs(s, w - 2)) return false
  const nl = s.indexOf("\n", start)
  return nl === -1 || nl >= w
}

/**
 * Finds the `, ` separating an `eval at <origin>` from `<anonymous>` or a single-line URL location ending at `end`,
 * with the comma at `>= start`. Returns the comma's index, or `-1`.
 */
const evalCommaIndex = (s: string, start: number, end: number): number => {
  if (end - start >= 13 && s.startsWith(", <anonymous>", end - 13)) return end - 13
  const nl = end > 0 ? s.lastIndexOf("\n", end - 1) : -1
  const from = nl + 1 > start ? nl + 1 : start
  if (from >= end) return -1
  const comma = s.indexOf(", ", from)
  if (comma === -1 || comma + 2 >= end) return -1
  return lineColStart(s, comma + 2, end) !== -1 ? comma : -1
}

/** First `(` on the last line of `s` that starts `s` or is preceded by `" "`, or `-1`. */
const firstOpenOnLastLine = (s: string, nl: number): number => {
  if (nl === -1 && s.charCodeAt(0) === 40) return 0
  const sp = s.indexOf(" (", nl + 1)
  return sp === -1 ? -1 : sp + 1
}

/** First `(eval at ` that starts `s` or is preceded by `" "`, returning the index of `(`, or `-1`. */
const findEvalParenOpen = (s: string): number => {
  if (s.startsWith("(eval at ")) return 0
  const sp = s.indexOf(" (eval at ")
  return sp === -1 ? -1 : sp + 1
}

/**
 * Whether `s` is a parenthesized V8 stack frame `(?:<name> )?(<location>)`, allowing newlines inside `<name>` and
 * `eval at <origin>` while rejecting prose, stray trailing `)`, and missing spaces before `(`.
 */
const isParenthesized = (s: string): boolean => {
  const len = s.length
  if (len < 3 || s.charCodeAt(len - 1) !== 41) return false
  if (s.endsWith("(<anonymous>)") && (len === 13 || s.charCodeAt(len - 14) === 32)) return true
  if (s.endsWith("(native)") && (len === 8 || s.charCodeAt(len - 9) === 32)) return true
  const end = len - 1
  let i = end - 1
  while (i >= 0 && isDigit(s.charCodeAt(i))) i--
  if (i < end - 1 && i >= 6 && s.startsWith("(index ", i - 6) && (i - 6 === 0 || s.charCodeAt(i - 7) === 32)) {
    return true
  }
  const nl = s.lastIndexOf("\n")
  const lineStart = nl + 1
  const open = firstOpenOnLastLine(s, nl)
  if (open !== -1) {
    const lc = lineColStart(s, lineStart, end)
    if (lc !== -1 && open < lc) return true
  }
  const w = wasmFuncStart(s, lineStart, end)
  if (w !== -1) {
    if (w > lineStart && s.charCodeAt(w - 1) === 40 && (w - 1 === 0 || s.charCodeAt(w - 2) === 32)) return true
    if (open !== -1 && open < w - 2 && s.charCodeAt(w - 1) === 58 && !isWs(s, w - 2)) return true
  }
  const evalOpen = findEvalParenOpen(s)
  return evalOpen !== -1 && evalCommaIndex(s, evalOpen + 10, end) !== -1
}

/** Whether `s` is a bare V8 stack location right after `    at `. */
const isBare = (s: string): boolean => {
  if (s === "<anonymous>" || s === "native") return true
  const len = s.length
  if (s.startsWith("eval at ") && evalCommaIndex(s, 9, len) !== -1) return true
  if (s.indexOf("\n") !== -1) return false
  return lineColStart(s, 0, len) !== -1 || isWasmLocation(s, 0, len)
}

/**
 * One frame of V8's stack syntax without an internal `\n    at `: a parenthesized location `fn (location)` or
 * `(location)`, or a bare location right after `    at `.
 */
const isSingleFrame = (s: string): boolean => isParenthesized(s) || isBare(s)

/** Whether `s` is a cut prefix of the next frame (`…`, `\n…`, `\n …`, ..., `\n    at …`). */
const isCutFramePrefix = (s: string): boolean =>
  s.length >= 1 && s.length <= SEP.length + 1 && s.endsWith("…") && SEP.startsWith(s.slice(0, -1))

/** Strips a trailing cut frame prefix (`…`, `\n…`, ..., `\n    at …`) from `raw`. */
const stripCutPrefix = (raw: string): string => {
  if (!raw.endsWith("…")) return raw
  const end = raw.length - 1
  const min = end > SEP.length ? end - SEP.length : 0
  for (let i = end - 1; i >= min; i--) {
    if (raw.charCodeAt(i) === 10) {
      return SEP.startsWith(raw.slice(i, end)) ? raw.slice(0, i) : raw.slice(0, end)
    }
  }
  return raw.slice(0, end)
}

/**
 * Pass 1: whether `tail` consists solely of V8 stack frames without `\n    at ` inside a frame's name, walked in one
 * linear pass with `indexOf` and constant auxiliary state (no chunk array or backtracking regexes). In an abbreviated
 * preview, accepts a single-line cut frame before any complete frame or repeat, a cut frame prefix or single-chunk
 * cut frame after a repeated message, and any `…`-terminated tail once a complete frame has matched.
 */
const isStrictStack = (tail: string, abbreviated: boolean, afterRepeat: boolean): boolean => {
  if (tail === "") return afterRepeat
  if (abbreviated && afterRepeat && isCutFramePrefix(tail)) return true
  if (!tail.startsWith(SEP)) return false
  let completed = 0
  let pos = SEP.length
  while (true) {
    const next = tail.indexOf(SEP, pos)
    const last = next === -1
    const raw = last ? tail.slice(pos) : tail.slice(pos, next)
    if (abbreviated) {
      if (completed > 0 && tail.endsWith("…")) return true
      if (last && raw.endsWith("…") && (afterRepeat || (raw.length > 1 && raw.indexOf("\n") === -1))) return true
    }
    const chunk = abbreviated && last ? stripCutPrefix(raw) : raw
    if (!isSingleFrame(chunk)) return false
    completed++
    if (last) return true
    pos = next + SEP.length
  }
}

const START = 1
const IDLE = 2
const NAME = 4
const EVAL_PAREN = 8
const EVAL_BARE = 16

/**
 * Pass 2: whether `tail` consists solely of V8 stack frames when a method or `eval at …` name itself contains
 * `\n    at `, walked in one linear pass with `indexOf` and a 5-bit DFA (`START`, `IDLE`, `NAME`, `EVAL_PAREN`,
 * `EVAL_BARE`) so ambiguous prefixes such as `eval at first` or `foo (eval at first` track both ordinary-method and
 * eval interpretations until a frame ending resolves them.
 */
const isStackWithAt = (tail: string, abbreviated: boolean, afterRepeat: boolean): boolean => {
  if (tail === "") return afterRepeat
  if (abbreviated && afterRepeat && isCutFramePrefix(tail)) return true
  if (!tail.startsWith(SEP)) return false
  let states = START
  let everCompleted = false
  let pos = SEP.length
  while (true) {
    const next = tail.indexOf(SEP, pos)
    const last = next === -1
    const raw = last ? tail.slice(pos) : tail.slice(pos, next)
    if (abbreviated && last) {
      if (everCompleted && raw.endsWith("…")) return true
      if ((states & START) !== 0 && raw.length > 1 && raw.endsWith("…") && raw.indexOf("\n") === -1) return true
    }
    const chunk = abbreviated && last ? stripCutPrefix(raw) : raw
    let nextStates = 0
    if ((states & (START | IDLE)) !== 0) {
      if (isSingleFrame(chunk)) nextStates |= IDLE
      nextStates |= NAME
      if (findEvalParenOpen(raw) !== -1) nextStates |= EVAL_PAREN
      if (raw.startsWith("eval at ")) nextStates |= EVAL_BARE
    }
    if ((states & NAME) !== 0) {
      nextStates |= NAME
      if (isParenthesized(chunk)) nextStates |= IDLE
      if (findEvalParenOpen(raw) !== -1) nextStates |= EVAL_PAREN
    }
    if ((states & EVAL_PAREN) !== 0) {
      nextStates |= EVAL_PAREN
      if (chunk.endsWith(")") && evalCommaIndex(chunk, 0, chunk.length - 1) !== -1) nextStates |= IDLE
    }
    if ((states & EVAL_BARE) !== 0) {
      nextStates |= EVAL_BARE
      if (evalCommaIndex(chunk, 0, chunk.length) !== -1) nextStates |= IDLE
    }
    if ((nextStates & IDLE) !== 0) everCompleted = true
    states = nextStates
    if (last) return (states & IDLE) !== 0
    pos = next + SEP.length
  }
}

/**
 * Fallback: removes trailing V8 frames from `description` by scanning backwards with `lastIndexOf` in one linear pass
 * and constant auxiliary state.
 */
const stripTrailingFrames = (description: string, abbreviated: boolean): string => {
  const len = description.length
  if (abbreviated && description.endsWith("…")) {
    let cut = len
    let end = len
    while (end >= SEP.length) {
      const pos = description.lastIndexOf(SEP, end - SEP.length)
      if (pos === -1) break
      const raw = description.slice(pos + SEP.length, end)
      if (end === len) {
        if (isSingleFrame(stripCutPrefix(raw)) || (raw.length > 1 && raw.indexOf("\n") === -1)) {
          cut = pos
        }
      } else if (isSingleFrame(raw)) {
        cut = pos
      }
      end = pos
    }
    return cut === len ? description : description.slice(0, cut)
  }
  let cut = len
  let end = len
  while (end >= SEP.length) {
    const pos = description.lastIndexOf(SEP, end - SEP.length)
    if (pos === -1) break
    if (!isSingleFrame(description.slice(pos + SEP.length, end))) break
    cut = pos
    end = pos
  }
  return cut === len ? description : description.slice(0, cut)
}

/**
 * An error's name and message from V8's description of it. V8 writes `Name: message` and then the error's stack from
 * its first line that starts `    at `, which is a frame unless the message has such a line of its own: then the
 * message's lines from there on come twice, once ending the message and once starting the stack, before the frames.
 * So the message ends where what follows its first such line repeats (whole, or cut short with `…` in an abbreviated
 * preview) and only frames come after; a message whose own last lines are frames can lose them. Inside a preview, V8
 * abbreviates a description to 100 characters with `…`, which can cut a frame's line (including a multiline caller
 * name once a complete frame or repeated message has matched), the next frame's prefix, or the repeated message suffix
 * short. Pass 1 (`isStrictStack`) matches frames without `\n    at ` inside their names; if it finds no match, Pass 2
 * (`isStackWithAt`) handles frames whose method or `eval at …` name contains `\n    at `. Each stack scan walks `tail`
 * in one linear pass with `indexOf` and constant auxiliary state, without allocating a chunk array or running
 * backtracking regexes.
 */
const v8Message = (description: string, abbreviated: boolean): string => {
  const start = description.indexOf(SEP)
  if (start === -1) return description
  const tail = description.slice(start)
  if (isStrictStack(tail, abbreviated, false)) return description.slice(0, start)
  const truncated = abbreviated && tail.endsWith("…")
  const half = Math.floor(tail.length / 2)
  for (let repeat = tail.lastIndexOf(SEP, half); repeat > 0; repeat = tail.lastIndexOf(SEP, repeat - 1)) {
    const lines = tail.slice(0, repeat)
    if (tail.startsWith(lines, repeat) && isStrictStack(tail.slice(2 * repeat), abbreviated, true)) {
      return description.slice(0, start) + lines
    }
  }
  if (truncated) {
    for (let repeat = tail.indexOf(SEP, 1); repeat !== -1; repeat = tail.indexOf(SEP, repeat + 1)) {
      const lines = tail.slice(0, repeat)
      if (lines.startsWith(tail.slice(repeat, -1)) && !isStackWithAt(lines, false, false)) {
        return description.slice(0, start) + lines
      }
    }
  }
  for (let repeat = tail.lastIndexOf(SEP, half); repeat > 0; repeat = tail.lastIndexOf(SEP, repeat - 1)) {
    const lines = tail.slice(0, repeat)
    if (
      tail.startsWith(lines, repeat) && !isStackWithAt(lines, false, false) &&
      (isStackWithAt(tail.slice(2 * repeat), abbreviated, true) ||
        (truncated && tail.startsWith(SEP, 2 * repeat)))
    ) {
      return description.slice(0, start) + lines
    }
  }
  if (isStackWithAt(tail, abbreviated, false)) return description.slice(0, start)
  return stripTrailingFrames(description, abbreviated)
}

/** An error's description as its name and message. WebKit's description is that already, with no stack. */
const errorText = (description: string, engine: Engine, abbreviated: boolean) =>
  engine === "webkit" ? description : v8Message(description, abbreviated)

const holes = (count: number) => count === 1 ? ["empty"] : count > 1 ? [`empty x ${count}`] : []

/** A value inside a preview: a string quoted, an object as its class. */
const nested = (property: PreviewProperty, engine: Engine): string => {
  if (property.type === "string") return quote(property.value ?? "")
  if (property.type === "function") return "Function"
  if (property.type !== "object") return property.value ?? property.type
  if (property.subtype === "null") return "null"
  const text = property.value ?? property.valuePreview?.description ?? "Object"
  if (property.subtype === "error") return errorText(text, engine, true)
  if (property.subtype === "array") return sized(text, property.valuePreview?.size)
  return property.subtype === "node" ? nodeName(text) : text
}

/** A map's or set's key or value, which CDP and WebKit give as a preview of its own. */
const entry = (preview: Preview, engine: Engine): string =>
  preview.type === "string"
    ? quote(preview.description ?? "")
    : preview.type === "function"
    ? "Function"
    : preview.subtype === "array"
    ? sized(preview.description ?? "Array", preview.size)
    : preview.subtype === "null"
    ? "null"
    : preview.subtype === "error"
    ? errorText(preview.description ?? "Error", engine, true)
    : preview.description ?? preview.type

const array = (preview: Preview, length: number | undefined, engine: Engine): string => {
  const indexed = (preview.properties ?? [])
    .map((property) => ({ index: Number(property.name), property }))
    .filter(({ index }) => Number.isInteger(index) && index >= 0)
    .sort((a, b) => a.index - b.index)
  const tokens: Array<string> = []
  let last = -1
  for (const { index, property } of indexed) {
    tokens.push(...holes(index - last - 1), nested(property, engine))
    last = index
  }
  if (preview.overflow === true) tokens.push("…")
  else if (length !== undefined && !Number.isNaN(length)) tokens.push(...holes(length - last - 1))
  return `[${tokens.join(", ")}]`
}

const braces = (tokens: ReadonlyArray<string>, overflow: boolean) =>
  `{${[...tokens, ...(overflow ? ["…"] : [])].join(", ")}}`

/** A CDP or WebKit argument's text, from the remote object the engine describes. */
export const remote = (value: Remote, engine: Engine): string => {
  switch (value.type) {
    case "string":
      return String(value.value)
    case "undefined":
      return "undefined"
    case "number":
      // WebKit sends -0 as the value 0, described as `-0`
      return value.unserializableValue ?? value.description ?? String(value.value)
    case "object":
      break
    default:
      return value.unserializableValue ??
        (value.value !== undefined ? String(value.value) : value.description ?? value.type)
  }
  if (value.subtype === "null") return "null"
  const description = value.description ?? value.className ?? "Object"
  const preview = value.preview
  if (value.subtype === "node") return nodeName(description)
  if (value.subtype === "error") return errorText(description, engine, false)
  if (preview === undefined) return description
  if (value.subtype === "array") return array(preview, sizeOf(description, value.size ?? preview.size), engine)
  if (value.subtype === "map" || value.subtype === "set") {
    const name = sized(description, value.size ?? preview.size)
    const tokens = (preview.entries ?? []).map((each) =>
      each.key === undefined ? entry(each.value, engine) : `${entry(each.key, engine)} => ${entry(each.value, engine)}`
    )
    return `${name} ${braces(tokens, preview.overflow === true)}`
  }
  if (value.className === "Object" && value.subtype === undefined) {
    return braces(
      (preview.properties ?? []).map((property) => `${property.name}: ${nested(property, engine)}`),
      preview.overflow === true
    )
  }
  return description
}

/** BiDi's types that serialize with no value, or a value a preview doesn't show, as their class. */
const classes: Record<string, string> = {
  symbol: "Symbol",
  function: "Function",
  weakmap: "WeakMap",
  weakset: "WeakSet",
  generator: "Generator",
  error: "Error",
  proxy: "Proxy",
  promise: "Promise",
  typedarray: "TypedArray",
  arraybuffer: "ArrayBuffer",
  nodelist: "NodeList",
  htmlcollection: "HTMLCollection",
  window: "Window"
}

const list = (value: unknown): ReadonlyArray<unknown> => Array.isArray(value) ? value : []

interface NodeProperties {
  readonly nodeType?: number
  readonly localName?: string
  readonly attributes?: Record<string, string>
}

const node = (value: unknown): string => {
  const properties = (typeof value === "object" && value !== null ? value : {}) as NodeProperties
  switch (properties.nodeType) {
    case 1:
      return element(properties.localName ?? "", properties.attributes?.["id"], properties.attributes?.["class"])
    case 3:
      return "#text"
    case 4:
      return "#cdata-section"
    case 8:
      return "#comment"
    case 9:
      return "#document"
    case 11:
      return "#document-fragment"
    default:
      return "Node"
  }
}

/** A serialized key, which BiDi gives as a string for an object's own and as a value for a map's. */
const keyOf = (key: unknown, inner: (value: Serialized) => string, string: (key: string) => string = String) =>
  typeof key === "string" ? string(key) : inner(key as Serialized)

/** A serialized value inside a preview: a string quoted, an object as its class. */
const inside = (value: Serialized): string => {
  switch (value.type) {
    case "string":
      return quote(String(value.value))
    case "array":
      return value.value === undefined ? "Array" : `Array(${list(value.value).length})`
    case "object":
      return "Object"
    case "map":
    case "set":
      return value.value === undefined ? classes[value.type] ?? value.type : collection(value)
    default:
      return serialized(value) ?? "Error"
  }
}

const collection = (value: Serialized) => `${value.type === "map" ? "Map" : "Set"}(${list(value.value).length})`

/**
 * A BiDi argument's text, or `undefined` for an `Error`, whose serialization carries neither its name nor its
 * message, so the browser's own text says more.
 */
export const serialized = (value: Serialized): string | undefined => {
  switch (value.type) {
    case "undefined":
    case "null":
      return value.type
    case "string":
    case "number":
    case "boolean":
      return String(value.value)
    case "bigint":
      return `${String(value.value)}n`
    case "error":
      return undefined
    case "node":
      return node(value.value)
    case "date":
      return String(value.value)
    case "regexp": {
      const { flags, pattern } = value.value as { readonly pattern: string; readonly flags?: string }
      return `/${pattern}/${flags ?? ""}`
    }
    case "array": {
      const all = list(value.value) as ReadonlyArray<Serialized>
      const tokens = all.slice(0, items).map(inside)
      return `[${[...tokens, ...(all.length > items ? ["…"] : [])].join(", ")}]`
    }
    case "object": {
      const all = list(value.value) as ReadonlyArray<readonly [unknown, Serialized]>
      return braces(
        all.slice(0, properties).map(([key, item]) => `${keyOf(key, inside)}: ${inside(item)}`),
        all.length > properties
      )
    }
    case "map":
    case "set": {
      const all = list(value.value)
      const tokens = all.slice(0, properties).map((each) =>
        value.type === "map"
          ? `${keyOf((each as readonly [unknown, Serialized])[0], inside, quote)} => ${
            inside((each as readonly [unknown, Serialized])[1])
          }`
          : inside(each as Serialized)
      )
      return `${collection(value)} ${braces(tokens, all.length > properties)}`
    }
    default:
      return classes[value.type] ?? value.type
  }
}
