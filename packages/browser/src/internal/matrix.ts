/** The 3×3 maps between the planes of frames. It imports nothing, so that any module may use it as it loads. */

/** A projective map of a plane, row by row. */
export type Matrix = readonly [number, number, number, number, number, number, number, number, number]

export interface Point {
  readonly x: number
  readonly y: number
}

export const project = (m: Matrix, p: Point): Point => {
  const w = m[6] * p.x + m[7] * p.y + m[8]
  return { x: (m[0] * p.x + m[1] * p.y + m[2]) / w, y: (m[3] * p.x + m[4] * p.y + m[5]) / w }
}

/** The map that only moves a point by `x` and `y`. */
export const translation = (x: number, y: number): Matrix => [1, 0, x, 0, 1, y, 0, 0, 1]

/** Whether a map only moves points: nothing it maps is scaled, turned, skewed, or seen in perspective. */
export const isTranslation = (m: Matrix): boolean =>
  [m[0] - m[8], m[1], m[3], m[4] - m[8], m[6], m[7]].every((n) => Math.abs(n) < 1e-9)

/** The map that applies `inner`, then `outer`. */
export const compose = (outer: Matrix, inner: Matrix): Matrix =>
  [0, 3, 6].flatMap((row) =>
    [0, 1, 2].map((column) =>
      outer[row]! * inner[column]! + outer[row + 1]! * inner[column + 3]! + outer[row + 2]! * inner[column + 6]!
    )
  ) as unknown as Matrix

/** The map back, by the adjugate: a projective map is the same at any scale, scaled here so that `m[8]` is 1. */
export const invert = (m: Matrix): Matrix => {
  const [a, b, c, d, e, f, g, h, i] = m
  const adjugate = [
    e * i - f * h,
    c * h - b * i,
    b * f - c * e,
    f * g - d * i,
    a * i - c * g,
    c * d - a * f,
    d * h - e * g,
    b * g - a * h,
    a * e - b * d
  ]
  return adjugate.map((n) => n / adjugate[8]!) as unknown as Matrix
}

/**
 * A point of the page in the coordinates input is sent in: less the origin `x`, `y`, or, for a frame that isn't
 * simply translated, mapped through `into`.
 */
export const local = (
  sent: { readonly x: number; readonly y: number; readonly into?: Matrix | undefined },
  x: number,
  y: number
): Point => sent.into === undefined ? { x: x - sent.x, y: y - sent.y } : project(sent.into, { x, y })
