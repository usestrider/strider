/**
 * The declarations in force, and what each target gets from them (CONCEPTS.md §7). Every backend's gate asks
 * the registry what to apply to a new target before its scripts run, and re-applies a kind when a
 * registration of that kind comes or goes.
 *
 * - **Precedence** for overrides: the most specific scope (page, then context, then browser), then the most
 *   recent registration. Releasing one recomputes the effective value, whatever order releases come in.
 * - **Init scripts** form one bundle per world: the environment phase first, then user scripts; within a
 *   phase, broader scopes first, then registration order. Each script runs in its own `try`, so one that
 *   throws doesn't stop the rest, and is reported with `reportError`, as the page's uncaught exception. A
 *   script runs only if each script it comes `after` ran in this document without throwing, so one whose
 *   dependency is gone, or threw, doesn't run.
 * - **Shared bundles** are for a backend that replaces a bundle by adding the new one before it removes the old, so
 *   a document created in between runs both. They share one record per document and world, so that each script
 *   runs once (`shared`, below).
 * - **Intercepts** are the union of every pattern in scope, per phase.
 */
import * as Option from "effect/Option"
import type * as NetworkRequest from "../NetworkRequest.ts"
import type * as Target from "../Target.ts"
import type * as UserContext from "../UserContext.ts"
import type * as Adapter from "./adapter.ts"
import * as Shim from "./webSocketShim.ts"

/** One registration. */
export interface Registered {
  readonly id: Adapter.RegistrationId
  readonly scope: Adapter.DeclarationScope
  readonly declaration: Adapter.Declaration
  readonly sequence: number
}

/** Where a target sits; omit the page to resolve a context's defaults for future pages. */
export interface Placement {
  readonly page?: Target.NavigableId | undefined
  readonly context: UserContext.Id
}

const specificity = (scope: Adapter.DeclarationScope): number =>
  scope._tag === "Page" ? 2 : scope._tag === "UserContext" ? 1 : 0

/** Whether a registration's scope covers a placement. */
export const covers = (scope: Adapter.DeclarationScope, placement: Placement): boolean => {
  switch (scope._tag) {
    case "Browser":
      return true
    case "UserContext":
      return scope.context === placement.context
    case "Page":
      return scope.page === placement.page
  }
}

/**
 * A `*` glob over a whole URL, as L0's intercepts mean it (`Declaration`'s `Intercept`): `*` matches anything, `/`
 * included, and every other character itself. The source of a regular expression, for a protocol that takes one as
 * text (WebKit's interception); every character a regular expression gives a meaning, `/` too, is escaped.
 */
export const globSource = (pattern: string): string =>
  `^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*")}$`

/** The glob as a regular expression, for an adapter that checks a URL against it itself. Every adapter uses this one. */
export const glob = (pattern: string): RegExp => new RegExp(globSource(pattern))

/** A world's key, for bundles. */
export const worldKey = (world: Adapter.World): string => world._tag === "Main" ? "" : world.name

