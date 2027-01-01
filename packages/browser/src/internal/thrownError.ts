/**
 * What an adapter reads of a thrown object in its realm, where the browser's reply doesn't say it: whether it is an
 * Error, and its `name`, `message` and `stack`.
 */

/**
 * The function to call with the thrown object as `this`, and whether the browser already calls it an Error: Firefox
 * calls one an error only when its prototype prints as a built-in error's name. It returns `[name, message, stack]` for
 * an Error, and `undefined` for any other value. Each property is read on its own. `name` and `message` are converted
 * to strings as `Error.prototype.toString` converts them, with `Error` and the empty string for `undefined` or for one
 * that can't be read or converted; `stack` is empty where it isn't a string.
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
  const text = (key, otherwise) =>
    attempt(() => {
      const value = this[key]
      return value === undefined ? otherwise : \`\${value}\`
    }, otherwise)
  const stack = attempt(() => {
    const value = this.stack
    return typeof value === "string" ? value : ""
  }, "")
  return [text("name", "Error"), text("message", ""), stack]
}`
