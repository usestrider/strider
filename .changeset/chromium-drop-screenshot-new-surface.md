---
"@usestrider/browser": minor
"@usestrider/cli": minor
---

Chromium's default `LaunchProfile.automation` and `LaunchProfile.concurrent` profiles no longer enable
`CDPScreenshotNewSurface`, so launched browsers use Chromium's default screenshot path instead. Enabling
`CDPScreenshotNewSurface` can trigger upstream Chromium bug 590196353, causing `Page.captureScreenshot` to fail with
an empty image when the compositor frame sink or first frame is not ready yet. Callers who want the opt-in
new-surface path can pass `--enable-features=CDPScreenshotNewSurface` in `args` (or
`--browser-arg=--enable-features=CDPScreenshotNewSurface` in the CLI). `LaunchProfile.stock`, independently
constructed custom profiles, and attached browsers are unchanged.
