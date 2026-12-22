# Changesets

Each change to a published package comes with a changeset: run `pnpm changeset`, choose the bump, and describe the
change for users. Private tools under `packages/tools` don't need one.

## Release policy

Choose the bump from the stability of the affected API and the released version of the affected package: the 0.x
rules below apply until that package releases 1.0, and the [rules from 1.0](#from-10) after.

Changesets does not infer these bumps from JSDoc; the author chooses the bump and review checks it against this policy.
Documentation-only changes, tests and refactors that preserve public behavior do not need a changeset.

### Before 1.0

Follow
[Effect's stability policy](https://github.com/Effect-TS/effect/blob/main/.agents/skills/changesets/authoring.md):

- `stable`, or no stability classification: compatible fixes are `patch`, compatible additions are `minor`, and
  breaking changes are `major`.
- `unstable`: compatible fixes and additions are `patch`; breaking changes are `minor`.
- `experimental`: fixes, additions and breaking changes are all `patch`.

A breaking change requires previously valid consumer code, configuration or data to change to keep compiling or
behaving according to its previous contract. Check types and runtime behavior, including defaults, errors, resource
lifetimes and persisted data. For each directly affected published package, use the highest bump its changes require.

Public TypeScript APIs declare their classification with `@stability`. Until 1.0, Strider uses `unstable` or
`experimental`, as described in [the conventions](../docs/conventions.md#the-jsdoc-contract). The `strider` CLI is
explicitly `unstable`, including its commands, flags, output formats, exit codes and saved session/state formats.
This classification applies to the CLI implementation in `@usestrider/browser` and the `@usestrider/cli` launcher.
Source location under `internal/` does not make a user-facing CLI change internal.

### From 1.0

From 1.0, published declarations are `stable` or `experimental`; `unstable` is retired. A module or importable
declaration states its classification, and a member that differs from its module carries its own tag. A declaration
left unclassified is `stable`.

| Affected API                                      | Compatible fix | Compatible addition | Breaking change |
| ------------------------------------------------- | -------------- | ------------------- | --------------- |
| `stable`, unclassified, or the documented CLI     | `patch`        | `minor`             | `major`         |
| `experimental`                                    | `patch`        | `minor`             | `minor`         |

- An experimental break may also ship in a major that carries other breaks. It needs no notice window, but its
  release note says what changed and what to use instead, and an experimental contract stays compatible within a
  patch line.
- Moving an `experimental` API to `stable` with its contract unchanged is a `minor`. Moving a `stable` API to
  `experimental` removes a guarantee, so it is a stable break: a `major`, after the deprecation notice below.
- What counts: TypeScript types and runtime exports, defaults, error tags and categories, resource lifetimes,
  configuration, CLI protocols, supported input data, and saved artifacts. A change that makes a supported consumer
  alter its code, configuration, or data is breaking, even when an upstream or generated dependency caused it. A fix
  restores the documented contract.
- A shared dependency's break counts in every package that exposes it: a stable command break is a `major` in both
  `@usestrider/browser` and `@usestrider/cli`, and an experimental protocol break in the library alone is a `minor`
  of `@usestrider/browser`.

#### Open outputs

An output union or literal field is open only when its reference and index entry carry the open label. A `minor`
may add a case to an open one, provided the existing cases keep their meaning, and its release note names the case.
These are labelled open before 1.0:

- The error-reason union of each stable module, such as `Page.ErrorReason` and `NetworkRequest.RequestErrorReason`,
  and `Target.CloseReason`.
- Literal fields labelled one by one, starting with `NetworkRequest.BodyUnavailable.why` and
  `NetworkResponse.BodyUnavailable.why`.

Callers keep a fallback for unknown values, such as a default branch that propagates the original error, rather than
an exhaustive match. A union or literal field in a stable output without the open label is closed, including one in
the categories above that wasn't labelled: adding an output case to it is a `major`, with the notice below. On a
stable output union, removing or renaming a case, changing its required payload, or changing what a case promises is
a stable break. Accepting a new input case is a `minor` when no output changes, existing callers, exhaustive handlers
included, keep working, and encoded formats and their decoders keep their guarantees.

#### Effect versions

`@usestrider/browser`'s `effect` peer and optional `@effect/platform-node` peer, `@usestrider/vitest`'s `effect` peer,
and `@usestrider/cli`'s dependencies on both are bounded to the Effect minors Strider is tested on, as `~4.2.1`. Some
stable signatures use Effect types that Effect marks unstable, which Effect may change in a minor.

- A Strider `minor` may admit a newer Effect minor once every combination the peers allow is tested. Prefer widening
  (`~4.2.1 || ~4.3.0`) when one artifact works on both, so users can take the two upgrades separately; otherwise
  move to the new minor. Its release note names the Effect minor it admits.
- A Strider `minor` may drop an older Effect minor. Its release note says what to upgrade and which native Effect
  types changed.
- If an Effect patch the range admits breaks a stable import or contract, first seek an upstream or compatible fix;
  if none is possible, exclude that Effect version through an expedited major (Deprecation and removal, below).
- A `patch` never changes the range.
- Changing Strider's own stable services, semantics or types outside the native Effect types is still a `major`.

#### Browsers, runtimes and tools

- Before `1.0.0-rc.1`, each package publishes its supported Effect, `@effect/platform-node`, Vitest, Node,
  TypeScript, and browser versions, verified: browser builds by backend, channel where one applies, and operating
  system.
- Each release supports the browser builds it was tested on, published per backend and platform. A `minor` may move
  to newer builds or raise the oldest supported one, with a release note naming the old and new builds. A `patch`
  keeps every build its minor line supports. Ending support for a backend or platform is a `major`.
- Raising the minimum Vitest, Node, or TypeScript version, dropping a supported version of one, or narrowing the
  `@usestrider/browser` peer of a stable `@usestrider/vitest`, is a `major`. Widening one to a newly verified version is
  a `minor`.

#### Telemetry

Documented span names under the default naming policy (`Locator.click`), span attributes (keys, types, meanings, and
redaction, such as `browser.page.id`, `url.full`, and `error.type`), events such as `browser.url.malformed`, and
`Browser.TraceProtocolCommands` are stable. That switch's contract includes its default, off, and the child span it
opens per protocol command when on, named for the backend's actual method, with its `browser.protocol.method` and
`browser.protocol.id` attributes. Adding an attribute or event is a `minor` only when existing consumers keep working
and every redaction and privacy promise holds: an attribute that discloses a value documented as redacted is a break.
Renaming, removing, or changing the meaning of one is a `major`.
Undocumented diagnostic spans and fields, and raw protocol messages, are not covered.

#### The CLI

The documented `strider` command is stable, whether it runs through `@usestrider/cli` or the browser package's bin.
[CLI.md](../CLI.md#compatibility-from-10) lists what the contract covers; the daemon's private methods and files
are not part of it.

#### Deprecation and removal

1. Deprecate a stable API in a generally available `minor`, and keep it working. Mark it `@deprecated` in JSDoc, or
   with the equivalent label in CLI help and format docs. A CLI warning goes to stderr, never into a machine-readable
   stream or the exit code.
2. The changelog and release notes, the reference or CLI guide, and an upgrade guide name the exact import, member,
   flag, command, or format; the release that deprecated it; why; and the earliest release that may remove it. They give
   the replacement with an example, or what to do instead; for saved data, the conversion steps, what the conversion
   preserves, and how to check the result before switching.
3. Remove or change it only in a later `major`, at least 180 days after the first generally available release that
   carries both the notice and a migration path. A 0.x release, a prerelease, or an issue does not start that clock.
4. The removing major's release notes repeat the migration. Where possible, it still reads the old saved format and
   offers an explicit migration step, and a release makes the migration available before the new major first reads
   the saved data.

An urgent security exposure, or a browser or other upstream dependency that removes or breaks something a stable
contract needs, so that the contract can't be kept on a supported combination, may shorten or waive the 180 days, but
only in a `major`: an expedited major, with notice when feasible. First try a compatible mitigation, such as a
documented capability refusal, or a compatible or upstream fix. At release, the changelog, release notes, reference
or CLI guide, and upgrade guide name the affected API, versions, and configurations, and any known working versions;
why the window was shortened; the migration or mitigation and upgrade steps; and the support status. Under a security
embargo, the advisory and the safe upgrade publish with the fix. Users are never asked to keep running unsafe
behavior through a notice period.

#### Support for the previous major

When a major reaches general availability, the previous major's final minor gets at least 180 days of security and
critical data-loss fixes, as patches. The new major's release publishes that line, what it covers, and its end date.
When no compatible backport is possible, publish the affected versions, the available mitigation, and the supported
upgrade path, under the expedited rule above. Other fixes and features go to the current major only; after the window,
fixes come from a supported major.

#### Release candidates

Release candidates, such as version `1.0.0-rc.1`, publish under a prerelease dist-tag such as `next`, never `latest`.
The first candidate freezes the stable API and the support requirements published before it, verified as above. Between
candidates, ship compatible fixes and documentation corrections; changing a frozen contract, a minimum, or an
experimental signature needs a release-blocking reason and the maintainer's approval, and a new candidate that publishes
the changed contracts, the migration steps, and the compatible package pairings. Every fix ships in a candidate before
general availability, never first in it. General availability comes at least 21 days after the first candidate, or after
the latest one that changed a frozen contract, whichever is later. A prerelease starts no deprecation clock and enters
no ordinary peer range.

## Versioning

`@usestrider/browser` keeps its version in `src/internal/version.ts` too, generated from its `package.json`, so the
library knows it without reading a file. `@usestrider/vitest` keeps the Browser version it was built and tested with
in `src/internal/testedBrowser.ts`, generated from Browser's `package.json`, and records failure traces only on a
Browser with that version's major and minor and not lower. After `pnpm changeset version` bumps Browser's version,
run `pnpm codegen` and commit both regenerated files, `packages/browser/src/internal/version.ts` and
`packages/vitest/src/internal/testedBrowser.ts`. `pnpm check` verifies both generated files, and
`packages/browser/test/Network.test.ts` also checks Browser's version.
