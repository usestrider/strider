---
"@usestrider/browser": patch
---

Fix a Firefox read or other script call failing with `can't access property "context" of null` while iframes are being removed. Firefox throws this before the script runs, and Strider now sends the call again however Firefox words the error, as it already did for one of the two wordings.
