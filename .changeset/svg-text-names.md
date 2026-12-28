---
"@usestrider/browser": minor
---

Name an element by the text drawn in an `<svg>` inside it, as Chromium does: `<button><svg><text>word</text></svg></button>` is now named `word`. An `<svg>` marked as an image, with `role="img"`, `image`, `graphics-document`, or `graphics-symbol`, still adds no text. Any element whose first known role is `image`, `graphics-document`, or `graphics-symbol` now keeps its content out of its own name too, so `<h3 role="image">word</h3>` has none, though an `aria-labelledby` or label that reaches it still reads the content. An SVG element with a `title` attribute and only blank content inside another element gives that title. An SVG `<title>` of only white space now names its element, leaving the name blank, and Firefox no longer joins the words of separate SVG `<text>` elements. A role query or name assertion that matched the old name can stop matching.
