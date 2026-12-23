---
"@usestrider/browser": minor
---

`LaunchProfile.automation` and `LaunchProfile.concurrent` now turn off Chromium's `HttpsUpgrades`, so a navigation to
`http://` on a public host, such as `http://example.com`, stays on HTTP, as in Firefox and WebKit, and a route on its
`http:` URL answers it. Before, Chromium loaded such a URL over HTTPS, so the route never saw the request, and
restoring a storage state's plain-HTTP origin on a public host wrote its storage into the HTTPS origin and reported
success. `LaunchProfile.stock` leaves the feature on.

Restoring or exporting a storage state now fails when the hidden page Strider opens on an origin to write or read its
storage loads at another origin, naming both URLs, instead of using the other origin's storage. `Browser.newContext`
fails with `BackendFailure`, and `UserContext.setStorageState` with `PartiallyApplied`. Under `LaunchProfile.stock`,
a restore of a public host's plain-HTTP origin on Chromium that used to succeed on the HTTPS origin now fails.
