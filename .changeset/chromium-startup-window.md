---
"@usestrider/browser": minor
---

Launch Chromium without its startup window by default. `Chromium.LaunchOptions` gains `startupWindow`, `false` by default: the launch passes `--no-startup-window`, starts with no page, and is about 125 ms faster to its first page. `browser.defaultContext.pages` is empty at launch, and the default context's session cookies are cleared when its last page closes while the browser runs.

To keep the old behavior, launch with `startupWindow: true`, which opens the first tab in the default context as before; otherwise open a page first with `Browser.newPage`. `startupWindow: true` with `--no-startup-window` in `args` fails with `InvalidInput` before the browser starts. The `strider` command keeps the first tab. Creating a Chromium context also sends one download command fewer.
