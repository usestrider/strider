---
"@usestrider/browser": patch
---

A click on a Firefox page with iframes no longer waits about 40 ms for the second of two answers: Firefox holds an answer written straight after another until the first is acknowledged, so the guards a click puts on and takes off the page's documents are now asked for one after another there, for at most 40 ms in all.
