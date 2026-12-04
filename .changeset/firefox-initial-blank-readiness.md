---
"@usestrider/browser": patch
---

Firefox: a popup or new page at its initial `about:blank`, a frame's initial `about:blank`, and a page open before Strider connected now report their document's readiness. Firefox sends no navigation or load events for those documents, so their status stayed `loading`; the document's `readyState` is now read as it is first seen.
