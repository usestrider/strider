---
"@usestrider/browser": patch
---

`Emulation.clientHints` sets the user-agent client hints that describe an emulated `userAgent`: platform, platform
version, architecture, model, and whether the device is mobile. Chromium sends them with the user agent to pages and
to service and shared workers, so requests carry `Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform` and
`navigator.userAgentData` describes the device; the brands stay the browser's own. Each `Device.descriptors` entry that
Chrome DevTools gives hints for now carries them, so a context emulating `"Pixel 7"` reports an Android phone. Before,
an emulated user agent removed every client hint on Chromium.

Firefox and stock WebKit refuse the field with `Unsupported` (`emulation.clientHints`), checked after every other
field, so each device descriptor keeps the refusal it had there. `clientHints` without `userAgent` is `InvalidInput`.
A `userAgent` alone still sends no client hints on Chromium: none are derived from the user-agent string.
