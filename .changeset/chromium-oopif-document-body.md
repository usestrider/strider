---
"@usestrider/browser": patch
---

On Chromium, a cross-site iframe's document body can be read, decoded, and streamed. Chromium moves a frame's document request between sessions as the frame changes process: it starts the request on the parent page's session and finishes it on the iframe's own once that iframe's target attaches, or the reverse when the iframe navigates back to its parent's site. Strider kept the request on the session it started on, so a body read waited until its deadline. The request now follows the frame to the session that ends it, and a body stream of a frame's document starts once the document has committed, when the session that has the body can answer for it. An iframe removed while its document loads ends that document's request as aborted, so a stream of its body ends.
