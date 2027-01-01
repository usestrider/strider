/**
 * What an adapter reads of a thrown object in its realm, where the browser's reply doesn't say it: whether it is an
 * Error, and its `name`, `message` and `stack`.
 */

/**
 * The function to call with the thrown object as `this`, and whether the browser already calls it an Error: Firefox
 * calls one an error only when its prototype prints as a built-in error's name. It returns `[name, message, stack]` for
 * an Error, each read on its own and empty where it isn't a string, and `undefined` for any other value.
 */
export const read = `function(known) {
  const attempt = (get, otherwise) => {
    try {
      return get()
    } catch {
      return otherwise
    }
  }
  const isError = known || attempt(() => Error.isError?.(this) === true, false) ||
    attempt(() => this instanceof Error, false)
  if (!isError) return undefined
  const property = (key) =>
    attempt(() => {
      const value = this[key]
      return typeof value === "string" ? value : ""
    }, "")
  return [property("name"), property("message"), property("stack")]
}`
