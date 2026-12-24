/**
 * The WebKit adapter's helper in a realm: an object installed once per realm, through which every evaluation
 * runs, because WebKit can call a function only on an object (`Runtime.callFunctionOn` takes an `objectId`) and
 * serializes values only as JSON.
 *
 * - `run` deserializes the caller's arguments, calls the function, awaits it if asked, and returns the result
 *   either as the value itself (for a handle) or as WebDriver BiDi's `RemoteValue`, as JSON text.
 * - Nodes in a serialized value are kept in a batch the adapter takes next (`takeNodes`), for their object ids:
 *   WebKit's handle on a node is its remote object.
 * - A function whose declaration takes over 96 KiB once JSON-encoded twice arrives in parts (`stage`), which
 *   `compile` joins and compiles with the page's `eval` as of the helper's install, one more of the intrinsics the
 *   helper takes from the page. WebKit allows eval for the length of an inspector call, even where the page's
 *   Content-Security-Policy forbids it, and the compile runs inside one. A page's wrapper that passes the text on to
 *   the browser's `eval` works, since an indirect eval compiles in global scope. `compile` refuses a replacement that
 *   compiles different text, checking that it made a function whose source is the joined text; one that returns a
 *   function with the same source isn't detected.
 *
 * - Parts belong to their upload, which releases them (`release`) when it fails or is interrupted before the call
 *   that takes them. A realm's uploads take increasing keys, and each sends its first part, and has it answered,
 *   before the next key is taken; its release goes only once none of its parts can still be sent. The inspector
 *   runs a target's commands in the order they were sent, so a key the helper holds no parts for, at or below the
 *   highest released, has ended, and a part for it is refused.
 * - `encodeImage` re-encodes an image staged in parts as base64 (`stage`), such as a PNG `Page.snapshotRect`
 *   wrote, with the browser's own encoder: decoded from its bytes with `createImageBitmap`, drawn on an
 *   `OffscreenCanvas` and written by its `convertToBlob`. Nothing is fetched, so the page's Content-Security-Policy
 *   has nothing to block. It refuses a blob of another type than asked for, as a browser writes PNG for a type
 *   its encoder lacks.
 *
 * The helper captures the intrinsics it uses when it is installed, so a page that later replaces
 * `JSON.stringify` or `Array.prototype` doesn't change what it returns; a page that replaced them before can.
 * `ArrayBuffer`, `BigInt`, `Date`, `Map`, `Set`, `Promise`, `RegExp` and `TypeError` are the ones kept as the document
 * started, where a launched browser kept them. Of the two `Date`s a page can have, the kept one reads a returned date,
 * and the page's own, as it was when the helper was installed, builds a date passed to the page, or the kept one
 * where the page has none. A constructor that throws when read counts as one the page has none of. Where there is no
 * `Date` or `BigInt` at all, a value that needs it fails, naming it.
 * It lives in a closure, never on a global, so a page can't reach it.
 */

import * as Argument from "./evaluationArgument.ts"

