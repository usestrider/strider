# Strider

This repository is Strider (`@usestrider/browser` on npm): Effect-native browser automation that speaks CDP, WebDriver
BiDi and the WebKit inspector protocol directly. It is pre-release. All three layers are built, on Chromium, Firefox
and stock WebKit, and every member the API declares is built. One declared before it is built fails as the defect
`NotBuilt`, naming itself (`src/internal/notBuilt.ts`), never as a no-op. Use `pnpm` from the repository root.

## Layout

- Design documents are at the root: `docs/design.md` (goals, principles, status), `API.md` (L2, the public API),
  `CONCEPTS.md` (L1, the native model), `PROTOCOL.md` (L0) and `CLI.md`. `QUIRKS.md` is a closed record: its entries
  stay citable (`QUIRKS.md, Q12`), but nothing is added to it.
  New findings are issues (Issues, below).
- `docs/decisions.md` holds the principles and architectural decisions, with their reasons and the alternatives
  rejected; `docs/conventions.md` holds the Effect conventions. `research/` holds the two notes on Playwright's trace
  format that the code cites.
- `packages/browser` is the published package:
  - `src/`: one module per file, exported as namespaces. `src/index.ts` and each subpath's `index.ts` are generated.
    `src/internal/` is implementation that no subpath exports, such as the protocol client, each backend's wire,
    launcher and adapter, L1's model (`model.ts`), the query engine that runs in the page (`engine.ts`), the
    event mechanism every event module shares (`events.ts`), the span helper every operation opens its span through
    (`spans.ts`), and the `strider` client and daemon (`cli/`).
  - `scenarios/`: the acceptance scenarios from API.md, type-checked as ordinary code.
  - `typetest/`: Tstyche tests of access rules, requirement channels and what crosses by value.
  - `test/`: runtime tests with `@effect/vitest`, which run anywhere (`pnpm test --run`), except
    `test/integration/`: the browser integration tests. The Linux suites run in the Nix environment that fixes
    the machine they see. `pnpm test:integration` enters it (`flake.nix`, `devShells.integration`, Linux) with nothing
    of the host's environment, and runs them: the pinned browsers (`test/integration/browsers.json`: Chromium
    155.0.8059.79, Firefox 158.0 and WebKitGTK 2.54.1's MiniBrowser for stock WebKit), fixed fonts, a MIME database
    (shared-mime-info, which WebKitGTK types a local file by), pinned software GL (Mesa llvmpipe, so WebKitGTK and
    Firefox under Xvfb render WebGL without host GPU drivers), `GSK_RENDERER=cairo` for MiniBrowser's GTK4 window
    renderer, `WEBKIT_SKIA_ENABLE_CPU_RENDERING=1` for Skia CPU page painting in WebKit while WebGL still uses
    llvmpipe, minimal GStreamer plugins (`gstreamer.out`,
    `gst-plugins-base`, `gst-plugins-good`, and `gst-libav` on `GST_PLUGIN_SYSTEM_PATH_1_0` for WebKitGTK media playback),
    UTC, `C.UTF-8`, an empty home that is deleted after, no sound card, and no
    display: the MiniBrowser, which needs one, gets an Xvfb of its own (`test/integration/stockWebKit.ts`). The Linux
    entry point rejects other environments; a browser of another version fails the tests too. Extra arguments go to Vitest
    (`pnpm test:integration packages/browser/test/integration/StockWebKitLaunched.test.ts`).
    `STRIDER_INTEGRATION_JOB=chromium` (or `firefox`, `webkit`, `other`) runs the files of one of CI's Linux jobs
    (`vitest.integration.config.ts`).
    On Apple Silicon macOS, `pnpm test:integration:macos --no-file-parallelism` downloads the separately pinned
    Chrome for Testing and Firefox builds in `test/integration/browsers.macos.json`, verifies their SHA-256 hashes,
    and runs their adapter and slice suites with exact version checks. Install Homebrew `openssl@3` first.
    `STRIDER_INTEGRATION_JOB=firefox` runs Firefox's files alone, and `chromium` all the others
    (`vitest.integration.macos.config.ts`); unset or empty, both browsers' run.
    WebKitGTK, Xvfb, Linux host settings and the other integration suites remain Linux-only. macOS traffic
    recording is refused; its fonts and display come from the host, not Nix.
    `scripts/integration-macos.md` describes the entry point and its CI job.
    `test/integration/adapter/` is the adapter conformance suite, written once and run against each backend, with
    the engine's tests; `test/integration/slice/` runs the public API through each backend's layer. WebKit's are
    stock WebKit's, the MiniBrowser launched. Where a case depends on what a backend can do, it reads the backend's
    capability table rather than its name (`slice/capabilities.ts`), checking the refusal where it can't. With
    `STRIDER_RECORD` naming an absolute directory, the integration tests record each browser's traffic for the
    drift test (`test/integration/record.ts`): `pnpm test:integration:full --no-file-parallelism`, into
    `test/fixtures/traffic/`, when a browser rolls.
  - `INDEX.md`: every declaration and member, generated and ignored. Run `pnpm index` in a source checkout;
    reference, package builds and prepack recreate it, and published packages include it.
  - `THIRD_PARTY_NOTICES.md`: the notices of what its generated code comes from, published with it. The published
    packages, like the repository, are under the MIT license (`LICENSE`), which `pnpm pack` copies into each.
