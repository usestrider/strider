---
"@usestrider/browser": patch
---

Fix clicks and other actions timing out when animation frames are slow. A covered target is now scrolled straight to an alignment that uncovers it, when there is one, and a target that hasn't been still for long enough yet keeps its count from one round of checks to the next.
