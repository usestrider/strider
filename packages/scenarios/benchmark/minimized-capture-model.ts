// Pure geometry, freshness and native minimized-window proof verification model.
// Zero retries, zero settling waits, zero RGB tolerances, zero pixel repair.
// Diagnostic tooling only; never imported by @usestrider/browser.
import * as assert from "node:assert/strict"
import { pngRegion } from "../../browser/test/pngRegion.ts"

export type Rgb = readonly [number, number, number]

export interface CssRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface FixtureBlock {
  readonly id: string
  readonly rect: CssRect
  readonly rgb: Rgb
}

export interface FixtureState {
  readonly id: "initial" | "mutated-1" | "mutated-2"
  readonly background: Rgb
  readonly topLeft: FixtureBlock
  readonly topRight: FixtureBlock
  readonly bottomLeft: FixtureBlock
  readonly element: FixtureBlock
  readonly badge: FixtureBlock
}

export const CLIP_RECT: CssRect = { x: 20, y: 20, width: 460, height: 340 }

const GEOMETRY = {
  topLeft: { x: 40, y: 40, width: 160, height: 120 } satisfies CssRect,
  topRight: { x: 260, y: 40, width: 160, height: 120 } satisfies CssRect,
  bottomLeft: { x: 40, y: 200, width: 160, height: 120 } satisfies CssRect,
  element: { x: 260, y: 200, width: 200, height: 140 } satisfies CssRect,
  // Nested inside #target-element (relative left: 50px, top: 40px)
  badge: { x: 310, y: 240, width: 100, height: 60 } satisfies CssRect
} as const

export const FIXTURE_STATES: Readonly<Record<FixtureState["id"], FixtureState>> = {
  initial: {
    id: "initial",
    background: [20, 40, 60],
    topLeft: { id: "block-tl", rect: GEOMETRY.topLeft, rgb: [220, 40, 40] },
    topRight: { id: "block-tr", rect: GEOMETRY.topRight, rgb: [40, 180, 70] },
    bottomLeft: { id: "block-bl", rect: GEOMETRY.bottomLeft, rgb: [40, 90, 220] },
    element: { id: "target-element", rect: GEOMETRY.element, rgb: [230, 180, 30] },
    badge: { id: "target-badge", rect: GEOMETRY.badge, rgb: [140, 40, 200] }
  },
  "mutated-1": {
    id: "mutated-1",
    background: [240, 235, 220],
    topLeft: { id: "block-tl", rect: GEOMETRY.topLeft, rgb: [30, 190, 210] },
    topRight: { id: "block-tr", rect: GEOMETRY.topRight, rgb: [210, 50, 160] },
    bottomLeft: { id: "block-bl", rect: GEOMETRY.bottomLeft, rgb: [230, 120, 20] },
    element: { id: "target-element", rect: GEOMETRY.element, rgb: [25, 140, 90] },
    badge: { id: "target-badge", rect: GEOMETRY.badge, rgb: [220, 45, 75] }
  },
  "mutated-2": {
    id: "mutated-2",
    background: [35, 25, 75],
    topLeft: { id: "block-tl", rect: GEOMETRY.topLeft, rgb: [245, 210, 40] },
    topRight: { id: "block-tr", rect: GEOMETRY.topRight, rgb: [50, 120, 240] },
    bottomLeft: { id: "block-bl", rect: GEOMETRY.bottomLeft, rgb: [190, 45, 45] },
    element: { id: "target-element", rect: GEOMETRY.element, rgb: [70, 200, 195] },
    badge: { id: "target-badge", rect: GEOMETRY.badge, rgb: [240, 95, 35] }
  }
}

export const cssRgb = (rgb: Rgb): string => `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`

