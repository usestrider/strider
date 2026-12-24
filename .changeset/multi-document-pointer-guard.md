---
"@usestrider/browser": patch
---

Guarded pointer actions (`receivesPointer` enabled) now also arm lightweight stray-document guards in other live,
non-navigating documents on pages with frames, stopping and retrying clicks diverted into a sibling, parent, or child
document after the last check instead of letting another frame handle them. The frame the target itself shows at the
action point, such as an `iframe` being clicked, and the frames nested in it are not guarded.
