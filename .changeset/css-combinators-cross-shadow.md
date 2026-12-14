---
"@usestrider/browser": minor
---

A CSS locator's combinators now cross open shadow boundaries: a shadow root's top-level elements are its host's
children, so `my-host > .child` and `section .child` find `.child` in a host's shadow tree, where before they matched
nothing and the locator waited until its deadline. `+` and `~` stay among the siblings of one tree, and a combinator
inside `:is()`, `:not()`, `:has()`, or `:where()` still matches within one tree, as does a selector that names `:scope`
or `&`. A selector with a combinator can now match more elements than before, so a locator that found one element may
find several. A malformed CSS selector chained after a locator that matches nothing now fails with `InvalidInput` at
once.
