/**
 * The time zones Strider accepts, and the form each backend sends one in.
 *
 * A zone is an IANA name, matched without regard to case as ECMAScript's `Intl` matches it, from the time zone
 * database release Strider vendors (`timeZones.ts`), so every runtime accepts the same names; or a UTC offset,
 * written as ECMAScript writes one (`+10`, `+1000`, `+10:00`) or as ICU does (`GMT+10:00`).
 */
import * as TimeZones from "./timeZones.ts"

/** A zone Strider accepts. */
export type Zone =
  /** An IANA name, as the database spells it, and the primary name it resolves to. */
  | { readonly _tag: "Named"; readonly name: string; readonly primary: string }
  /** A UTC offset, as `±HH:MM`. */
  | { readonly _tag: "Offset"; readonly offset: string }

/** A name with its ASCII letters in lowercase: ECMAScript matches names without regard to ASCII case alone. */
const fold = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

/** Each name, by its folded form, with its spelling and its primary name. */
const names = new Map<string, readonly [name: string, primary: string]>([
  ...TimeZones.primary.map((name) => [fold(name), [name, name]] as const),
  ...Object.entries(TimeZones.links).map(([name, primary]) => [fold(name), [name, primary]] as const)
])

const ecmaScriptOffset = /^([+-])([01]\d|2[0-3])(?::?([0-5]\d))?$/
const icuOffset = /^GMT([+-])([01]\d|2[0-3]):([0-5]\d)$/

/** The zone `input` names, or `undefined` if Strider doesn't accept it. */
export const parse = (input: string): Zone | undefined => {
  const named = names.get(fold(input))
  if (named !== undefined) return { _tag: "Named", name: named[0], primary: named[1] }
  const offset = ecmaScriptOffset.exec(input) ?? icuOffset.exec(input)
  if (offset === null) return undefined
  const [, sign, hours, minutes = "00"] = offset
  // ECMAScript writes a zero offset with a plus sign
  return { _tag: "Offset", offset: `${hours === "00" && minutes === "00" ? "+" : sign}${hours}:${minutes}` }
}

/**
 * The zone as CDP's `Emulation.setTimezoneOverride` takes it: a name as the database spells it, which Chromium's ICU
 * resolves, links included, and an offset as ICU's `GMT±HH:MM`, since Chromium refuses ECMAScript's `±HH:MM`.
 */
export const cdp = (zone: Zone): string => zone._tag === "Named" ? zone.name : `GMT${zone.offset}`

/**
 * The zone as BiDi's `emulation.setTimezoneOverride` takes it: a name as its primary name, and an offset as
 * `±HH:MM`. Firefox accepts only the names `Intl.supportedValuesOf("timeZone")` lists, which are primary, though
 * the BiDi specification accepts links too; and it refuses ICU's `GMT±HH:MM`.
 */
export const bidi = (zone: Zone): string => zone._tag === "Named" ? zone.primary : zone.offset