/** The registry. */
export interface Registry {
  readonly add: (
    scope: Adapter.DeclarationScope,
    declaration: Adapter.Declaration,
    id: Adapter.RegistrationId
  ) => Registered
  readonly remove: (id: Adapter.RegistrationId) => Option.Option<Registered>
  readonly all: () => ReadonlyArray<Registered>
  /** The effective override of each kind for a placement. */
  readonly overrides: (placement: Placement) => ReadonlyMap<Adapter.Override["_tag"], Adapter.Override>
  /**
   * The init-script bundle for a dedicated worker: the main world's scripts declared for workers, in the same
   * order, or `None` where there are none.
   */
  readonly workerBundle: (placement: Placement) => Option.Option<string>
  /**
   * The init-script bundle for each world, by world key. A `shared` bundle skips the scripts that an earlier shared
   * bundle of this registry started in the same document and world, and joins its WebSocket routing shim.
   */
  readonly bundles: (
    placement: Placement,
    shared?: boolean
  ) => ReadonlyMap<
    string,
    {
      readonly world: Adapter.World
      readonly source: string
      /** The registrations whose scripts the bundle holds. */
      readonly declarations: ReadonlyArray<Adapter.RegistrationId>
      readonly hostBridges?: ReadonlyArray<Adapter.HostBridge> | undefined
    }
  >
  /** The intercept patterns in force, per phase. */
  readonly intercepts: (placement: Placement) => {
    readonly request: ReadonlyArray<string>
    readonly response: ReadonlyArray<string>
    readonly auth: ReadonlyArray<string>
  }
  /** The download behavior of a context: the most specific, then most recent. */
  readonly downloads: (
    context: UserContext.Id
  ) => Option.Option<Extract<Adapter.Declaration, { _tag: "Downloads" }>["behavior"]>
  readonly fileChooser: (placement: Placement) => boolean
  /** Whether a placement's console messages carry their arguments as handles. */
  readonly consoleArguments: (placement: Placement) => boolean
  /** Whether a placement's authentication challenges are paused, whatever its intercepts. */
  readonly challenges: (placement: Placement) => boolean
  /**
   * The largest body of a kind, a request's or a response's, that a collection in force keeps, or `None`
   * where none keeps that kind (QUIRKS.md, Q160 and Q164).
   */
  readonly bodyLimit: (placement: Placement, body: "request" | "response") => Option.Option<number>
  /**
   * The collections in force whose responses' bodies leave out a resource type, which a backend that keeps a body
   * for each collection releases for them once the response has ended.
   */
  readonly bodySkippers: (
    placement: Placement,
    resourceType: NetworkRequest.ResourceType
  ) => ReadonlyArray<Adapter.RegistrationId>
  /** The largest response body a collection in force keeps whole, not streamed, or `None` where none does. */
  readonly heldBodyLimit: (placement: Placement) => Option.Option<number>
  /** Whether a collection in force streams a placement's response bodies. */
  readonly bodyStreams: (placement: Placement) => boolean
}

