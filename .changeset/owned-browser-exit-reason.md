---
"@usestrider/browser": patch
---

Report `BrowserClosed` when a launched browser exits with a code and `BrowserCrashed` when it exits by signal. On unexpected connection loss, wait up to 50 ms if the exit status is still unknown, then report `ConnectionLost` if it remains unknown. Independent stock WebKit contexts report their own MiniBrowser's reason to held targets while the main browser stays connected.
