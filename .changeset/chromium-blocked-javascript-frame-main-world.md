---
"@usestrider/browser": patch
---

On Chromium, evaluating in the main world of an iframe whose `javascript:` source the page's Content-Security-Policy
blocks returns instead of waiting until its deadline. Chromium makes a child frame's main world only when something
first uses it, and in such a frame nothing had; Strider now has Chromium make it, without running script in the page.
