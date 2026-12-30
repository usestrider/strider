---
"@usestrider/browser": patch
---

On Chromium, an HTML drag that is cut short while ending is now finished. An `Escape` interrupted while the page
handles `dragleave` cancels the drag before the next input, where later mouse and key input was silently lost, and a
mouse release interrupted while entering its target still drops when it is sent again.
