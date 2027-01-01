/**
 * Device descriptors: Chrome DevTools' list of emulated devices (`EmulatedDevices.ts` in devtools-frontend), read
 * with the TypeScript compiler API, since the list is a TypeScript array literal rather than JSON, and emitted as one
 * TypeScript module of descriptors.
 *
 * - **Names** are DevTools' titles. A device is named by its title in the orientation of its first mode, and in its
 *   other orientation by `"<title> landscape"` (or `" portrait"`, though no device starts in landscape and has a
 *   portrait too). Spanned modes, a dual-screen device across both screens, aren't read.
 * - **Titles** DevTools localizes (`i18nLazyString(UIStrings.key)`) are its English strings, from `UIStrings`.
 * - **User agents** have `%s` for the Chrome version; it becomes the reduced form, `<major>.0.0.0`, of the given
 *   version. An empty user agent, a laptop's, is the browser's own, so it is left out.
 * - **Touch** is kept only when the device has it, since a browser that can't emulate touch refuses the setting even
 *   when it is off.
 * - **Client hints** are DevTools' `user-agent-metadata`, kept where the device has it and a user agent of its own,
 *   as DevTools applies it.
 */
import ts from "typescript"

/** A device's user-agent client hints, as DevTools lists them. */
export interface ClientHints {
  readonly platform: string
  readonly platformVersion: string
  readonly architecture: string
  readonly model: string
  readonly mobile: boolean
}

/** One orientation's viewport, in CSS pixels. */
export interface Size {
  readonly width: number
  readonly height: number
}

/** A device as DevTools lists it, with what Strider reads of it. */
export interface Device {
  readonly title: string
  readonly deviceScaleFactor: number
  readonly vertical: Size
  readonly horizontal: Size
  readonly orientations: ReadonlyArray<"vertical" | "horizontal">
  readonly mobile: boolean
  readonly touch: boolean
  readonly userAgent: string
  readonly clientHints?: ClientHints | undefined
}

/** A named descriptor, as Strider emits it. */
export interface Descriptor {
  readonly name: string
  readonly viewport: {
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
    readonly mobile: boolean
  }
  readonly userAgent?: string | undefined
  readonly clientHints?: ClientHints | undefined
  readonly touch?: true | undefined
}

type Value = string | number | boolean | null | ReadonlyArray<Value> | { readonly [key: string]: Value }

const fail = (node: ts.Node, message: string): never => {
  const source = node.getSourceFile()
  const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
  throw new Error(`EmulatedDevices.ts:${line + 1}: ${message}`)
}

const keyOf = (name: ts.PropertyName): string =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : fail(name, "a computed property name")

/** A literal's value; a call `i18nLazyString(UIStrings.key)` is the English string it names. */
const valueOf = (node: ts.Expression, strings: Readonly<Record<string, string>>): Value => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    return -(valueOf(node.operand, strings) as number)
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return valueOf(node.expression, strings)
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((element) => valueOf(element, strings))
  if (ts.isObjectLiteralExpression(node)) {
    const object: Record<string, Value> = {}
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) return fail(property, "an object member that isn't a property")
      object[keyOf(property.name)] = valueOf(property.initializer, strings)
    }
    return object
  }
  if (
    ts.isCallExpression(node) && node.arguments.length === 1 && ts.isPropertyAccessExpression(node.arguments[0]!) &&
    ts.isIdentifier(node.arguments[0].expression) && node.arguments[0].expression.text === "UIStrings"
  ) {
    const key = node.arguments[0].name.text
    return strings[key] ?? fail(node, `UIStrings has no ${key}`)
  }
  return fail(node, `an expression the generator can't read: ${node.getText()}`)
}

/** A top-level `const`'s initializer. */
const initializer = (source: ts.SourceFile, name: string): ts.Expression => {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) {
        return declaration.initializer
      }
    }
  }
  throw new Error(`EmulatedDevices.ts has no const ${name}`)
}

const size = (value: Value | undefined, title: string, which: string): Size => {
  const object = value as { readonly width?: unknown; readonly height?: unknown } | undefined
  if (typeof object?.width !== "number" || typeof object.height !== "number") {
    throw new Error(`${title} has no ${which} width and height`)
  }
  return { width: object.width, height: object.height }
}

/** A device's `user-agent-metadata`, with each field DevTools gives it. */
const hints = (value: Value | undefined, title: string): ClientHints | undefined => {
  if (value === undefined || value === null) return undefined
  const object = value as Record<string, Value>
  const { architecture, mobile, model, platform, platformVersion } = object
  if (
    typeof platform !== "string" || typeof platformVersion !== "string" || typeof architecture !== "string" ||
    typeof model !== "string" || typeof mobile !== "boolean"
  ) {
    throw new Error(`${title} has user-agent metadata without a platform, version, architecture, model and mobile`)
  }
  return { platform, platformVersion, architecture, model, mobile }
}