export const make = (): Registry => {
  const registered = new Map<Adapter.RegistrationId, Registered>()
  let sequence = 0
  // What shared bundles find their document's record with: a name no page or other connection can guess
  const recordName = `strider:init-scripts:${crypto.randomUUID()}`
  const inScope = (placement: Placement) => [...registered.values()].filter((entry) => covers(entry.scope, placement))
  // A placement's init scripts in the order they run: the environment phase first, then by precedence
  const scriptsOf = (placement: Placement) =>
    inScope(placement)
      .filter((entry): entry is Registered & { declaration: Extract<Adapter.Declaration, { _tag: "InitScript" }> } =>
        entry.declaration._tag === "InitScript"
      )
      .sort((a, b) =>
        (a.declaration.phase === b.declaration.phase ? 0 : a.declaration.phase === "environment" ? -1 : 1) ||
        byPrecedence(a, b)
      )
  const byPrecedence = (a: Registered, b: Registered) =>
    specificity(a.scope) - specificity(b.scope) || a.sequence - b.sequence
  const registry: Registry = {
    add: (scope, declaration, id) => {
      const entry = { id, scope, declaration, sequence: sequence++ }
      registered.set(id, entry)
      return entry
    },
    remove: (id) => {
      const entry = Option.fromUndefinedOr(registered.get(id))
      registered.delete(id)
      return entry
    },
    all: () => [...registered.values()],
    bodyLimit: (placement, body) => {
      let limit = Option.none<number>()
      for (const entry of inScope(placement)) {
        if (entry.declaration._tag === "BodyCollection" && entry.declaration.bodies.includes(body)) {
          limit = Option.some(Math.max(Option.getOrElse(limit, () => 0), entry.declaration.maxBytes))
        }
      }
      return limit
    },
    bodySkippers: (placement, resourceType) =>
      inScope(placement).filter((entry) =>
        entry.declaration._tag === "BodyCollection" && entry.declaration.bodies.includes("response") &&
        entry.declaration.skipResponses?.includes(resourceType) === true
      ).map((entry) => entry.id),
    heldBodyLimit: (placement) => {
      let limit = Option.none<number>()
      for (const entry of inScope(placement)) {
        const declaration = entry.declaration
        if (
          declaration._tag === "BodyCollection" && declaration.bodies.includes("response") &&
          declaration.streamed !== true
        ) limit = Option.some(Math.max(Option.getOrElse(limit, () => 0), declaration.maxBytes))
      }
      return limit
    },
    bodyStreams: (placement) =>
      inScope(placement).some((entry) =>
        entry.declaration._tag === "BodyCollection" && entry.declaration.streamed === true
      ),
    overrides: (placement) => {
      const effective = new Map<Adapter.Override["_tag"], Adapter.Override>()
      let headers: Map<number, Readonly<Record<string, string>>> | undefined
      // Least specific and oldest first, so the winner is written last
      for (const entry of inScope(placement).sort(byPrecedence)) {
        if (entry.declaration._tag === "Override") {
          const override = entry.declaration.override
          effective.set(override._tag, override)
          if (override._tag === "ExtraHeaders") {
            headers ??= new Map()
            headers.set(specificity(entry.scope), override.headers)
          }
        }
      }
      if (headers !== undefined) {
        // Replace within each scope, then merge broader scopes before more specific ones, as BiDi does natively.
        effective.set("ExtraHeaders", {
          _tag: "ExtraHeaders",
          headers: Object.fromEntries(
            [...headers.values()].flatMap((map) =>
              Object.entries(map).map(([name, value]) => [name.toLowerCase(), value])
            )
          )
        })
      }
      return effective
    },
    workerBundle: (placement) => {
      const sources = scriptsOf(placement)
        .filter((entry) => entry.declaration.workers && entry.declaration.world._tag === "Main")
        .map((entry) => wrap(entry.id, entry.declaration.source, entry.declaration.after))
      return sources.length === 0 ? Option.none() : Option.some(block(sources))
    },
    bundles: (placement, shared = false) => {
      const scripts = scriptsOf(placement)
      const bundles = new Map<
        string,
        {
          world: Adapter.World
          sources: Array<string>
          declarations: Array<Adapter.RegistrationId>
          hostBridges?: Array<Adapter.HostBridge>
        }
      >()
      for (const entry of scripts) {
        const key = worldKey(entry.declaration.world)
        let bundle = bundles.get(key)
        if (bundle === undefined) {
          bundle = { world: entry.declaration.world, sources: [], declarations: [] }
          bundles.set(key, bundle)
        }
        bundle.sources.push(wrap(entry.id, entry.declaration.source, entry.declaration.after, shared))
        bundle.declarations.push(entry.id)
        if (entry.declaration.hostBridge !== undefined) (bundle.hostBridges ??= []).push(entry.declaration.hostBridge)
      }
      return new Map(
        [...bundles].map((
          [key, bundle]
        ) => [key, {
          world: bundle.world,
          source: shared
            // Events cross worlds, so each world has a name of its own
            ? sharedBlock(bundle.sources, `${recordName}:${key}`, routeTokens(bundle.hostBridges))
            : block(bundle.sources),
          declarations: bundle.declarations,
          ...(bundle.hostBridges === undefined ? {} : { hostBridges: bundle.hostBridges })
        }])
      )
    },
    intercepts: (placement) => {
      const phases = { request: new Set<string>(), response: new Set<string>(), auth: new Set<string>() }
      for (const entry of inScope(placement)) {
        if (entry.declaration._tag !== "Intercept") continue
        for (const phase of entry.declaration.phases) {
          for (const pattern of entry.declaration.patterns) phases[phase].add(pattern)
        }
      }
      return { request: [...phases.request], response: [...phases.response], auth: [...phases.auth] }
    },
    downloads: (context) => {
      let winner: Registered | undefined
      for (const entry of registered.values()) {
        if (entry.declaration._tag !== "Downloads") continue
        if (entry.scope._tag === "Page") continue
        if (entry.scope._tag === "UserContext" && entry.scope.context !== context) continue
        if (winner === undefined || byPrecedence(winner, entry) < 0) winner = entry
      }
      return winner?.declaration._tag === "Downloads" ? Option.some(winner.declaration.behavior) : Option.none()
    },
    fileChooser: (placement) => inScope(placement).some((entry) => entry.declaration._tag === "FileChooser"),
    challenges: (placement) => inScope(placement).some((entry) => entry.declaration._tag === "Challenges"),
    consoleArguments: (placement) => inScope(placement).some((entry) => entry.declaration._tag === "ConsoleArguments")
  }
  return registry
}