/** The expression that installs the helper; its value is the helper object. */
export const source = String.raw`(() => {
  const toStringTag = Object.prototype.toString
  const isArray = Array.isArray
  const ownKeys = Object.keys
  const is = Object.is
  const stringify = JSON.stringify
  const create = Object.create
  // The constructors kept as the document started come first (engine.ts, keepConstructors). A page that has no Map
  // or Set still gets the helper, which then refuses only the values that need one. Promise and RegExp are read from
  // the language's own syntax where the page has none.
  // Each shadows the global of its name, for the arguments' decoder too
  const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]
  // One the page has that throws when read counts as one it has none of
  const own = (name) => {
    try {
      return globalThis[name]
    } catch {
      return undefined
    }
  }
  const constructorOf = (name) => kept?.[name] ?? own(name)
  const Map = constructorOf("Map")
  const Set = constructorOf("Set")
  const Promise = constructorOf("Promise") ?? Object.getPrototypeOf((async () => {})()).constructor
  const RegExp = constructorOf("RegExp") ?? /./.constructor
  const TypeError = constructorOf("TypeError") ?? Error
  // A page that has none of these still gets the helper, which then refuses only the values that need one
  const BigInt = constructorOf("BigInt")
  const currentDate = own("Date")
  const Date = kept?.Date ?? currentDate
  const ArrayBuffer = constructorOf("ArrayBuffer")
  const resolve = Promise.resolve.bind(Promise)
  const then = Promise.prototype.then
  const apply = Reflect.apply
  const mapEntries = Map?.prototype.entries
  const setValues = Set?.prototype.values
  const iteratorNext = Object.getPrototypeOf([][Symbol.iterator]()).next
  const mapIteratorNext = Map && Object.getPrototypeOf(new Map()[Symbol.iterator]()).next
  const setIteratorNext = Set && Object.getPrototypeOf(new Set()[Symbol.iterator]()).next
  const isView = ArrayBuffer?.isView ?? (() => false)
  // Date does two jobs. Reading a returned date takes the original's methods, which the page can't hide; a date
  // passed to the page is built by the page's own, so that instanceof holds there, as read once, above
  const pageDate = typeof currentDate === "function" ? currentDate : Date
  // What stands in for a constructor the page has none of: building a value with it says which
  const missing = (name) => function() { throw new TypeError("The page has no " + name) }
  const getTime = Date?.prototype.getTime
  const toISOString = Date?.prototype.toISOString
  // A node is told by brand, through Node's own nodeType getter, which any node answers whatever window made it, as
  // one adopted from an iframe's document does; instanceof would read the node's prototypes, which are that window's
  const NodeType = constructorOf("Node")
  const nodeTypeOf = typeof NodeType === "function" ? Object.getOwnPropertyDescriptor(NodeType.prototype, "nodeType")?.get : undefined
  const isNode = (value) => {
    if (nodeTypeOf === undefined) return false
    try {
      apply(nodeTypeOf, value, [])
      return true
    } catch {
      return false
    }
  }
  const ErrorType = Error
  const join = Array.prototype.join
  const slice = Array.prototype.slice
  const trim = String.prototype.trim
  const functionSource = Function.prototype.toString
  const prototypeOf = Object.getPrototypeOf
  const ownProperty = Object.getOwnPropertyDescriptor
  const test = RegExp.prototype.test
  const nativeCode = /\{\s*\[native code\]\s*\}$/
  const compile = eval
  // The encoder's built-ins, or why there are none: whatever the page made of them, the helper installs, and only
  // encodeImage refuses
  const encoder = (() => {
    try {
      const getPrototypeOf = Object.getPrototypeOf
      const describe = Object.getOwnPropertyDescriptor
      const member = (object, name, kind) => {
        for (let at = object; at !== null && at !== undefined; at = getPrototypeOf(at)) {
          const found = describe(at, name)
          if (found !== undefined) return found[kind]
        }
        return undefined
      }
      const found = {
        Uint8Array,
        charCodeAt: String.prototype.charCodeAt,
        fromCharCode: String.fromCharCode,
        Blob: typeof Blob === "function" ? Blob : undefined,
        fromBase64: member(Uint8Array, "fromBase64", "value"),
        toBase64: member(Uint8Array.prototype, "toBase64", "value"),
        decodeText: typeof atob === "function" ? atob : undefined,
        encodeText: typeof btoa === "function" ? btoa : undefined,
        makeBitmap: typeof createImageBitmap === "function" ? createImageBitmap : undefined,
        closeBitmap: typeof ImageBitmap === "function" ? member(ImageBitmap.prototype, "close", "value") : undefined,
        Canvas: typeof OffscreenCanvas === "function" ? OffscreenCanvas : undefined,
        drawImage: typeof OffscreenCanvasRenderingContext2D === "function"
          ? member(OffscreenCanvasRenderingContext2D.prototype, "drawImage", "value")
          : undefined
      }
      if (found.Blob !== undefined) {
        found.blobType = member(found.Blob.prototype, "type", "get")
        found.blobBytes = member(found.Blob.prototype, "arrayBuffer", "value")
      }
      if (found.Canvas !== undefined) {
        found.getContext = member(found.Canvas.prototype, "getContext", "value")
        found.convertToBlob = member(found.Canvas.prototype, "convertToBlob", "value")
      }
      if (typeof found.fromBase64 !== "function") found.fromBase64 = undefined
      if (typeof found.toBase64 !== "function") found.toBase64 = undefined
      const missing = []
      for (const name of ["Uint8Array", "charCodeAt", "fromCharCode", "Blob", "blobType", "blobBytes", "makeBitmap", "closeBitmap", "Canvas", "getContext", "convertToBlob", "drawImage"]) {
        if (typeof found[name] !== "function") missing.push(name)
      }
      if (found.fromBase64 === undefined && found.decodeText === undefined) missing.push("atob")
      if (found.toBase64 === undefined && found.encodeText === undefined) missing.push("btoa")
      return missing.length === 0
        ? found
        : "The page has no usable " + apply(join, missing, [", "]) + " to encode an image with"
    } catch (error) {
      // What the page threw may not convert to a string, as an object without a prototype doesn't
      try {
        return "The page's image built-ins couldn't be read: " + String(error)
      } catch {
        return "The page's image built-ins couldn't be read"
      }
    }
  })()
  // Keyed by number: a Map, or where the page has none, as much of one as these two use
  const makeTable = () => {
    if (Map !== undefined) return new Map()
    const entries = create(null)
    return {
      get: (key) => entries[key],
      set: (key, value) => { entries[key] = value },
      delete: (key) => { delete entries[key] }
    }
  }
  const batches = makeTable()
  const staged = makeTable()
  // The highest key released: a key at or below it that holds no parts has ended for good, since an upload's first
  // part reaches the helper before any later key's, and its release after all its parts
  let releasedThrough = 0
  let batchId = 0

  const tag = (value) => apply(toStringTag, value, []).slice(8, -1)

  // A built-in browser object, such as a URL, keeps its fields in getters on its prototype, so it has no data of its
  // own: one that a constructor of the browser's, other than the root prototype's Object, is on the prototype chain
  // of. A user's class is written in script, unless it extends one of the browser's, such as EventTarget.
  const isPlatformObject = (value) => {
    for (let prototype = prototypeOf(value); prototype !== null; prototype = prototypeOf(prototype)) {
      if (prototypeOf(prototype) === null) return false
      const constructor = ownProperty(prototype, "constructor")?.value
      if (typeof constructor === "function" && apply(test, nativeCode, [apply(functionSource, constructor, [])])) return true
    }
    return false
  }

  const kindOf = (value) => {
    if (isArray(value)) return "array"
    if (isNode(value)) return "node"
    switch (tag(value)) {
      case "Map": return "map"
      case "Set": return "set"
      case "WeakMap": return "weakmap"
      case "WeakSet": return "weakset"
      case "Date": return "date"
      case "RegExp": return "regexp"
      case "Error": return "error"
      case "Promise": return "promise"
      case "Generator": return "generator"
      case "ArrayBuffer": return "arraybuffer"
      case "NodeList": return "nodelist"
      case "HTMLCollection": return "htmlcollection"
      case "Window": return "window"
    }
    if (isView(value)) return "typedarray"
    if (value instanceof ErrorType) return "error"
    return isPlatformObject(value) ? "platformobject" : "object"
  }

  const number = (value) =>
    value !== value ? "NaN" : is(value, -0) ? "-0" : value === Infinity ? "Infinity" : value === -Infinity ? "-Infinity" : value

  const each = (iterator, next, visit) => {
    for (let step = apply(next, iterator, []); !step.done; step = apply(next, iterator, [])) visit(step.value)
  }

  const describe = (node) => {
    const description = { nodeType: node.nodeType, nodeName: node.nodeName, childNodeCount: node.childNodes.length }
    if (node.nodeType === 1) {
      description.localName = node.localName
      const attributes = {}
      for (let i = 0; i < node.attributes.length; i++) attributes[node.attributes[i].name] = node.attributes[i].value
      description.attributes = attributes
    }
    return description
  }

  // Whether a value is one of those it's nested in, which are at most as many as the depth allows
  const isNestedIn = (seen, value) => {
    for (let i = 0; i < seen.length; i++) if (seen[i] === value) return true
    return false
  }

  const serialize = (value, seen, nodes, depth) => {
    switch (typeof value) {
      case "undefined": return { type: "undefined" }
      case "string": return { type: "string", value }
      case "boolean": return { type: "boolean", value }
      case "number": return { type: "number", value: number(value) }
      case "bigint": return { type: "bigint", value: String(value) }
      case "symbol": return { type: "symbol" }
      case "function": return { type: "function" }
    }
    if (value === null) return { type: "null" }
    const type = kindOf(value)
    switch (type) {
      case "date": {
        if (getTime === undefined) throw new TypeError("The page has no Date")
        const time = apply(getTime, value, [])
        return { type, value: time !== time ? "Invalid Date" : apply(toISOString, value, []) }
      }
      case "regexp": return { type, value: { pattern: value.source, flags: value.flags } }
      case "node":
        nodes.push(value)
        return { type, nodeIndex: nodes.length - 1, value: describe(value) }
      case "array":
      case "set":
      case "nodelist":
      case "htmlcollection":
      case "map":
      case "object":
        break
      default:
        return { type }
    }
    // A cycle, or a value nested too deep, is reported by its type alone
    if (depth >= 64 || isNestedIn(seen, value)) return { type }
    seen[seen.length] = value
    try {
      const items = []
      switch (type) {
        case "array":
        case "nodelist":
        case "htmlcollection":
          for (let i = 0; i < value.length; i++) items.push(serialize(value[i], seen, nodes, depth + 1))
          break
        case "set":
          each(apply(setValues, value, []), setIteratorNext, (item) => items.push(serialize(item, seen, nodes, depth + 1)))
          break
        case "map":
          each(apply(mapEntries, value, []), mapIteratorNext, (entry) =>
            items.push([
              typeof entry[0] === "string" ? entry[0] : serialize(entry[0], seen, nodes, depth + 1),
              serialize(entry[1], seen, nodes, depth + 1)
            ]))
          break
        default: {
          const keys = ownKeys(value)
          for (let i = 0; i < keys.length; i++) items.push([keys[i], serialize(value[keys[i]], seen, nodes, depth + 1)])
        }
      }
      return { type, value: items }
    } finally {
      seen.length--
    }
  }

  // The decoder reads its constructors by name: these two shadow the ones above for it
  const deserialize = ((BigInt, Date) => ${Argument.decoder})(BigInt ?? missing("BigInt"), pageDate ?? missing("Date"))

  const bytesOf = (base64) => {
    if (encoder.fromBase64 !== undefined) return apply(encoder.fromBase64, encoder.Uint8Array, [base64])
    const text = apply(encoder.decodeText, undefined, [base64])
    const bytes = new encoder.Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) bytes[i] = apply(encoder.charCodeAt, text, [i])
    return bytes
  }

  const base64Of = (bytes) => {
    if (encoder.toBase64 !== undefined) return apply(encoder.toBase64, bytes, [])
    const chunks = []
    for (let i = 0; i < bytes.length; i += 0x8000) {
      chunks.push(apply(encoder.fromCharCode, undefined, bytes.subarray(i, i + 0x8000)))
    }
    return apply(encoder.encodeText, undefined, [apply(join, chunks, [""])])
  }

  const encode = (value) => {
    const nodes = []
    const serialized = serialize(value, [], nodes, 0)
    const id = nodes.length === 0 ? 0 : ++batchId
    if (id !== 0) batches.set(id, nodes)
    return stringify({ batch: id, value: serialized })
  }

  return {
    run(fn, kinds, args, mode, awaitResult) {
      const values = []
      const refs = apply(slice, args, [kinds.length])
      for (let i = 0; i < kinds.length; i++) values.push(kinds[i] === "v" ? deserialize(args[i], refs) : args[i])
      const result = apply(fn, undefined, values)
      const finish = (value) => mode === "value" ? encode(value) : value
      return awaitResult ? apply(then, resolve(result), [finish]) : finish(result)
    },
    takeNodes(id) {
      const nodes = batches.get(id) || []
      batches.delete(id)
      return nodes
    },
    stage(key, index, text) {
      let parts = staged.get(key)
      if (parts === undefined) {
        if (key <= releasedThrough) return
        staged.set(key, parts = [])
      }
      parts[index] = text
    },
    release(key) {
      staged.delete(key)
      if (key > releasedThrough) releasedThrough = key
    },
    encodeImage(key, from, type, quality) {
      const parts = staged.get(key) || []
      staged.delete(key)
      if (typeof encoder === "string") throw new ErrorType(encoder)
      const source = new encoder.Blob([bytesOf(apply(join, parts, [""]))], { type: from })
      return apply(then, apply(encoder.makeBitmap, undefined, [source]), [(bitmap) => {
        const canvas = new encoder.Canvas(bitmap.width, bitmap.height)
        apply(encoder.drawImage, apply(encoder.getContext, canvas, ["2d"]), [bitmap, 0, 0])
        apply(encoder.closeBitmap, bitmap, [])
        const options = quality === undefined ? { type } : { type, quality }
        return apply(then, apply(encoder.convertToBlob, canvas, [options]), [(blob) => {
          const written = apply(encoder.blobType, blob, [])
          if (written !== type) throw new ErrorType("The browser's encoder wrote " + written + ", not " + type)
          return apply(then, apply(encoder.blobBytes, blob, []), [(buffer) => base64Of(new encoder.Uint8Array(buffer))])
        }])
      }])
    },
    compile(key) {
      const parts = staged.get(key) || []
      staged.delete(key)
      const text = apply(trim, apply(join, parts, [""]), [])
      const fn = compile("(" + text + ")")
      if (typeof fn !== "function" || apply(functionSource, fn, []) !== text) {
        throw new ErrorType(
          "The page's eval, as of Strider's helper's install, didn't compile the function staged in parts"
        )
      }
      return fn
    }
  }
})()`

