/**
 * Values that cross into and out of an evaluation by value, as WebDriver BiDi
 * serializes them: what `JSHandle.Serialized` says arrives. Arguments become local values, and results come
 * back as JavaScript values. Something that can't cross fails with the path to it, for `NotSerializable`.
 *
 * What crosses: `undefined`, `null`, strings, numbers (with `NaN`, `-0` and the infinities), booleans, bigints,
 * `Date`, `RegExp`, arrays, `Map`, `Set` and objects, by their own enumerable string keys. In a result,
 * functions and symbols inside an object, a `Map` or a `Set` are left out, as `Serialized` leaves them out, and
 * in an array keep their place as `undefined`, while values the browser cannot send by value (such as a DOM node,
 * an Error, or a built-in browser object) fail at their path. An object, array, `Map` or `Set` that a result holds in
 * several places arrives as one object in each of them, and one that contains itself fails as a cycle; a `Date` or
 * `RegExp` is made anew at each place. In an argument, a function or symbol anywhere is an
 * error at its path, as is anything else that can't cross (a function or symbol on its own, a DOM node, a cycle,
 * arrays, objects, `Map`s and `Set`s nested more than 296 levels, which is the most every browser takes; a `Date` or
 * `RegExp` inside the 296th still crosses). An invalid `Date` can't cross in an argument, or in a result
 * that is encoded here, a binding's answer or a segment's return value. A binding's answer has the argument's limit
 * of 296 levels, and a segment's return value a result's of 64. An argument's caller can have an object
 * cross by reference instead, as a handle does, wherever it is nested.
 */
import type * as Adapter from "./adapter.ts"

/** Something that couldn't cross, and where. */
export class Unserializable {
  readonly _tag = "Unserializable"
  readonly path: string
  readonly hint: string
  constructor(path: string, hint: string) {
    this.path = path
    this.hint = hint
  }
}

const number = (value: number): Adapter.RemoteValue => {
  if (Number.isNaN(value)) return { type: "number", value: "NaN" }
  if (Object.is(value, -0)) return { type: "number", value: "-0" }
  if (value === Infinity) return { type: "number", value: "Infinity" }
  if (value === -Infinity) return { type: "number", value: "-Infinity" }
  return { type: "number", value }
}

/**
 * The most arrays, objects, `Map`s and `Set`s an argument may nest. Chromium reads a protocol message 300 levels deep,
 * an argument starts 4 levels in, and it ends the connection on a deeper one.
 */
const argumentDepth = 296

/** Whether a result leaves out an item: a function or symbol. An argument has no such items, so refuses them. */
const skipped = (value: unknown, replace: unknown) =>
  replace !== undefined && (typeof value === "function" || typeof value === "symbol")

/**
 * A value as a local value for an evaluation's argument. `reference` gives an object that crosses by reference, such
 * as a handle, as the remote value that stands for it, wherever it is nested; it throws `Unserializable` for one
 * that can't cross.
 */
export const toRemote = (
  value: unknown,
  path = "argument",
  reference?: (value: object, path: string) => Adapter.RemoteValue | undefined
): Adapter.RemoteValue => encode(value, path, new Set(), undefined, reference)

/** A local result under the same rules as evaluation, optionally replacing application handles. */
export const result = (
  value: unknown,
  replace: (value: object, path: string) => Adapter.RemoteValue | undefined = () => undefined
): Adapter.RemoteValue => encode(value, "result", new Set(), replace)

