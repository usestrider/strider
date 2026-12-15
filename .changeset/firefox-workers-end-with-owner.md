---
"@usestrider/browser": patch
---

On Firefox, a dedicated worker ends when the page, frame, or worker that started it does, so it leaves `page.workers` and its `closed` completes. Firefox can omit the worker's own end, as when a cross-site frame is removed or a page goes to another site while the worker's script loads, and the worker stayed listed and open.
