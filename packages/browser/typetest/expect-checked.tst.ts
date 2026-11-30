import { Expect } from "@usestrider/browser"
import type { Locator } from "@usestrider/browser"
import { describe, expect, it } from "tstyche"

declare const locator: Locator.ReadonlyLocator

describe("toBeChecked's options", () => {
  it("takes no options, checked, or indeterminate, data-first or piped", () => {
    expect(Expect.toBeChecked(locator)).type.not.toRaiseError()
    expect(locator.pipe(Expect.toBeChecked)).type.not.toRaiseError()
    expect(locator.pipe(Expect.toBeChecked())).type.not.toRaiseError()
    expect(Expect.toBeChecked(locator, { checked: false })).type.not.toRaiseError()
    expect(locator.pipe(Expect.toBeChecked({ indeterminate: true }))).type.not.toRaiseError()
    expect(locator.pipe(Expect.toBeChecked({ checked: true, indeterminate: false }))).type.not.toRaiseError()
  })
  it("rejects indeterminate combined with checked", () => {
    expect(Expect.toBeChecked).type.not.toBeCallableWith(locator, { checked: true, indeterminate: true })
    expect(Expect.toBeChecked).type.not.toBeCallableWith(locator, { checked: false, indeterminate: true })
    expect(Expect.toBeChecked).type.not.toBeCallableWith({ checked: true, indeterminate: true })
  })
})