- `packages/cli`: published as `@usestrider/cli`, the `strider` command to install globally: a small launcher that runs
  `@usestrider/browser`'s command on Node, or on Bun where there's no Node. It exists to list that package and
  `@effect/platform-node` as real dependencies, so a global install links them.
- `packages/scenarios`: private, never published: a comparison harness: paired Strider and Playwright
  scenarios on the integration environment's Chromium or Firefox. `pnpm scenarios` prints a run's report, and
  `pnpm scenarios:report` regenerates `RESULTS.md` from preserved measurements; `pnpm scenarios --record` visits
  the public demo sites once, live, into `.data/scenarios/`. Playwright (`playwright-core`) is this package's
  dependency alone: never import it elsewhere.
  `test/upstream/` ports selected public Playwright suites using pinned fixtures and notices in `upstream/`.
  `pnpm test:upstream` runs their Playwright baselines and Strider ports; `pnpm benchmark:upstream` records repeated
  per-case timings in `.data/upstream/runs/`; `pnpm benchmark:compare <before> <after>` compares saved generations.
  `--output` keeps a run outside the worktree. The larger diagnostic suites expose known failures; only the validated Vite
  and Astro cases also run in `pnpm test:integration`. Keep failures visible, and track findings as issues.
- `packages/tools/docs`: the JSDoc checker (vendored from Effect; don't edit it), the example check, which checks
  the guides' TypeScript too, `INDEX.md` and the API reference dataset, with what TypeScript reads in every example
  and guide block (`code.json`).
- `packages/tools/oxc`: Effect's Oxlint configuration and custom `effect/*` rules (vendored from Effect; don't edit
  them in place; project-specific adjustments go in `.oxlintrc.json`).
- `packages/tools/utils`: barrel codegen; `readme`, which writes `packages/browser/README.md` from the root's, so never
  edit that one; `clean`, which `pnpm build` runs first, so no earlier build's output is
  published; and `pack-check`, which checks what the published packages would be: each one packed, installed in a
  project of its own with only its peers, imported under Node and type-checked under `nodenext`, with its MIT
  `LICENSE`.
