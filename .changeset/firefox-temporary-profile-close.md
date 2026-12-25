---
"@usestrider/browser": patch
---

Closing the layer of a Firefox launched on a temporary profile is faster: Strider now stops it with a signal, where it asked Firefox to quit and waited for it to save a profile that was then deleted. A Firefox launched in a `userDataDir` still quits by itself. To have one on a temporary profile quit by itself too, run `browser.close` before the layer closes.
