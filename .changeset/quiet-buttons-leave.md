---
"@usestrider/browser": patch
---

On Chromium, when an action in a cross-site iframe runs past its deadline and the iframe is then removed, crashes, or
loads another document, the next action no longer sends a `mouseup` to whatever is under that point, such as the parent
page. Nor does it where the deadline passed during the release and the iframe was then hidden or moved: the release
goes to the iframe. An action cut short before it pressed the button or a key no longer releases it afterward, nor releases again one
whose release the browser had answered. A `mouse.hold` cut short before its press no longer takes the next click.
