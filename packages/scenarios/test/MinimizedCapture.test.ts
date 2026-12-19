import { deflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import {
  type CaptureKind,
  CLIP_RECT,
  expectedPngGeometry,
  FIXTURE_STATES,
  type FixtureState,
  type NativeMinimizedProof,
  type RuntimeViewportMetrics,
  verifyCaptureGeometryAndPixels,
  verifyMinimizedProof,
  verifyVisibleProof
} from "../benchmark/minimized-capture-model.ts"

const fractionalMetrics: RuntimeViewportMetrics = {
  innerWidth: 1044,
  innerHeight: 601,
  dpr: 1.046875,
  cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1044, clientHeight: 601 },
  elementRect: FIXTURE_STATES.initial.element.rect
}

const makeMinimizedProof = (): NativeMinimizedProof => ({
  windowId: 123,
  xid: "0x600001",
  browserPid: 4242,
  cdpBounds: { left: 0, top: 0, width: 1044, height: 680, windowState: "minimized" },
  xpropNetWmState: "_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN",
  xpropWmState: "WM_STATE(WM_STATE):\n\t\twindow state: Iconic\n\t\ticon window: 0x0",
  xpropPid: "_NET_WM_PID(CARDINAL) = 4242",
  visibilityState: "hidden",
  documentHidden: true
})

const makeVisibleProof = (): NativeMinimizedProof => ({
  windowId: 123,
  xid: "0x600001",
  browserPid: 4242,
  cdpBounds: { left: 0, top: 0, width: 1044, height: 680, windowState: "normal" },
  xpropNetWmState: "_NET_WM_STATE(ATOM) = _NET_WM_STATE_FOCUSED",
  xpropWmState: "WM_STATE(WM_STATE):\n\t\twindow state: Normal\n\t\ticon window: 0x0",
  xpropPid: "_NET_WM_PID(CARDINAL) = 4242",
  visibilityState: "visible",
  documentHidden: false
})

/** Render an exact synthetic 8-bit RGB PNG matching a FixtureState and ExpectedGeometry. */
const renderFixturePng = (
  kind: CaptureKind,
  state: FixtureState,
  metrics: RuntimeViewportMetrics,
  options: { widthOverride?: number; heightOverride?: number; shiftXCss?: number; corruptPixel?: [number, number] } = {}
): Uint8Array => {
  const geom = expectedPngGeometry(kind, metrics, CLIP_RECT)
  const width = options.widthOverride ?? geom.expectedWidth
  const height = options.heightOverride ?? geom.expectedHeight
  const shiftX = options.shiftXCss ?? 0

  const header = Buffer.alloc(33)
  Buffer.from("89504e470d0a1a0a", "hex").copy(header)
  header.writeUInt32BE(13, 8)
  header.write("IHDR", 12)
  header.writeUInt32BE(width, 16)
  header.writeUInt32BE(height, 20)
  header[24] = 8
  header[25] = 2 // RGB

  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  const blocks = [state.topLeft, state.topRight, state.bottomLeft, state.element, state.badge]

  for (let py = 0; py < height; py++) {
    raw[py * stride] = 0
    const cssY = geom.originCss.y + (py + 0.5) / geom.effectiveScale
    for (let px = 0; px < width; px++) {
      const cssX = geom.originCss.x + shiftX + (px + 0.5) / geom.effectiveScale
      let rgb = state.background
      for (const block of blocks) {
        if (
          cssX >= block.rect.x && cssX < block.rect.x + block.rect.width &&
          cssY >= block.rect.y && cssY < block.rect.y + block.rect.height
        ) {
          rgb = block.rgb
        }
      }
      raw.set(rgb, py * stride + 1 + px * 3)
    }
  }

  if (options.corruptPixel !== undefined) {
    const [cx, cy] = options.corruptPixel
    raw[cy * stride + 1 + cx * 3]! ^= 1
  }

  const compressed = deflateSync(raw, { level: 1 })
  const chunk = Buffer.alloc(12 + compressed.length)
  chunk.writeUInt32BE(compressed.length, 0)
  chunk.write("IDAT", 4)
  compressed.copy(chunk, 8)
  return Buffer.concat([header, chunk])
}

describe("native minimized window proofs", () => {
  it("accepts complete CDP + X11 + ICCCM + DOM minimized and visible proofs", () => {
    verifyMinimizedProof(makeMinimizedProof(), "minimized")
    verifyVisibleProof(makeVisibleProof(), "visible")
  })

  it("rejects missing or contradictory minimized proof signals", () => {
    expect(() => verifyMinimizedProof({ ...makeMinimizedProof(), cdpBounds: { windowState: "normal" } }, "state"))
      .toThrow(
        /windowState="minimized"/
      )
    expect(() => verifyMinimizedProof({ ...makeMinimizedProof(), xpropNetWmState: "_NET_WM_STATE(ATOM) =" }, "net-wm"))
      .toThrow(
        /_NET_WM_STATE_HIDDEN/
      )
    expect(() =>
      verifyMinimizedProof({ ...makeMinimizedProof(), xpropWmState: "WM_STATE: window state: Normal" }, "wm-state")
    ).toThrow(/Iconic/)
    expect(() => verifyMinimizedProof({ ...makeMinimizedProof(), xpropPid: "_NET_WM_PID(CARDINAL) = 9999" }, "pid"))
      .toThrow(
        /_NET_WM_PID/
      )
    expect(() => verifyMinimizedProof({ ...makeMinimizedProof(), visibilityState: "visible" }, "vis")).toThrow(
      /visibilityState="hidden"/
    )
    expect(() => verifyMinimizedProof({ ...makeMinimizedProof(), documentHidden: false }, "hidden")).toThrow(
      /document\.hidden=true/
    )
  })
})