export const fixtureHtml = (state: FixtureState): string => {
  const relBadgeX = state.badge.rect.x - state.element.rect.x
  const relBadgeY = state.badge.rect.y - state.element.rect.y
  return [
    "<!doctype html>",
    "<html><head><meta charset='utf-8'><title>Minimized Capture Fixture</title></head>",
    `<body style="margin:0;padding:0;overflow:hidden;width:100vw;height:100vh;background:${cssRgb(state.background)}">`,
    `<div id="${state.topLeft.id}" style="position:absolute;left:${state.topLeft.rect.x}px;top:${state.topLeft.rect.y}px;width:${state.topLeft.rect.width}px;height:${state.topLeft.rect.height}px;background:${
      cssRgb(state.topLeft.rgb)
    }"></div>`,
    `<div id="${state.topRight.id}" style="position:absolute;left:${state.topRight.rect.x}px;top:${state.topRight.rect.y}px;width:${state.topRight.rect.width}px;height:${state.topRight.rect.height}px;background:${
      cssRgb(state.topRight.rgb)
    }"></div>`,
    `<div id="${state.bottomLeft.id}" style="position:absolute;left:${state.bottomLeft.rect.x}px;top:${state.bottomLeft.rect.y}px;width:${state.bottomLeft.rect.width}px;height:${state.bottomLeft.rect.height}px;background:${
      cssRgb(state.bottomLeft.rgb)
    }"></div>`,
    `<div id="${state.element.id}" style="position:absolute;left:${state.element.rect.x}px;top:${state.element.rect.y}px;width:${state.element.rect.width}px;height:${state.element.rect.height}px;background:${
      cssRgb(state.element.rgb)
    }">`,
    `<div id="${state.badge.id}" style="position:absolute;left:${relBadgeX}px;top:${relBadgeY}px;width:${state.badge.rect.width}px;height:${state.badge.rect.height}px;background:${
      cssRgb(state.badge.rgb)
    }"></div>`,
    "</div>",
    "</body></html>"
  ].join("")
}

export interface NativeMinimizedProof {
  readonly windowId: number
  readonly xid: string
  readonly browserPid: number
  readonly cdpBounds: {
    readonly windowState?: string | undefined
    readonly left?: number | undefined
    readonly top?: number | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
  }
  readonly xpropNetWmState: string
  readonly xpropWmState: string
  readonly xpropPid: string
  readonly visibilityState: string
  readonly documentHidden: boolean
}

export const verifyMinimizedProof = (proof: NativeMinimizedProof, label: string): void => {
  assert.ok(Number.isInteger(proof.windowId) && proof.windowId > 0, `${label}: invalid CDP windowId`)
  assert.match(proof.xid, /^0x[0-9a-f]+$/i, `${label}: invalid X11 window id`)
  assert.match(
    proof.xpropPid,
    new RegExp(`=\\s*${proof.browserPid}\\b`),
    `${label}: X11 window _NET_WM_PID does not match launched Chromium pid ${proof.browserPid}`
  )
  assert.equal(
    proof.cdpBounds.windowState,
    "minimized",
    `${label}: expected CDP Browser.getWindowBounds windowState="minimized", got ${String(proof.cdpBounds.windowState)}`
  )
  assert.match(
    proof.xpropNetWmState,
    /_NET_WM_STATE_HIDDEN/,
    `${label}: missing X11 _NET_WM_STATE_HIDDEN`
  )
  assert.match(
    proof.xpropWmState,
    /window state:\s*Iconic/i,
    `${label}: missing ICCCM WM_STATE: Iconic`
  )
  assert.equal(
    proof.visibilityState,
    "hidden",
    `${label}: expected document.visibilityState="hidden", got ${proof.visibilityState}`
  )
  assert.equal(proof.documentHidden, true, `${label}: expected document.hidden=true`)
}

