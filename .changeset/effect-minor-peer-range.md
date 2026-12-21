---
"@usestrider/browser": minor
"@usestrider/vitest": minor
"@usestrider/cli": minor
---

Accept only the Effect minor Strider is tested on: the `effect` and `@effect/platform-node` peers of `@usestrider/browser`, the `effect` peer of `@usestrider/vitest`, and the CLI's dependencies on both move from `^4.2.1` to `~4.2.1`. Effect may change its unstable APIs, which some of Strider's signatures use, in a minor release, so a later Effect minor is admitted by a Strider minor once it has been tested. Effect 4.2.1 and later 4.2 patches satisfy the range.
