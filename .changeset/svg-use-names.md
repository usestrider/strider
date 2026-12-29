---
"@usestrider/browser": minor
---

Name an element by what an SVG `<use>` inside it draws, as Chromium does: an icon button drawn from a sprite's `<symbol>` with a `<title>` or text now has that name, where it had none.

Names change where such an icon isn't hidden with `aria-hidden`: beside text it now adds its symbol's title, so `Save` can become `tip Save`, and a button with a `title` attribute and such an icon is named by the icon's title instead. A role query or name assertion that matched the old name can stop matching.