export const verifyVisibleProof = (proof: NativeMinimizedProof, label: string): void => {
  assert.ok(Number.isInteger(proof.windowId) && proof.windowId > 0, `${label}: invalid CDP windowId`)
  assert.match(proof.xid, /^0x[0-9a-f]+$/i, `${label}: invalid X11 window id`)
  assert.match(
    proof.xpropPid,
    new RegExp(`=\\s*${proof.browserPid}\\b`),
    `${label}: X11 window _NET_WM_PID does not match launched Chromium pid ${proof.browserPid}`
  )
  assert.notEqual(
    proof.cdpBounds.windowState,
    "minimized",
    `${label}: expected visible windowState, got minimized`
  )
  assert.doesNotMatch(
    proof.xpropNetWmState,
    /_NET_WM_STATE_HIDDEN/,
    `${label}: unexpected X11 _NET_WM_STATE_HIDDEN while visible`
  )
  assert.match(
    proof.xpropWmState,
    /window state:\s*Normal/i,
    `${label}: expected ICCCM WM_STATE: Normal while visible`
  )
  assert.equal(
    proof.visibilityState,
    "visible",
    `${label}: expected document.visibilityState="visible", got ${proof.visibilityState}`
  )
  assert.equal(proof.documentHidden, false, `${label}: expected document.hidden=false`)
}

export interface RuntimeViewportMetrics {
  readonly innerWidth: number
  readonly innerHeight: number
  readonly dpr: number
  readonly cssVisualViewport: {
    readonly pageX: number
    readonly pageY: number
    readonly clientWidth: number
    readonly clientHeight: number
  }
  readonly elementRect: CssRect
}

export type CaptureKind =
  | "viewport-device"
  | "viewport-css"
  | "clip-device"
  | "clip-css"
  | "element-device"
  | "element-css"

export const enclosingCssBox = (box: CssRect): CssRect => {
  const side = (start: number, length: number) => {
    const from = Math.floor(start + 1e-3)
    const to = Math.ceil(start + length - 1e-3)
    return to > from ? { from, length: to - from } : { from: Math.floor(start), length: 1 }
  }
  const h = side(box.x, box.width)
  const v = side(box.y, box.height)
  return { x: h.from, y: v.from, width: h.length, height: v.length }
}

export interface ExpectedGeometry {
  readonly expectedWidth: number
  readonly expectedHeight: number
  readonly effectiveScale: number
  readonly originCss: { readonly x: number; readonly y: number }
  readonly areaCss: CssRect
}

export const expectedPngGeometry = (
  kind: CaptureKind,
  metrics: RuntimeViewportMetrics,
  clipRect: CssRect = CLIP_RECT
): ExpectedGeometry => {
  assert.ok(Number.isFinite(metrics.dpr) && metrics.dpr > 0, `Invalid runtime DPR: ${metrics.dpr}`)
  assert.ok(
    Number.isFinite(metrics.innerWidth) && metrics.innerWidth > 0 &&
      Number.isFinite(metrics.innerHeight) && metrics.innerHeight > 0,
    "Invalid runtime viewport dimensions"
  )
  switch (kind) {
    case "viewport-device":
      return {
        expectedWidth: Math.round(metrics.innerWidth * metrics.dpr),
        expectedHeight: Math.round(metrics.innerHeight * metrics.dpr),
        effectiveScale: metrics.dpr,
        originCss: { x: 0, y: 0 },
        areaCss: { x: 0, y: 0, width: metrics.innerWidth, height: metrics.innerHeight }
      }
    case "viewport-css":
      return {
        expectedWidth: Math.round(metrics.cssVisualViewport.clientWidth),
        expectedHeight: Math.round(metrics.cssVisualViewport.clientHeight),
        effectiveScale: 1,
        originCss: { x: metrics.cssVisualViewport.pageX, y: metrics.cssVisualViewport.pageY },
        areaCss: {
          x: metrics.cssVisualViewport.pageX,
          y: metrics.cssVisualViewport.pageY,
          width: metrics.cssVisualViewport.clientWidth,
          height: metrics.cssVisualViewport.clientHeight
        }
      }
    case "clip-device":
      return {
        expectedWidth: Math.round(clipRect.width * metrics.dpr),
        expectedHeight: Math.round(clipRect.height * metrics.dpr),
        effectiveScale: metrics.dpr,
        originCss: { x: clipRect.x, y: clipRect.y },
        areaCss: clipRect
      }
    case "clip-css":
      return {
        expectedWidth: Math.round(clipRect.width),
        expectedHeight: Math.round(clipRect.height),
        effectiveScale: 1,
        originCss: { x: clipRect.x, y: clipRect.y },
        areaCss: clipRect
      }
    case "element-device": {
      const box = enclosingCssBox(metrics.elementRect)
      return {
        expectedWidth: Math.round(box.width * metrics.dpr),
        expectedHeight: Math.round(box.height * metrics.dpr),
        effectiveScale: metrics.dpr,
        originCss: { x: box.x, y: box.y },
        areaCss: box
      }
    }
    case "element-css": {
      const box = enclosingCssBox(metrics.elementRect)
      return {
        expectedWidth: box.width,
        expectedHeight: box.height,
        effectiveScale: 1,
        originCss: { x: box.x, y: box.y },
        areaCss: box
      }
    }
  }
}

