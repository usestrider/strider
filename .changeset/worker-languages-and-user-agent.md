---
"@usestrider/browser": patch
---

On Chromium, a page's dedicated workers now take its emulated locale: their `navigator.languages` and the
`accept-language` header of their requests follow `emulate({ locale })`, from the moment they start and again when a
declaration is added or removed while they run. A dedicated worker already running keeps the `navigator.userAgent` it
started with. Two capability entries record how far an emulated user agent reaches workers:
`emulation.userAgent.sharedWorkers`, partial on Chromium, whose shared and service workers keep the browser's own
`navigator.userAgent` though their requests send the emulated one; and `emulation.userAgent.dedicatedWorkerRequests`,
unsupported on Firefox, whose dedicated workers' requests send the browser's own `user-agent` header.