describe("fractional-DPR geometry and freshness verification", () => {
  it("computes exact fractional-DPR dimensions across viewport, clip, and element modes", () => {
    expect(expectedPngGeometry("viewport-device", fractionalMetrics)).toMatchObject({
      expectedWidth: 1093,
      expectedHeight: 629,
      effectiveScale: 1.046875
    })
    expect(expectedPngGeometry("viewport-css", fractionalMetrics)).toMatchObject({
      expectedWidth: 1044,
      expectedHeight: 601,
      effectiveScale: 1
    })
    expect(expectedPngGeometry("clip-device", fractionalMetrics, CLIP_RECT)).toMatchObject({
      expectedWidth: Math.round(460 * 1.046875),
      expectedHeight: Math.round(340 * 1.046875),
      effectiveScale: 1.046875
    })
    expect(expectedPngGeometry("clip-css", fractionalMetrics, CLIP_RECT)).toMatchObject({
      expectedWidth: 460,
      expectedHeight: 340,
      effectiveScale: 1
    })
    expect(expectedPngGeometry("element-device", fractionalMetrics)).toMatchObject({
      expectedWidth: Math.round(200 * 1.046875),
      expectedHeight: Math.round(140 * 1.046875),
      effectiveScale: 1.046875
    })
    expect(expectedPngGeometry("element-css", fractionalMetrics)).toMatchObject({
      expectedWidth: 200,
      expectedHeight: 140,
      effectiveScale: 1
    })
    expect(() => expectedPngGeometry("viewport-device", { ...fractionalMetrics, dpr: 0 })).toThrow(
      /Invalid runtime DPR/
    )
  })

  it("verifies fresh exact pixels across all 6 capture kinds at fractional DPR 1.046875", () => {
    const kinds: ReadonlyArray<CaptureKind> = [
      "viewport-device",
      "viewport-css",
      "clip-device",
      "clip-css",
      "element-device",
      "element-css"
    ]
    for (const kind of kinds) {
      const png = renderFixturePng(kind, FIXTURE_STATES["mutated-1"], fractionalMetrics)
      const result = verifyCaptureGeometryAndPixels(png, kind, FIXTURE_STATES["mutated-1"], fractionalMetrics)
      expect(result.actualWidth).toBe(result.expectedWidth)
      expect(result.actualHeight).toBe(result.expectedHeight)
      expect(result.totalVerifiedPixels).toBeGreaterThan(0)
    }
  })

  it("rejects stale pixels from the pre-mutation state", () => {
    const stalePng = renderFixturePng("viewport-device", FIXTURE_STATES.initial, fractionalMetrics)
    expect(() =>
      verifyCaptureGeometryAndPixels(stalePng, "viewport-device", FIXTURE_STATES["mutated-1"], fractionalMetrics)
    ).toThrow(/pixel mismatch/)

    const staleElement = renderFixturePng("element-device", FIXTURE_STATES["mutated-1"], fractionalMetrics)
    expect(() =>
      verifyCaptureGeometryAndPixels(staleElement, "element-device", FIXTURE_STATES["mutated-2"], fractionalMetrics)
    ).toThrow(/pixel mismatch/)
  })

  it("rejects a single 1-channel pixel difference with zero tolerance", () => {
    const png = renderFixturePng("element-css", FIXTURE_STATES["mutated-1"], fractionalMetrics, {
      // Inside #target-badge (relative 50..150, 40..100)
      corruptPixel: [90, 70]
    })
    expect(() => verifyCaptureGeometryAndPixels(png, "element-css", FIXTURE_STATES["mutated-1"], fractionalMetrics))
      .toThrow(/pixel mismatch at \(90,70\)/)
  })

  it("rejects wrong scale dimensions and shifted geometry", () => {
    // Assumed DPR 1 width/height (1044x601) fails when runtime DPR is 1.046875 (expects 1093x629)
    const wrongScale = renderFixturePng("viewport-device", FIXTURE_STATES["mutated-1"], fractionalMetrics, {
      widthOverride: 1044,
      heightOverride: 601
    })
    expect(() =>
      verifyCaptureGeometryAndPixels(wrongScale, "viewport-device", FIXTURE_STATES["mutated-1"], fractionalMetrics)
    ).toThrow(/expected PNG width 1093.*got 1044/)

    // Device-scale clip passed where CSS-scale clip was requested
    const wrongClipScale = renderFixturePng("clip-device", FIXTURE_STATES["mutated-1"], fractionalMetrics)
    expect(() =>
      verifyCaptureGeometryAndPixels(wrongClipScale, "clip-css", FIXTURE_STATES["mutated-1"], fractionalMetrics)
    ).toThrow(/expected PNG width 460/)

    // Shifted clip origin puts background pixels inside a block region
    const shifted = renderFixturePng("clip-css", FIXTURE_STATES["mutated-1"], fractionalMetrics, { shiftXCss: 30 })
    expect(() => verifyCaptureGeometryAndPixels(shifted, "clip-css", FIXTURE_STATES["mutated-1"], fractionalMetrics))
      .toThrow(/pixel mismatch/)
  })
})
