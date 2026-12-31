---
"@usestrider/browser": patch
---

On Firefox, reading a response body that its `Content-Encoding` can't decode now fails with `why: "failed"`, not
`"evicted"`. Other bodies Firefox won't hand over now give the reason and hint that fit them: `notCollected` where
nothing was collecting the page's bodies, and `evicted` where Firefox dropped the body to make room.
