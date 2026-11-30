---
"@usestrider/browser": patch
---

Add `Page.collectGarbage`, which runs a full garbage collection in every frame of a page, so a test can check that something the page dropped is no longer reachable. Chromium collects in each process that holds a frame of the page and stock WebKit in the page's process. On Firefox the page calls `TestUtils.gc()`, which Firefox exposes only with the pref `dom.testing.testutils.enabled`: every Firefox Strider launches now sets it, so pages there can see a `TestUtils` global, and the call fails with `Unsupported` where a frame of the page has no `TestUtils`: in a Firefox started without the pref, or where the page's script removed the global.
