---
"@usestrider/browser": patch
---

`NetworkConnection.closed` now completes on Chromium and stock WebKit for a WebSocket the browser reports that is
still open as its page navigates away, removes or navigates its cross-site iframe, or terminates its worker. On
Chromium, an EventSource's `closed` now completes too, as its request ends or its page leaves it.
