import { assert, describe, it } from "@effect/vitest"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Snapshot } from "../../../scripts/integration-budget.ts"
import {
  changedLines,
  emptyReport,
  imports,
  type Listed,
  main,
  marker,
  measure,
  measureCommand,
  namePattern,
  noChanges,
  parseRuns,
  type Plan,
  renderReport,
  select,
  selection,
  spread,
  testCalls,
  touchedCalls,
  unavailable,
  upsertComment
} from "../../../scripts/integration-cost.ts"

const shared = [
  "import { it } from \"@effect/vitest\"",
  "export const slice = (name: string) => {",
  "  describe(`${name} slice`, () => {",
  "    it.effect(\"clicks a button\", () =>",
  "      Effect.gen(function*() {",
  "        const label = \")\" // a parenthesis in a string",
  "        yield* click(label)",
  "      }))",
  "    it.effect(`reads ${\"a\"} title`, () => Effect.void)",
  "    it(name, () => {})",
  "  })",
  "}",
  ""
].join("\n")

const snapshot = (files: Array<Snapshot["files"][number]>): Snapshot => ({ files } as unknown as Snapshot)

describe("integration cost", () => {
  describe("selecting cases", () => {
    it("reads the new side's touched lines from a zero-context diff", () => {
      const diff = [
        "diff --git a/x.ts b/x.ts",
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -3 +3 @@",
        "@@ -10,0 +11,2 @@",
        "@@ -20,2 +21,0 @@",
        "diff --git a/gone.ts b/gone.ts",
        "--- a/gone.ts",
        "+++ /dev/null",
        "@@ -1,3 +0,0 @@"
      ].join("\n")
      assert.deepStrictEqual(Array.from(changedLines(diff)), [["x.ts", [[3, 3], [11, 12], [21, 21]]], ["gone.ts", []]])
    })

    it("finds test calls by their closing parenthesis, past strings and comments, with their titles", () => {
      const calls = testCalls(shared)
      assert.deepStrictEqual(calls.map((c) => [c.kind, c.start, c.end]), [
        ["suite", 3, 11],
        ["test", 4, 8],
        ["test", 9, 9],
        ["test", 10, 10]
      ])
      assert.deepStrictEqual(calls.map((c) => c.title), [".* slice", "clicks a button", "reads .* title", undefined])
    })

    it("takes the innermost touched call, and reports a touched one without a literal title", () => {
      const { titles, untitled } = touchedCalls(
        new Map([["slice/shared.ts", [[7, 7], [10, 10]]], ["README.md", [[1, 1]]]]),
        (file) => file === "slice/shared.ts" ? shared : "it(\"x\", () => {})"
      )
      assert.deepStrictEqual(Array.from(titles.keys()), ["slice/shared.ts"])
      assert.strictEqual(titles.get("slice/shared.ts")!.length, 1)
      assert.isTrue(titles.get("slice/shared.ts")![0]!.test("Chromium slice > clicks a button"))
      assert.deepStrictEqual(untitled, ["slice/shared.ts:10"])
    })

    it("resolves a module's relative imports", () => {
      const source =
        "import { a } from \"./shared.ts\"\nimport * as B from \"../browsers.ts\"\nimport x from \"effect\"\n"
      assert.deepStrictEqual(imports("t/slice/Firefox.test.ts", source), ["t/slice/shared.ts", "t/browsers.ts"])
    })

    it("measures a new file whole, a new case by name, a case changed here or in an imported module, and lists removals", () => {
      const listed = (job: "firefox" | "other", file: string, name: string): Listed => ({ job, file, name })
      const base = [
        listed("firefox", "slice/Firefox.test.ts", "Firefox slice > clicks a button"),
        listed("firefox", "slice/Firefox.test.ts", "Firefox slice > types"),
        listed("firefox", "slice/Firefox.test.ts", "Firefox slice > gone"),
        listed("other", "Proxy.test.ts", "proxy > routes")
      ]
      const head = [
        ...base.filter((c) => !c.name.endsWith("gone")),
        listed("firefox", "slice/Firefox.test.ts", "Firefox slice > scrolls"),
        listed("firefox", "FirefoxNew.test.ts", "new > one"),
        listed("firefox", "FirefoxNew.test.ts", "new > two")
      ]
      const touched = new Map([["slice/shared.ts", [/(?:^| > )clicks a button$/]], ["Proxy.test.ts", [/x$/]]])
      const { removed, targets } = select(
        head,
        base,
        touched,
        (file) => file === "slice/Firefox.test.ts" ? ["slice/shared.ts"] : []
      )
      assert.deepStrictEqual(targets, [
        { job: "firefox", file: "slice/Firefox.test.ts", name: "Firefox slice > clicks a button", kind: "changed" },
        { job: "firefox", file: "slice/Firefox.test.ts", name: "Firefox slice > scrolls", kind: "new" },
        { job: "firefox", file: "FirefoxNew.test.ts", kind: "new" }
      ])
      assert.deepStrictEqual(removed, [listed("firefox", "slice/Firefox.test.ts", "Firefox slice > gone")])
    })

    it("finds a changed case through transitive shared imports, including a cycle", () => {
      const cases: Array<Listed> = [{ job: "firefox", file: "Firefox.test.ts", name: "Firefox > clicks" }]
      const graph: Record<string, Array<string>> = {
        "Firefox.test.ts": ["slice.ts"],
        "slice.ts": ["shared.ts"],
        "shared.ts": ["slice.ts"]
      }
      const { targets } = select(cases, cases, new Map([["shared.ts", [/clicks$/]]]), (file) => graph[file] ?? [])
      assert.deepStrictEqual(targets, [{ ...cases[0]!, kind: "changed" }])
    })

    it("keeps integration selection complete with an unrelated generated-title unit edit", () => {
      const integrationFile = "test/integration/Firefox.test.ts"
      const unitFile = "test/Replay.test.ts"
      const sources = new Map([
        [integrationFile, "it(\"clicks\", () => changed())"],
        [unitFile, "it(replay.name, () => changed())"]
      ])
      const diff = new Map<string, Array<[number, number]>>([[integrationFile, [[1, 1]]], [unitFile, [[1, 1]]]])
      const entry: Listed = { job: "firefox", file: integrationFile, name: "clicks" }

      assert.deepStrictEqual(selection(diff, (file) => sources.get(file), [entry], [entry]), {
        targets: [{ ...entry, kind: "changed" }],
        removed: [],
        notes: [],
        complete: true
      })
    })

    it("reports incomplete selection for a generated-title edit in a transitive integration import", () => {
      const integrationFile = "test/integration/Firefox.test.ts"
      const sharedFile = "test/sharedReplay.ts"
      const sources = new Map([
        [integrationFile, "import { register } from \"./slice.ts\"\nregister(\"replays clicks\")"],
        ["test/integration/slice.ts", "export { register } from \"../sharedReplay.ts\""],
        [sharedFile, "export const register = (name: string) => it(name, () => changed())"]
      ])
      const diff = new Map<string, Array<[number, number]>>([[sharedFile, [[1, 1]]]])
      const entry: Listed = { job: "firefox", file: integrationFile, name: "replays clicks" }

      assert.deepStrictEqual(selection(diff, (file) => sources.get(file), [entry], [entry]), {
        targets: [],
        removed: [],
        notes: [`A changed case at \`${sharedFile}:1\` has no literal title to select it by.`],
        complete: false
      })
    })

    it("selects changed cases and reports generated titles through a dynamic integration import", () => {
      const integrationFile = "test/integration/Firefox.test.ts"
      const sharedFile = "test/integration/cases.ts"
      const sources = new Map([
        [integrationFile, "const { register } = await import(\"./cases.ts\")\nregister()"],
        [
          sharedFile,
          [
            "export const register = (name = \"replays clicks\") => {",
            "  it(name, () => changed())",
            "  it(\"scrolls\", () => changed())",
            "}"
          ].join("\n")
        ]
      ])
      const diff = new Map<string, Array<[number, number]>>([[sharedFile, [[2, 3]]]])
      const scrolling: Listed = { job: "firefox", file: integrationFile, name: "scrolls" }
      const cases: Array<Listed> = [{ ...scrolling, name: "replays clicks" }, scrolling]

      assert.deepStrictEqual(selection(diff, (file) => sources.get(file), cases, cases), {
        targets: [{ ...scrolling, kind: "changed" }],
        removed: [],
        notes: [`A changed case at \`${sharedFile}:2\` has no literal title to select it by.`],
        complete: false
      })
    })

    it("reports parse failures reachable from a newly listed file", () => {
      const integrationFile = "test/integration/FirefoxNew.test.ts"
      const sharedFile = "test/shared.ts"
      const unitFile = "test/Unrelated.test.ts"
      const sources = new Map([
        [integrationFile, "import \"../shared.ts\""],
        [sharedFile, "it("],
        [unitFile, "it("]
      ])
      const diff = new Map<string, Array<[number, number]>>([[sharedFile, [[1, 1]]], [unitFile, [[1, 1]]]])
      const entry: Listed = { job: "firefox", file: integrationFile, name: "clicks" }

      assert.deepStrictEqual(selection(diff, (file) => sources.get(file), [entry], []), {
        targets: [{ job: "firefox", file: integrationFile, kind: "new" }],
        removed: [],
        notes: [`\`${sharedFile}\` couldn't be parsed, so the cases it changes weren't selected.`],
        complete: false
      })
    })

    it("keeps the enclosing suite when two changed-call candidates share a title", () => {
      const source = [
        "describe(\"first\", () => {",
        "  it(\"clicks\", () => {",
        "    click(\"changed\")",
        "  })",
        "})",
        "describe(\"second\", () => {",
        "  it(\"clicks\", () => click(\"unchanged\"))",
        "})"
      ].join("\n")
      const cases: Array<Listed> = [
        { job: "firefox", file: "Firefox.test.ts", name: "first > clicks" },
        { job: "firefox", file: "Firefox.test.ts", name: "second > clicks" }
      ]
      const { titles } = touchedCalls(new Map([["Firefox.test.ts", [[3, 3]]]]), () => source)
      assert.deepStrictEqual(select(cases, cases, titles, () => []).targets, [{ ...cases[0]!, kind: "changed" }])
    })

    it("does not end a test call at a parenthesis in a regular expression", () => {
      const source = [
        "it(\"checks text\", () => {",
        "  expect(text).toMatch(/\\)/)",
        "  expect(changed).toBe(true)",
        "})"
      ].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[3, 3]]]]), () => source)
      assert.isTrue(titles.get("case.ts")?.some((pattern) => pattern.test("checks text")) ?? false)
    })

    it("finds changes inside conditionally registered tests", () => {
      const source = [
        "it.skipIf(unavailable)(\"clicks\", () => {",
        "  click(\"changed\")",
        "})"
      ].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[2, 2]]]]), () => source)
      assert.isTrue(titles.get("case.ts")?.some((pattern) => pattern.test("clicks")) ?? false)
    })

    it("runs only the selected full title, not sibling suites or longer titles", () => {
      const pattern = new RegExp(namePattern(["first > clicks"]))
      // Vitest 5 applies -t to fullTestName, joined with " > ".
      assert.isTrue(pattern.test("first > clicks"))
      assert.isFalse(pattern.test("second > clicks"))
      assert.isFalse(pattern.test("first > clicks twice"))
    })

    it("selects cases by their full names, escaped and anchored", () => {
      assert.strictEqual(namePattern(["a > b (c)", "a > b (c)", "e > f.g"]), "^(?:a > b \\(c\\)|e > f\\.g)$")
    })

    it("keeps a deleted file in the diff, so a deletion-only change is still listed", () => {
      const diff = [
        "diff --git a/Gone.test.ts b/Gone.test.ts",
        "--- a/Gone.test.ts",
        "+++ /dev/null",
        "@@ -1,3 +0,0 @@"
      ]
      assert.deepStrictEqual(Array.from(changedLines(diff.join("\n"))), [["Gone.test.ts", []]])
    })

    it("reads a division as a division, not a regular expression", () => {
      const source = [
        "it(\"halves\", () => {",
        "  const half = (a + b) / 2 / (c)",
        "  expect(changed).toBe(true)",
        "})"
      ]
      assert.deepStrictEqual(testCalls(source.join("\n")).map((c) => [c.start, c.end]), [[1, 4]])
    })

    it("does not let a suite gap select an unchanged nested sibling", () => {
      const source = [
        "describe(\"outer\", () => {",
        "  it(\"clicks\", () => {",
        "    changed()",
        "  })",
        "  describe(\"nested\", () => {",
        "    it(\"clicks\", () => unchanged())",
        "  })",
        "})"
      ].join("\n")
      const cases: Array<Listed> = [
        { job: "firefox", file: "case.ts", name: "outer > clicks" },
        { job: "firefox", file: "case.ts", name: "outer > nested > clicks" }
      ]
      const { titles } = touchedCalls(new Map([["case.ts", [[3, 3]]]]), () => source)
      assert.deepStrictEqual(select(cases, cases, titles, () => []).targets, [{ ...cases[0]!, kind: "changed" }])
    })

    it("finds a changed case inside an unnamed layer wrapper", () => {
      const source = [
        "describe(\"outer\", () => {",
        "  layer(ServiceLive)((it) => {",
        "    it.effect(\"clicks\", () => {",
        "      changed()",
        "    })",
        "  })",
        "})"
      ].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[4, 4]]]]), () => source)
      assert.isTrue(titles.get("case.ts")?.some((pattern) => pattern.test("outer > clicks")) ?? false)
    })

    it("recognizes a regex statement after an if condition", () => {
      const source = [
        "it(\"checks text\", () => {",
        "  if (ready) /\\)/.test(text)",
        "  changed()",
        "})"
      ].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[3, 3]]]]), () => source)
      assert.isTrue(titles.get("case.ts")?.some((pattern) => pattern.test("checks text")) ?? false)
    })

    it("does not read division after a string as a regex and swallow a closing parenthesis", () => {
      const source = [
        "it(\"halves\", () => {",
        "  const half = Number(\"8\" / 2)",
        "  changed(half)",
        "})",
        "it(\"unrelated\", () => {})"
      ].join("\n")
      assert.deepStrictEqual(testCalls(source).map((c) => [c.start, c.end]), [[1, 4], [5, 5]])
    })

    it("keeps dollar and percent text literal in a non-each title", () => {
      const source = ["it(\"reads $name\", () => {", "  changed()", "})"].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[2, 2]]]]), () => source)
      const pattern = titles.get("case.ts")![0]!
      assert.isTrue(pattern.test("reads $name"))
      assert.isFalse(pattern.test("reads something else"))
    })

    it("selects each substitutions that render an empty string", () => {
      const source = ["it.each([\"\"])(\"reads %s\", () => {", "  changed()", "})"].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[2, 2]]]]), () => source)
      assert.isTrue(titles.get("case.ts")?.some((pattern) => pattern.test("reads ")) ?? false)
    })

    it("selects a changed template title whose substitution renders empty", () => {
      const source = "it(`reads ${\"\"}`, () => changed())"
      const cases: Array<Listed> = [{ job: "firefox", file: "case.ts", name: "reads " }]
      const selected = selection(new Map([["case.ts", [[1, 1]]]]), () => source, cases, cases)
      assert.deepStrictEqual(selected.targets, [{ ...cases[0]!, kind: "changed" }])
    })

    it("selects a changed case through a member after a curried call", () => {
      const source = "it.runIf(true).each([1])(\"counts %s\", () => changed())"
      const cases: Array<Listed> = [{ job: "firefox", file: "case.ts", name: "counts 1" }]
      const selected = selection(new Map([["case.ts", [[1, 1]]]]), () => source, cases, cases)
      assert.deepStrictEqual(selected.targets, [{ ...cases[0]!, kind: "changed" }])
    })

    it("selects a changed effect case through a member after skipIf without registering the inner call", () => {
      const source = "it.skipIf(cond).effect(\"clicks\", () => changed())"
      const cases: Array<Listed> = [{ job: "firefox", file: "case.ts", name: "clicks" }]
      const selected = selection(new Map([["case.ts", [[1, 1]]]]), () => source, cases, cases)
      assert.deepStrictEqual(selected.targets, [{ ...cases[0]!, kind: "changed" }])
      assert.isTrue(selected.complete)
      assert.deepStrictEqual(selected.notes, [])
    })

    it("selects both sibling tests on the same line, and only the inner one when nested on one line", () => {
      const siblings = "it(\"first\", () => a()); it(\"second\", () => b())"
      const siblingCases: Array<Listed> = [
        { job: "firefox", file: "case.ts", name: "first" },
        { job: "firefox", file: "case.ts", name: "second" }
      ]
      assert.deepStrictEqual(
        selection(new Map([["case.ts", [[1, 1]]]]), () => siblings, siblingCases, siblingCases).targets,
        siblingCases.map((c) => ({ ...c, kind: "changed" }))
      )
      const nested = "it(\"outer\", () => { it(\"inner\", () => changed()) })"
      const nestedCases: Array<Listed> = [
        { job: "firefox", file: "case.ts", name: "outer" },
        { job: "firefox", file: "case.ts", name: "inner" }
      ]
      assert.deepStrictEqual(
        selection(new Map([["case.ts", [[1, 1]]]]), () => nested, nestedCases, nestedCases).targets,
        [{ ...nestedCases[1]!, kind: "changed" }]
      )
    })

    it("selects an each registration's cases by its placeholders", () => {
      const source = ["it.each([1, 2])(\"counts %s\", (n) => {", "  expect(n).toBe(n)", "})"].join("\n")
      const { titles } = touchedCalls(new Map([["case.ts", [[2, 2]]]]), () => source)
      assert.isTrue(titles.get("case.ts")![0]!.test("suite > counts 2"))
    })
  })

  describe("statistics", () => {
    it("counts only the invocations for a target's own file", () => {
      const targets: Plan["targets"] = [
        { job: "firefox", file: "a.ts", name: "one", kind: "new" },
        { job: "firefox", file: "b.ts", name: "two", kind: "new" }
      ]
      const plan: Plan = {
        head: "h",
        base: "b",
        mergeBase: "m",
        pr: null,
        targets,
        removed: [],
        notes: [],
        complete: true
      }
      const runs = targets.map((target) => ({
        job: target.job,
        kind: "cases" as const,
        snapshot: snapshot([{
          project: "integration",
          file: target.file,
          executionMs: 1000,
          errors: [],
          tests: [{ name: target.name!, outcome: "passed", durationMs: 1000 }]
        }])
      }))
      assert.deepStrictEqual(measure(plan, runs, {}).map((m) => m.outcomes), [{ passed: 1 }, { passed: 1 }])
    })

    it("gives the median and the range", () => {
      assert.deepStrictEqual(spread([3, 1, 2]), { min: 1, median: 2, max: 3 })
      assert.deepStrictEqual(spread([4, 1, 2, 3]), { min: 1, median: 2.5, max: 4 })
      assert.isUndefined(spread([]))
    })

    it("times passed runs only, counting the others by outcome", () => {
      const plan: Plan = {
        head: "h",
        base: "b",
        mergeBase: "m",
        pr: 1,
        targets: [
          { job: "firefox", file: "a.ts", name: "a > one", kind: "new" },
          { job: "firefox", file: "b.ts", kind: "new" },
          { job: "firefox", file: "a.ts", name: "a > two", kind: "changed" }
        ],
        removed: [],
        notes: [],
        complete: true
      }
      const caseRun = (one: string, ms: number) =>
        snapshot([{
          project: "integration",
          file: "a.ts",
          executionMs: 9000,
          errors: [],
          tests: [{ name: "a > one", outcome: one, durationMs: ms }, {
            name: "a > two",
            outcome: "passed",
            durationMs: 3000
          }]
        }])
      const fileRun = snapshot([{
        project: "integration",
        file: "b.ts",
        outcome: "passed",
        executionMs: 5000,
        errors: []
      }])
      const nightly = {
        firefox: snapshot([{
          project: "integration",
          file: "a.ts",
          executionMs: 1,
          errors: [],
          tests: [{ name: "a > two", outcome: "passed", durationMs: 2500 }]
        }])
      }
      const measured = measure(plan, [
        { job: "firefox", kind: "cases", snapshot: caseRun("passed", 1000) },
        { job: "firefox", kind: "cases", snapshot: caseRun("failed", 1200) },
        { job: "firefox", kind: "cases", files: ["a.ts"], snapshot: undefined },
        { job: "firefox", kind: "files", snapshot: fileRun }
      ], nightly)
      assert.deepStrictEqual(measured.map((m) => [m.seconds, m.outcomes, m.nightly]), [
        [[1], { passed: 1, failed: 1, "not run": 1 }, undefined],
        [[5], { passed: 1 }, undefined],
        [[3, 3], { passed: 2, "not run": 1 }, 2.5]
      ])
    })
  })

  describe("the report", () => {
    const plan: Plan = {
      head: "0123456789abcdef",
      base: "b",
      mergeBase: "fedcba9876543210",
      pr: 7,
      targets: [
        { job: "firefox", file: "packages/browser/test/integration/a.ts", name: "a > one", kind: "new" },
        { job: "firefox", file: "packages/browser/test/integration/a.ts", name: "a > two", kind: "changed" },
        { job: "webkit", file: "packages/browser/test/integration/WebKitNew.test.ts", kind: "new" }
      ],
      removed: [{ job: "firefox", file: "packages/browser/test/integration/a.ts", name: "a > old" }],
      notes: ["A changed case at `x.ts:3` has no literal title to select it by."],
      complete: true
    }
    const nightly = {
      run: 99,
      url: "https://github.com/o/r/actions/runs/99",
      elapsed: { firefox: 1000, webkit: 1199 },
      aggregate: 3290,
      issues: { other: "job failure" },
      snapshots: {
        firefox: snapshot([{
          project: "integration",
          file: "packages/browser/test/integration/a.ts",
          executionMs: 1,
          errors: [],
          tests: [{ name: "a > old", outcome: "passed", durationMs: 500 }, {
            name: "a > two",
            outcome: "passed",
            durationMs: 2000
          }]
        }])
      }
    }
    const measured = [
      { target: plan.targets[0]!, seconds: [1, 2, 3], outcomes: { passed: 3 }, nightly: undefined },
      { target: plan.targets[1]!, seconds: [3, 3, 3], outcomes: { passed: 3 }, nightly: 2 },
      { target: plan.targets[2]!, seconds: [], outcomes: { failed: 3 }, nightly: undefined }
    ]

    it("names each case with its median and range per job, and the totals against the goals", () => {
      const report = renderReport({ plan, runs: 3, measured, nightly, notes: [] })
      assert.isTrue(report.startsWith(marker))
      assert.include(report, "| firefox | a > one (`integration/a.ts`) | new | 2.00 | 1.00–3.00 | 3 passed |  |")
      assert.include(report, "| firefox | a > two (`integration/a.ts`) | changed | 3.00 | 3.00 | 3 passed | 2.00 |")
      assert.include(report, "| webkit | `integration/WebKitNew.test.ts` (whole file) | new | — | — | 3 failed |  |")
      assert.include(report, "- firefox: a > old (`integration/a.ts`): 0.50 s")
      // firefox adds 1–3 s for the new case and 1 s for the changed one, less 0.5 s removed
      assert.include(
        report,
        "| firefox | 2.00 / 3.00 / 4.00 | 0.50 | 1000.00 | 1001.50–1003.50 | under goal (1200 s elapsed) |"
      )
      assert.include(
        report,
        "| webkit (partial) | 0.00 / 0.00 / 0.00 | 0.00 | 1199.00 | 1199.00 | no conclusion (partial sum) |"
      )
      assert.include(
        report,
        "| **Aggregate file execution** (partial) | 2.00 / 3.00 / 4.00 | 0.50 | 3290.00 | 3291.50–3293.50 | no conclusion (partial sum) |"
      )
      assert.include(report, "[Nightly](https://github.com/o/r/actions/runs/99)")
      assert.include(report, "has no literal title")
      assert.include(report, "- The last scheduled nightly's other job: job failure.")
    })

    it("subtracts a faster changed case and removed cases from the nightly totals", () => {
      const report = renderReport({
        plan: { ...plan, targets: [plan.targets[1]!], notes: [] },
        runs: 3,
        measured: [{ target: plan.targets[1]!, seconds: [0.5, 1, 1.5], outcomes: { passed: 3 }, nightly: 2 }],
        nightly,
        notes: []
      })
      assert.include(report, "| firefox | -1.50 / -1.00 / -0.50 | 0.50 | 1000.00 | 998.00–999.00 |")
      assert.include(
        report,
        "| **Aggregate file execution** | -1.50 / -1.00 / -0.50 | 0.50 | 3290.00 | 3288.00–3289.00 |"
      )
    })

    it("does not conclude that a partial sum is under the goal", () => {
      const report = renderReport({ plan, runs: 3, measured, nightly, notes: [] })
      const partialRows = report.split("\n").filter((line) => line.startsWith("|") && line.includes("(partial)"))
      assert.isAbove(partialRows.length, 0)
      for (const row of partialRows) assert.notInclude(row, "under goal")
    })

    it("does not compare a failed nightly job with the goal", () => {
      const report = renderReport({
        plan,
        runs: 3,
        measured,
        nightly: { ...nightly, issues: { firefox: "job failure" } },
        notes: []
      })
      const row = report.split("\n").find((line) => line.startsWith("| firefox | 2.00 /"))!
      assert.isString(row)
      assert.notInclude(row, "under goal")
    })

    it("withholds the aggregate verdict when one job could not be planned", () => {
      const report = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!], removed: [], complete: false, notes: ["Listing webkit failed"] },
        runs: 3,
        measured: [measured[0]!],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      const row = report.split("\n").find((line) => line.startsWith("| **Aggregate file execution**"))!
      assert.isString(row)
      assert.notInclude(row, "under goal")
      assert.include(row, "no conclusion")
    })

    it("reports a change whose only touched call has no literal title as unavailable, not as no changes", () => {
      const source = ["it(name, () => {", "  changed()", "})"].join("\n")
      const cases: Array<Listed> = [{ job: "firefox", file: "case.ts", name: "reads" }]
      const selected = selection(new Map([["case.ts", [[2, 2]]]]), () => source, cases, cases)
      assert.deepStrictEqual(selected.targets, [])
      assert.isFalse(selected.complete)
      const body = emptyReport({ ...plan, ...selected, removed: [] })
      assert.notStrictEqual(body, noChanges(plan.head))
      assert.include(body, "Unavailable")
      assert.include(body, "`case.ts:1` has no literal title")
    })

    it("withholds goal verdicts when expected measurement invocations are missing", () => {
      const report = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!], removed: [], notes: [] },
        runs: 3,
        measured: [{ target: plan.targets[0]!, seconds: [1], outcomes: { passed: 1 }, nightly: undefined }],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      assert.notInclude(report, "under goal")
      assert.include(report, "no conclusion")
    })

    it("does not describe requested repetitions as completed measurements", () => {
      const report = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!], removed: [], notes: [] },
        runs: 3,
        measured: [{ target: plan.targets[0]!, seconds: [1], outcomes: { passed: 1 }, nightly: undefined }],
        nightly,
        notes: []
      })
      assert.include(report, "recorded 1 of 3 expected runs")
      assert.notInclude(report, "measured 3 times each")
    })

    it("withholds removed-only goal verdicts for a fractional repetition count", () => {
      const report = renderReport({
        plan: { ...plan, targets: [], notes: [] },
        runs: 1.5,
        measured: [],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      const totals = report.split("\n").filter((row) =>
        row.startsWith("| firefox |") || row.startsWith("| **Aggregate file execution**")
      )
      assert.lengthOf(totals, 2)
      for (const row of totals) assert.include(row, "no conclusion")
    })

    it("reaches goal verdicts for a removed-only job with a valid repetition count", () => {
      const report = renderReport({
        plan: { ...plan, targets: [], notes: [] },
        runs: 3,
        measured: [],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      assert.include(report, "3 runs requested per target")
      assert.notInclude(report, "measured 3 times each")
      assert.include(
        report,
        "| firefox | 0.00 / 0.00 / 0.00 | 0.50 | 1000.00 | 999.50 | under goal (1200 s elapsed) |"
      )
      assert.include(
        report,
        "| **Aggregate file execution** | 0.00 / 0.00 / 0.00 | 0.50 | 3290.00 | 3289.50 | under goal (3300 s) |"
      )
      assert.notInclude(report, "Not measured or unavailable:")
    })

    it("withholds verdicts and notes invalid repetition counts without emitting expected-run phrases", () => {
      for (const invalid of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
        const report = renderReport({
          plan: { ...plan, targets: [plan.targets[0]!], removed: [], notes: [] },
          runs: invalid,
          measured: [{ target: plan.targets[0]!, seconds: [1], outcomes: { passed: 1 }, nightly: undefined }],
          nightly: { ...nightly, issues: {} },
          notes: []
        })
        const totals = report.split("\n").filter((row) =>
          row.startsWith("| firefox | 1.00 /") || row.startsWith("| **Aggregate file execution**")
        )
        assert.lengthOf(totals, 2)
        for (const row of totals) {
          assert.include(row, "no conclusion (invalid run count)")
          assert.notInclude(row, "under goal")
        }
        assert.include(report, `invalid requested run count \`${invalid}\``)
        assert.include(report, `- Requested run count (${invalid}) is invalid; expected a positive integer.`)
        assert.notInclude(report, `measured ${invalid}`)
        assert.notInclude(report, `of ${invalid} expected`)
      }
    })

    it("rejects non-integer or non-positive repetition counts in measureCommand", () => {
      const out = mkdtempSync(join(tmpdir(), "integration-cost-measure-"))
      try {
        for (const invalid of [1.5, 0, Number.POSITIVE_INFINITY]) {
          assert.throws(
            () => measureCommand(plan, "firefox", invalid, out),
            /expected a positive integer/
          )
        }
      } finally {
        rmSync(out, { recursive: true, force: true })
      }
    })

    it.each([
      { kind: "missing", values: [] },
      { kind: "empty", values: [""] }
    ])("rejects --runs when its value is $kind", ({ values }) => {
      const out = mkdtempSync(join(tmpdir(), "integration-cost-cli-"))
      try {
        const file = join(out, "plan.json")
        writeFileSync(file, JSON.stringify({ ...plan, targets: [] }))
        assert.throws(
          () => main(["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", ...values]),
          /positive integer/
        )
      } finally {
        rmSync(out, { recursive: true, force: true })
      }
    })

    it("parses --runs in both space-separated and equals forms without defaulting explicit invalid values", () => {
      assert.strictEqual(parseRuns([]), 5)
      assert.strictEqual(parseRuns(["--plan", "plan.json", "--job", "firefox"]), 5)
      assert.strictEqual(parseRuns(["--runs", "3"]), 3)
      assert.strictEqual(parseRuns(["--runs=3"]), 3)
      assert.isTrue(Number.isNaN(parseRuns(["--runs"])))
      assert.isTrue(Number.isNaN(parseRuns(["--runs", ""])))
      assert.isTrue(Number.isNaN(parseRuns(["--runs", "   "])))
      assert.isTrue(Number.isNaN(parseRuns(["--runs="])))
      assert.isTrue(Number.isNaN(parseRuns(["--runs=   "])))
      assert.isTrue(Number.isNaN(parseRuns(["--runs", "--out", "/tmp"])))
      assert.strictEqual(parseRuns(["--runs", "1.5"]), 1.5)
      assert.strictEqual(parseRuns(["--runs", "0"]), 0)
      assert.strictEqual(parseRuns(["--runs", "-1"]), -1)
      assert.isTrue(Number.isNaN(parseRuns(["--runs", "3", "--runs"])))
      assert.strictEqual(parseRuns(["--runs", "", "--runs", "3"]), 3)
      assert.strictEqual(parseRuns(["--runs", "--runs", "3"]), 3)
      assert.isTrue(Number.isNaN(parseRuns(["--runs=3", "--runs="])))
      assert.strictEqual(parseRuns(["--runs=", "--runs=3"]), 3)
    })

    it("handles omitted, valid, invalid, and repeated --runs flags in measure CLI", () => {
      const dir = mkdtempSync(join(tmpdir(), "integration-cost-measure-cli-"))
      try {
        const file = join(dir, "plan.json")
        writeFileSync(file, JSON.stringify({ ...plan, targets: [] }))

        for (
          const [label, args] of [
            ["omitted", (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out]],
            ["space", (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "3"]],
            ["equals", (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs=3"]],
            [
              "repeated-valid-last",
              (
                out: string
              ) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "", "--runs", "3"]
            ],
            [
              "missing-before-out-then-valid",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--runs", "--out", out, "--runs=3"]
            ]
          ] as const
        ) {
          const out = join(dir, `ok-${label}`)
          main(args(out))
          assert.isTrue(existsSync(join(out, "firefox")), `expected ${label} to succeed and create job dir`)
        }

        for (
          const [label, args, pattern] of [
            [
              "blank",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "   "],
              /Invalid run count \(NaN\): expected a positive integer\./
            ],
            [
              "equals-empty",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs="],
              /Invalid run count \(NaN\): expected a positive integer\./
            ],
            [
              "equals-blank",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs=   "],
              /Invalid run count \(NaN\): expected a positive integer\./
            ],
            [
              "before-out",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--runs", "--out", out],
              /Invalid run count \(NaN\): expected a positive integer\./
            ],
            [
              "fractional",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "1.5"],
              /Invalid run count \(1\.5\): expected a positive integer\./
            ],
            [
              "zero",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "0"],
              /Invalid run count \(0\): expected a positive integer\./
            ],
            [
              "negative",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "-1"],
              /Invalid run count \(-1\): expected a positive integer\./
            ],
            [
              "repeated-missing-last",
              (out: string) => ["measure", "--plan", file, "--job", "firefox", "--out", out, "--runs", "3", "--runs"],
              /Invalid run count \(NaN\): expected a positive integer\./
            ]
          ] as const
        ) {
          const out = join(dir, `bad-${label}`)
          assert.throws(() => main(args(out)), pattern, `expected ${label} to reject`)
          assert.isFalse(existsSync(join(out, "firefox")), `expected ${label} not to create job dir`)
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("parses --runs in the report CLI without defaulting explicit missing or blank values", () => {
      const dir = mkdtempSync(join(tmpdir(), "integration-cost-report-cli-"))
      try {
        const script = fileURLToPath(new URL("../../../scripts/integration-cost.ts", import.meta.url))
        const file = join(dir, "plan.json")
        const measurements = join(dir, "measurements")
        const emptyBin = join(dir, "empty-bin")
        mkdirSync(measurements, { recursive: true })
        mkdirSync(emptyBin, { recursive: true })
        writeFileSync(file, JSON.stringify({ ...plan, pr: null }))

        const env = {
          ...process.env,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_STEP_SUMMARY: "",
          PATH: emptyBin
        }
        const runReport = (extra: Array<string>) =>
          spawnSync(
            process.execPath,
            [script, "report", "--plan", file, "--measurements", measurements, ...extra],
            { env, encoding: "utf8" }
          )

        const omitted = runReport([])
        assert.strictEqual(omitted.status, 0, omitted.stderr)
        assert.include(omitted.stdout, "5 runs requested per target")
        assert.notInclude(omitted.stdout, "invalid requested run count")
        assert.notInclude(omitted.stdout, "Requested run count")

        for (const extra of [["--runs"], ["--runs", ""], ["--runs", "   "], ["--runs="]]) {
          const result = runReport(extra)
          assert.strictEqual(result.status, 0, result.stderr)
          assert.include(result.stdout, "invalid requested run count `NaN`")
          assert.include(result.stdout, "Requested run count (NaN) is invalid; expected a positive integer.")
          assert.notInclude(result.stdout, "5 runs requested per target")
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("preserves samples and withholds goal verdicts when a repetition fails", () => {
      const report = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!], removed: [], notes: [] },
        runs: 3,
        measured: [{
          target: plan.targets[0]!,
          seconds: [1, 2],
          outcomes: { passed: 2, failed: 1 },
          nightly: undefined
        }],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      assert.include(
        report,
        "| firefox | a > one (`integration/a.ts`) | new | 1.50 | 1.00–2.00 | 2 passed, 1 failed |  |"
      )
      assert.include(
        report,
        "| firefox | 1.00 / 1.50 / 2.00 | 0.00 | 1000.00 | 1001.00–1002.00 | no conclusion (incomplete measurements) |"
      )
      assert.include(
        report,
        "| **Aggregate file execution** | 1.00 / 1.50 / 2.00 | 0.00 | 3290.00 | 3291.00–3292.00 | no conclusion (incomplete measurements) |"
      )
      assert.notInclude(report, "under goal")
      assert.notInclude(report, "Not measured or unavailable:")
    })

    it("notes missing recorded runs and marks a job partial when planned targets are absent from measured", () => {
      const missingRuns = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!], removed: [], notes: [] },
        runs: 3,
        measured: [{ target: plan.targets[0]!, seconds: [1], outcomes: { passed: 1 }, nightly: undefined }],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      assert.include(missingRuns, "Not measured or unavailable:")
      assert.include(missingRuns, "- firefox: a > one (`integration/a.ts`) recorded 1 of 3 expected runs.")
      assert.include(
        missingRuns,
        "| firefox | 1.00 / 1.00 / 1.00 | 0.00 | 1000.00 | 1001.00 | no conclusion (incomplete measurements) |"
      )

      const missingTarget = renderReport({
        plan: { ...plan, targets: [plan.targets[0]!, plan.targets[1]!], removed: [], notes: [] },
        runs: 3,
        measured: [measured[0]!],
        nightly: { ...nightly, issues: {} },
        notes: []
      })
      assert.include(
        missingTarget,
        "| firefox (partial) | 1.00 / 2.00 / 3.00 | 0.00 | 1000.00 | 1001.00–1003.00 | no conclusion (partial sum) |"
      )
      assert.include(
        missingTarget,
        "| **Aggregate file execution** (partial) | 1.00 / 2.00 / 3.00 | 0.00 | 3290.00 | 3291.00–3293.00 | no conclusion (partial sum) |"
      )
      assert.notInclude(missingTarget, "under goal")
    })

    it("says when the nightly's totals are unavailable", () => {
      const report = renderReport({
        plan,
        runs: 3,
        measured,
        nightly: undefined,
        notes: ["No measurements came back from the webkit job."]
      })
      assert.include(report, "| firefox (partial) | 2.00 / 3.00 / 4.00 | 0.00 | unavailable | — | — |")
      assert.include(report, "- No measurements came back from the webkit job.")
      assert.include(report, "last scheduled nightly's totals were unavailable")
    })
  })

  it("loads the report entry point without dependencies as its workflow job does", () => {
    const checkout = mkdtempSync(join(tmpdir(), "integration-cost-report-"))
    try {
      writeFileSync(join(checkout, "package.json"), JSON.stringify({ type: "module" }))
      for (const file of ["integration-cost.ts", "integration-budget.ts"]) {
        copyFileSync(new URL(`../../../scripts/${file}`, import.meta.url), join(checkout, file))
      }
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "--eval", "import \"./integration-cost.ts\""],
        {
          cwd: checkout,
          encoding: "utf8"
        }
      )
      assert.strictEqual(result.status, 0, result.stderr)
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })

  it("surfaces a missing parser as a load error instead of a syntax error during selection", () => {
    const checkout = mkdtempSync(join(tmpdir(), "integration-cost-parser-"))
    try {
      writeFileSync(join(checkout, "package.json"), JSON.stringify({ type: "module" }))
      for (const file of ["integration-cost.ts", "integration-budget.ts"]) {
        copyFileSync(new URL(`../../../scripts/${file}`, import.meta.url), join(checkout, file))
      }
      const env = { ...process.env, NODE_PATH: "" }
      const emptyImports = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "import { imports } from \"./integration-cost.ts\"; if (imports(\"a.ts\", \"\").length !== 0) process.exit(2)"
        ],
        { cwd: checkout, env, encoding: "utf8" }
      )
      assert.strictEqual(emptyImports.status, 0, emptyImports.stderr)
      const parseAttempt = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "import { touchedCalls } from \"./integration-cost.ts\"; touchedCalls(new Map([[\"a.ts\", [[1, 1]]]]), () => \"it('a', () => {})\")"
        ],
        { cwd: checkout, env, encoding: "utf8" }
      )
      assert.notStrictEqual(parseAttempt.status, 0)
      assert.include(parseAttempt.stderr, "rolldown/parseAst")
      const importAttempt = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          "import { imports } from \"./integration-cost.ts\"; imports(\"a.ts\", \"import './b.ts'\")"
        ],
        { cwd: checkout, env, encoding: "utf8" }
      )
      assert.notStrictEqual(importAttempt.status, 0)
      assert.include(importAttempt.stderr, "rolldown/parseAst")
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  })

  describe("the comment", () => {
    const stub = (comments: Array<{ id: number; body: string }>) => {
      const calls: Array<Array<string>> = []
      const gh = (args: Array<string>) => {
        calls.push(args)
        return args.includes("--slurp") ? JSON.stringify([comments]) : "{}"
      }
      return { calls, gh }
    }

    it("creates the marked comment when there's none", () => {
      const { calls, gh } = stub([{ id: 1, body: "unrelated" }])
      assert.strictEqual(upsertComment(gh, "o/r", 7, `${marker}\nreport`, "h"), "created")
      assert.deepStrictEqual(calls[1], [
        "api",
        "--method",
        "POST",
        "repos/o/r/issues/7/comments",
        "-f",
        `body=${marker}\nreport`
      ])
    })

    it("edits the marked comment on a later run instead of adding one", () => {
      const { calls, gh } = stub([{ id: 1, body: "unrelated" }, { id: 2, body: `${marker}\nold` }])
      assert.strictEqual(upsertComment(gh, "o/r", 7, `${marker}\nnew`, "h"), "updated")
      assert.deepStrictEqual(calls[1], [
        "api",
        "--method",
        "PATCH",
        "repos/o/r/issues/comments/2",
        "-f",
        `body=${marker}\nnew`
      ])
      assert.strictEqual(calls.length, 2)
    })

    it("reports a plan that failed as unavailable, never as no changes", () => {
      const body = unavailable("0123456789abcdef", ["Listing the webkit job's cases failed"])
      assert.isTrue(body.startsWith(marker))
      assert.include(body, "Unavailable at `0123456789ab`")
      assert.include(body, "- Listing the webkit job's cases failed")
      assert.notInclude(body, "no integration cases added")
    })

    it("without integration changes, adds nothing, and turns an earlier report into one line", () => {
      const none = stub([])
      assert.strictEqual(upsertComment(none.gh, "o/r", 7, undefined, "0123456789abcdef"), "none")
      assert.strictEqual(none.calls.length, 1)
      const earlier = stub([{ id: 2, body: `${marker}\nold` }])
      assert.strictEqual(upsertComment(earlier.gh, "o/r", 7, undefined, "0123456789abcdef"), "updated")
      assert.deepStrictEqual(earlier.calls[1]!.at(-1), `body=${noChanges("0123456789abcdef")}`)
      assert.strictEqual(noChanges("0123456789abcdef").trim().split("\n").length, 2)
    })
  })
})