const encode = (
  value: unknown,
  path: string,
  seen: Set<object>,
  replace?: (value: object, path: string) => Adapter.RemoteValue | undefined,
  reference?: (value: object, path: string) => Adapter.RemoteValue | undefined
): Adapter.RemoteValue => {
  switch (typeof value) {
    case "undefined":
      return { type: "undefined" }
    case "string":
      return { type: "string", value }
    case "number":
      return number(value)
    case "boolean":
      return { type: "boolean", value }
    case "bigint":
      return { type: "bigint", value: value.toString() }
    case "function":
    case "symbol":
      throw new Unserializable(
        path,
        `A ${typeof value} can't cross${replace === undefined ? " into a realm" : ""} by value`
      )
  }
  if (value === null) return { type: "null" }
  const object = value as object
  const replaced = (replace ?? reference)?.(object, path)
  if (replaced !== undefined) return replaced
  if (replace !== undefined && seen.size >= 64) throw deeper(path)
  if (replace !== undefined && (object instanceof Promise || object instanceof WeakMap || object instanceof WeakSet)) {
    throw new Unserializable(path, "Promises and weak collections don't cross by value; return their data instead")
  }
  if (object instanceof Date) {
    // Through the prototype, since a data field may have a method's name
    if (Number.isNaN(Date.prototype.getTime.call(object))) throw new Unserializable(path, invalidDate)
    return { type: "date", value: Date.prototype.toISOString.call(object) }
  }
  if (object instanceof RegExp) return { type: "regexp", value: { pattern: object.source, flags: object.flags } }
  if (seen.has(object)) throw new Unserializable(path, refersToItself)
  if (seen.size >= argumentDepth) {
    throw new Unserializable(path, "The value is nested deeper than every browser takes; pass less of it")
  }
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      return {
        type: "array",
        // By index, so empty slots are read and no method or iterator of the caller's array is called
        value: Array.from({ length: object.length }, (_, index) => {
          const item = object[index]
          return encode(skipped(item, replace) ? undefined : item, `${path}[${index}]`, seen, replace, reference)
        })
      }
    }
    if (object instanceof Set) {
      return {
        type: "set",
        value: [...object].filter((item) => !skipped(item, replace)).map((item, index) =>
          encode(item, `${path}.<set ${index}>`, seen, replace, reference)
        )
      }
    }
    if (object instanceof Map) {
      return {
        type: "map",
        value: [...object].filter(([, item]) => !skipped(item, replace)).map(([key, item]) =>
          [
            typeof key === "string" ? key : encode(key, `${path}.<key>`, seen, replace, reference),
            // An object may have no string form at all, such as one with no prototype
            encode(
              item,
              `${path}.get(${typeof key === "object" && key !== null ? "…" : String(key)})`,
              seen,
              replace,
              reference
            )
          ] as const
        )
      }
    }
    return {
      type: "object",
      value: Object.entries(object).filter(([, item]) => !skipped(item, replace)).map(([key, item]) =>
        [key, encode(item, `${path}.${key}`, seen, replace, reference)] as const
      )
    }
  } finally {
    seen.delete(object)
  }
}

const invalidDate = "An invalid Date can't cross by value; use a valid one, or null for no date"

const refersToItself = "The value refers to itself, which can't cross by value"

const deeper = (path: string) =>
  new Unserializable(path, "The value is nested deeper than the browser serializes; return less of it")

/** A built-in browser object such as a `URL` keeps its fields in getters on its prototype, so it has no data of its own. */
export const platformObject =
  "Built-in browser objects such as URL don't cross by value; return the fields you need, or use evaluateHandle"

const leftOut = (value: Adapter.RemoteValue) => value.type === "function" || value.type === "symbol"

/** The values of a reply that have both a `ref` and contents, by the `ref`, wherever in it they are. */
const contentsByRef = (reply: Adapter.RemoteValue) => {
  const found = new Map<Adapter.Reference, Adapter.RemoteValue>()
  const pending: Array<Adapter.RemoteValue> = [reply]
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if ("ref" in value && value.ref !== undefined && value.value !== undefined) found.set(value.ref, value)
    switch (value.type) {
      case "array":
      case "set":
        for (const item of value.value ?? []) pending.push(item)
        break
      case "object":
      case "map":
        for (const [key, item] of value.value ?? []) {
          if (typeof key !== "string") pending.push(key)
          pending.push(item)
        }
    }
  }
  return found
}