/**
 * The function declaration that runs `fn` through the helper, called on the helper with the argument kinds
 * (`"v"` for a value, `"h"` for a handle) first and the arguments after.
 */
export const call = (fn: string, mode: "value" | "handle", awaitResult: boolean): string =>
  `((fn) => function(kinds, ...args) { return this.run(fn, kinds, args, ${
    JSON.stringify(mode)
  }, ${awaitResult}) })((${fn}))`

/**
 * The function declaration that runs `fn` through the helper, called on another object with the helper first, the
 * argument kinds next and the arguments after: its result joins that object's group (Q132).
 */
export const callBeside = (fn: string, mode: "value" | "handle", awaitResult: boolean): string =>
  `((fn) => function(helper, kinds, ...args) { return helper.run(fn, kinds, args, ${
    JSON.stringify(mode)
  }, ${awaitResult}) })((${fn}))`

/** The function declaration that takes a batch of nodes, as an array. */
export const takeNodes = "function(id) { return this.takeNodes(id) }"

/** The most bytes a part's text takes in a message once JSON-encoded twice, half of libsoup's 128 KiB limit. */
const partBytes = 64 * 1024

/** The most bytes a declaration takes once JSON-encoded twice and still goes in one message, as it is. */
const wholeBytes = 96 * 1024

