---
"@usestrider/browser": patch
---

`NetworkConnection.closed` now completes with `NetworkConnectionClosed` for a WebSocket the browser reports that is
still open as its page navigates away or removes or navigates its cross-site iframe, or as its worker ends, on Chromium and stock
WebKit. On Chromium, an EventSource's `closed` now completes too, when its request ends or its page leaves it.