- `packages/tools/codegen`: protocol code generation. `protocols/<backend>/` holds the vendored spec (`source/`),
  corrections (`patches/`), our annotations (`overlay/`), and the generated `model.json` and `coverage.json`. Its
  output is `packages/browser/src/cdp/`, `packages/browser/src/bidi-protocol/`,
  `packages/browser/src/webkit-stock-protocol/` (stock WebKit's inspector, from WebKitGTK's source) and
  `packages/browser/src/webkit-automation-protocol/` (stock WebKit's Automation domain). Never edit generated files:
  change a correction or an annotation and run `pnpm codegen:protocol`. A correction says what the spec states,
  what the wire does, and the evidence. On a roll, `pnpm codegen:audit` lists the corrections the new spec has
  absorbed. `keyboards/source/` holds Unicode CLDR's keyboard layouts, which `pnpm codegen:keyboards` turns into
  `packages/browser/src/internal/keyboardLayouts.ts`. `timezones/source/` holds the IANA time zone database's
  names, which `pnpm codegen:timezones` turns into `packages/browser/src/internal/timeZones.ts`; a roll checks them
  against the pinned Firefox's list (`packages/browser/test/TimeZone.test.ts`). `devices/source/` holds Chrome DevTools' device list
  (`EmulatedDevices.ts`), which `pnpm codegen:devices` turns into `packages/browser/src/internal/deviceDescriptors.ts`,
  with the pinned Chromium's version in its user agents, so a Chromium roll reruns it. `public-suffixes/source/`
  holds the pinned Public Suffix List, which `pnpm codegen:public-suffixes` turns into
  `packages/browser/src/internal/cookiePublicSuffix.ts`. Each `source/` keeps its license beside it; a new source
  whose output is published adds its notice to `packages/browser/THIRD_PARTY_NOTICES.md`, and a roll updates it.
- `.github/workflows/`: CI. `checks.yml` runs `pnpm all`, `pnpm build` and `pnpm pack-check` on every pull
  request and every push to `main`, in the Nix environment's default shell; `integration.yml` runs the integration tests every night, and on demand for any branch, one run per branch at a time: a Linux job per browser and one for the other files, and macOS (optional on demand), which `STRIDER_INTEGRATION_JOB` splits into a Chromium and a Firefox job, keeping the log of a failed run, and on demand also measures what the branch's new and changed cases cost (`scripts/integration-cost.ts`); `docs.yml` deploys the site once a release publishes, from the commit it released, and on demand the latest release, a release tag or a `docs/*` branch (a docs hotfix: branch from the release tag, fix the guide there and on `main`, and the maintainer dispatches `docs.yml` with that branch as `ref`); `release.yml`, run by hand, publishes to npm
  the versions on `main` that npm doesn't have yet; `delete-merged-branches.yml` deletes a branch three days after its pull request merges.
  `compat.yml` is only a stub that lets GitHub dispatch the compat harness, an experimental, non-gating port of
  upstream suites that lives on the `compat-upstream-ports` branch and never runs on a schedule: dispatch it with
  `gh workflow run compat.yml --ref compat-upstream-ports`; dispatched on any other ref, it fails at once.
- `website/`: the documentation site, built as effect.website is: Astro, MDX, Expressive Code, remark and Tailwind, in
  the design `website/README.md` describes. Guides are MDX in `website/src/content/docs/`, and their TypeScript is
  type-checked as the JSDoc examples are. The API reference is rendered from the dataset `pnpm api-reference` writes,
  which isn't committed, so run `pnpm reference` before `pnpm website` (the dev server) or `pnpm website:build`.
  `website/README.md` says how it fits together.
- `.repos/`: read-only references cloned by `scripts/worktree-setup.sh`, such as Effect's sources and its
  `.agents/skills`. Never import from them.
- `.agents/skills/`: the repository's skills, which `pnpm install` links at `.claude/skills`. `review-guides`
  reviews the guides and fixes what it finds.

## Validation

Use the narrowest check that covers the change:

| Change                                                                            | Run                                                                                                                                      |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Source, scenarios or configuration                                                | `pnpm check`, `pnpm lint-fix`                                                                                                            |
| A new, renamed or removed module                                                  | `pnpm codegen`, then `pnpm check`                                                                                                        |
| Protocol corrections or annotations                                               | `pnpm codegen:protocol`, then `pnpm check` and `pnpm test --run packages/browser/test/Drift.test.ts`                                     |
| Keyboard layouts                                                                  | `pnpm codegen:keyboards`, then `pnpm test --run packages/browser/test/Keys.test.ts`                                                      |
| Time zone names                                                                   | `pnpm codegen:timezones`, then `pnpm test --run packages/browser/test/TimeZone.test.ts`                                                  |
| Public suffix rules                                                               | `pnpm codegen:public-suffixes`, then `pnpm test --run packages/browser/test/UserContextCookies.test.ts`                                  |
| Runtime behavior                                                                  | `pnpm test --run <file>`                                                                                                                 |
| The protocol client or transports                                                 | `pnpm test --run packages/browser/test/CdpConnection.test.ts packages/browser/test/ProtocolClient.test.ts`, then `pnpm test:integration` |
| A backend adapter or launcher                                                     | `pnpm test:integration`                                                                                                                  |
| The model, engine, locators or pages                                              | `pnpm test:integration packages/browser/test/integration/adapter packages/browser/test/integration/slice`                                |
| The `strider` command                                                             | `pnpm test --run packages/browser/test/Browsers.test.ts`, `pnpm test:integration packages/browser/test/integration/Cli.test.ts`          |
| Uploads or file transfer (including `setInputFiles` and the upload transfer path) | `pnpm test:integration:heavy`, in addition to the ordinary relevant checks                                                               |
| Access rules or other type behavior                                               | `pnpm test-types`                                                                                                                        |
| JSDoc text, categories or links                                                   | `pnpm jsdocs`                                                                                                                            |
| JSDoc examples                                                                    | `pnpm lint-fix`, which formats them, then `pnpm jsdocs` and `pnpm examples`                                                              |
| A guide's code                                                                    | `pnpm lint-fix`, which formats its blocks, then `pnpm examples`, then `pnpm api-reference` to link it                                    |
| The website or the reference's tools                                              | `pnpm reference`, then `pnpm website:check` and `pnpm website:build`                                                                     |
| The packages' exports, files or peers                                             | `pnpm build`, then `pnpm pack-check`                                                                                                     |
| The root `README.md`                                                              | `pnpm readme`, which writes the README npm shows from it                                                                                 |
| Before a commit that touches `src/`                                               | `pnpm all`, and `pnpm test:integration` if it touches what drives a browser                                                              |

Linux commands are serial: `pnpm test:integration` excludes the twelve large local-file upload cases;
`pnpm test:integration:heavy` opts into all twelve (32/256/600 MiB on four backends), and
`pnpm test:integration:full` runs the complete suite in one invocation. Nightly and dispatched Linux CI use the
full command for each of the four `STRIDER_INTEGRATION_JOB` selections; unset the variable for a local full-suite
run. Files run serially within each job and in local runs. macOS keeps its full selection,
whole or split by browser. Timing directories identify both command group and job (`all` locally), and snapshots record both, so combined artifacts do not overwrite.
The full report also splits measured case time/counts by group, while shared hooks/startup remain in the complete
run totals. Moving cases out of the default command does not reduce the full nightly cost.

Keep integration tests cheap: share setup only where cases do not need isolated contexts, keep a fresh scoped page
and explicit cleanup, and add cases for distinct behavior rather than needless combinations. Preserve assertions,
deadlines and normal failure tracing when measuring changes. The Linux reporter in
`packages/browser/test/integration/timingReporter.ts` prints the slowest files and cases and writes
`.data/integration-timings/<group>/<job>/timings.json` plus incremental `events.ndjson`; hosted Linux runs retain these with
`integration.log` for 14 days on success and failure. JSON is a snapshot after each completed file and at run end;
if the process is killed, it stays marked `running`, and the event log retains later collected/case results.
Its `machineSamples` sums what sampling the machine under cases that ran past 1 s cost (samples, total and longest
milliseconds) and which `/proc` files couldn't be read, leaving out an exited process's (`hostSamples.ts`;
`failureTrace.ts` says what a failed case's trace holds of them).
Files that fail collection or are never collected have null case totals and execution durations; observed case
counts may be incomplete. File errors and failed-file counts stay visible even when a failed shared fixture makes
Vitest mark its cases skipped. Case outcomes are preserved; pending cases and null durations are not passes or
zero-cost tests.
Reporter wall time excludes install, Nix/pnpm startup and the browser-lock queue. Compare it with summed file
execution and the complete hosted job duration. The agreed operating goals for the four-job Linux workflow are
**1200 seconds per complete Linux job** and **3300 seconds aggregate file execution**, including heavy coverage.
These replace the earlier 1500-second serial goal; there is no hard gate until runner variation is known.
The post-matrix Linux budget summary reports actual GitHub start-to-completion elapsed time for each job
(including setup, tests and upload, excluding pre-start queueing), and sums file execution from all four full/job
snapshots separately. It labels missing, partial, failed or mismatched evidence without an under-goal conclusion.
`scripts/integration-budget.ts` writes the report to the workflow job summary on every nightly/dispatched run.

A dispatched run (not the nightly) also measures what the branch adds, with `scripts/integration-cost.ts` (input
`cost`, on by default): it lists the cases with `vitest list` at the head and at the merge base with the open pull
request's base (or the `cost_base` input), and runs, `cost_runs` times (a positive integer, 5 by default) in each Linux job that has any,
the new files whole and the new and changed cases by their exact full names, a file at a time, reading the timing
reporter's snapshots. The planner checks changed lines under `packages/browser/test` for touched calls in files listed
at the head, including newly listed files, and in modules reached directly or transitively through relative static
imports, re-exports and dynamic `import()` calls with string literals. A case is changed when the diff touches its
`it`/`test` call (curried ones such as `it.skipIf(…)(…)` and `it.each(…)(…)` included). The planner finds the call
in the file's TypeScript syntax tree and selects it by its title and the titles of the suites it is registered in.
Fixed suite titles distinguish same-named cases in different suites in the case's own file. A suite without a literal
title may add any names, and so may the suites of a file that imports the module. Placeholders match anything only
in `each` and `for` titles. A touched call with a generated title or a parse failure in a changed, reachable file makes
selection incomplete. A deleted file's cases count as removed. It writes one comment on the pull request, marked
`<!-- integration-cost -->`, which later runs edit (and reduce to one line once nothing changes), and the same report
to the job summary. When the plan couldn't be made or
read, or it found nothing to measure but couldn't list a job's cases at both commits or select every touched case, the
comment says the cost is unavailable and why, rather than that nothing changed. The table gives each case's or file's median
and range in seconds per job, how its runs ended (only passed runs are timed), and a changed case's time in the last
scheduled nightly. The totals give what each job adds as minimum / median / maximum (a changed case counts its
measured time less its nightly time; removed cases count their nightly time against it), the last scheduled nightly's
elapsed time for the job and its aggregate file execution, and those plus the addition against 1200 s and 3300 s.
"Partial" marks a sum that leaves out a case that wasn't measured or whose nightly time is unknown; such a sum, a
total where the requested run count is invalid or fewer than the expected runs passed or were recorded, and a job whose
nightly evidence is incomplete, get "no conclusion" instead of a comparison with the goal, and so does every total when
a job's cases couldn't be listed or a touched case couldn't be selected. The list at the end says what couldn't be
measured, recorded fewer runs than expected, had an invalid requested run count, or couldn't be read. A case run alone can carry setup a full run spreads over others, so read a
small case's time as an upper bound. It never fails the run. It costs a planning job of about two minutes, and per
measured job an install, then `cost_runs` times one Vitest start and browser startup for the new files together and
one for each file with new or changed cases, plus the cases' time.
Moving work between jobs must not conceal aggregate growth; preserve all coverage.

Never run bare `pnpm test`: it starts watch mode. Report any check you couldn't run.

Run the full integration suite on CI, not on a shared machine: push the branch and dispatch it with
`gh workflow run integration.yml --ref <branch>` (add `-f macos=false` when nothing macOS-specific changed), then follow
it with `gh run watch`. Each branch runs on its own, so branches validate side by side, and the Linux jobs take about
twenty minutes. On a machine others use, run only what a change needs locally: `pnpm all`, and the integration files or
cases it touches. The full suite's timing and tight internal deadlines make two suites on one machine fail each other.
Both integration Vitest configs (`vitest.integration.config.ts` and `vitest.integration.macos.config.ts`) set
`testTimeout: 60_000` (above Strider's 30-second default operation budget, matching `@usestrider/vitest`'s guidance) so
slow CI starts do not trip Vitest's 5-second default before Strider's own `Deadline.Timeout` fires; keep explicit
internal `Deadline.within(...)` bounds short and tight in the library and tests rather than loosening them.

An integration case costs a page, and on stock WebKit a context costs a browser process, so the suites grow by rules,
not combinations. Write a case for each rule the code has, run on every backend, and a cross-product of variants only
where the browsers handle them differently. What the code decides in one place, such as a selector or a set of roles, is
one rule: sample it, don't enumerate it. A suite whose cases keep nothing in their context opens its pages in one, which
checks after each case that it still holds nothing (`slice/sharedContext.ts`), and the raw engine conformance cases
share one context per backend the same way (`adapter/engineConnection.ts`). The adapter conformance cases share one
browser per backend and block through the same fixture, each opening its pages in the shared context or in contexts of
its own, and fail where they leave a page, a context or a declaration. Both check every origin and frame partition a
page of the context committed a document at, closed or not, for `localStorage`, IndexedDB and service-worker
registrations (`storageLeft.ts`), and replace the context when they can't read one, as when an origin's root redirects
elsewhere; a raw engine case about contexts themselves opens its own (`freshPage`). Where a backend lists a context's
cookies without an open page (`cookies` is `supported`), the slice suite reads them once, after the case, and elsewhere
also exports each page's context as it closes.

The scheduled integration run guards Strider's own behavior; it doesn't measure parity with Playwright or Puppeteer. A
case belongs in it when a rule of Strider's code needs guarding, or when a bug escaped once and its fix needs a test
that keeps it fixed, and it is written as Strider's own test of that rule. A port of another project's suite stays
outside the run, and what a port finds comes in as a native test of the rule it broke, with no upstream code copied. A
case that fails only sometimes is a bug to trace, never retried or loosened; one that can't be made to pass every time
doesn't belong. The run has a budget, the operating goals above: a pull request that adds integration time says how
much (the integration cost comment above measures it), and once the run is over its goals, consolidate before adding. A ported case moves in only when it covers a rule
no existing case does, has passed ten runs in a row, and is cheap. Only the scheduled run decides a release.

Failed integration tests name their traces in `.data/integration-failures/`; CI retains them alongside
`integration.log` for 14 days. Capture details, bounds and limitations are documented at the top of
`packages/browser/test/integration/failureTrace.ts`.

## Conventions

Strider follows the Effect core team's conventions; `docs/conventions.md` records them, and API.md's Conventions
section applies them. Effect's skills in `.repos/effect/.agents/skills` are the reference.

- Modules are namespaces with short names inside (`UserContext.Options`); access levels keep full names
  (`Page.ReadonlyPage`).
- A member with nothing to configure is a value; settings are a trailing `options?: … | undefined`. A `*With`
  member takes a function, never options.
- Data that crosses a boundary is a Schema. Each module has one error, a `Schema.TaggedError` whose `reason` is a
  union of `Schema.Error` classes; reasons several modules share live in `Reason`.
- Library code uses `Effect.fnUntraced`; examples use `Effect.fn("name")`. A function that returns `Effect.gen` is a
  compile error.
- An operation runs through `src/internal/operation.ts` (`Operation.named(name, { attributes })` or
  `Operation.fn`), never `Effect.withSpan` or `Effect.fn`: it gets a record, from which its `Timeout` takes its
  phase, and its span, opened through `src/internal/spans.ts` so `SpanNameGenerator`, `TracerDisabledWhen` and the
  diagnostics preset apply to it; name its target with `browser.page.id`, `browser.context.id` or `browser.realm.id`.
  Work it leaves running, such as a handler's or a recording's, starts through `Operation.apart` or
  `Operation.detached`, never under the operation's deadline. An operation run inside another is a step of it, and a
  `Timeout` that leaves an operation is its own, so never catch a step's `Timeout` to rename it. The public
  `src/Operation.ts` gives users the same over the internal module; the library reads `Operation.Current` only
  optionally, through `Operation.record` and `Operation.current`.
- A deadline, and any wait on the browser, reads the browser's clock (`src/internal/browserClock.ts`), never the
  fiber's `Clock`, which `TestClock` replaces: a real browser's is the live clock, `Browser.layerTest`'s Effect's.
- L1 calls the adapter through `model.adapter`, which `src/internal/boundedAdapter.ts` bounds by the operation a
  call runs in, so an operation's error type includes `Deadline.Timeout`; map adapter failures with
  `Operation.fromAdapter`, which passes it through. A new adapter method is classified there as a read, a write, a
  creation or a release. Cleanup an operation runs, such as a rollback, runs through `Operation.detached`.
- Nothing implicit (principle 23): every default is stated with `@default`, and nothing hidden waits or retries.
- Generated files (sections marked `// @barrel:`, `INDEX.md`, `src/cdp/`, the protocol models) are regenerated, never edited.
- A declaration that isn't built is erased at run time, so a module must not use one as it loads, or re-export one
  under another name; `test/Modules.test.ts` loads every entry point in Node to catch it.

Every public declaration carries Effect's JSDoc contract: one paragraph that starts with what it does; then
optional **When to use** (starting "Use to", "Use when", "Use as" or "Use with"), **Details** and **Gotchas**;
then `**Example** (Title)` sections, each one `` ```ts import.meta.vitest `` fence importing from
`"@usestrider/browser"`; then `@see`, `@stability`, `@category` and `@since`, in that order. Until 1.0, `@stability`
is `unstable`, or `experimental` for what rests on an upstream proposal or an in-flight module, and `@since` is
`0.1.0`.

Choose changeset bumps using [the release policy](../.changeset/README.md#release-policy). Stability determines the
bump: `unstable` fixes and additions are patches, and breaks are minors; `experimental` changes are patches even
when breaking; stable or unclassified APIs follow strict semver. The CLI's public contracts are explicitly
`unstable`, including when their implementation lives under `internal/`. Use the highest required bump per affected
package. From 1.0, `unstable` is retired and the policy's rules from 1.0 apply: `experimental` breaks are minors, the
documented CLI is stable, and the Effect peers admit only the tested Effect minors.

JSDoc is what the API reference and editors show, so write it for someone using Strider, who has none of the design
documents. Say what a declaration does and what happens, in plain words; cite no review, principle, rule, quirk
number or section of a design document, and leave out how the API got here. A summary must read right the first
time: "The files a page downloads", not "Downloads a page starts". Words of the design's own, such as obligation,
fold, latched or navigable, become what they mean, unless they are the API's names.

A guide teaches one concept a page, and a section a reader would look for in the sidebar is a page of its own.
Before its first code, a concept gets a sentence or two that say what it is and does, as you'd explain it to a
colleague: a problem only when the concept exists to solve it, and no template, history, or scene-setting. Whatever the prose names that a reader would type is shown in a block on
the page, or linked to where it's shown. Every page follows the conventions in `website/README.md`, "Style", so
the guide reads as one. The `review-guides` skill checks all four.

## Design changes

Review and fix in a loop: find what's wrong, fix it, check again. Don't write a review up as a document or commit
one. Ask the maintainer in conversation when a change needs their decision. When the work settles a principle or an
architectural decision, state it in the layer document it belongs to, with its reasons and the alternatives rejected
in `docs/decisions.md`; what was found wrong along the way stays in the commits and the issues.
Keep the documents at even depth and never cut detail to balance them.
Playwright and other prior art are evidence of what works, not a template.

`docs/decisions.md` holds decisions, not the work behind them. Add to it only when a change settles something a
later change could reasonably reopen: a principle, an architectural choice, or a default that trades one behavior
for another. An entry is a short paragraph: the decision, why, and what was rejected. When a decision is refined,
edit its entry instead of adding another. Measurements, benchmark tables, browser builds and test evidence go in
the pull request, which the entry can cite by number (#83); the history of an investigation stays in its issue. A bug
fix, a test, or a change that follows an existing decision needs no entry.

## Pull requests

A pull request's title and description are public, for a contributor reading the change, not for its review. The
description opens with a sentence or two on what changes and for whom, then three sections: **Changes** (what the
code did before and does now, with the files, and for a fix the cause), **Tests** (the tests added or changed, the
checks run and their result, any test skipped or loosened and why, and for a performance change the figures before and
after), and **Changeset** (the bump and its text, and whether anything breaks). Nothing else: no questions or
decisions for the maintainer, no review rounds or who reviewed what, no account of the investigation, no first person,
and nothing of the tools or agents that produced it, such as a private tracker's keys, an agent's name or role, local
paths or machine names. Cite GitHub issues by number (#51). What's for the maintainer goes to them directly, in
conversation, before the pull request is opened or updated. Commit messages follow the same rule, and so do branch
names: name a branch for the change.

## Issues

Work that isn't done in the change at hand goes in an issue, never into a Markdown file: a bug you found, a browser
behaving oddly or differently from the others, a compromise in Strider it forced, a probe to run, an open question, a
follow-up. The body says what it is, where it was seen (with the browser builds), what Strider does now, and what to
reconsider or decide. Search first, and comment on an existing issue rather than filing it twice.

Issues are on GitHub. File with `gh issue create --title "…" --body "…"`, search with `gh issue list --search "…"`,
and comment with `gh issue comment 12 --body "…"`. The repository is public, so write for anyone to read.

Commits and code comments cite GitHub issues by number (`#51`). A code comment explains the behavior itself, so it
makes sense without the issue.

A test that fails only in full runs is an issue too: trace it from the protocol's messages and fix the cause, never
with a retry or a delay. Reproducing it under load (many processes beside busy loops) makes the machine unusable,
so ask the maintainer first.

Performance comparisons run through `.github/workflows/benchmarks.yml`, never on the shared desktop.
Dispatch from the driver branch with `base`, `head`, `workload` (`bench` or `scenarios`), `only`, `browser`
(currently `chromium`) and `runs` (a multiple of four from 4 to 1000), then follow `gh run watch`. See `packages/scenarios/BENCHMARKS.md` for
paired ratios, confidence intervals, recording requirements and retained failure evidence. Hosted main-against-main
variance must be measured before interpreting small differences. Local non-browser harness tests remain appropriate.
