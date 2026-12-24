---
"@usestrider/browser": minor
---

`LaunchProfile.automation` and `LaunchProfile.concurrent` now turn off `HttpsUpgrades` and `HttpsFirstBalancedMode`,
Chromium's two automatic upgrades of a navigation to `http://` on a public host, such as `http://example.com`, into
HTTPS, which Firefox and WebKit don't make, so a route on the `http:` URL sees the request. Before, Chromium loaded such
a URL over HTTPS, so the route never saw it, and restoring a storage state's plain-HTTP origin on a public host could
write its storage into the HTTPS origin and report success. The "Always use secure connections" setting for public
sites, saved in a `userDataDir`, is ignored. The setting for public and private sites, or Google's Advanced Protection,
can still require HTTPS. `LaunchProfile.stock` keeps the browser's own defaults, which differ by build.

Restoring a storage state, or exporting an entry of the context's storage history (which includes the origins of a
storage state it was given) that no open document of the same origin and partition can be read for, now fails when the
hidden page Strider opens on that origin to write or read its storage loads at another origin, naming both URLs, instead
of using the other origin's storage. `Browser.newContext` and `UserContext.exportStorageState` fail with
`BackendFailure`, and `UserContext.setStorageState` with `PartiallyApplied`. `LaunchProfile.stock` keeps the browser's
own defaults, which differ by build. Restoring or exporting a storage state's plain-HTTP origin on a public host fails
there when Chromium loads Strider's hidden page for it over HTTPS. If the HTTPS attempt fails, Chromium can fall back to
HTTP, and it succeeds; with `HttpsFirstBalancedMode` on, Chromium can block the page instead, and it fails. A restore
that used to succeed on the HTTPS origin now fails.
