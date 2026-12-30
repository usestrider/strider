---
"@usestrider/browser": patch
---

On Firefox, `page.keyboard` now reaches a focused element in an iframe of another site; its keys went to the page's own
document. A key held there is released in that iframe even where the focus has moved since.