export const pngDimensions = (png: Uint8Array): { readonly width: number; readonly height: number } => {
  assert.ok(png.byteLength >= 24, `PNG too short (${png.byteLength} bytes)`)
  const bytes = Buffer.from(png)
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Invalid PNG signature")
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20)
  }
}

export interface CheckedRegion {
  readonly name: string
  readonly expectedRgb: Rgb
  readonly cssRect: CssRect
  readonly pixelRect: CssRect
  readonly verifiedPixels: number
}

export interface CaptureVerificationResult {
  readonly kind: CaptureKind
  readonly stateId: FixtureState["id"]
  readonly runtimeDpr: number
  readonly effectiveScale: number
  readonly expectedWidth: number
  readonly expectedHeight: number
  readonly actualWidth: number
  readonly actualHeight: number
  readonly checkedRegions: ReadonlyArray<CheckedRegion>
  readonly totalVerifiedPixels: number
}

const cssToInteriorPixelRect = (
  cssRect: CssRect,
  geometry: ExpectedGeometry
): CssRect => {
  // Deterministic interior margin to stay strictly off fractional-DPR 1-2 px edge resampling seams,
  // while asserting exact RGB channel equality (zero color tolerance) on every interior pixel.
  const insetPx = Math.ceil(geometry.effectiveScale) + 2
  const x0 = Math.ceil((cssRect.x - geometry.originCss.x) * geometry.effectiveScale) + insetPx
  const y0 = Math.ceil((cssRect.y - geometry.originCss.y) * geometry.effectiveScale) + insetPx
  const x1 = Math.floor((cssRect.x + cssRect.width - geometry.originCss.x) * geometry.effectiveScale) - insetPx
  const y1 = Math.floor((cssRect.y + cssRect.height - geometry.originCss.y) * geometry.effectiveScale) - insetPx
  const width = x1 - x0
  const height = y1 - y0
  assert.ok(
    x0 >= 0 && y0 >= 0 && width > 0 && height > 0 && x1 <= geometry.expectedWidth && y1 <= geometry.expectedHeight,
    `Mapped interior pixel rect out of bounds: (${x0},${y0},${width}x${height}) in ${geometry.expectedWidth}x${geometry.expectedHeight}`
  )
  return { x: x0, y: y0, width, height }
}

