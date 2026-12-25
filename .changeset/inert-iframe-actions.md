---
"@usestrider/browser": minor
---

An action now treats the content of an inert iframe as inert: one under the `inert` attribute, or outside the open
modal dialog of the page that embeds it, same-origin or cross-site. With its `notInert` check on, a `click`, `fill`,
`press`, or other action there waits and times out as `Inert` or `BlockedByModal`. Before, `fill` could type into a
form behind a modal dialog on Chromium and WebKit, Firefox failed with a focus error, and a click reported that
another element covered the target.

An action or expectation blocked by its iframe, as when the iframe is hidden or inert, no longer times out without
what it saw in the frame when little time is left.