/** Which scripts of a bundle ran without throwing in this document; a name no script will use. */
const ran = "__strider_ran__"

/** In a shared bundle, which scripts have started in this document, whether or not they threw. */
const started = "__strider_started__"

// One script, isolated from the others: it runs once per document, only if what it comes after ran, and a
// throw is reported without stopping the bundle. The newline ends a script whose last line is a comment.
const wrap = (
  id: Adapter.RegistrationId,
  source: string,
  after: ReadonlyArray<Adapter.RegistrationId>,
  shared = false
): string => {
  const script = `try { ${source}\n;${ran}.add(${JSON.stringify(id)}) } catch (error) { ` +
    `typeof reportError === "function" ? reportError(error) : console.error(error) }`
  const once = shared
    ? `if (!${started}.has(${JSON.stringify(id)})) { ${started}.add(${JSON.stringify(id)}); ${script} }`
    : script
  return after.length === 0 ? once : `if (${JSON.stringify(after)}.every((id) => ${ran}.has(id))) { ${once} }`
}

// One block, so its bookkeeping is invisible to the page, while a script's top-level `var` and functions stay
// global, as they would be on their own.
const block = (scripts: ReadonlyArray<string>): string =>
  `{ let ${Shim.holder}; const ${ran} = new Set()\n${scripts.join("\n")}\n}`

/** The tokens of the routes and observers whose scripts a bundle holds. */
const routeTokens = (bridges: ReadonlyArray<Adapter.HostBridge> = []) => bridges.map((bridge) => bridge.token)

// The record lives in a listener on the document, so it ends with the document, even where the next one keeps the
// window, and nothing is put on the page global. A later bundle asks for it with an event. A script of an earlier
// bundle may have replaced what that takes, and then the bundle starts a record of its own. It ends by removing
// from the routing shim the routes it no longer holds, which an earlier bundle added.
const sharedBlock = (scripts: ReadonlyArray<string>, name: string, tokens: ReadonlyArray<string>): string => {
  const event = JSON.stringify(name)
  return `{ const __strider_record__ = (() => {
  try {
    const detail = {}
    document.dispatchEvent(new CustomEvent(${event}, { detail }))
    if (detail.record !== undefined) return detail.record
  } catch {}
  const record = { started: new Set(), ran: new Set(), holder: undefined }
  try {
    document.addEventListener(${event}, (asked) => { try { asked.detail.record = record } catch {} })
  } catch {}
  return record
})()
let ${Shim.holder} = __strider_record__.holder
const ${started} = __strider_record__.started
const ${ran} = __strider_record__.ran
${scripts.join("\n")}
__strider_record__.holder = ${Shim.holder}
if (${Shim.holder} !== undefined) ${Shim.retain(tokens)}
}`
}

/** Copies only the dimensions, keeping the registry's override private. */
export const viewportSize = (registry: Registry, placement: Placement) => {
  const override = registry.overrides(placement).get("Viewport")
  return override?._tag === "Viewport"
    ? Option.some({ width: override.width, height: override.height })
    : Option.none<{ readonly width: number; readonly height: number }>()
}
