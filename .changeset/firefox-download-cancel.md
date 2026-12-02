---
"@usestrider/browser": patch
---

`Download.cancel` now cancels a download in progress on a Firefox launched with `Firefox.LaunchOptions.allowSystemAccess`, through Firefox's own download list: the download ends `Canceled` and Firefox removes its partial file. A download Strider can't pick out as exactly one in that list, by its page, URL, start time, and the context's downloads folder, fails with `BackendFailure` and nothing is canceled. Without the option, `cancel` still fails with `Unsupported` on Firefox, now with a hint naming the option.
