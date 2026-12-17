---
"@usestrider/browser": minor
---

A page among a launch's `args` now opens as the browser's first tab, and the launch opens no `about:blank` tab beside
it, so `browser.pages` lists that one page instead of two. On Chromium, a page is an argument that doesn't start with
`-`: with `startupWindow: true`, Chromium opens it in place of `about:blank` (headless Chromium used to exit at once
when given one, refusing to open two pages); with `startupWindow: false` (the default), a page among `args` or a custom
launch profile's `args` fails the launch with `InvalidInput` before Chromium starts, saying to set
`startupWindow: true`. Firefox reads its arguments itself, and a launch with no page opens its startup page, which the
launch now makes `about:blank` by writing `browser.startup.page` `0` and `browser.startup.homepage` `"about:blank"`,
unless the profile's `prefs.js` or `user.js` sets either one already, so a kept profile's session restore or home page
stays; the launch's `prefs` set them over both, and closing the browser (or the next launch after a kill) takes the
written startup preferences back from a kept profile with the launch's other preferences. On WebKit, the launch used to
list an empty window beside the page; it now lists the page alone, and closes the window each later context's browser
process opens for the page.
