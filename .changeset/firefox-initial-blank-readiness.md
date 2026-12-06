---
"@usestrider/browser": patch
---

Firefox: a popup or new page at its initial `about:blank`, and a page that had loaded before Strider connected, now report their document's readiness. Firefox sends no navigation or load events for a top-level page's initial `about:blank`, and a page that had loaded before Strider connected sent its events before Strider was listening, so their status stayed `loading`. The `readyState` of every page's and frame's first document is now read as it is first seen.
