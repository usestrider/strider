---
"@usestrider/browser": minor
---

On Chromium and Firefox, a page among a launch's `args` now opens as the browser's first tab, and the launch adds no
`about:blank` tab beside it, so `browser.pages` lists that one page instead of two. On Chromium, a page is an argument
that doesn't start with `-`; on Firefox, Firefox reads its arguments itself, and a launch with no page opens its
startup page, which the launch now sets to `about:blank` (`browser.startup.page` and `browser.startup.homepage`)
unless the profile's `user.js` or `prefs` sets it otherwise. Chromium in headless mode used to exit at once when given
a page, refusing to open two; it now opens the page.
