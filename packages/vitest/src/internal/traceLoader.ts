/**
 * Loads `@usestrider/browser/Trace` for failure tracing, once per process, only when a context is enrolled with the
 * `trace` option. The adapter imports nothing of Trace otherwise, so the rest of the package loads and type-checks
 * whatever happens to that experimental module.
 *
 * It loads Trace only on a Browser version it was tested with: the same major and minor as the version this package
 * was built with, and not lower. Where that, the import or the member it needs fails, it logs one warning per process
 * and tracing is skipped.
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
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: ReadonlyArray<string>
}

const parse = (version: string): Version | undefined => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split(".")
  }
}

const numeric = /^\d+$/

/** Semver precedence of two prerelease lists: a release ranks above its prereleases. */
const comparePrerelease = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): number => {
  if (a.length === 0 || b.length === 0) return (a.length === 0 ? 1 : 0) - (b.length === 0 ? 1 : 0)
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    const xn = numeric.test(x)
    const yn = numeric.test(y)
    if (xn && yn) return Number(x) - Number(y)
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
  if (a.patch !== b.patch) return a.patch > b.patch
  return comparePrerelease(a.prerelease, b.prerelease) >= 0
}

/** The tested range, as a reader would write it. */
export const testedRange = (tested: string = testedBrowserVersion): string => {
  const version = parse(tested)
  return version === undefined ? tested : `>=${tested} <${version.major}.${version.minor + 1}.0`
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

// A variable, so TypeScript doesn't resolve it: the package's own configuration doesn't read JSON modules.
const manifest = "@usestrider/browser/package.json"

const load = async (): Promise<Loaded> => {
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

let loading: Promise<Loaded> | undefined
let warned = false

/**
 * The Trace module, loaded once per process, or `undefined` where it's unavailable, after one warning per process
 * that says why.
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
