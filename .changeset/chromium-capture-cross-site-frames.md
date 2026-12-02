---
"@usestrider/browser": patch
---

Document that on Chromium a screenshot shows an iframe from another site as that iframe last drew, so a change made in it just before the capture, including the capture's `style`, masks, and hidden caret, can be missing from the image.
