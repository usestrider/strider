---
"@usestrider/browser": minor
---

`exportStorageState` exports every origin the context has seen, not only those of documents still open: an origin a
page navigated away from, a closed page's origin, a removed cross-site frame's partition, and the origins of the
`storageState` the context started from. A state imported into a new context now exports back before any page opens;
before, it exported with no origins, and a login origin navigated away from was dropped while its cookies stayed. An
origin with no document open is read from a page the export opens in the context and closes before it returns, so the
context's `pages` briefly list it. An origin that holds no `localStorage`, IndexedDB, or private files is left out,
where before an open one was listed with empty storage.

Every context Strider creates records its origins from creation, and a context it controls later, such as the
browser's default, from when control begins, starting with the documents it has open then, until the last control
of it ends. `storageStateTracking` now only enables `setStorageState`.

On Chromium and Firefox, a frame on the page's own site below a cross-site frame has storage of its own; it is now
exported as a partition on that site with `crossSiteAncestor: true`, where before the page's own storage was read in
its place, and `setStorageState` and `storageState` restore it there. Stock WebKit keys that frame's storage as the site's own, so
there a state with such a partition now fails `newContext` and `setStorageState` with `Incompatible` before anything
changes.
