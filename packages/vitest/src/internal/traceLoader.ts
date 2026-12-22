/**
 * Loads `@usestrider/browser/Trace` for failure tracing, only when a context is enrolled with the `trace` option.
 * The adapter imports nothing of Trace otherwise, so the rest of the package loads and type-checks whatever happens
 * to that experimental module.
 *
 * It loads Trace only on a Browser version it was tested with: the same major and minor as the version this package
 * was built with, and not lower. Where that, the import or the member it needs fails, it logs one warning and tracing
 * is skipped. Both the load and the warning happen once per instance of this module: once per test file under
 * Vitest's default isolation, which loads each file's modules afresh, and once per worker when `isolate` is off.
 */
import type * as FilePath from "@usestrider/browser/FilePath"
import type * as Trace from "@usestrider/browser/Trace"
import type * as UserContext from "@usestrider/browser/UserContext"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { testedBrowserVersion } from "./testedBrowser.ts"

/** What the adapter passes to `Trace.record`. */
export type Settings =
  & {
    readonly screenshots: "perAction" | "off"
    readonly screencast: "native" | { readonly polled: Duration.Input } | "off"
    readonly includeScriptBodies?: boolean
  }
  & ({ readonly domSnapshots: true; readonly network: true } | {
    readonly domSnapshots: false
    readonly network: boolean
  })

/** The part of a recording the adapter uses. */
export interface Recording {
  readonly remove: Effect.Effect<void>
  readonly exportTrace: (path: string) => Effect.Effect<FilePath.Local, unknown>
}

/** The part of the Trace module the adapter uses. */
export interface Tracer {
  readonly record: (
    target: UserContext.UserContext,
    settings: Settings
  ) => Effect.Effect<Recording, unknown, Scope.Scope>
}

type Loaded = { readonly _tag: "Loaded"; readonly tracer: Tracer } | {
  readonly _tag: "Unavailable"
  readonly reason: string
}

interface Version {
  readonly major: string
  readonly minor: string
  readonly patch: string
  readonly prerelease: ReadonlyArray<string>
}

// Semantic Versioning 2.0.0's grammar: numeric identifiers without leading zeros, and no empty identifiers.
const numericIdentifier = "0|[1-9]\\d*"
const prereleaseIdentifier = `(?:${numericIdentifier}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const buildIdentifier = "[0-9A-Za-z-]+"
const grammar = new RegExp(
  `^(${numericIdentifier})\\.(${numericIdentifier})\\.(${numericIdentifier})` +
    `(?:-(${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*))?` +
    `(?:\\+${buildIdentifier}(?:\\.${buildIdentifier})*)?$`
)

const parse = (version: string): Version | undefined => {
  const match = grammar.exec(version)
  if (match === null) return undefined
  return {
    major: match[1]!,
    minor: match[2]!,
    patch: match[3]!,
    prerelease: match[4] === undefined ? [] : match[4].split(".")
  }
}

const numeric = /^\d+$/

/** Compares two numeric identifiers exactly, at any length: they have no leading zeros, so by length, then digits. */
const compareNumeric = (a: string, b: string): number =>
  a.length !== b.length ? a.length - b.length : a === b ? 0 : a < b ? -1 : 1

/** Semver precedence of two prerelease lists: a release ranks above its prereleases. */
const comparePrerelease = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  if (a.length === 0 || b.length === 0) return (a.length === 0 ? 1 : 0) - (b.length === 0 ? 1 : 0)
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    const xn = numeric.test(x)
    const yn = numeric.test(y)
    if (xn && yn) return compareNumeric(x, y)
    if (xn !== yn) return xn ? -1 : 1
    return x < y ? -1 : 1
  }
  return a.length - b.length
}

/** Whether `installed` has the tested version's major and minor and isn't lower than it. */
export const isTested = (installed: string, tested: string = testedBrowserVersion): boolean => {
  const a = parse(installed)
  const b = parse(tested)
  if (a === undefined || b === undefined) return false
  if (a.major !== b.major || a.minor !== b.minor) return false
  if (a.patch !== b.patch) return compareNumeric(a.patch, b.patch) > 0
  return comparePrerelease(a.prerelease, b.prerelease) >= 0
}

/** The tested range, as a reader would write it. */
export const testedRange = (tested: string = testedBrowserVersion): string => {
  const version = parse(tested)
  return version === undefined ? tested : `>=${tested} <${version.major}.${BigInt(version.minor) + BigInt("1")}.0`
}

/**
 * What a failure says, for any value a module can reject with, even one that can't be converted to text, such as an
 * object without a prototype.
 */
const message = (error: unknown): string => {
  try {
    return error instanceof Error ? String(error.message) : String(error)
  } catch {
    try {
      return Object.prototype.toString.call(error)
    } catch {
      return "a value that can't be described"
    }
  }
}

// A variable, so TypeScript doesn't resolve it: the package's own configuration doesn't read JSON modules.
const manifest = "@usestrider/browser/package.json"

const loadUnsafe = async (): Promise<Loaded> => {
  let installed: unknown
  try {
    const json = await import(manifest, { with: { type: "json" } })
    installed = (json.default ?? json)?.version
  } catch (error) {
    return { _tag: "Unavailable", reason: `could not read ${manifest}: ${message(error)}` }
  }
  if (typeof installed !== "string" || !isTested(installed)) {
    return {
      _tag: "Unavailable",
      reason: `@usestrider/browser ${String(installed)} is outside the tested range ${testedRange()}`
    }
  }
  let module: typeof Trace
  try {
    module = await import("@usestrider/browser/Trace")
  } catch (error) {
    return { _tag: "Unavailable", reason: `could not load @usestrider/browser/Trace: ${message(error)}` }
  }
  if (!("record" in module) || typeof module.record !== "function") {
    return { _tag: "Unavailable", reason: "@usestrider/browser/Trace has no record function" }
  }
  // Checked against the tested Browser's declarations when this package builds.
  const record: Tracer["record"] = module.record
  return { _tag: "Loaded", tracer: { record } }
}

/** Never rejects: whatever fails makes tracing unavailable, with a reason. */
const load = (): Promise<Loaded> =>
  loadUnsafe().catch((error: unknown) => ({ _tag: "Unavailable", reason: message(error) }))

let loading: Promise<Loaded> | undefined
let warned = false

/**
 * The Trace module, loaded once per instance of this module, or `undefined` where it's unavailable, after one warning
 * per instance that says why.
 */
export const tracer: Effect.Effect<Tracer | undefined> = Effect.gen(function*() {
  loading ??= load()
  const loaded = yield* Effect.promise(() => loading!)
  if (loaded._tag === "Loaded") return loaded.tracer
  if (!warned) {
    warned = true
    yield* Effect.logWarning(`VitestBrowser: failure tracing is unavailable: ${loaded.reason}`)
  }
  return undefined
})
