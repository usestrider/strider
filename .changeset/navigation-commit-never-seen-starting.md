---
"@usestrider/browser": patch
---

A navigation no longer fails as superseded, or reports another load's document as its own, when the browser commits
a load whose start Strider didn't see, as a tab's own first load can right after attaching to a running browser.
That load is reported as a navigation of its own: it doesn't end the navigations in flight, and a `goto` to the same
URL waits for its own commit. This applies on Chromium, Firefox, and WebKit. On WebKit, which loads `about:blank` with
no request to start it, a `goto` to an `about:` URL still ends when a page of that URL commits.
