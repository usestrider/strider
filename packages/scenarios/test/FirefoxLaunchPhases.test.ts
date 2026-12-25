import { describe, expect, it } from "vitest"
import {
  type Arm,
  fillSummary,
  order,
  type Sample,
  stalls,
  summarize
} from "../src/benchmarks/firefox-launch-phases.ts"

const sample = (arm: Arm, round: number, close: number): Sample => ({
  arm,
  round,
  marks: {
    ...(arm === "playwright" ? {} : { endpoint: 100 }),
    available: 150,
    pageOpen: 170,
    read: 200,
    pageClosed: 210,
    browserClosed: 210 + close
  }
})

describe("the Firefox launch phases", () => {
  it("runs every arm once a round, each following each other one equally often", () => {
    const followed = new Map<string, number>()
    for (let round = 0; round < 4; round++) {
      const arms = order(round)
      expect([...arms].sort()).toEqual(["base", "cached", "head", "playwright"])
      for (let i = 1; i < arms.length; i++) {
        const key = `${arms[i - 1]} ${arms[i]}`
        followed.set(key, (followed.get(key) ?? 0) + 1)
      }
    }
    expect([...followed.values()]).toEqual(Array(12).fill(1))
  })

  it("pairs each phase's differences by round, and leaves out what an arm doesn't have", () => {
    const summary = summarize([
      sample("base", 1, 50),
      sample("base", 0, 40),
      sample("head", 0, 140),
      sample("head", 1, 150),
      sample("cached", 0, 120),
      sample("cached", 1, 130),
      sample("playwright", 0, 20),
      sample("playwright", 1, 30)
    ])
    expect(summary).toContain("| browser closed | 45.0 | 145.0 | 125.0 | 25.0 | +100.0 [+100.0, +100.0] |")
    expect(summary).toContain("| -20.0 [-20.0, -20.0] |")
    expect(summary).toContain("| launch to endpoint ready | 100.0 | 100.0 | 100.0 | – | +0.0 [+0.0, +0.0] | – |")
  })

  it("reports what filling the directory costs over a plain launch", () => {
    const marks = (close: number) => sample("head", 0, close).marks
    expect(fillSummary([
      { round: 0, plain: marks(40), filling: marks(140) },
      { round: 1, plain: marks(50), filling: marks(150) }
    ])).toContain("| browser closed | 45.0 | 145.0 | 100.0 [100.0, 100.0] |")
  })

  it("counts a message held 40 ms after another, not a reply that took as long", () => {
    const found = stalls({ available: 100, pageOpen: 200 }, [
      { at: 10, direction: "send" },
      { at: 50, direction: "receive" },
      { at: 92, direction: "receive" },
      { at: 110, direction: "send" },
      { at: 150, direction: "receive" },
      { at: 151, direction: "receive" }
    ])
    expect(found.available).toEqual({ received: 2, sent: 1, stalls: 1, stalledMs: 42 })
    expect(found.pageOpen).toEqual({ received: 2, sent: 1, stalls: 0, stalledMs: 0 })
  })
})
