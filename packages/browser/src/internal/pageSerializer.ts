/**
 * The serializer that runs in the page: a value as WebDriver BiDi's `RemoteValue`, for a backend or a channel that
 * the browser doesn't serialize for. It is source text, shared by the WebKit adapter's helper (`webkitUtility.ts`)
 * and a binding's page side (`bindings.ts`).
 */

/**
 * The expression of a function that takes `constructorOf(name)`, which gives a constructor the page's values are
 * told by, and returns `serialize(value, seen, nodes, depth)`, with `[]`, a list to take the nodes, and `0`. It takes
 * the intrinsics it uses as it is called, so a page that replaces them later doesn't change what it returns.
 */
export const source = String.raw`(constructorOf) => {
  const toStringTag = Object.prototype.toString
  const isArray = Array.isArray
  const ownKeys = Object.keys
  const is = Object.is
  const apply = Reflect.apply
  const Map = constructorOf("Map")
  const Set = constructorOf("Set")
  const TypeError = constructorOf("TypeError") ?? Error
  const RegExp = constructorOf("RegExp") ?? /./.constructor
  const Date = constructorOf("Date")
  const ArrayBuffer = constructorOf("ArrayBuffer")
  const mapEntries = Map?.prototype.entries
  const setValues = Set?.prototype.values
  const mapIteratorNext = Map && Object.getPrototypeOf(new Map()[Symbol.iterator]()).next
  const setIteratorNext = Set && Object.getPrototypeOf(new Set()[Symbol.iterator]()).next
  const isView = ArrayBuffer?.isView ?? (() => false)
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
  const functionSource = Function.prototype.toString
  const prototypeOf = Object.getPrototypeOf
  const ownProperty = Object.getOwnPropertyDescriptor
  const test = RegExp.prototype.test
  const nativeCode = /\{\s*\[native code\]\s*\}$/

  // Reading a tag runs the page's getter, and one that throws, as one that reads a private field does on a copy of
  // its class, is no tag
  const tag = (value) => {
    try {
      return apply(toStringTag, value, []).slice(8, -1)
    } catch {
      return ""
    }
  }

  // What a value is, is told by what it holds inside, which each of these reads or throws: any object can set
  // Symbol.toStringTag
  const getterOf = (constructor, name) => constructor && ownProperty(constructor.prototype, name)?.get
  const mapSize = getterOf(Map, "size")
  const setSize = getterOf(Set, "size")
  const regExpSource = getterOf(RegExp, "source")
  const regExpFlags = getterOf(RegExp, "flags")
  const bufferLength = getterOf(ArrayBuffer, "byteLength")
  const weakMapHas = constructorOf("WeakMap")?.prototype.has
  const weakSetHas = constructorOf("WeakSet")?.prototype.has
  const isError = ErrorType.isError ?? ((value) => value instanceof ErrorType)
  const generatorPrototype = prototypeOf((function*() {}).prototype)
  const is_ = (method, value) => {
    if (method === undefined) return false
    try {
      apply(method, value, [value])
      return true
    } catch {
      return false
    }
  }

  // The language's own built-ins, and WebAssembly's, which cross by their own properties where they aren't told apart above
  const language = " Object Array Function String Number Boolean Symbol BigInt Date RegExp Map Set WeakMap WeakSet WeakRef " +
    "FinalizationRegistry Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError " +
    "Iterator Collator DateTimeFormat DisplayNames DurationFormat ListFormat Locale NumberFormat PluralRules " +
    "RelativeTimeFormat Segmenter DataView Instant ZonedDateTime PlainDate PlainTime PlainDateTime PlainYearMonth " +
    "PlainMonthDay Duration Memory Module Instance Table Global Tag Exception "

  // The nearest constructor of the browser's on the prototype chain, other than the root prototype's Object. A
  // user's class is written in script, unless it extends one of these, such as EventTarget.
  const builtinOf = (value) => {
    for (let prototype = prototypeOf(value); prototype !== null; prototype = prototypeOf(prototype)) {
      if (prototypeOf(prototype) === null) return undefined
      const constructor = ownProperty(prototype, "constructor")?.value
      if (typeof constructor === "function" && apply(test, nativeCode, [apply(functionSource, constructor, [])])) {
        return String(ownProperty(constructor, "name")?.value)
      }
    }
    return undefined
  }

  // A window of another origin has no prototype to tell it by
  const isForeignWindow = (value) => {
    try {
      return prototypeOf(value) === null && value.window === value
    } catch {
      return false
    }
  }

  // Most of the checks above throw for what isn't their kind, which costs far more than the value's serialization.
  // So each runs only where the nearest built-in or the tag says the value may be one: a polyfill can replace a
  // prototype's constructor, and a subclass can set its own tag.
  const kindOf = (value) => {
    if (isArray(value)) return "array"
    const builtin = builtinOf(value)
    const ownByProperties = builtin === undefined || language.includes(" " + builtin + " ")
    // A node always has a constructor of the browser's on its chain that isn't the language's
    if (!ownByProperties && isNode(value)) return "node"
    const label = tag(value)
    const may = (name) => builtin === name || label === name
    if (may("Map") && is_(mapSize, value)) return "map"
    if (may("Set") && is_(setSize, value)) return "set"
    if (may("Date")) {
      // Where there is no Date to read one with, a date is still known by its tag, and serializing it says why not
      if (getTime === undefined ? label === "Date" : is_(getTime, value)) return "date"
    }
    // The prototype itself answers for a source, as a RegExp does
    if (may("RegExp") && value !== RegExp.prototype && is_(regExpSource, value)) return "regexp"
    // Answers for anything, without throwing
    if (isError(value)) return "error"
    if (may("WeakMap") && is_(weakMapHas, value)) return "weakmap"
    if (may("WeakSet") && is_(weakSetHas, value)) return "weakset"
    // A DataView is a view too, but crosses as an object
    if (isView(value) && builtin !== "DataView") return "typedarray"
    if (may("ArrayBuffer") && is_(bufferLength, value)) return "arraybuffer"
    const inherited = prototypeOf(value) && prototypeOf(prototypeOf(value))
    if (inherited === generatorPrototype) return "generator"
    if (isForeignWindow(value)) return "window"
    // The browser's own objects, such as a URL, keep their fields in getters, so have no data of their own
    if (ownByProperties) return "object"
    switch (builtin) {
      case "Promise": return "promise"
      case "NodeList": return "nodelist"
      case "HTMLCollection": return "htmlcollection"
      case "Window": return "window"
    }
    return "platformobject"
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
      case "regexp":
        return { type, value: { pattern: apply(regExpSource, value, []), flags: apply(regExpFlags, value, []) } }
      case "node":
        nodes[nodes.length] = value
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
          for (let i = 0; i < value.length; i++) items[items.length] = serialize(value[i], seen, nodes, depth + 1)
          break
        case "set":
          each(apply(setValues, value, []), setIteratorNext, (item) => { items[items.length] = serialize(item, seen, nodes, depth + 1) })
          break
        case "map":
          each(apply(mapEntries, value, []), mapIteratorNext, (entry) => {
            items[items.length] = [
              typeof entry[0] === "string" ? entry[0] : serialize(entry[0], seen, nodes, depth + 1),
              serialize(entry[1], seen, nodes, depth + 1)
            ]
          })
          break
        default: {
          const keys = ownKeys(value)
          for (let i = 0; i < keys.length; i++) items[items.length] = [keys[i], serialize(value[keys[i]], seen, nodes, depth + 1)]
        }
      }
      return { type, value: items }
    } finally {
      seen.length--
    }
  }

  return serialize
}`