/**
 * What a UTF-16 code unit outside a surrogate pair takes once JSON-encoded twice: a quote or backslash becomes
 * four bytes (`\\\"`), a control character three or seven (`\\n`, `\\u0001`), a lone surrogate seven, and any other its
 * UTF-8 bytes.
 */
const encodedBytes = (code: number): number => {
  if (code === 0x22 || code === 0x5c) return 4
  if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) return 3
  if (code < 0x20) return 7
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code >= 0xd800 && code < 0xe000) return 7
  return 3
}

/**
 * A function declaration's parts, for the helper to stage (`stage`) when it takes over 96 KiB once JSON-encoded
 * twice, or `undefined` when it doesn't. The attached inspector carries a page's command as a JSON string inside
 * `Target.sendMessageToTarget`, so a declaration is JSON-encoded twice, and libsoup closes a socket whose incoming
 * message is over 128 KiB. A declaration that takes at most 96 KiB once encoded goes in one message, leaving room for
 * its arguments and wrapping; a larger one is staged in parts of at most 64 KiB each, never splitting a surrogate
 * pair.
 */
export const parts = (fn: string): ReadonlyArray<string> | undefined => {
  // At most seven bytes a code unit: a declaration this short fits without measuring it
  if (fn.length * 7 <= wholeBytes) return undefined
  const found: Array<string> = []
  let start = 0
  let bytes = 0
  let total = 0
  for (let i = 0; i < fn.length;) {
    const code = fn.charCodeAt(i)
    const next = fn.charCodeAt(i + 1)
    const pair = code >= 0xd800 && code < 0xdc00 && next >= 0xdc00 && next < 0xe000
    const cost = pair ? 4 : encodedBytes(code)
    if (bytes + cost > partBytes) {
      found.push(fn.slice(start, i))
      start = i
      bytes = 0
    }
    bytes += cost
    total += cost
    i += pair ? 2 : 1
  }
  found.push(fn.slice(start))
  return total <= wholeBytes ? undefined : found
}

