---
"@usestrider/browser": minor
---

`Emulation.clientHints` sets the user-agent client hints that describe an emulated `userAgent`: platform, platform
version, architecture, model, and whether the device is mobile. On Chromium, a page's requests carry
`Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform` to match, and `navigator.userAgentData` describes the device in pages and
in service and shared workers; the brands stay the browser's own. Chromium sends no `Sec-CH-UA` headers on a worker's
requests, emulated or not. Each `Device.descriptors` entry that Chrome DevTools gives hints for now carries them, so a
context emulating `"Pixel 7"` reports an Android phone. Before, an emulated user agent removed every client hint on
Chromium.

Firefox and stock WebKit refuse the field with `Unsupported` (`emulation.clientHints`), checked after every other
field, so each device descriptor keeps the refusal it had there. `clientHints` without `userAgent` is `InvalidInput`.
A `userAgent` alone still sends no client hints on Chromium: none are derived from the user-agent string.

On Chromium, a context with a locale and no user agent, or one whose last user-agent override was removed, sent no
client hints: Strider sent Chromium's default user agent as an override, which drops them. It now clears the
user-agent override instead, so Chromium's own user agent and client hints apply, with the locale's `Accept-Language`.

This breaks a call on Firefox and stock WebKit that spreads a device descriptor that now carries `clientHints` and
overrides its touch and viewport, such as
`emulate({ ...Device.descriptors["Pixel 7"], touch: false, viewport: { width: 412, height: 915 } })`: it was
accepted, and is now refused with `Unsupported` (`emulation.clientHints`). To keep applying the rest there, leave
`clientHints` out: `const { clientHints, ...rest } = Device.descriptors["Pixel 7"]`, then `emulate({ ...rest, … })`.
