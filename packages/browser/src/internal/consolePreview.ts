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

/**
 * One frame of V8's stack syntax: a parenthesized location `fn (location)` or `(location)`, or a bare location right
 * after `    at `. URL locations require a non-whitespace character before `:line:col` (allowing spaces and parentheses
 * inside URLs while rejecting prose like `    at note :1:2` and a stray trailing `)` without `(`); WebAssembly
 * locations have an optional `url:` prefix before `wasm-function[n]:0xhex`; `<anonymous>`, `native`, and `index n`
 * match only inside parentheses, after `eval at …, `, or as a bare `<anonymous>` or `native`. V8 writes newlines in
 * method, class, `[as …]` alias, and `eval at …` origin names literally (including names containing `\n    at `):
 * `withinFrame` allows newlines that do not cross a `\n    at ` boundary, and `isStackWithAt` handles frames whose
 * names contain `\n    at `.
 */
const withinFrame = String.raw`[^\n]*(?:\n(?! {4}at )[^\n]*)*`
const urlLocation = String.raw`[^\n]*\S:\d+:\d+`
const wasmLocation = String.raw`(?:[^\n]*\S:)?wasm-function\[\d+\]:0x[0-9a-fA-F]+`
const evalLocation = String.raw`eval at ${withinFrame}, (?:${urlLocation}|<anonymous>)`
const parenthesizedLocation = String
  .raw`\((?:${evalLocation}|${urlLocation}|${wasmLocation}|<anonymous>|native|index \d+)\)`
const parenthesized = String.raw`(?:${withinFrame} )?${parenthesizedLocation}`
const bare = String.raw`(?:${evalLocation}|${urlLocation}|${wasmLocation}|<anonymous>|native)`
const frame = String.raw`\n {4}at (?:${parenthesized}|${bare})`

/**
 * A frame's line V8 cut short when it abbreviated a description with `…`: single-line before any complete frame or
 * repeated message (so a multiline message cut on a non-`    at ` line stays intact), single- or multiline after a
 * repeated message, any trailing `    at …` segment once a complete frame or repeated message has matched, or the next
 * frame's shortened prefix.
 */
const cutFrame = String.raw`\n {4}at [^\n]+…`
const cutAfterFrame = String.raw`\n {4}at [\s\S]*…`
const cutFirstAfterRepeat = String.raw`\n {4}at ${withinFrame}…`
const cutFramePrefix = String.raw`(?:|\n(?: {0,4}| {4}a| {4}at| {4}at ))…`

/** Frames at the end of a description, and a description's tail that is frames alone, whole or abbreviated. */
const frames = new RegExp(String.raw`(?:${frame})+$`)
const abbreviatedFrames = new RegExp(
  String.raw`(?:(?:${frame})+(?:${cutFramePrefix}|${cutAfterFrame})?|${cutFrame})$`
)
const onlyFrames = new RegExp(String.raw`^(?:${frame})*$`)
const onlyAbbreviatedFrames = new RegExp(
  String.raw`^(?:(?:${frame})+(?:${cutFramePrefix}|${cutAfterFrame})?|${cutFrame})$`
)
const onlyAfterRepeat = new RegExp(
  String.raw`^(?:(?:${frame})+(?:${cutFramePrefix}|${cutAfterFrame})?|${cutFramePrefix}|${cutFirstAfterRepeat})?$`
)
const onlyCutAfterFrame = new RegExp(String.raw`^${cutAfterFrame}$`)

const singleFrame = new RegExp(String.raw`^(?:${parenthesized}|${bare})$`)
const parenthesizedEnd = new RegExp(String.raw`^${parenthesized}$`)
const evalEndParen = new RegExp(String.raw`, (?:${urlLocation}|<anonymous>)\)$`)
const evalEndBare = new RegExp(String.raw`, (?:${urlLocation}|<anonymous>)$`)
const trailingCutPrefix = new RegExp(String.raw`${cutFramePrefix}$`)

/**
 * Whether a tail consists solely of V8 stack frames when a method or `eval at …` name itself contains `\n    at `,
 * scanned in a single linear pass with constant state. Once a complete frame has matched in an abbreviated preview,
 * any trailing `…`-terminated segment (single- or multiline) is accepted as a cut frame.
 */
