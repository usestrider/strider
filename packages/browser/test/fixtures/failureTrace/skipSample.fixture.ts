import { afterAll, aroundEach, it } from "vitest"

aroundEach((_run, { skip }) => skip())

it("skipped by its aroundEach hook", () => {})

// Keep the file open past the sampler's first tick with no case running.
afterAll(() => new Promise<void>((resolve) => setTimeout(resolve, 1300)))
