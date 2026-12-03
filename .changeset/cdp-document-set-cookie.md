---
"@usestrider/browser": patch
---

On Chromium, a document's response keeps the headers the network received, `Set-Cookie` among them, when the
browser reports them after the document commits. The document's commit and its navigation's end now wait for that
response, which comes before them as before, instead of reporting it without them.
