---
"@usestrider/browser": minor
---

A page among a launch's `args` now opens as the browser's first tab, and the launch opens no `about:blank` tab beside
it, so `browser.pages` lists that one page instead of two. On Chromium, a page is an argument that doesn't start with
`-`; Chromium in headless mode used to exit at once when given one, refusing to open two pages, and now opens it.
Firefox reads its arguments itself, and a launch with no page opens its startup page, which the launch now sets to
`about:blank` (`browser.startup.page` and `browser.startup.homepage`) unless the profile's `user.js` or `prefs` sets it
otherwise. On WebKit, the launch used to list an empty window beside the page; it now lists the page alone.
