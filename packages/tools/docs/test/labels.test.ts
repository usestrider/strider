import { describe, expect, it } from "vitest"
import { readDeprecated, readLabels, stabilityOf } from "../src/labels.ts"

const open = "[Open output](https://usestrider.dev/docs/versioning#open-outputs)"
const effect = "[Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types):"

describe("readLabels", () => {
  it("reads the open-output label and keeps other links", () => {
    expect(readLabels([open, "{@link Page.goto}"])).toEqual({
      openOutput: "",
      effectTypes: undefined,
      see: ["{@link Page.goto}"]
    })
  })

  it("reads the Effect types a label names", () => {
    expect(readLabels([`${effect} \`effect/FileSystem\`,\n \`effect/unstable/socket/Socket\``])).toEqual({
      openOutput: undefined,
      effectTypes: "`effect/FileSystem`, `effect/unstable/socket/Socket`",
      see: []
    })
  })

  it("reads the literal fields an open-output label names", () => {
    expect(readLabels([`${open}: \`why\``]).openOutput).toBe("`why`")
  })

  it("leaves other links to the guide as links", () => {
    const other = "[Stability](https://usestrider.dev/docs/versioning#stability)"
    expect(readLabels([other])).toEqual({ openOutput: undefined, effectTypes: undefined, see: [other] })
  })
})

describe("readDeprecated", () => {
  it("reads the version that deprecated it apart from the message", () => {
    expect(readDeprecated("Since 1.2.0: use `Page.goto` instead.")).toEqual({
      since: "1.2.0",
      message: "use `Page.goto` instead."
    })
  })

  it("keeps a message without a version whole", () => {
    expect(readDeprecated("Use `Page.goto` instead.")).toEqual({
      since: undefined,
      message: "Use `Page.goto` instead."
    })
    expect(readDeprecated(undefined)).toBeUndefined()
  })
})

describe("stabilityOf", () => {
  it("gives a declaration its own stability, or else its module's", () => {
    expect(stabilityOf({ own: "experimental", module: "unstable", member: false })).toBe("experimental")
    expect(stabilityOf({ own: undefined, module: "unstable", member: false })).toBe("unstable")
    expect(stabilityOf({ own: undefined, module: undefined, member: false })).toBe("stable")
  })

  it("gives a member a stability only where it carries its own", () => {
    expect(stabilityOf({ own: undefined, module: "unstable", member: true })).toBeUndefined()
    expect(stabilityOf({ own: "experimental", module: "unstable", member: true })).toBe("experimental")
  })
})
