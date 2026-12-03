---
"@usestrider/browser": patch
---

On Chromium, a document's response keeps the headers the network received, `Set-Cookie` among them, when the
browser reports them after the document commits. The document's commit and its navigation's end now wait for that
response, which comes before them as before, instead of reporting it without them. They wait no longer than the
response's load, frame, session, or page lasts, and a download's response doesn't wait.
