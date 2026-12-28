---
"@usestrider/browser": minor
---

An SVG `<a>` written with the older `xlink:href` is a link, as one with `href` is, and as in Chromium: it has the `link` role and is named by its content, where it was `generic` with no name, and `role="none"` on it is ignored outside an editor. A query for the `link` role can match more elements, and one for `generic` or `none` fewer.

Inside an editor, the `title` of an SVG link with `href` in a `<text>` now counts in the name of the element around it, as in Chromium.
