import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
// oxlint-disable-next-line effect/no-js-extension-imports -- a plain JavaScript module
import { index } from "../src/index.mjs"

// A package of one hand-written module and one generated protocol family, with each kind of label
const files: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "fixture",
    exports: { ".": "./src/index.ts", "./proto": "./src/proto/index.ts" }
  }),
  "src/index.ts": `export * as Widget from "./Widget.ts"\n`,
  "src/Widget.ts": `/**
 * Widgets.
 *
 * @stability unstable
 * @since 0.1.0
 */

/**
 * A widget.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Widget {
  /**
   * Draws it.
   *
   * @stability experimental
   */
  readonly draw: () => void
  readonly size: number
}

/**
 * Makes a widget.
 *
 * @deprecated Since 1.2.0: use \`build\` instead.
 * @category constructors
 * @since 0.1.0
 */
export const make = (): number => 1

export const enabled = (options?: {
  /** @stability experimental */
  readonly verbose?: boolean
}) => options?.verbose === true

export const render: (options: {
  /** @stability experimental */
  format?(value: number): string
  /** @stability experimental */
  visit?(url: "https://example.org"): void
}) => string = (options) => options.format?.(1) ?? ""

/**
 * Why a widget failed.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @category reasons
 * @since 0.1.0
 */
export type Reason = "broken" | "missing"

/**
 * Reads a widget from disk.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): \`effect/FileSystem\`
 * @category constructors
 * @since 0.1.0
 */
export const read = (): number => 2

/**
 * A body that can't be read.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs): \`why\`
 * @category reasons
 * @since 0.1.0
 */
export type Unreadable = { readonly why: "gone" | "late" }

/**
 * A host's URL.
 *
 * @category constructors
 * @since 0.1.0
 */
export const host = (value: string) => URL.parse(\`https://\${value}\`) // the URL, or null

/**
 * Settings.
 *
 * @category models
 * @since 0.1.0
 */
export type Settings = {
  // the timeout, in milliseconds
  readonly timeout: number /* never negative */
  readonly base: "https://example.org/*"
}

export const slots = [1,,]

export const message = \`first

second\`

export const joined = "one \\
two"
`,
  "src/proto/index.ts": `export * as Alpha from "./Alpha.ts"\nexport * as Beta from "./Beta.ts"\n`,
  "src/proto/Alpha.ts":
    `/**\n * Alpha.\n *\n * Generated from a spec.\n *\n * @stability experimental\n * @since 0.1.0\n */\n`,
  "src/proto/Beta.ts":
    `/**\n * Beta.\n *\n * Generated from a spec.\n *\n * @stability unstable\n * @since 0.1.0\n */\n`
}

let root: string
let written: string
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "strider-index-"))
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  const write = process.stdout.write
  process.stdout.write = () => true
  try {
    index(root)
  } finally {
    process.stdout.write = write
  }
  written = fs.readFileSync(path.join(root, "INDEX.md"), "utf8")
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe("INDEX.md", () => {
  it("states the module's stability", () => {
    expect(written).toContain("### Widget\n\nWidgets.\n\nStability: unstable.\n")
  })

  it("states a declaration's own stability where it differs from the module's", () => {
    expect(written).toContain("- `interface Widget` (experimental)\n")
  })

  it("states a member's stability only where it carries its own", () => {
    expect(written).toContain("  - `readonly draw: () => void` (experimental)\n")
    expect(written).toContain("  - `readonly size: number`\n")
  })

  it("indexes a tagged option when the arrow return type is inferred", () => {
    expect(written).toContain("  - `options.verbose?: boolean` (experimental)\n")
  })

  it("retains the parameters of a tagged method option", () => {
    expect(written).toContain("  - `options.format?(value: number): string` (experimental)\n")
  })

  it("preserves a URL literal in a tagged method parameter", () => {
    expect(written).toContain("  - `options.visit?(url: \"https://example.org\"): void` (experimental)\n")
  })

  it("keeps a // inside a template literal and a quoted type", () => {
    expect(written).toContain("- `const host = (value: string) => URL.parse(`https://${value}`)` (unstable)\n")
    expect(written).toContain(
      "- `const render: (options: { format?(value: number): string visit?(url: \"https://example.org\"): void }) => string` (unstable)\n"
    )
  })

  it("removes real comments but not a comment-like string", () => {
    expect(written).toContain(
      "- `type Settings = { readonly timeout: number readonly base: \"https://example.org/*\" }` (unstable)\n"
    )
  })

  it("keeps an empty final array slot in an initializer", () => {
    expect(written).toContain("- `const slots = [1,,]` (unstable)\n")
  })

  it("keeps a multiline template initializer on one index line", () => {
    expect(written).toContain("- `const message = `first\\n\\nsecond`` (unstable)\n")
  })

  it("drops a line continuation in a string together with its break", () => {
    expect(written).toContain("- `const joined = \"one two\"` (unstable)\n")
  })

  it("shows a deprecation with its version and replacement", () => {
    expect(written).toContain("- `const make: () => number` (unstable; deprecated since 1.2.0: use `build` instead.)\n")
  })

  it("labels an open output and a use of Effect's unstable types", () => {
    expect(written).toContain("- `type Reason = \"broken\" | \"missing\"` (unstable; open output)\n")
    expect(written).toContain(
      "- `const read: () => number` (unstable; uses unstable Effect types: `effect/FileSystem`)\n"
    )
    expect(written).toContain(
      "- `type Unreadable = { readonly why: \"gone\" | \"late\" }` (unstable; open output: `why`)\n"
    )
  })

  it("states a generated protocol family's stability in its summary", () => {
    expect(written).toContain(
      "2 generated modules: Alpha, Beta. Their declarations are in the API reference. " +
        "Stability: experimental (Alpha); unstable (Beta).\n"
    )
  })
})
