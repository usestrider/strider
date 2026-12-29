---
"@usestrider/browser": patch
---

On Chromium, when an action in a cross-site iframe runs past its deadline and the iframe is then removed, crashes, or
loads another document, the next action no longer sends a `mouseup` to whatever is under that point, such as the parent
page. An action cut short before it pressed the button no longer releases one afterward.
