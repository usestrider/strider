---
"@usestrider/browser": patch
---

Locator operations, `page.evaluate`, `frame.evaluate`, storage, tags, and text insertion no longer ask a browser again and again when it reports a document gone that the page still shows. They wait for the document to change or the page to close; a navigation starting or ending, or a new script environment in the same document, also resumes the operation. At the deadline the `Timeout` says the document was reported gone and nothing replaced it.
