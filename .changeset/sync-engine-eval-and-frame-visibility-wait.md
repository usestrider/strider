---
"@usestrider/browser": patch
---

Evaluate synchronous internal engine calls (`Engine.element`, `Engine.install`, and direct `document.title` reads) with `awaitPromise: false`, avoiding unnecessary handle settlement and `script.disown` round trips over WebDriver BiDi when resolving iframes and elements.

Wake embedded expectations and actions promptly when an initially hidden or transparent ancestor iframe becomes visible mid-round by watching the outermost blocking ancestor iframe via `frameVisibility` instead of spinning inside the child document until the round cap expires.
