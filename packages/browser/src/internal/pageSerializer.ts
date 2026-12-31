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
