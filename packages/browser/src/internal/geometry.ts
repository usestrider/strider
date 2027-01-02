/** Geometry queried only by boundingBox; none of this source is installed with the query engine. */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import * as Adapter from "./adapter.ts"
import * as Kit from "./adapterKit.ts"
import type { Matrix as PlaneMatrix } from "./matrix.ts"

const finite = Schema.Number.check(Schema.isFinite())
export const Point = Schema.Struct({ x: finite, y: finite })
export type Point = typeof Point.Type
const Matrix = Schema.Tuple([finite, finite, finite, finite, finite, finite, finite, finite, finite])
const Quad = Schema.Tuple([Point, Point, Point, Point])
export const Data = Schema.Struct({
  quads: Schema.Array(Quad),
  matrix: Schema.NullOr(Matrix),
  width: finite,
  height: finite,
  contentX: finite,
  contentY: finite,
  pixelRatio: finite,
  hint: Schema.NullOr(Schema.String)
})
export type Data = typeof Data.Type
export type Kind = "bounds" | "frame"
export interface Result {
  readonly document: Target.DocumentId
  readonly data: Data
}

/** A native border quad defines the projectivity of its plane, before any bounds are taken. */
export const fromQuad = (
  q: Data["quads"][number],
  width: number,
  height: number,
  x: number,
  y: number
): PlaneMatrix | null => {
  if (width === 0 || height === 0) return null
  const [p0, p1, p2, p3] = q
  const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dx3 = p0.x - p1.x + p2.x - p3.x
  const dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, dy3 = p0.y - p1.y + p2.y - p3.y
  const denominator = dx1 * dy2 - dx2 * dy1
  if ((Math.abs(dx3) + Math.abs(dy3)) > 1e-8 && Math.abs(denominator) < 1e-12) return null
  const g = Math.abs(dx3) + Math.abs(dy3) < 1e-8 ? 0 : (dx3 * dy2 - dx2 * dy3) / denominator
  const h = Math.abs(dx3) + Math.abs(dy3) < 1e-8 ? 0 : (dx1 * dy3 - dx3 * dy1) / denominator
  const a = (p1.x - p0.x + g * p1.x) / width, c = (p3.x - p0.x + h * p3.x) / height
  const b = (p1.y - p0.y + g * p1.y) / width, d = (p3.y - p0.y + h * p3.y) / height
  return [
    a,
    c,
    p0.x + a * x + c * y,
    b,
    d,
    p0.y + b * x + d * y,
    g / width,
    h / height,
    1 + g * x / width + h * y / height
  ]
}

export const incompatible = (hint: string, cause?: unknown) =>
  new Adapter.AdapterError({
    reason: new Reason.BackendFailure({ kind: "IncompatibleResponse", method: "Locator.boundingBox", hint, cause })
  })

export const decode = (result: Adapter.RemoteResult) => {
  if (result._tag !== "Value" || result.value.type !== "string") {
    return Effect.fail(incompatible("The browser did not return geometry by value", result))
  }
  return Schema.decodeUnknownEffect(Schema.fromJsonString(Data))(result.value.value).pipe(
    Effect.mapError((cause) => incompatible("The browser returned invalid geometry", cause)),
    Effect.flatMap((data) =>
      data.hint === null ? Effect.succeed(data) : Effect.fail(Kit.unsupported("Locator.boundingBox", data.hint))
    )
  )
}

