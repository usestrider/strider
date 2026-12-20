/**
 * Duration inputs checked before conversion: `Duration.fromInput` reads NaN as zero, in a number, a tuple's
 * field or an object's, and adds opposite infinities to zero, so a check on the converted duration alone lets them
 * through. A duration can also be finite and still too large for milliseconds as a number.
 */
import * as Duration from "effect/Duration"
import * as Option from "effect/Option"

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

/** The fields of a duration object that `Duration.fromInput` adds up. */
const fields = Object.entries({
  weeks: 604_800_000,
  days: 86_400_000,
  hours: 3_600_000,
  minutes: 60_000,
  seconds: 1_000,
  milliseconds: 1,
  microseconds: 1_000,
  nanoseconds: 1
})

/** Whether every number the input is made of is finite, before any conversion. */
const finiteParts = (input: Duration.Input): boolean => {
  if (typeof input === "number") return Number.isFinite(input)
  if (typeof input === "bigint") return true
  if (typeof input === "string") return !/\bInfinity\b|\bNaN\b/.test(input)
  if (Duration.isDuration(input)) return Duration.isFinite(input)
  if (Array.isArray(input)) return input.length === 2 && finite(input[0]) && finite(input[1])
  if (typeof input === "object" && input !== null) {
    // The fields the conversion reads, by property access as it does, inherited ones included; others are ignored
    const parts = input as Record<string, unknown>
    // Reject overflow in the scaled components before opposite infinities can be added and read as zero.
    return fields.every(([field, scale]) => {
      const part = parts[field]
      return part === undefined || (finite(part) && Number.isFinite(part * scale))
    })
  }
  return false
}

const toFiniteDuration = (input: Duration.Input): Option.Option<Duration.Duration> =>
  finiteParts(input) ? Option.filter(Duration.fromInput(input), Duration.isFinite) : Option.none()

/**
 * A duration input as a finite number of milliseconds, or `None` when it isn't a duration, or any number in it,
 * or the milliseconds it converts to, isn't finite.
 */
export const toFiniteMillis = (input: Duration.Input): Option.Option<number> =>
  Option.filter(Option.map(toFiniteDuration(input), Duration.toMillis), Number.isFinite)

/** A finite delay or latency as milliseconds. */
export const toNonNegativeMillis = (input: Duration.Input): Option.Option<number> =>
  Option.filter(toFiniteMillis(input), (millis) => millis >= 0)

/** The numeric nanoseconds used by a deadline's monotonic clock. */
export const deadlineNanos = (duration: Duration.Duration): number =>
  Duration.match(duration, {
    onMillis: (millis) => millis * 1e6,
    onNanos: Number,
    onInfinity: () => Infinity,
    onNegativeInfinity: () => -Infinity
  })

/** A deadline budget with a finite, non-negative nanosecond count, or an explicit unlimited budget. */
export const toDeadlineBudget = (
  input: Duration.Input
): Option.Option<{ readonly duration: Duration.Duration; readonly nanos: number }> => {
  if (
    input === Infinity || input === "Infinity" ||
    (Duration.isDuration(input) && !Duration.isFinite(input) && !Duration.isNegative(input))
  ) {
    return Option.some({ duration: Duration.infinity, nanos: Infinity })
  }
  return Option.flatMap(toFiniteDuration(input), (duration) => {
    const nanos = deadlineNanos(duration)
    return Number.isFinite(nanos) && nanos >= 0 ? Option.some({ duration, nanos }) : Option.none()
  })
}
