import { assert, it } from "@effect/vitest"
import { describeSteps, roleStep } from "../src/internal/steps.ts"

it("preserves role filters in shared query steps and descriptions", () => {
  const options = { level: 2, checked: false, pressed: true, expanded: false, selected: true, disabled: false }
  const step = roleStep("heading", options)
  assert.deepStrictEqual(step, {
    _tag: "Role",
    role: "heading",
    name: null,
    description: null,
    includeHidden: false,
    ...options
  })
  assert.strictEqual(
    describeSteps([step]),
    "getByRole(\"heading\", { level: 2, checked: false, pressed: true, expanded: false, selected: true, disabled: false })"
  )
  assert.deepStrictEqual(roleStep("heading", undefined), {
    _tag: "Role",
    role: "heading",
    name: null,
    description: null,
    includeHidden: false
  })
})

it("describes a description filter, with exact for either matcher", () => {
  assert.strictEqual(
    describeSteps([roleStep("button", { description: "Removes the draft" })]),
    "getByRole(\"button\", { description: \"Removes the draft\" })"
  )
  assert.strictEqual(
    describeSteps([roleStep("button", { name: /^Delete$/, description: "Removes the draft", exact: true })]),
    "getByRole(\"button\", { name: /^Delete$/, description: \"Removes the draft\", exact: true })"
  )
  assert.strictEqual(
    describeSteps([roleStep("button", { description: /draft/i })]),
    "getByRole(\"button\", { description: /draft/i })"
  )
})

it("describes an XPath step as the constructor that built it", () => {
  assert.strictEqual(
    describeSteps([{ _tag: "Css", selector: "ul" }, { _tag: "XPath", expression: "//li[@id=\"two\"]" }]),
    "locator(\"ul\").locator(Locator.xpath(\"//li[@id=\\\"two\\\"]\"))"
  )
})
