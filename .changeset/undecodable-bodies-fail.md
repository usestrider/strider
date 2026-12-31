---
"@usestrider/browser": patch
---

On Firefox, reading a response body that its `Content-Encoding` can't decode now fails with `why: "failed"`, not
`"evicted"`. Other bodies Firefox won't hand over now give the reason and hint that fit them: `notCollected` where
it kept no data for the body, and `evicted` where it dropped the body to make room or refused it for another reason.
