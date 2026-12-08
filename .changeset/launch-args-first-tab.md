---
"@usestrider/browser": minor
---

A page among a launch's `args` now opens as the browser's first tab, and the launch opens no `about:blank` tab beside
it, so `browser.pages` lists that one page instead of two. On Chromium with `startupWindow: true`, a page is an argument that doesn't
start with `-`; Chromium in headless mode used to exit at once when given one, refusing to open two pages, and now
opens it.
Firefox reads its arguments itself, and a launch with no page opens its startup page, which the launch now makes
`about:blank` by writing `browser.startup.page` `0` and `browser.startup.homepage` `"about:blank"`, unless the profile's
`prefs.js` or `user.js` sets either one already, so a kept profile's session restore or home page stays; the
launch's `prefs` set them over both. On WebKit, the launch used to list an empty window beside the page; it now lists
the page alone, and closes the window each later context's browser process opens for the page.
