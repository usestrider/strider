/**
 * Emulation: one registration per call, one override per field, each a capability
 * named for its public field. A field the backend can't apply fails the call before anything is applied.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Deadline from "../Deadline.ts"
import * as Declaration from "../Declaration.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Emulation from "../Emulation.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as DurationInput from "./durationInput.ts"
import { featureCapability, mediaOverride, refuseWebKitMedia } from "./mediaEmulation.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import type * as Runtime from "./runtime.ts"
import * as Spans from "./spans.ts"

/**
 * One field's override, with the capability it needs, and a script it installs in each document in scope. A field
 * another field's override carries has no override of its own.
 */
interface Field {
  readonly capability: string
  readonly override?: Adapter.Override | undefined
  readonly script?: string | undefined
}

/**
 * Makes `navigator.serviceWorker.register` reject as a browser does where service workers aren't allowed, before
 * the document's own scripts run.
 */
const blockRegistration = `(() => {
  if (typeof ServiceWorkerContainer !== "function") return;
  Object.defineProperty(ServiceWorkerContainer.prototype, "register", {
    configurable: true,
    writable: true,
    value: function register() {
      return Promise.reject(new DOMException("Service workers are blocked in this context", "SecurityError"));
    }
  });
})();`

/**
 * What a context created with these settings keeps for a trace's header: its viewport, with the defaults `fields`
 * applies, and its user agent; none where it declares neither. Nothing else, so no header value or credential.
 */
export const created = (settings: Emulation.Emulation | undefined): Model.CreatedEmulation | undefined => {
  if (settings?.viewport === undefined && settings?.userAgent === undefined) return undefined
  return {
    ...(settings.viewport === undefined ? {} : {
      viewport: {
        width: settings.viewport.width,
        height: settings.viewport.height,
        deviceScaleFactor: settings.viewport.deviceScaleFactor ?? 1,
        mobile: settings.viewport.mobile ?? false
      }
    }),
    ...(settings.userAgent === undefined ? {} : { userAgent: settings.userAgent })
  }
}

/**
 * The overrides an emulation declares, or why one of its values isn't valid. `fresh` is whether they're a new
 * context's, declared before it has a page, so no service worker can serve it yet.
 */
