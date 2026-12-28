---
"@usestrider/browser": minor
---

Name an element by the text drawn in an `<svg>` inside it, as Chromium does: `<button><svg><text>word</text></svg></button>` is now named `word`, where it had no name. A role query or name assertion that matched the old name can stop matching. An `<svg>` marked as an image, with `role="img"`, `image`, `graphics-document`, or `graphics-symbol`, still adds no text.

These names change too:

- An element whose first known role is `image`, `graphics-document`, or `graphics-symbol` keeps its content out of its own name, so `<h3 role="image">word</h3>` has none. An `aria-labelledby` or label that reaches it still reads the content.
- When a button or a native label gets its name from its contents, a blank SVG shape or group can supply its `title` attribute. Plain empty `<text>` and `<tspan>` elements don't, so `<label><svg><text title="attr"></text></svg><input></label>` no longer names the input `attr`. An `aria-labelledby` or `aria-describedby` reference can still use that tooltip.
- An SVG `<title>` of only white space names its element, leaving the name blank.
- Firefox no longer joins the words of separate SVG `<text>` elements.
- Names and snapshot text no longer read the `::before` or `::after` content a stylesheet gives an SVG element other than a `<foreignObject>`, which no browser draws. Names also no longer take CSS `content` with alternative text (`content: "a" / "alt"`), set on such an element itself, in place of its children.
