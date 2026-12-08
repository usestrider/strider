---
"@usestrider/browser": patch
---

A snapshot's refs in a frame keep their prefix while the frame's document lives. The prefix (`f2` in `f2e3`) was the
frame's place in each snapshot, so removing an earlier iframe renamed a later frame's refs, and after a frame
navigated, a ref kept from its old document named an element of the new one. The page now numbers each frame
document the first time a snapshot reaches it and never gives that number again, so a kept ref still names its
element, or fails with `StaleRef` once its document is gone. Rebuilding a document's ref table, which leaves its refs
stale, gives the frame a new number too. A snapshot of a locator inside a frame now prefixes its refs as the page's
snapshot does, rather than leaving them unprefixed. An exported test's unnamed password query in a frame finds the
frame by its iframe's place among the snapshot's iframes, counted depth-first whether or not the frame shows any
element, as before, rather than by the ref's prefix, and matches only that frame's own document.