export const fields = (settings: Emulation.Emulation, fresh = false): ReadonlyArray<Field> | Reason.InvalidInput => {
  const list: Array<Field> = []
  const invalid = (input: string, expected: string, hint: string) => new Reason.InvalidInput({ input, expected, hint })
  if (settings.extraHTTPHeaders !== undefined) {
    const headers: Record<string, string> = Object.create(null)
    for (const [name, value] of Object.entries(settings.extraHTTPHeaders)) {
      if (
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || typeof value !== "string" ||
        /[^\t\x20-\x7e\x80-\xff]/.test(value)
      ) {
        return invalid("extraHTTPHeaders", "HTTP header names and string field values", "Invalid header name or value")
      }
      headers[name.toLowerCase()] = value
    }
    list.push({ capability: "emulation.extraHTTPHeaders", override: { _tag: "ExtraHeaders", headers } })
  }
  if (settings.viewport !== undefined) {
    const { height, width } = settings.viewport
    if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0)) {
      return invalid("viewport", "a width and height in whole CSS pixels", `${width}×${height} isn't one`)
    }
    const mobile = settings.viewport.mobile ?? false
    const deviceScaleFactor = settings.viewport.deviceScaleFactor ?? 1
    list.push({
      capability: mobile
        ? "emulation.viewport.mobile"
        : deviceScaleFactor !== 1
        ? "emulation.viewport.deviceScaleFactor"
        : "emulation.viewport",
      override: { _tag: "Viewport", width, height, deviceScaleFactor, mobile }
    })
  }
  if (settings.clientHints !== undefined && settings.userAgent === undefined) {
    return invalid(
      "clientHints",
      "a userAgent for the client hints to describe",
      "clientHints is set without userAgent"
    )
  }
  if (settings.userAgent !== undefined) {
    const hints = settings.clientHints
    list.push({
      capability: "emulation.userAgent",
      override: {
        _tag: "UserAgent",
        userAgent: settings.userAgent,
        platform: Option.none(),
        clientHints: hints === undefined ? Option.none() : Option.some({
          platform: hints.platform,
          platformVersion: hints.platformVersion ?? "",
          architecture: hints.architecture ?? "",
          model: hints.model ?? "",
          mobile: hints.mobile
        })
      }
    })
  }
  if (settings.locale !== undefined) {
    const locale = Schema.decodeUnknownOption(Emulation.Locale)(settings.locale)
    if (Option.isNone(locale)) {
      return invalid("locale", "a BCP 47 language tag, such as de-DE", `${settings.locale} isn't one`)
    }
    list.push({ capability: "emulation.locale", override: { _tag: "Locale", locale: locale.value } })
  }
  if (settings.timezone !== undefined) {
    const timeZone = Schema.decodeUnknownOption(Emulation.TimeZoneId)(settings.timezone)
    if (Option.isNone(timeZone)) {
      return invalid(
        "timezone",
        "an IANA time zone, such as Asia/Tokyo, or a UTC offset, such as +10:00",
        `${settings.timezone} isn't one`
      )
    }
    list.push({ capability: "emulation.timezone", override: { _tag: "TimeZone", timeZone: timeZone.value } })
  }
  const geolocation = settings.geolocation
  if (geolocation === "unavailable") {
    list.push({
      capability: "emulation.geolocation.unavailable",
      override: { _tag: "Geolocation", position: Option.none() }
    })
  } else if (geolocation !== undefined) {
    if (typeof geolocation !== "object" || geolocation === null || Array.isArray(geolocation)) {
      return invalid(
        "geolocation",
        "a position object or \"unavailable\"",
        "Supply an object with latitude and longitude, and optionally accuracy"
      )
    }
    const { accuracy, latitude, longitude } = geolocation
    if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      return invalid(
        "geolocation.latitude",
        "a finite number from -90 to 90",
        `Received ${String(typeof latitude === "number" ? latitude : typeof latitude)}`
      )
    }
    if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return invalid(
        "geolocation.longitude",
        "a finite number from -180 to 180",
        `Received ${String(typeof longitude === "number" ? longitude : typeof longitude)}`
      )
    }
    if (accuracy !== undefined && (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0)) {
      return invalid(
        "geolocation.accuracy",
        "a finite number at least 0",
        `Received ${String(typeof accuracy === "number" ? accuracy : typeof accuracy)}`
      )
    }
    list.push({
      capability: "emulation.geolocation",
      override: {
        _tag: "Geolocation",
        position: Option.some({ latitude, longitude, accuracy: accuracy ?? 0 })
      }
    })
  }
  if (settings.media !== undefined) {
    list.push({ capability: "emulation.media", override: mediaOverride(settings.media) })
  }
  if (settings.network !== undefined) {
    const network = settings.network
    if (network === "offline") {
      list.push({ capability: "emulation.network.offline", override: { _tag: "Offline", offline: true } })
    } else {
      const latency = DurationInput.toNonNegativeMillis(network.latency)
      if (Option.isNone(latency)) {
        return invalid("network.latency", "a finite, non-negative duration", "Latency must fit in milliseconds")
      }
      const { download, upload } = network
      if (!Number.isFinite(download) || download < 0 || !Number.isFinite(upload) || upload < 0) {
        return invalid(
          "network",
          "finite, non-negative download and upload rates in bytes per second",
          `Received download ${download} and upload ${upload}`
        )
      }
      list.push({
        capability: "emulation.network.throttling",
        override: {
          _tag: "NetworkConditions",
          download,
          upload,
          latency: latency.value
        }
      })
    }
  }
  const { cpuSlowdown } = settings
  if (cpuSlowdown !== undefined) {
    if (!Number.isFinite(cpuSlowdown) || cpuSlowdown < 1) {
      return invalid("cpuSlowdown", "a finite factor of at least 1", `Received ${cpuSlowdown}`)
    }
    list.push({ capability: "emulation.cpuSlowdown", override: { _tag: "CpuThrottling", rate: cpuSlowdown } })
  }
  if (settings.javaScript !== undefined) {
    list.push({
      capability: settings.javaScript === "enabled" ? "emulation.javaScript" : "emulation.javaScript.disabled",
      override: { _tag: "JavaScriptEnabled", enabled: settings.javaScript === "enabled" }
    })
  }
  if (settings.serviceWorkers === "block") {
    list.push({
      // A worker already registered is reached only where the backend can send requests past it
      capability: fresh ? "emulation.serviceWorkers" : "emulation.serviceWorkers.existing",
      override: { _tag: "ServiceWorkersBypassed", bypassed: true },
      script: blockRegistration
    })
  }
  if (settings.touch !== undefined) {
    list.push({
      capability: "emulation.touch",
      override: { _tag: "Touch", enabled: settings.touch, maxTouchPoints: settings.touch ? 5 : 0 }
    })
  }
  // Checked last, so a device's mobile viewport or touch is the refusal a backend without client hints names
  if (settings.clientHints !== undefined) list.push({ capability: "emulation.clientHints" })
  return list
}

