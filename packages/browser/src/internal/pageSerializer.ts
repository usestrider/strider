/**
 * The serializer that runs in the page: a value as WebDriver BiDi's `RemoteValue`, for a backend or a channel that
 * the browser doesn't serialize for. It is source text, shared by the WebKit adapter's helper (`webkitUtility.ts`)
 * and a binding's page side (`bindings.ts`).
 */

/**
 * The expression of a function that takes `constructorOf(name)`, which gives a constructor the page's values are
 * told by, and returns `serialize(value, seen, nodes, depth)`, with `[]`, a list to take the nodes, and `0`. An object,
 * array, map or set met again, as in a cycle, is sent as its type and the `ref` its first place then carries. It takes
 * the intrinsics it uses as it is called, so a page that replaces them later doesn't change what it returns.
 *
 * A method or getter that says what a value is, or what it holds, is used only where its source reads as the browser's
 * own, so a plain function the page put there first is never called: without the browser's, a value that needs it is
 * refused. A proxy, a bound function, or another of the browser's functions put there reads as the browser's own, and
 * is used. The Map that finds an object met again, which every object goes through, is checked further, by name and by
 * trying it, and where it fails the objects are looked up in a list instead. Passing that takes a function made to look
 * the part, as a renamed bound function on WebKit, or any once the page has replaced Function.prototype.toString.
 */
