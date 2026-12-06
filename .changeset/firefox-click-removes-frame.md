---
"@usestrider/browser": patch
---

On Firefox, input on an element in an iframe that its own handler removes, as a `mousedown` or `click` listener that
removes the frame, now succeeds instead of failing with a backend error for the discarded frame, when Firefox reports
the frame's removal before it answers the input. Input after the frame's removal is skipped, and buttons and keys the
input released are released on the page.