export interface Owner {
  readonly runtime: Runtime.Runtime
  readonly scope: Adapter.DeclarationScope
  /** `Page.emulate`, `UserContext.emulate` or `Browser.newContext`. */
  readonly operation: string
  /** Whether the owner's context is about to be removed as the overrides are released, so undoing them is skipped. */
  readonly retiring?: (() => boolean) | undefined
}

/** Declares a list of overrides as one registration, for the caller's scope. */
export const declare = (
  owner: Owner,
  overrides: ReadonlyArray<Field>,
  id: Diagnostics.OperationId
): Effect.Effect<
  Declaration.Registration,
  Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const fail = (reason: Declaration.DeclarationErrorReason) =>
      new Declaration.DeclarationError({ declaration: owner.operation, reason, diagnostics: Operation.diagnostics(id) })
    const adapter = owner.runtime.model.adapter
    // A field the backend can't apply fails the call, before anything is applied
    const capabilities = yield* SubscriptionRef.get(adapter.capabilities)
    const refusal = (capability: string) => {
      const entry = capabilities.entries.find((each) => each.name === capability)
      return entry?.status === "unsupported"
        ? new Reason.Unsupported({
          capability,
          backend: owner.runtime.backend,
          hint: entry.limitations.join("; ") || `${owner.runtime.backend} can't emulate it`
        })
        : undefined
    }
    for (const field of overrides) {
      const refused = refusal(field.capability)
      if (refused !== undefined) return yield* Effect.fail(fail(refused))
      const override = field.override
      if (override?._tag !== "Media") continue
      const requested = Object.keys(override.features).map(featureCapability)
      if (Option.isSome(override.media)) requested.unshift("emulation.media.type")
      for (const capability of requested) {
        const refused = refusal(capability)
        if (refused !== undefined) return yield* Effect.fail(fail(refused))
      }
      if (adapter.info.protocol === "webkit") {
        const refused = refuseWebKitMedia(override)
        if (refused !== undefined) {
          return yield* Effect.fail(fail(new Reason.Unsupported({ ...refused, backend: owner.runtime.backend })))
        }
      }
    }
    const scope = yield* Scope.fork(yield* Effect.scope)
    yield* Effect.forEach(
      overrides,
      (field) =>
        (field.override === undefined
          ? Effect.void
          : adapter.declare(owner.scope, { _tag: "Override", override: field.override, retiring: owner.retiring }))
          .pipe(
            Effect.andThen(
              field.script === undefined ? Effect.void : adapter.declare(owner.scope, {
                _tag: "InitScript",
                source: field.script,
                world: { _tag: "Main" },
                phase: "environment",
                workers: false,
                timing: "beforeAuthorScript",
                after: []
              })
            )
          ),
      { discard: true }
    ).pipe(
      Scope.provide(scope),
      Effect.mapError((error) => {
        const mapped = Operation.fromViewportAdapter(error, id, owner.runtime.backend)
        // A target that went is TargetGone, as for every operation on it (QUIRKS.md, Q143)
        return mapped._tag !== "Reason" ? mapped.error : fail(mapped.reason)
      }),
      Effect.onError(() => Scope.close(scope, Exit.void))
    )
    return { remove: Scope.close(scope, Exit.void) } satisfies Declaration.Registration
  })

/** `emulate`: the settings' fields, as one registration. */
export const emulate = (owner: Owner, settings: Emulation.Emulation) =>
  Effect.gen(function*() {
    const { id } = yield* Operation.record
    const overrides = fields(settings)
    if (!Array.isArray(overrides)) {
      return yield* Effect.fail(
        new Declaration.DeclarationError({
          declaration: owner.operation,
          reason: overrides as Reason.InvalidInput,
          diagnostics: Operation.diagnostics(id)
        })
      )
    }
    return yield* declare(owner, overrides, id)
  }).pipe(Operation.named(owner.operation, {
    attributes: { ...Spans.scopeAttributes(owner.scope), "browser.emulation": Object.keys(settings).join(",") }
  }))