const isStackWithAt = (tail: string, abbreviated: boolean): boolean => {
  if (tail === "") return true
  if (abbreviated && tail === "…") return true
  if (!tail.startsWith("\n    at ")) return false
  const chunks = tail.slice("\n    at ".length).split("\n    at ")
  let pending: "none" | "name" | "evalParen" | "evalBare" = "none"
  let completed = 0
  for (let i = 0; i < chunks.length; i++) {
    const last = i === chunks.length - 1
    const raw = chunks[i]!
    if (abbreviated && last) {
      if (completed > 0 && raw.endsWith("…")) return true
      if (pending === "none" && /^[^\n]+…$/.test(raw)) return true
    }
    const chunk = abbreviated && last ? raw.replace(trailingCutPrefix, "") : raw
    if (pending === "none") {
      if (singleFrame.test(chunk)) {
        completed++
        continue
      }
      pending = raw.startsWith("(eval at ") || raw.includes(" (eval at ")
        ? "evalParen"
        : raw.startsWith("eval at ")
        ? "evalBare"
        : "name"
    } else if (pending === "name") {
      if (parenthesizedEnd.test(chunk)) {
        pending = "none"
        completed++
      } else if (raw.startsWith("(eval at ") || raw.includes(" (eval at ")) {
        pending = "evalParen"
      }
    } else if (pending === "evalParen") {
      if (evalEndParen.test(chunk)) {
        pending = "none"
        completed++
      }
    } else if (evalEndBare.test(chunk)) {
      pending = "none"
      completed++
    }
  }
  return pending === "none" && completed > 0
}

/**
 * An error's name and message from V8's description of it. V8 writes `Name: message` and then the error's stack from
 * its first line that starts `    at `, which is a frame unless the message has such a line of its own: then the
 * message's lines from there on come twice, once ending the message and once starting the stack, before the frames.
 * So the message ends where what follows its first such line repeats (whole, or cut short with `…` in an abbreviated
 * preview) and only frames come after; a message whose own last lines are frames can lose them. Inside a preview, V8
 * abbreviates a description to 100 characters with `…`, which can cut a frame's line (including a multiline caller
 * name once a complete frame or repeated message has matched), the next frame's prefix, or the repeated message suffix
 * short. Pass 1 matches frames without `\n    at ` inside their names; if it finds no match, Pass 2 falls back to
 * `isStackWithAt` for frames whose method or `eval at …` name contains `\n    at `.
 */
const v8Message = (description: string, abbreviated: boolean): string => {
  const start = description.indexOf("\n    at ")
  if (start === -1) return description
  const tail = description.slice(start)
  if ((abbreviated ? onlyAbbreviatedFrames : onlyFrames).test(tail)) return description.slice(0, start)
  const isAfterRepeat = abbreviated ? onlyAfterRepeat : onlyFrames
  const truncated = abbreviated && tail.endsWith("…")
  const repeats: Array<number> = []
  for (let repeat = tail.indexOf("\n    at ", 1); repeat !== -1; repeat = tail.indexOf("\n    at ", repeat + 1)) {
    repeats.push(repeat)
  }
  for (let i = repeats.length - 1; i >= 0; i--) {
    const repeat = repeats[i]!
    const lines = tail.slice(0, repeat)
    if (tail.startsWith(lines, repeat) && isAfterRepeat.test(tail.slice(2 * repeat))) {
      return description.slice(0, start) + lines
    }
  }
  if (truncated) {
    for (const repeat of repeats) {
      const lines = tail.slice(0, repeat)
      if (lines.startsWith(tail.slice(repeat, -1)) && !isStackWithAt(lines, false)) {
        return description.slice(0, start) + lines
      }
    }
  }
  for (let i = repeats.length - 1; i >= 0; i--) {
    const repeat = repeats[i]!
    const lines = tail.slice(0, repeat)
    if (
      tail.startsWith(lines, repeat) && !isStackWithAt(lines, false) &&
      (isStackWithAt(tail.slice(2 * repeat), abbreviated) ||
        (truncated && onlyCutAfterFrame.test(tail.slice(2 * repeat))))
    ) {
      return description.slice(0, start) + lines
    }
  }
  if (isStackWithAt(tail, abbreviated)) return description.slice(0, start)
  return description.replace(abbreviated ? abbreviatedFrames : frames, "")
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
