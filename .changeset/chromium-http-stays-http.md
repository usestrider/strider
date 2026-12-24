---
"@usestrider/browser": minor
---

`LaunchProfile.automation` and `LaunchProfile.concurrent` now turn off `HttpsUpgrades` and `HttpsFirstBalancedMode`,
Chromium's two automatic upgrades of a navigation to `http://` on a public host, such as `http://example.com`, into
HTTPS, which Firefox and WebKit don't make, so a route on the `http:` URL sees the request. Before, Chromium loaded
such a URL over HTTPS, so the route never saw it, and restoring a storage state's plain-HTTP origin on a public host
could write its storage into the HTTPS origin and report success. A `userDataDir` with "Always use secure connections"
saved for public sites no longer upgrades under these profiles; one with it saved for public and private sites still
does. `LaunchProfile.stock` leaves both features on.

Restoring a storage state, or exporting an entry of the context's storage history (which includes the origins of a
storage state it was given) that no open document of the same origin and partition can be read for, now fails when the
hidden page Strider opens on that origin to write or read its storage loads at another origin, naming both
URLs, instead of using the other origin's storage. `Browser.newContext` and `UserContext.exportStorageState` fail with
`BackendFailure`, and `UserContext.setStorageState` with `PartiallyApplied`. Under `LaunchProfile.stock`, a restore of
a public host's plain-HTTP origin on Chromium that used to succeed on the HTTPS origin now fails when the hidden page
loads over HTTPS; it can still succeed when the HTTPS attempt fails and Chromium falls back to HTTP, as it may offline.
