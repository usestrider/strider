---
"@usestrider/browser": patch
---

The capability entries and refusals for reading or fulfilling a response at the response phase now say what the browser
answers: Firefox's `network.getData` doesn't answer for a paused response until it's continued, Firefox refuses
`network.provideResponse`'s body and status there as an unsupported operation, and stock WebKit's
`Network.getResponseBody` has no content for a response paused there.
