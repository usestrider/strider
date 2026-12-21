# Changesets

Each change to a published package comes with a changeset: run `pnpm changeset`, choose the bump, and describe the
change for users. Private tools under `packages/tools` don't need one.

## Release policy

Choose the bump from the stability of the affected API and the released version of the affected package: the 0.x
rules below apply until that package releases 1.0, and the [rules from 1.0](#from-10) after.

Changesets does not infer these bumps from JSDoc; the author chooses the bump and review checks it against this policy.
Documentation-only changes, tests and refactors that preserve public behavior do not need a changeset.

### Before 1.0

Follow [Effect's stability policy](https://github.com/Effect-TS/effect/blob/main/.agents/skills/changesets/authoring.md):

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

These outputs are open: a `minor` may add a case, provided the existing cases keep their meaning, and its release
note names the case.

- The error-reason union of each stable module, such as `Page.ErrorReason` and `NetworkRequest.RequestErrorReason`,
  and `Target.CloseReason`.
- Literal fields labelled open one by one, starting with `NetworkRequest.BodyUnavailable.why` and
  `NetworkResponse.BodyUnavailable.why`.

Callers keep a fallback for unknown values, such as a default branch that propagates the original error, rather than
an exhaustive match. Every other union and literal field in a stable output is closed: adding an output case to it is
a `major`. On any union, removing or renaming a case, changing its required payload, or changing what a case promises
is a stable break. Accepting a new input case that changes no output is a `minor`.

#### Effect versions

The `effect` and `@effect/platform-node` peers of `@usestrider/browser` and `@usestrider/vitest`, and the
`@usestrider/cli` dependencies on them, are bounded to the Effect minors Strider is tested on, as `~4.2.1`. Some
stable signatures use Effect types that Effect marks unstable, which Effect may change in a minor.

- A Strider `minor` may admit a newer Effect minor once every combination the peers allow is tested. Prefer widening
  (`~4.2.1 || ~4.3.0`) when one artifact works on both, so users can take the two upgrades separately; otherwise
  move to the new minor.
- A Strider `minor` may drop an older Effect minor. Its release note says what to upgrade and which native Effect
  types changed.
- A `patch` never changes the range.
- Changing Strider's own stable services, semantics or types outside the native Effect types is still a `major`.

#### Browsers, runtimes and tools

- Each release supports the browser builds it was tested on, published per backend and platform. A `minor` may move
  to newer builds or raise the oldest supported one, with a release note naming the old and new builds. A `patch`
  keeps every build its minor line supports. Ending support for a backend or platform is a `major`.
- Raising the minimum Vitest, Node, or TypeScript version, or narrowing the `@usestrider/browser` peer of a stable
  `@usestrider/vitest`, is a `major`. Widening one to a newly verified version is a `minor`.

#### Telemetry

Documented span names under the default naming policy (`Locator.click`), span attributes (keys, types, meanings, and
redaction, such as `browser.page.id`, `url.full`, and `error.type`), events such as `browser.url.malformed`, and
`Browser.TraceProtocolCommands` with its `browser.protocol.method` and `browser.protocol.id` attributes are stable.
Adding an attribute or event is a `minor`; renaming, removing or changing the meaning of one is a `major`.
Undocumented diagnostic spans and fields, and raw protocol messages, are not covered.

#### The CLI

The documented `strider` command is stable, whether it runs through `@usestrider/cli` or the browser package's bin.
[CLI.md](../CLI.md#compatibility-from-10) lists what the contract covers; the daemon's private methods and files
are not part of it.

#### Deprecation and removal

1. Deprecate a stable API in a generally available `minor`, and keep it working. Mark it `@deprecated` in JSDoc, or
   with the equivalent label in CLI help and format docs. A CLI warning goes to stderr, never into a machine-readable
   stream or the exit code.
2. The changelog, the reference or CLI guide, and an upgrade guide name the exact import, member, flag, command, or
   format; the release that deprecated it; why; and the earliest release that may remove it. They give the
   replacement with an example, or what to do instead; for saved data, the conversion steps and how to check the
   result.
3. Remove or change it only in a later `major`, at least 180 days after the first generally available release that
   carries both the notice and a migration path. A 0.x release, a prerelease, or an issue does not start that clock.
4. The removing major's release notes repeat the migration. Where possible, it still reads the old saved format and
   offers an explicit migration step.

A security exposure, or a browser or dependency that removes what a stable contract needs, may shorten or waive the
180 days, but only in a `major`: an expedited major, with notice when feasible. First try a compatible fix or an
upstream one. Its release notes name the affected API, versions, and configurations; why the window was
shortened; and the migration or mitigation.

#### Support for the previous major

When a major reaches general availability, the previous major's final minor gets at least 180 days of security and
critical data-loss fixes, as patches. The new major's release publishes that line and its end date. Other fixes and
features go to the current major only.

#### Release candidates

Release candidates publish on a prerelease dist-tag, such as `1.0.0-rc.1`, which freezes the stable API and the
published support requirements. Between candidates, ship compatible fixes and documentation corrections; changing a
frozen contract, a minimum, or an experimental signature needs a release-blocking reason, the maintainer's
approval, and a new candidate. General availability comes at least 21 days after the first candidate, or after the
latest one that changed a frozen contract, whichever is later. A prerelease starts no deprecation clock.

## Versioning

`@usestrider/browser` keeps its version in `src/internal/version.ts` too, generated from its `package.json`, so the
library knows it without reading a file. After `pnpm changeset version` bumps the version, run `pnpm codegen` and
commit the regenerated file; `pnpm check` and `packages/browser/test/Network.test.ts` fail until it matches.
