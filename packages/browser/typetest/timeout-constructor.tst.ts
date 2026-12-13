import type { Deadline } from "@usestrider/browser"
import type * as Option from "effect/Option"
import { expect, it } from "tstyche"

it("accepts existing Timeout constructor fields without a URL", () => {
  const fields = {} as Omit<ConstructorParameters<typeof Deadline.Timeout>[0], "url">
  expect(fields).type.toBeAssignableTo<ConstructorParameters<typeof Deadline.Timeout>[0]>()
})

it("always has a url, which is an Option", () => {
  expect<Deadline.Timeout["url"]>().type.toBe<Option.Option<string>>()
})
