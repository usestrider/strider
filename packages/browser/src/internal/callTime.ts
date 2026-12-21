/**
 * Public modules whose implementation imports them back. An import that reaches the implementation first evaluates
 * the public module before the implementation's bindings exist, so a public export that is the implementation's
 * function reads it when called, not as the module loads.
 */

/**
 * A function that calls `get()`'s function with the arguments exactly as it was called, and reports `name` and
 * `length` as the implementation's, so that `dual` and other readers of them see what they would have.
 */
export const atCallTime = <F extends (...args: Array<any>) => any>(name: string, length: number, get: () => F): F =>
  Object.defineProperties((...args: Array<unknown>) => get()(...args), {
    name: { value: name, configurable: true },
    length: { value: length, configurable: true }
  }) as unknown as F
