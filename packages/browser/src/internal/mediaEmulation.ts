/** Media override fields and the values stock WebKit can set through user preferences. */
import * as Option from "effect/Option"
import type * as Emulation from "../Emulation.ts"
import type * as Page from "../webkit-stock-protocol/Page.ts"
import type * as Adapter from "./adapter.ts"

const featureFields = {
  "prefers-color-scheme": "colorScheme",
  "prefers-reduced-motion": "reducedMotion",
  "forced-colors": "forcedColors",
  "prefers-contrast": "contrast"
} as const

export const mediaCapabilities = ["type", ...Object.values(featureFields)].map((field) => `emulation.media.${field}`)

export const featureCapability = (feature: string): string =>
  `emulation.media.${
    Object.hasOwn(featureFields, feature) ? featureFields[feature as keyof typeof featureFields] : feature
  }`

type MediaOverride = Extract<Adapter.Override, { readonly _tag: "Media" }>

export const mediaOverride = (settings: Emulation.Media): MediaOverride => {
  const features: Record<string, string> = {}
  for (const [feature, field] of Object.entries(featureFields)) {
    const value = settings[field]
    if (value !== undefined) features[feature] = value === "noPreference" ? "no-preference" : value
  }
  return { _tag: "Media", media: Option.fromUndefinedOr(settings.type), features }
}

export const webKitPreferences: Readonly<
  Record<string, {
    readonly name: Page.UserPreferenceName
    readonly values: Readonly<Record<string, Page.UserPreferenceValue>>
  }>
> = {
  "prefers-color-scheme": {
    name: "PrefersColorScheme",
    values: { light: "Light", dark: "Dark", "no-preference": "NoPreference" }
  },
  "prefers-reduced-motion": {
    name: "PrefersReducedMotion",
    values: { reduce: "Reduce", "no-preference": "NoPreference" }
  },
  "prefers-contrast": { name: "PrefersContrast", values: { more: "More", "no-preference": "NoPreference" } }
}

export const webKitForcedColorsLimit = "Stock WebKit cannot emulate forced colors"
export const webKitContrastLimit = "Stock WebKit supports contrast \"more\" and \"noPreference\""

/** Checks the whole override before WebKit applies any part of it, even when no target has attached. */
export const refuseWebKitMedia = (override: MediaOverride): { capability: string; hint: string } | undefined => {
  for (const [feature, value] of Object.entries(override.features)) {
    const preference = webKitPreferences[feature]
    if (!Object.hasOwn(webKitPreferences, feature) || preference === undefined) {
      return {
        capability: featureCapability(feature),
        hint: feature === "forced-colors" ? webKitForcedColorsLimit : "Stock WebKit cannot emulate this media feature"
      }
    }
    if (!Object.hasOwn(preference.values, value)) {
      return {
        capability: featureCapability(feature),
        hint: feature === "prefers-contrast" ? webKitContrastLimit : `Stock WebKit cannot emulate ${feature}: ${value}`
      }
    }
  }
  return undefined
}
