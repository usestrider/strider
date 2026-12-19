/** The schemas and runtime input checks shared by page and frame navigation. */
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Reason from "../Reason.ts"
import type * as Adapter from "./adapter.ts"

export const LoadState = Schema.Literals(["commit", "domContentLoaded", "load"])

export const ReferrerPolicy = Schema.Literals([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url"
])

export const GotoAccept = Schema.Literals(["download", "noContent"])

export const decodeLoadState = Schema.decodeUnknownOption(LoadState)
const decodeReferrerPolicy = Schema.decodeUnknownOption(ReferrerPolicy)
const decodeAccept = Schema.decodeUnknownOption(Schema.Array(GotoAccept))

/** Reports only the type or shape of a rejected input. */
const describeType = (value: unknown): string => {
  if (value === null) return "null"
  const type = typeof value
  if (type === "undefined") return "undefined"
  if (type !== "object") return `a ${type}`
  try {
    return Array.isArray(value) ? "an array" : "an object"
  } catch {
    // Array.isArray throws for a revoked proxy.
    return "an object"
  }
}

const invalid = (input: string, expected: string, value: unknown) =>
  new Reason.InvalidInput({ input, expected, hint: `received ${describeType(value)}` })

const choices = (literals: ReadonlyArray<string>) => literals.map((literal) => JSON.stringify(literal)).join(" or ")

/** Whether the optional options or filter argument has the right shape. */
export const isOptions = (value: unknown): boolean =>
  value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value))

export const checkOptions = (
  value: unknown,
  input: "options" | "filter"
): Reason.InvalidInput | undefined => isOptions(value) ? undefined : invalid(input, "an object", value)

export const waitUntil = (
  value: unknown,
  fallback: typeof LoadState.Type,
  input: "waitUntil" | "filter.waitUntil"
): typeof LoadState.Type | Reason.InvalidInput => {
  if (value === undefined) return fallback
  const decoded = decodeLoadState(value)
  return Option.isSome(decoded) ? decoded.value : invalid(input, choices(LoadState.literals), value)
}

export const readinessOptions = (
  options: { readonly waitUntil?: unknown } | undefined,
  fallback: typeof LoadState.Type
): typeof LoadState.Type | Reason.InvalidInput =>
  checkOptions(options, "options") ?? waitUntil(options?.waitUntil, fallback, "waitUntil")

/** Validates `goto` options, leaving rejected referrers for preset-aware formatting. */
export const gotoOptions = (
  options: {
    readonly waitUntil?: unknown
    readonly referer?: unknown
    readonly referrerPolicy?: unknown
    readonly accept?: unknown
  } | undefined
): Reason.InvalidInput | { readonly _tag: "InvalidReferer"; readonly referer: unknown } | {
  readonly waitUntil: typeof LoadState.Type
  readonly accept: ReadonlyArray<typeof GotoAccept.Type>
  readonly navigation: Adapter.NavigateOptions
} => {
  const readiness = readinessOptions(options, "commit")
  if (readiness instanceof Reason.InvalidInput) return readiness

  const referer = options?.referer
  if (referer !== undefined && (typeof referer !== "string" || !URL.canParse(referer))) {
    return { _tag: "InvalidReferer", referer }
  }
  const policy = options?.referrerPolicy
  const referrerPolicy = decodeReferrerPolicy(policy)
  if (policy !== undefined && Option.isNone(referrerPolicy)) {
    return invalid("referrerPolicy", choices(ReferrerPolicy.literals), policy)
  }
  const accept = options?.accept
  const accepted = decodeAccept(accept)
  if (accept !== undefined && Option.isNone(accepted)) {
    return invalid("accept", `an array of ${choices(GotoAccept.literals)}`, accept)
  }
  return {
    waitUntil: readiness,
    accept: Option.getOrElse(accepted, () => []),
    navigation: {
      referrer: referer === undefined ? Option.none() : Option.some(new URL(referer).href),
      referrerPolicy
    }
  }
}
