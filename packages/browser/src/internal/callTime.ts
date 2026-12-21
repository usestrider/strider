/**
 * Public modules whose implementation imports them back. An import that reaches the implementation first evaluates
 * the public module before the implementation's bindings exist, so a public export that is the implementation's
 * function reads it when called, not as the module loads.
 */

/**
 * A function that calls `get()`'s function with the arguments exactly as it was called, and reports `length` as its
 * arity, as the implementation's does, so that `dual` and other readers of `length` see what they would have.
 */
export const atCallTime = <F extends (...args: Array<any>) => any>(length: number, get: () => F): F =>
  Object.defineProperty((...args: Array<unknown>) => get()(...args), "length", { value: length }) as unknown as F
