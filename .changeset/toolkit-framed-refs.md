---
"@usestrider/browser": patch
---

The agent toolkit and the `strider` command accept a snapshot ref for an element inside a frame, such as `f2e3`. The
toolkit's ref check accepted only refs like `e12`, so a framed ref was read as a locator string and refused with
`InvalidInput`. `strider export test` writes a framed ref's locator inside the frame of its iframe, and an iframe's own
ref as that iframe, which it used to export as a `getByRole("iframe")` query that matched nothing. The test finds the
iframe in a fresh snapshot by its place among the snapshot's iframes, so it counts them as the recording did. An
iframe inserted, removed, or reordered before it changes that place.