/** The devices in DevTools' source, in its order. */
export const parse = (text: string): ReadonlyArray<Device> => {
  const source = ts.createSourceFile("EmulatedDevices.ts", text, ts.ScriptTarget.Latest, true)
  let strings = valueOf(initializer(source, "UIStrings"), {}) as Record<string, string>
  strings = Object.fromEntries(Object.entries(strings).filter(([, value]) => typeof value === "string"))
  const list = valueOf(initializer(source, "emulatedDevices"), strings)
  if (!Array.isArray(list)) throw new Error("emulatedDevices isn't an array")
  return (list as ReadonlyArray<Record<string, Value>>).map((json) => {
    const title = json["title"]
    if (typeof title !== "string") throw new Error("a device has no title")
    const screen = json["screen"] as Record<string, Value>
    const deviceScaleFactor = screen["device-pixel-ratio"]
    if (typeof deviceScaleFactor !== "number") throw new Error(`${title} has no device pixel ratio`)
    const capabilities = (json["capabilities"] ?? []) as ReadonlyArray<string>
    const modes = (json["modes"] ?? []) as ReadonlyArray<{ readonly orientation: string }>
    const orientations = Array.from(
      new Set(
        modes.length === 0
          ? ["vertical", "horizontal"] as const
          : modes.map((mode) => mode.orientation).filter((orientation) =>
            orientation === "vertical" || orientation === "horizontal"
          )
      )
    )
    const userAgent = json["user-agent"]
    if (typeof userAgent !== "string") throw new Error(`${title} has no user agent`)
    const clientHints = hints(json["user-agent-metadata"], title)
    return {
      title,
      deviceScaleFactor,
      vertical: size(screen["vertical"], title, "vertical"),
      horizontal: size(screen["horizontal"], title, "horizontal"),
      orientations,
      mobile: capabilities.includes("mobile"),
      touch: capabilities.includes("touch"),
      userAgent,
      ...(clientHints === undefined ? {} : { clientHints })
    }
  })
}

/** The reduced Chrome version a user agent states: the major, then zeros. */
export const reducedVersion = (version: string): string => `${version.split(".")[0]}.0.0.0`

/** Each device's descriptors, one for each orientation it has, named. */
export const descriptors = (devices: ReadonlyArray<Device>, chromeVersion: string): ReadonlyArray<Descriptor> => {
  const result: Array<Descriptor> = []
  const names = new Set<string>()
  for (const device of devices) {
    const userAgent = device.userAgent.replaceAll("%s", reducedVersion(chromeVersion))
    device.orientations.forEach((orientation, index) => {
      const name = index === 0
        ? device.title
        : `${device.title} ${orientation === "horizontal" ? "landscape" : "portrait"}`
      if (names.has(name)) throw new Error(`Two devices are named ${name}`)
      names.add(name)
      result.push({
        name,
        viewport: { ...device[orientation], deviceScaleFactor: device.deviceScaleFactor, mobile: device.mobile },
        ...(userAgent === "" ? {} : { userAgent }),
        ...(userAgent === "" || device.clientHints === undefined ? {} : { clientHints: device.clientHints }),
        ...(device.touch ? { touch: true as const } : {})
      })
    })
  }
  return result
}

/** The generated module: the names, and each name's descriptor. */
export const emit = (
  list: ReadonlyArray<Descriptor>,
  source: { readonly commit: string; readonly chrome: string }
) => `/**
 * Device descriptors, generated by \`strider-codegen devices\` from Chrome DevTools' list of emulated devices,
 * devtools-frontend ${source.commit.slice(0, 12)}
 * (\`packages/tools/codegen/devices/source\`, under its BSD license), with
 * Chrome ${reducedVersion(source.chrome)} in its user agents. Do not edit.
 */

/** Every device's name. */
export type Name =
${list.map((descriptor) => `  | ${JSON.stringify(descriptor.name)}`).join("\n")}

/** Each device's emulated settings, by name. */
export const descriptors = {
${list.map(({ name, ...descriptor }) => `  ${JSON.stringify(name)}: ${JSON.stringify(descriptor)}`).join(",\n")}
} as const satisfies Record<Name, unknown>
`

/** The devtools-frontend commit `devices/source/EmulatedDevices.ts` is vendored from. */
export const commit = "d4b8b247c71d560bd4c229c9c9efca67cb8d9cc3"
