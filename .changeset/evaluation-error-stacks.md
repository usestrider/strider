---
"@usestrider/browser": patch
---

An error thrown inside an evaluation now carries its stack on Firefox and stock WebKit, written as Chromium writes it. Firefox gives the same lines and columns as Chromium; stock WebKit gives the evaluated function's frames as names alone, since it reports no position for them.
