---
"@usestrider/browser": patch
---

The agent toolkit and the `strider` command accept a snapshot ref for an element inside a frame, such as `f2e3`. The
toolkit's ref check accepted only refs like `e12`, so a framed ref was read as a locator string and refused with
`InvalidInput`. `strider export test` writes a framed ref's locator inside `frame(…)` for each iframe between the page
and its element, each found by its place among its document's iframes.
