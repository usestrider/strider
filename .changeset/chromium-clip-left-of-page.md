---
"@usestrider/browser": minor
---

On Chromium, a screenshot clip or element that starts left of the page now shows that part of the page, with the
page's background color left of it. It showed whatever the page was scrolled to, and ignored the clip's `scale`. Where
such a clip also reaches onto the page, the image is joined on a canvas, and one too large for that (more than 65535
pixels a side or 16384 × 16384 in all) now fails with `InvalidInput`.

To migrate, re-record the Chromium baselines of clips and elements that start left of the page.
