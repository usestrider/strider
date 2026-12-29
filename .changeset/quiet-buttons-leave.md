---
"@usestrider/browser": patch
---

On Chromium, when an action in a cross-site iframe runs past its deadline and the iframe is then removed, crashes, or
loads another document, the next action no longer sends a `mouseup` to whatever is under that point, such as the parent
page. Nor does it where the deadline passed during the release and the iframe was then hidden or moved: the release
goes to the iframe. A `mouse.hold` cut short before its press no longer takes the next click. Chromium no longer
releases a key or button that Strider never pressed, or repeats a release that Chromium confirmed.
