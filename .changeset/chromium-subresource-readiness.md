---
"@usestrider/browser": patch
---

On Chromium, navigation waits for document readiness after publishing subresource responses the browser
reported for that document before the readiness event. An immediate response history read can now see those
responses, including revalidated stylesheets whose received headers arrive after `load`.