/**
 * A result, as a JavaScript value. An object that the reply holds in several places is one object in each of them; one
 * that contains itself is refused.
 */
export const fromRemote = (reply: Adapter.RemoteValue, path = "result"): unknown => {
  // Only a reply that refers to an object before, or without, giving its contents needs them looked up
  let contents: Map<Adapter.Reference, Adapter.RemoteValue> | undefined
  // The objects, arrays, maps, and sets already read, and those being read, which a `ref` to is a cycle
  const read = new Map<Adapter.Reference, unknown>()
  const reading = new Set<Adapter.Reference>()

  const complete = <V extends Adapter.RemoteValue>(value: V): V => {
    if (!("ref" in value) || value.ref === undefined || value.value !== undefined) return value
    contents ??= contentsByRef(reply)
    return (contents.get(value.ref) as V | undefined) ?? value
  }

  const decode = (value: Adapter.RemoteValue, path: string): unknown => {
    switch (value.type) {
      case "undefined":
        return undefined
      case "null":
        return null
      case "string":
      case "boolean":
        return value.value
      case "number":
        return typeof value.value === "number" ? value.value : Number(value.value)
      case "bigint":
        return BigInt(value.value)
      case "date": {
        const time = complete(value).value
        if (time === undefined) throw deeper(path)
        return new Date(time)
      }
      case "regexp": {
        const source = complete(value).value
        if (source === undefined) throw deeper(path)
        return new RegExp(source.pattern, source.flags)
      }
      case "array":
      case "set":
      case "object":
      case "map": {
        const ref = value.ref
        if (ref === undefined) return container(value, path)
        if (read.has(ref)) return read.get(ref)
        if (reading.has(ref)) throw new Unserializable(path, refersToItself)
        reading.add(ref)
        const result = container(complete(value), path)
        reading.delete(ref)
        read.set(ref, result)
        return result
      }
      case "node":
      case "nodelist":
      case "htmlcollection":
        throw new Unserializable(path, "DOM nodes don't cross by value; use evaluateHandle")
      case "platformobject":
        throw new Unserializable(path, platformObject)
      case "error":
        // The browser sends an Error with no name, message or stack, so there is nothing to read
        throw new Unserializable(
          path,
          "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
        )
      default:
        throw new Unserializable(path, `A ${value.type} doesn't cross by value; use evaluateHandle`)
    }
  }

  const container = (
    value: Extract<
      Adapter.RemoteValue,
      { readonly type: "array" | "set" | "nodelist" | "htmlcollection" | "object" | "map" }
    >,
    path: string
  ): unknown => {
    if (value.value === undefined) throw deeper(path)
    switch (value.type) {
      case "set":
        return new Set(value.value.filter((item) => !leftOut(item)).map((item) => decode(item, `${path}.<set>`)))
      case "map":
        return new Map(
          value.value.filter(([, item]) => !leftOut(item)).map(([key, item]) => [
            typeof key === "string" ? key : decode(key, `${path}.<key>`),
            decode(item, `${path}.get(${typeof key === "string" ? key : "…"})`)
          ])
        )
      case "object": {
        const result: Record<string, unknown> = {}
        for (const [key, item] of value.value) {
          if (leftOut(item)) continue
          const name = typeof key === "string" ? key : String(decode(key, `${path}.<key>`))
          const decoded = decode(item, `${path}.${name}`)
          // Assigning `__proto__` would set the object's prototype; any other name is assigned, which is faster
          if (name === "__proto__") {
            Object.defineProperty(result, name, {
              value: decoded,
              enumerable: true,
              writable: true,
              configurable: true
            })
          } else result[name] = decoded
        }
        return result
      }
      default:
        // A function or symbol in an array keeps its place, as `undefined`
        return value.value.map((item, index) => leftOut(item) ? undefined : decode(item, `${path}[${index}]`))
    }
  }

  return decode(reply, path)
}
