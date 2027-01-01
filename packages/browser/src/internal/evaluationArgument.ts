/**
 * The recursive by-value argument decoder, evaluated in the destination realm. A `{ type: "handle", index }` in
 * the value is the object at that index of `refs`, a handle passed beside the arguments (`AdapterKit.withReferences`).
 */
export const decoder = String.raw`((BigIntType, DateType, RegExpType, SetType, MapType) => {
  const defineProperty = Object.defineProperty
  return function deserialize(value, refs) {
    switch (value.type) {
      case "undefined": return undefined
      case "null": return null
      case "string":
      case "boolean": return value.value
      case "number":
        return typeof value.value === "number" ? value.value : value.value === "-0" ? -0 : Number(value.value)
      case "bigint": return BigIntType(value.value)
      case "date": return new DateType(value.value)
      case "regexp": return new RegExpType(value.value.pattern, value.value.flags)
      case "array": {
        const items = []
        const list = value.value || []
        for (let i = 0; i < list.length; i++) items.push(deserialize(list[i], refs))
        return items
      }
      case "set": {
        const set = new SetType()
        const list = value.value || []
        for (let i = 0; i < list.length; i++) set.add(deserialize(list[i], refs))
        return set
      }
      case "map": {
        const map = new MapType()
        const list = value.value || []
        for (let i = 0; i < list.length; i++) {
          map.set(typeof list[i][0] === "string" ? list[i][0] : deserialize(list[i][0], refs), deserialize(list[i][1], refs))
        }
        return map
      }
      case "object": {
        const object = {}
        const list = value.value || []
        for (let i = 0; i < list.length; i++) {
          defineProperty(object, typeof list[i][0] === "string" ? list[i][0] : String(deserialize(list[i][0], refs)), {
            value: deserialize(list[i][1], refs), enumerable: true, configurable: true, writable: true
          })
        }
        return object
      }
      case "handle": return refs[value.index]
      default:
        throw new TypeError("A " + value.type + " can't be passed by value; pass a handle")
    }
  }
})(BigInt, Date, RegExp, Set, Map)`

/**
 * Reconstructs value arguments while leaving remote handles and nodes untouched. The handles nested in values come
 * after the arguments, one past the last kind. The callback is constructed
 * outside the wrapper's scope so its free names (including an arrow's arguments) resolve in the realm.
 */
export const call = (fn: string): string =>
  `((fn, decode) => function(kinds, ...args) { const refs = args.slice(kinds.length); return Reflect.apply(fn, this, args.slice(0, kinds.length).map((arg, i) => kinds[i] === "v" ? decode(arg, refs) : arg)) })((${fn}), ${decoder})`

/**
 * Makes one argument in the realm from its encoded form, for a protocol that can't build every object itself. The
 * handles and nodes nested in it are the arguments after it.
 */
export const make = `function(value, ...refs) { return (${decoder})(value, refs) }`