/** The function declaration that stages a part of a function, called on the helper with its key, index and text. */
export const stage = "function(key, index, text) { this.stage(key, index, text) }"

/** The function declaration that releases the parts staged under a key, called on the helper with the key. */
export const release = "function(key) { this.release(key) }"

/**
 * The function declaration that re-encodes an image staged in parts, called on the helper with its key, its type,
 * the type to write and the quality, from 0 to 1, or `undefined` for the encoder's own; it resolves to the image's
 * base64.
 */
export const encodeImage = "function(key, from, type, quality) { return this.encodeImage(key, from, type, quality) }"

/** The most characters of base64 a staged part takes: they are ASCII, so once JSON-encoded twice, as many bytes. */
export const base64PartLength = partBytes

/** As `call`, for a function staged in parts, called with its key before the argument kinds. */
export const callStaged = (mode: "value" | "handle", awaitResult: boolean): string =>
  `function(key, kinds, ...args) { return this.run(this.compile(key), kinds, args, ${
    JSON.stringify(mode)
  }, ${awaitResult}) }`

/** As `callBeside`, for a function staged in parts, called with the helper, then its key, before the kinds. */
export const callStagedBeside = (mode: "value" | "handle", awaitResult: boolean): string =>
  `function(helper, key, kinds, ...args) { return helper.run(helper.compile(key), kinds, args, ${
    JSON.stringify(mode)
  }, ${awaitResult}) }`
