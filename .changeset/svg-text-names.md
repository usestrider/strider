---
"@usestrider/browser": minor
---

Name an element by the text drawn in an `<svg>` inside it, as Chromium does: `<button><svg><text>word</text></svg></button>` is now named `word`. An `<svg>` marked as an image, with `role="img"`, `image`, `graphics-document`, or `graphics-symbol`, still adds no text, and neither does any other element marked `image`, `graphics-document`, or `graphics-symbol`. An SVG `<title>` of only white space now names its element, leaving the name blank, and Firefox no longer joins the words of separate SVG `<text>` elements. A role query or name assertion that matched the old name can stop matching.