const regionsForCapture = (
  kind: CaptureKind,
  state: FixtureState,
  clipRect: CssRect
): ReadonlyArray<{ readonly name: string; readonly cssRect: CssRect; readonly expectedRgb: Rgb }> => {
  // Element region splits around the centered inner badge so every sampled pixel has one exact expected color.
  const elementTopBand: CssRect = {
    x: state.element.rect.x,
    y: state.element.rect.y,
    width: state.element.rect.width,
    height: state.badge.rect.y - state.element.rect.y
  }
  const elementBottomBand: CssRect = {
    x: state.element.rect.x,
    y: state.badge.rect.y + state.badge.rect.height,
    width: state.element.rect.width,
    height: (state.element.rect.y + state.element.rect.height) - (state.badge.rect.y + state.badge.rect.height)
  }

  if (kind === "element-device" || kind === "element-css") {
    return [
      { name: "element-top", cssRect: elementTopBand, expectedRgb: state.element.rgb },
      { name: "element-badge", cssRect: state.badge.rect, expectedRgb: state.badge.rgb },
      { name: "element-bottom", cssRect: elementBottomBand, expectedRgb: state.element.rgb }
    ]
  }

  const bgTopStrip: CssRect = kind === "clip-device" || kind === "clip-css"
    ? { x: clipRect.x, y: clipRect.y, width: clipRect.width, height: state.topLeft.rect.y - clipRect.y }
    : { x: 0, y: 0, width: 460, height: state.topLeft.rect.y }

  const bgCenterGap: CssRect = {
    x: state.topLeft.rect.x + state.topLeft.rect.width,
    y: state.topLeft.rect.y,
    width: state.topRight.rect.x - (state.topLeft.rect.x + state.topLeft.rect.width),
    height: state.topLeft.rect.height
  }

  return [
    { name: "bg-top", cssRect: bgTopStrip, expectedRgb: state.background },
    { name: "bg-gap", cssRect: bgCenterGap, expectedRgb: state.background },
    { name: state.topLeft.id, cssRect: state.topLeft.rect, expectedRgb: state.topLeft.rgb },
    { name: state.topRight.id, cssRect: state.topRight.rect, expectedRgb: state.topRight.rgb },
    { name: state.bottomLeft.id, cssRect: state.bottomLeft.rect, expectedRgb: state.bottomLeft.rgb },
    { name: "element-top", cssRect: elementTopBand, expectedRgb: state.element.rgb },
    { name: "element-badge", cssRect: state.badge.rect, expectedRgb: state.badge.rgb },
    { name: "element-bottom", cssRect: elementBottomBand, expectedRgb: state.element.rgb }
  ]
}

export const verifyCaptureGeometryAndPixels = (
  png: Uint8Array,
  kind: CaptureKind,
  state: FixtureState,
  metrics: RuntimeViewportMetrics,
  clipRect: CssRect = CLIP_RECT
): CaptureVerificationResult => {
  const geometry = expectedPngGeometry(kind, metrics, clipRect)
  const actual = pngDimensions(png)
  assert.equal(
    actual.width,
    geometry.expectedWidth,
    `${kind} (${state.id}): expected PNG width ${geometry.expectedWidth} (dpr=${metrics.dpr}), got ${actual.width}`
  )
  assert.equal(
    actual.height,
    geometry.expectedHeight,
    `${kind} (${state.id}): expected PNG height ${geometry.expectedHeight} (dpr=${metrics.dpr}), got ${actual.height}`
  )

  const regions = regionsForCapture(kind, state, clipRect)
  const checkedRegions: Array<CheckedRegion> = []
  let totalVerifiedPixels = 0

  for (const region of regions) {
    const pixelRect = cssToInteriorPixelRect(region.cssRect, geometry)
    const pixels = pngRegion(png, pixelRect)
    assert.equal(
      pixels.length,
      pixelRect.width * pixelRect.height,
      `${kind} (${state.id}) ${region.name}: pixel count mismatch`
    )
    for (let idx = 0; idx < pixels.length; idx++) {
      const pixel = pixels[idx]!
      if (
        pixel[0] !== region.expectedRgb[0] ||
        pixel[1] !== region.expectedRgb[1] ||
        pixel[2] !== region.expectedRgb[2] ||
        pixel[3] !== 255
      ) {
        const px = pixelRect.x + (idx % pixelRect.width)
        const py = pixelRect.y + Math.floor(idx / pixelRect.width)
        assert.fail(
          `${kind} (${state.id}) ${region.name}: pixel mismatch at (${px},${py}); expected [${
            region.expectedRgb.join(",")
          },255], got [${pixel.join(",")}]`
        )
      }
    }
    checkedRegions.push({
      name: region.name,
      expectedRgb: region.expectedRgb,
      cssRect: region.cssRect,
      pixelRect,
      verifiedPixels: pixels.length
    })
    totalVerifiedPixels += pixels.length
  }

  return {
    kind,
    stateId: state.id,
    runtimeDpr: metrics.dpr,
    effectiveScale: geometry.effectiveScale,
    expectedWidth: geometry.expectedWidth,
    expectedHeight: geometry.expectedHeight,
    actualWidth: actual.width,
    actualHeight: actual.height,
    checkedRegions,
    totalVerifiedPixels
  }
}