export const source = String.raw`(constructorOf) => {
  // A page can replace any global, and a binding can take its name, so an intrinsic comes from a literal where one
  // leads to it
  const ObjectType = ({}).constructor
  const isArray = [].constructor.isArray
  const ownKeys = ObjectType.keys
  const is = ObjectType.is
  const prototypeOf = ObjectType.getPrototypeOf
  const ownProperty = ObjectType.getOwnPropertyDescriptor
  const functionPrototype = (function() {}).constructor.prototype
  const apply = functionPrototype.call.bind(functionPrototype.apply)
  const functionSource = functionPrototype.toString
  const regExpPrototype = prototypeOf(/./)
  // Whether a function's source ends as the browser's own does, in { [native code] }. Read a character at a time:
  // a page can replace what a RegExp or a string method does
  const isNative = (fn) => {
    if (typeof fn !== "function") return false
    const text = apply(functionSource, fn, [])
    let at = text.length - 1
    const ends = (part) => {
      while (text[at] === " " || text[at] === "\n" || text[at] === "\r" || text[at] === "\t") at--
      for (let i = part.length - 1; i >= 0; i--) if (text[at--] !== part[i]) return false
      return true
    }
    return ends("}") && ends("[native code]") && ends("{")
  }
  // The others are taken by name. A binding's function has no prototype, so it is no constructor
  const usable = (name) => {
    const constructor = constructorOf(name)
    return constructor && constructor.prototype ? constructor : undefined
  }
  const Map = usable("Map")
  const Set = usable("Set")
  const Date = usable("Date")
  const ArrayBuffer = usable("ArrayBuffer")
  const Uint8Array = usable("Uint8Array")
  // The browser's Error, whatever a page or a binding put under the name, is the one a thrown error inherits from
  const [ErrorType, TypeError] = (() => {
    try {
      null.message
    } catch (error) {
      const prototype = prototypeOf(error)
      return [prototypeOf(prototype).constructor, prototype.constructor]
    }
  })()
  // The browser's own method, or getter, of a constructor's prototype, or of one it inherits from short of the
  // root's, as where a subclass took the global's place
  const member = (constructor, key, kind = "value") => {
    for (
      let prototype = constructor?.prototype;
      prototype && prototypeOf(prototype) !== null;
      prototype = prototypeOf(prototype)
    ) {
      const found = ownProperty(prototype, key)?.[kind]
      if (isNative(found)) return found
    }
    return undefined
  }
  const mapEntries = member(Map, "entries") ?? member(Map, Symbol.iterator)
  const setValues = member(Set, "values") ?? member(Set, Symbol.iterator)
  // Making one runs the constructor under the name, which a page can have made throw: that costs only its kind
  const nextOf = (constructor, iterate) => {
    if (iterate === undefined) return undefined
    try {
      const next = ownProperty(prototypeOf(apply(iterate, new constructor(), [])), "next")?.value
      return isNative(next) ? next : undefined
    } catch {
      return undefined
    }
  }
  const mapIteratorNext = nextOf(Map, mapEntries)
  const setIteratorNext = nextOf(Set, setValues)
  // Without ArrayBuffer.isView, a typed array is told by the getter of its tag, which answers for anything
  const nativeIsView = ArrayBuffer && isNative(ArrayBuffer.isView) ? ArrayBuffer.isView : undefined
  const viewTag = nativeIsView === undefined && Uint8Array
    ? ownProperty(prototypeOf(Uint8Array.prototype), Symbol.toStringTag)?.get
    : undefined
  const viewName = isNative(viewTag) ? viewTag : undefined
  const isView = nativeIsView ?? ((value) => viewName !== undefined && apply(viewName, value, []) !== undefined)
  // A date's time, by valueOf where the page replaced getTime
  const timeOf = member(Date, "getTime") ?? member(Date, "valueOf")
  // A node is told by brand, through Node's own nodeType getter, which any node answers whatever window made it, as
  // one adopted from an iframe's document does; instanceof would read the node's prototypes, which are that window's
  const NodeType = usable("Node")
  const nodeTypeOf = member(NodeType, "nodeType", "get")
  const isNode = (value) => {
    if (nodeTypeOf === undefined) return false
    try {
      apply(nodeTypeOf, value, [])
      return true
    } catch {
      return false
    }
  }

  // What a value is, is told by what it holds inside, which each of these reads or throws: any object can set
  // Symbol.toStringTag. Where the browser's can't be had, nothing tells the kind, and the value is refused below
  const mapSize = mapIteratorNext && member(Map, "size", "get")
  const setSize = setIteratorNext && member(Set, "size", "get")
  const flagGetter = (name) => ownProperty(regExpPrototype, name)?.get
  // Each flag's own getter, in the order flags lists them: the flags getter reads them off the value, where a
  // subclass can override them
  const flagGetters = [
    ["d", "hasIndices"], ["g", "global"], ["i", "ignoreCase"], ["m", "multiline"], ["s", "dotAll"], ["u", "unicode"],
    ["v", "unicodeSets"], ["y", "sticky"]
  ].map((flag) => [flag[0], flagGetter(flag[1])])
  // A flag whose getter the page replaced can't be read, so then no RegExp can be sent whole
  const regExpSource = flagGetters.every((flag) => flag[1] === undefined || isNative(flag[1])) &&
      isNative(flagGetter("source"))
    ? flagGetter("source")
    : undefined
  const bufferLength = member(ArrayBuffer, "byteLength", "get")
  const weakMapHas = member(usable("WeakMap"), "has")
  const weakSetHas = member(usable("WeakSet"), "has")
  const isError = isNative(ErrorType.isError) ? ErrorType.isError : ((value) => value instanceof ErrorType)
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
    "PlainMonthDay Duration Memory Module Instance Table Global Tag Exception DisposableStack AsyncDisposableStack " +
    "ArrayBuffer SharedArrayBuffer Suspending "

  // The nearest constructor of the browser's on the prototype chain, other than the root prototype's Object. A
  // user's class is written in script, unless it extends one of these, such as EventTarget.
  const builtinOf = (value) => {
    for (let prototype = prototypeOf(value); prototype !== null; prototype = prototypeOf(prototype)) {
      if (prototypeOf(prototype) === null) return undefined
      const constructor = ownProperty(prototype, "constructor")?.value
      if (isNative(constructor)) {
        const name = ownProperty(constructor, "name")?.value
        return typeof name === "string" ? name : ""
      }
    }
    return undefined
  }

  // A window of another origin has no prototype to tell it by. Its window is a getter of the browser's, not
  // enumerable, where a field of that name in data is left unread, or is the page's
  const isForeignWindow = (value) => {
    try {
      const window = ownProperty(value, "window")
      return window !== undefined && !window.enumerable && isNative(window.get) && apply(window.get, value, []) === value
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
    if ("size" in prototype && "set" in prototype && is_(mapSize, value)) return "map"
    if ("size" in prototype && "add" in prototype && is_(setSize, value)) return "set"
    if ("getTime" in prototype && is_(timeOf, value)) return "date"
    // The prototype itself answers for a source, as a RegExp does
    if ("exec" in prototype && value !== regExpPrototype && is_(regExpSource, value)) return "regexp"
    if ("has" in prototype && "set" in prototype && is_(weakMapHas, value)) return "weakmap"
    if ("has" in prototype && "add" in prototype && is_(weakSetHas, value)) return "weakset"
    const builtin = builtinOf(value)
    // A value that inherits from one of these but holds none of its contents, as a Proxy of one does, would cross as {}.
    // A page can't tell a Proxy from an object made with Object.create, so both are refused as one
    if (builtin === "Date" && timeOf === undefined) throw new TypeError("The page has no Date")
    if (builtin === "Map" || builtin === "Set" || builtin === "Date" || builtin === "RegExp") return "proxy"
    // These cross by their type alone, so only where nothing tells one is it refused rather than sent as {}
    if (builtin === "WeakMap" && weakMapHas === undefined || builtin === "WeakSet" && weakSetHas === undefined) {
      return "proxy"
    }
    const ownByProperties = builtin === undefined || language.includes(" " + builtin + " ")
    // A DataView is a view too, but crosses as an object
    if (isView(value) && builtin !== "DataView") return "typedarray"
    if ("byteLength" in prototype && is_(bufferLength, value)) return "arraybuffer"
    if (builtin === "ArrayBuffer" && bufferLength === undefined) return "proxy"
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

  // Looked up in the browser's Map where the page left it, and otherwise in the list, which is slower
  const mapGet = member(Map, "get")
  const mapSet = member(Map, "set")
  // Every object goes through this one, so a function that only looks like the browser's is not enough: a proxy, a
  // bound function or another of the browser's in its place would break plain values. Source and name are read, which
  // runs nothing of the page's. A proxy's source names nothing, or ProxyObject; a bound function's names nothing
  // either, except on WebKit, which gives its target's, so there only its name, "bound get", tells
  const isNamed = (fn, name) => {
    if (!isNative(fn)) return false
    const text = apply(functionSource, fn, [])
    const start = "function " + name + "("
    for (let i = 0; i < start.length; i++) if (text[i] !== start[i]) return false
    return ownProperty(fn, "name")?.value === name
  }
  // Whether it stores and finds too, as another of the browser's with the same name, such as WeakMap's get, doesn't
  const hasMap = (() => {
    try {
      if (!isNamed(Map, "Map") || !isNamed(mapGet, "get") || !isNamed(mapSet, "set")) return false
      const probe = new Map()
      const stored = {}
      apply(mapSet, probe, [stored, stored])
      return apply(mapGet, probe, [stored]) === stored && apply(mapGet, probe, [{}]) === undefined
    } catch {
      return false
    }
  })()
  // The objects already sent, each with what it was sent as
  const sentIn = (seen) => {
    let refs = 0
    const nextRef = () => ++refs
    if (hasMap) {
      const sent = new Map()
      return {
        nextRef,
        get: (value) => apply(mapGet, sent, [value]),
        add: (value, result) => { apply(mapSet, sent, [value, result]) }
      }
    }
    return {
      nextRef,
      get: (value) => {
        for (let i = 0; i < seen.length; i++) if (seen[i][0] === value) return seen[i][1]
        return undefined
      },
      add: (value, result) => { seen[seen.length] = [value, result] }
    }
  }

  const walk = (value, sent, nodes, depth) => {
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
        // The time itself, so that nothing the page does to how dates are written changes it
        const time = apply(timeOf, value, [])
        return { type, value: time !== time ? "Invalid Date" : time }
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
    const found = sent.get(value)
    if (found !== undefined) {
      if (found.ref === undefined) found.ref = sent.nextRef()
      return { type, ref: found.ref }
    }
    // A value nested too deep is reported by its type alone
    if (depth >= 64) return { type }
    // Its own properties from the start, so that setting one later runs nothing of the page's
    const result = { type, ref: undefined, value: undefined }
    sent.add(value, result)
    const items = []
    switch (type) {
      case "array":
      case "nodelist":
      case "htmlcollection":
        for (let i = 0; i < value.length; i++) items[items.length] = walk(value[i], sent, nodes, depth + 1)
        break
      case "set":
        each(apply(setValues, value, []), setIteratorNext, (item) => { items[items.length] = walk(item, sent, nodes, depth + 1) })
        break
      case "map":
        each(apply(mapEntries, value, []), mapIteratorNext, (entry) => {
          items[items.length] = [
            typeof entry[0] === "string" ? entry[0] : walk(entry[0], sent, nodes, depth + 1),
            walk(entry[1], sent, nodes, depth + 1)
          ]
        })
        break
      default: {
        const keys = ownKeys(value)
        for (let i = 0; i < keys.length; i++) items[items.length] = [keys[i], walk(value[keys[i]], sent, nodes, depth + 1)]
      }
    }
    result.value = items
    return result
  }

  return (value, seen, nodes, depth) => walk(value, sentIn(seen), nodes, depth)
}`
