import type { Deadline } from "@usestrider/browser"
import { expect, it } from "tstyche"

it("accepts existing Timeout constructor fields without a URL", () => {
  const fields = {} as Omit<ConstructorParameters<typeof Deadline.Timeout>[0], "url">
  expect(fields).type.toBeAssignableTo<ConstructorParameters<typeof Deadline.Timeout>[0]>()
})
