---
"@usestrider/browser": minor
---

Land locator actions, `page.mouse` input, and element screenshots in iframes that are scaled, rotated, skewed, or zoomed. They were aimed by adding each iframe's content-box origin, so an action timed out, input landed elsewhere, or a screenshot took the wrong area. Firefox's `boundingBox` now reads through 2D transforms of a frame too, where it failed as `Unsupported`.

Breaking on Firefox: a frame that perspective or preserved 3D depth takes out of its plane, or on a motion path with an automatic angle over a shape other than `path()`, can't be mapped, so an action on an element in it now times out, `page.mouse` input into it where it is cross-site, or into a cross-site frame in it, fails as `Unsupported`, and an element screenshot in it fails. A click that happened to land in such a frame before no longer does.