/** Browser rects and native frame-plane conversion, evaluated only for a bounding-box read. */
export const dom = function(
  element: Element,
  kind: Kind | "metadata",
  roots: ReadonlyArray<ShadowRoot>,
  mapQuad: typeof fromQuad
) {
  type P = { x: number; y: number }
  type Q = [P, P, P, P]
  // Node kinds, told by brand rather than with instanceof: a node keeps the prototypes of the window that made it, so
  // one adopted from an iframe's document is no instance of this window's Element. Where this runs in the page's
  // world, the getters come from the originals kept as the document started, so a page's replaced globals don't count
  // A DOM collection's items by index, never through its iterator, which the page can replace
  const itemsOf = <T>(list: ArrayLike<T>): Array<T> => {
    const items: Array<T> = []
    for (let index = 0; index < list.length; index++) items.push(list[index]!)
    return items
  }
  const keptConstructors = (globalThis as any)[Symbol.for("@usestrider/browser/constructors")] as
    | Partial<typeof globalThis>
    | undefined
  const nodeTypeGetter = Object.getOwnPropertyDescriptor((keptConstructors?.Node ?? Node).prototype, "nodeType")!.get!
  const hostGetter = Object.getOwnPropertyDescriptor((keptConstructors?.ShadowRoot ?? ShadowRoot).prototype, "host")!
    .get!
  const nodeTypeOf = (value: unknown): number => {
    if (typeof value !== "object" || value === null) return 0
    try {
      return Reflect.apply(nodeTypeGetter, value, [])
    } catch {
      return 0
    }
  }
  const isElement = (value: unknown): value is Element => nodeTypeOf(value) === 1
  const isShadowRoot = (value: unknown): value is ShadowRoot => {
    if (nodeTypeOf(value) !== 11) return false
    try {
      Reflect.apply(hostGetter, value, [])
      return true
    } catch {
      return false
    }
  }
  const isText = (value: unknown): value is Text => nodeTypeOf(value) === 3 || nodeTypeOf(value) === 4
  const localNameGetter = Object.getOwnPropertyDescriptor(
    (keptConstructors?.Element ?? Element).prototype,
    "localName"
  )!
    .get!
  const namespaceGetter = Object.getOwnPropertyDescriptor(
    (keptConstructors?.Element ?? Element).prototype,
    "namespaceURI"
  )!
    .get!
  const isSlot = (value: unknown): value is HTMLSlotElement =>
    isElement(value) && Reflect.apply(namespaceGetter, value, []) === "http://www.w3.org/1999/xhtml" &&
    Reflect.apply(localNameGetter, value, []) === "slot"
  const ancestors: Array<Element> = []
  const empty = {
    quads: [] as Array<Q>,
    matrix: null as ReadonlyArray<number> | null,
    width: 0,
    height: 0,
    contentX: 0,
    contentY: 0,
    pixelRatio: devicePixelRatio,
    hint: null as string | null
  }
  const finish = (data: typeof empty) => ({
    data: JSON.stringify(
      data.quads.some((q) => q.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) ||
        data.matrix?.some((n) => !Number.isFinite(n))
        ? { ...data, quads: [], matrix: null, hint: "The browser's projected plane has non-finite coordinates" } :
        data
    ),
    ancestors
  })
  const parent = (node: Element): Element | null => {
    const slot = node.assignedSlot ??
      roots.flatMap((root) => itemsOf(root.querySelectorAll("slot"))).find((slot) =>
        slot.assignedNodes().includes(node)
      )
    const root = node.getRootNode()
    return slot ?? node.parentElement ?? (isShadowRoot(root) ? root.host : null)
  }
  const number = (s: string) => parseFloat(s) || 0
  const dimensions = (node: Element, style: CSSStyleDeclaration) => {
    const px = number(style.paddingLeft) + number(style.paddingRight)
    const py = number(style.paddingTop) + number(style.paddingBottom)
    const bx = number(style.borderLeftWidth) + number(style.borderRightWidth)
    const by = number(style.borderTopWidth) + number(style.borderBottomWidth)
    const html = node as HTMLElement
    return {
      width: style.width === "auto"
        ? html.offsetWidth ?? 0
        : number(style.width) + (style.boxSizing === "border-box" ? 0 : px + bx),
      height: style.height === "auto"
        ? html.offsetHeight ?? 0
        : number(style.height) + (style.boxSizing === "border-box" ? 0 : py + by)
    }
  }
  const rectangle = (
    r: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
  ): Q => [{ x: r.left, y: r.top }, { x: r.right, y: r.top }, { x: r.right, y: r.bottom }, { x: r.left, y: r.bottom }]
  if (kind === "bounds" && getComputedStyle(element).display === "contents") {
    // An element with `display: contents` has no box: its bounds are those of what it renders in the flat tree, its
    // children's boxes and its text's line boxes, through the `display: contents` elements and slots among them. A
    // rect counts only with a positive area, as the engine's `pieceRects` counts what such an element renders
    const rects: Array<DOMRect> = []
    const visit = (node: Node) => {
      const shadow = isElement(node) ? node.shadowRoot ?? roots.find((root) => root.host === node) : undefined
      const assigned = isSlot(node) ? node.assignedNodes({ flatten: true }) : []
      const children = shadow !== undefined
        ? itemsOf(shadow.childNodes)
        : assigned.length > 0
        ? assigned
        : itemsOf(node.childNodes)
      for (const child of children) {
        if (isElement(child) && getComputedStyle(child).display === "contents") visit(child)
        else if (isElement(child) || isText(child)) {
          const range = document.createRange()
          range.selectNodeContents(child)
          const own = isElement(child) ? child.getClientRects() : range.getClientRects()
          rects.push(...itemsOf(own).filter((r) => r.width > 0 && r.height > 0))
        }
      }
    }
    visit(element)
    if (rects.length === 0) return finish(empty)
    const left = Math.min(...rects.map((r) => r.left)), top = Math.min(...rects.map((r) => r.top))
    const right = Math.max(...rects.map((r) => r.right)), bottom = Math.max(...rects.map((r) => r.bottom))
    return finish({ ...empty, quads: [rectangle({ left, top, right, bottom })] })
  }
  if (element.getClientRects().length === 0) return finish(empty)
  const style = getComputedStyle(element)
  const size = dimensions(element, style)
  const data = {
    ...empty,
    ...size,
    contentX: number(style.borderLeftWidth) + number(style.paddingLeft),
    contentY: number(style.borderTopWidth) + number(style.paddingTop)
  }
  const rect = element.getBoundingClientRect()
  data.quads = [rectangle(rect)]
  if (kind === "bounds" || kind === "metadata") return finish(data)
  const chain: Array<Element> = []
  for (let current: Element | null = element; current !== null; current = parent(current)) {
    chain.unshift(current)
    ancestors.push(current)
  }
  const bounds = (
    q: ReadonlyArray<P>
  ) => [
    Math.min(...q.map((p) => p.x)),
    Math.min(...q.map((p) => p.y)),
    Math.max(...q.map((p) => p.x)),
    Math.max(...q.map((p) => p.y))
  ]
  const expected = [rect.left, rect.top, rect.right, rect.bottom]
  const matches = (q: ReadonlyArray<P>, r: ReadonlyArray<number>) =>
    bounds(q).every((n, i) => Number.isFinite(n) && Math.abs(n - r[i]!) < .04)
  let quad: Q | null = null
  // WebKit's native conversion takes zoomed renderer-local units and returns document coordinates.
  const view = window as unknown as {
    WebKitPoint?: new(x: number, y: number) => P
    webkitConvertPointFromNodeToPage?: (node: Element, p: P) => P
  }
  if (view.WebKitPoint && view.webkitConvertPointFromNodeToPage) {
    const zoom = (element as Element & { currentCSSZoom?: number }).currentCSSZoom ??
      chain.reduce((z, n) => z * (number(getComputedStyle(n).zoom) || 1), 1)
    const rawBorders = [style.borderLeftWidth, style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth]
      .map(number)
    let factor = zoom
    for (let attempt = 0; attempt < 16; attempt++) {
      // WebKit snaps used border widths to device pixels after applying effective zoom. Its computed
      // style retains the unsnapped CSS width (StyleLineWidth.cpp, snapLengthAsBorderWidth).
      const borders = rawBorders.map((width) =>
        width === 0 ? 0 : Math.max(1, Math.floor(width * factor * devicePixelRatio)) / devicePixelRatio / factor
      )
      const measuredSize = {
        width: size.width +
          (style.boxSizing === "border-box" ? 0 : borders[0]! + borders[2]! - rawBorders[0]! - rawBorders[2]!),
        height: size.height +
          (style.boxSizing === "border-box" ? 0 : borders[1]! + borders[3]! - rawBorders[1]! - rawBorders[3]!)
      }
      const points = [
        [0, 0],
        [measuredSize.width, 0],
        [measuredSize.width, measuredSize.height],
        [0, measuredSize.height]
      ]
      const converted = points.map(([x, y]) => {
        const p = view.webkitConvertPointFromNodeToPage!(element, new view.WebKitPoint!(x! * factor, y! * factor))
        return { x: p.x - scrollX, y: p.y - scrollY }
      }) as Q
      if (matches(converted, expected)) {
        quad = converted
        data.width = measuredSize.width
        data.height = measuredSize.height
        data.contentX = borders[0]! + number(style.paddingLeft)
        data.contentY = borders[1]! + number(style.paddingTop)
        break
      }
      const measured = bounds(converted)
      const width = measured[2]! - measured[0]!, height = measured[3]! - measured[1]!
      const ratio = width > 1e-9 ? rect.width / width : height > 1e-9 ? rect.height / height : 1
      if (!Number.isFinite(ratio) || ratio <= 0 || Math.abs(ratio - 1) < 1e-12) break
      factor *= ratio
    }
  }

  if (quad !== null) {
    data.matrix = mapQuad(quad, data.width, data.height, data.contentX, data.contentY)
    return finish(data)
  }
  // Without native point conversion, compose the 2D linear part of each ancestor's transforms, and take the
  // translation from the browser's own bounding rect (serialized closed roots included, through the flat tree).
  // Nothing here recovers layout positions.
  const refused = () =>
    finish({
      ...data,
      hint:
        "This browser cannot compose a frame rect through perspective, preserved 3D depth, or a motion path whose turn it can't read: an automatic angle on a shape other than `path()`, at a corner, or at a distance that isn't a length, a percentage, or `calc()` of one of each; native frame point conversion is unavailable"
    })
  const near = (n: number) => Math.abs(n) < 1e-9
  // The linear part, mapping (x, y) to (a x + c y, b x + d y)
  let a = 1, b = 0, c = 0, d = 1
  let perspective = false, preserved = false, tilted = false
  for (const node of chain) {
    const s = getComputedStyle(node)
    // No transform is drawn on an element without a box of its own, or on an inline box; the iframe is replaced
    if (
      s.display === "contents" ||
      (s.display === "inline" && node !== element &&
        Reflect.apply(namespaceGetter, node, []) === "http://www.w3.org/1999/xhtml")
    ) continue
    const own = new DOMMatrix()
    const moved = s.translate === "none" ? [] : s.translate.split(" ")
    if (moved.length > 2) own.translateSelf(0, 0, number(moved[2]!))
    if (s.rotate !== "none") {
      const parts = s.rotate.split(" ")
      const angle = number(parts[parts.length - 1]!)
      const axis = parts.length === 4
        ? parts.slice(0, 3).map(Number)
        : parts[0] === "x"
        ? [1, 0, 0]
        : parts[0] === "y"
        ? [0, 1, 0]
        : [0, 0, 1]
      own.rotateAxisAngleSelf(axis[0]!, axis[1]!, axis[2]!, angle)
    }
    if (s.scale !== "none") {
      const [x, y, z] = s.scale.split(" ").map(Number)
      own.scaleSelf(x!, y ?? x!, z ?? 1)
    }
    if (s.offsetPath !== "none" && s.offsetPath !== undefined) {
      let angle = number(s.offsetRotate.replace(/auto|reverse/, ""))
      if (/auto|reverse/.test(s.offsetRotate)) {
        // An automatic angle follows the path's tangent, which a detached SVG path of the same data gives
        const d = /^path\("(.*)"\)$/.exec(s.offsetPath)?.[1]
        if (d === undefined) return refused()
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
        path.setAttribute("d", d)
        const length = path.getTotalLength()
        // The distance's computed value: a length, a percentage of the path's, or `calc()` of one of each
        const distance = /^(?:calc\()?(-?[\d.e+-]+)(px|%)(?: ([+-]) (-?[\d.e+-]+)(px|%)\))?$/.exec(s.offsetDistance)
        if (distance === null || distance[2] === distance[5]) return refused()
        const measured = (value: string, unit: string) => Number(value) * (unit === "%" ? length / 100 : 1)
        const along = measured(distance[1]!, distance[2]!) + (distance[3] === undefined
          ? 0
          : measured(distance[4]!, distance[5]!) * (distance[3] === "-" ? -1 : 1))
        const closed = /z\s*$/i.test(d)
        const wrap = (l: number) => ((l % length) + length) % length
        const clamp = (l: number) => Math.min(Math.max(l, 0), length)
        const at = closed ? wrap(along) : clamp(along)
        const point = (l: number) => path.getPointAtLength(closed ? wrap(l) : clamp(l))
        // The path's direction on each side of the distance, none past an open path's end
        const [before, after] = ([[at - .01, at], [at, at + .01]] as const).map(([start, end]) => {
          const from = point(start)
          const to = point(end)
          const x = to.x - from.x, y = to.y - from.y
          return x === 0 && y === 0 ? undefined : Math.atan2(y, x) * 180 / Math.PI
        })
        // A curve turns far less than a degree over so short a length, so sides that differ by more meet at a corner,
        // where the path has no direction
        const turn = before === undefined || after === undefined ? 0 : ((after - before + 540) % 360) - 180
        if (Math.abs(turn) > 1) return refused()
        angle += (before ?? after ?? 0) + turn / 2 + (s.offsetRotate.includes("reverse") ? 180 : 0)
      }
      own.rotateSelf(angle)
    }
    if (s.transform !== "none") own.multiplySelf(new DOMMatrixReadOnly(s.transform))
    const deep = !near(own.m13) || !near(own.m23) || !near(own.m43)
    // Perspective changes the plane only of content that leaves it, and preserved 3D only where a tilted box holds
    // content with depth of its own
    if (!near(own.m14) || !near(own.m24) || (deep && (perspective || (preserved && tilted)))) return refused()
    const w = own.m44
    ;[a, b, c, d] = [
      (a * own.a + c * own.b) / w,
      (b * own.a + d * own.b) / w,
      (a * own.c + c * own.d) / w,
      (b * own.c + d * own.d) / w
    ]
    const tilts = !near(own.m31) || !near(own.m32)
    tilted = preserved ? tilted || tilts : tilts
    perspective = s.perspective !== "none" || (preserved && perspective)
    preserved = s.transformStyle === "preserve-3d"
  }
  // An upright frame's rect is its border box, scaled and moved
  if (near(b) && near(c) && a > 0 && d > 0) {
    data.matrix = mapQuad(rectangle(rect), data.width, data.height, data.contentX, data.contentY)
    return finish(data)
  }
  const zoom = (element as Element & { currentCSSZoom?: number }).currentCSSZoom ??
    chain.reduce((z, n) => z * (number(getComputedStyle(n).zoom) || 1), 1)
  const turned = ([[0, 0], [data.width, 0], [data.width, data.height], [0, data.height]] as const).map(([x, y]) => ({
    x: zoom * (a * x + c * y),
    y: zoom * (b * x + d * y)
  }))
  const [left, top, right, bottom] = bounds(turned) as [number, number, number, number]
  // A size the rect doesn't have means something turned or scaled the frame that wasn't composed. A zoomed frame's
  // borders are snapped to device pixels, which the computed widths don't say
  const tolerance = zoom === 1 ? .1 : 2
  if (
    !(Math.abs(right - left - rect.width) < tolerance) || !(Math.abs(bottom - top - rect.height) < tolerance)
  ) return refused()
  quad = turned.map((p) => ({ x: p.x - left + rect.left, y: p.y - top + rect.top })) as Q
  data.matrix = mapQuad(quad, data.width, data.height, data.contentX, data.contentY)
  return finish(data)
}

export const source = () =>
  `function(element,kind,...roots) { return (${dom.toString()})(element,kind,roots,(${fromQuad.toString()})) }`
const declaration = () => `function(element,kind,...roots) { return (${source()})(element,kind,...roots).data }`
export const call = (node: Adapter.NodeBinding, kind: Kind | "metadata"): Adapter.EvaluationCall => ({
  functionDeclaration: declaration(),
  arguments: [{ _tag: "Node", node }, { _tag: "Value", value: { type: "string", value: kind } }],
  awaitPromise: false,
  result: "value",
  userActivation: false
})
