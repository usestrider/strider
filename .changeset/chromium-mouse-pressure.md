---
"@usestrider/browser": patch
---

On Chromium, the pointer events Strider's mouse fires now report `pressure` 0.5 while a button is held, as Firefox
and WebKit do, instead of 0.
