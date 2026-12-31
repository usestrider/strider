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
  // A page can replace any global, and a binding can take its name, so an intrinsic comes from a literal where one
  // leads to it
  const ObjectType = ({}).constructor
  const toStringTag = ObjectType.prototype.toString
  const isArray = [].constructor.isArray
  const ownKeys = ObjectType.keys
  const is = ObjectType.is
  const prototypeOf = ObjectType.getPrototypeOf
  const ownProperty = ObjectType.getOwnPropertyDescriptor
  const functionPrototype = (function() {}).constructor.prototype
  const apply = functionPrototype.call.bind(functionPrototype.apply)
  const functionSource = functionPrototype.toString
  const regExpPrototype = prototypeOf(/./)
  const exec = regExpPrototype.exec
  const nativeCode = /\{\s*\[native code\]\s*\}$/
  // The others are taken by name. A binding's function has no prototype, so it is no constructor
  const usable = (name) => {
    const constructor = constructorOf(name)
    return constructor && constructor.prototype ? constructor : undefined
  }
  const Map = usable("Map")
  const Set = usable("Set")
  // Where a binding took Error's name, the one a thrown error inherits from
  const ErrorType = usable("Error") ?? (() => {
    try {
      null.message
    } catch (error) {
      return prototypeOf(prototypeOf(error)).constructor
    }
  })()
  const TypeError = usable("TypeError") ?? ErrorType
  const Date = usable("Date")
  const ArrayBuffer = usable("ArrayBuffer")
  const mapEntries = Map?.prototype.entries
  const setValues = Set?.prototype.values
  const mapIteratorNext = Map && prototypeOf(new Map()[Symbol.iterator]()).next
  const setIteratorNext = Set && prototypeOf(new Set()[Symbol.iterator]()).next
  // Without ArrayBuffer.isView, a typed array is told by the getter of its tag, which answers for anything
  const viewName = ArrayBuffer ? undefined : usable("Uint8Array") &&
    ownProperty(prototypeOf(usable("Uint8Array").prototype), Symbol.toStringTag)?.get
  const isView = ArrayBuffer?.isView ?? ((value) => viewName !== undefined && apply(viewName, value, []) !== undefined)
  const getTime = Date?.prototype.getTime
  const toISOString = Date?.prototype.toISOString
  // A node is told by brand, through Node's own nodeType getter, which any node answers whatever window made it, as
  // one adopted from an iframe's document does; instanceof would read the node's prototypes, which are that window's
  const NodeType = usable("Node")
  const nodeTypeOf = NodeType && ownProperty(NodeType.prototype, "nodeType")?.get
  const isNode = (value) => {
    if (nodeTypeOf === undefined) return false
    try {
      apply(nodeTypeOf, value, [])
      return true
    } catch {
      return false
    }
  }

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
  const regExpSource = ownProperty(regExpPrototype, "source")?.get
  // Each flag's own getter, in the order flags lists them: the flags getter reads them off the value, where a
  // subclass can override them
  const flagGetters = [
    ["d", "hasIndices"], ["g", "global"], ["i", "ignoreCase"], ["m", "multiline"], ["s", "dotAll"], ["u", "unicode"],
    ["v", "unicodeSets"], ["y", "sticky"]
  ].map((flag) => [flag[0], ownProperty(regExpPrototype, flag[1])?.get])
  const bufferLength = getterOf(ArrayBuffer, "byteLength")
  const weakMapHas = usable("WeakMap")?.prototype.has
  const weakSetHas = usable("WeakSet")?.prototype.has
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
  // Where the page has no constructor to check with, the tag says it, and serializing the value then fails, so it is
  // never sent without what it holds
  const holds = (method, value, kind) => method === undefined ? tag(value) === kind : is_(method, value)

  // The language's own built-ins, and WebAssembly's, which cross by their own properties where they aren't told apart above
  const language = " Object Array Function String Number Boolean Symbol BigInt Date RegExp Map Set WeakMap WeakSet WeakRef " +
    "FinalizationRegistry Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError " +
    "Iterator Collator DateTimeFormat DisplayNames DurationFormat ListFormat Locale NumberFormat PluralRules " +
    "RelativeTimeFormat Segmenter DataView Instant ZonedDateTime PlainDate PlainTime PlainDateTime PlainYearMonth " +
    "PlainMonthDay Duration Memory Module Instance Table Global Tag Exception DisposableStack AsyncDisposableStack " +
    "ArrayBuffer SharedArrayBuffer Suspending "

  // The nearest constructor of the browser's on the prototype chain, other than the root prototype's Object. A
  // user's class is written in script, unless it extends one of these, such as EventTarget.
  const builtinOf = (value) => {
    for (let prototype = prototypeOf(value); prototype !== null; prototype = prototypeOf(prototype)) {
      if (prototypeOf(prototype) === null) return undefined
      const constructor = ownProperty(prototype, "constructor")?.value
      if (typeof constructor === "function" && apply(exec, nativeCode, [apply(functionSource, constructor, [])]) !== null) {
        const name = ownProperty(constructor, "name")?.value
        return typeof name === "string" ? name : ""
      }
    }
    return undefined
  }

  // A window of another origin has no prototype to tell it by
  const isForeignWindow = (value) => {
    try {
      return value.window === value
    } catch {
      return false
    }
  }

  // Most of the checks above throw for what isn't their kind, which costs far more than the value's serialization.
  // So each runs only where the value inherits a member of that kind's. Looking for one runs no getter, and holds for
  // values from any window, whatever a page made of their constructor or their tag
  const kindOf = (value) => {
    if (isArray(value)) return "array"
    // Answers for anything, without throwing
    if (isError(value)) return "error"
    const prototype = prototypeOf(value)
    if (prototype === null) return isForeignWindow(value) ? "window" : "object"
    if ("nodeType" in prototype && isNode(value)) return "node"
    if ("size" in prototype && "set" in prototype && holds(mapSize, value, "Map")) return "map"
    if ("size" in prototype && "add" in prototype && holds(setSize, value, "Set")) return "set"
    if ("getTime" in prototype && holds(getTime, value, "Date")) return "date"
    // The prototype itself answers for a source, as a RegExp does
    if ("exec" in prototype && value !== regExpPrototype && holds(regExpSource, value, "RegExp")) return "regexp"
    if ("has" in prototype && "set" in prototype && holds(weakMapHas, value, "WeakMap")) return "weakmap"
    if ("has" in prototype && "add" in prototype && holds(weakSetHas, value, "WeakSet")) return "weakset"
    const builtin = builtinOf(value)
    // A value that inherits from one of these but holds none of its contents, as a Proxy of one does, would cross as {}.
    // A page can't tell a Proxy from an object made with Object.create, so both are refused as one
    if (builtin === "Map" || builtin === "Set" || builtin === "Date" || builtin === "RegExp") return "proxy"
    const ownByProperties = builtin === undefined || language.includes(" " + builtin + " ")
    // A DataView is a view too, but crosses as an object
    if (isView(value) && builtin !== "DataView") return "typedarray"
    if ("byteLength" in prototype && holds(bufferLength, value, "ArrayBuffer")) return "arraybuffer"
    const inherited = prototypeOf(value) && prototypeOf(prototypeOf(value))
    if (inherited === generatorPrototype) return "generator"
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
      case "bigint": return { type: "bigint", value: "" + value }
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
      case "regexp": {
        const pattern = apply(regExpSource, value, [])
        let flags = ""
        for (let i = 0; i < flagGetters.length; i++) {
          const get = flagGetters[i][1]
          if (get !== undefined && apply(get, value, [])) flags += flagGetters[i][0]
        }
        return { type, value: { pattern, flags } }
      }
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
