---
"@usestrider/browser": minor
---

Leave a ruby annotation out of names, as Chromium does. The content of an `<rt>` with no role no longer goes into the name of a button, link, heading, or cell around it, or into the name a `<label>`, `<legend>`, or `<caption>` gives, so `<button><ruby>漢字<rt>かんじ</rt></ruby></button>` is named `漢字`. Nor do the parentheses in an `<rp>` that a page displays, and spaces at the ends of a `<ruby>` or `<rt>` no longer reach outside it. A role query or name assertion that included the annotation no longer matches. Through `aria-labelledby` or `aria-describedby`, the annotation still counts.

Snapshots change too. With `snapshot({ sources: "aria" })`, a button or heading whose name leaves a reading out now has its full text, reading included, under it. `<button><ruby>漢字<rt>かんじ</rt></ruby></button>` reads:

```yaml
- button "漢字" [ref=e1]:
  - text: "漢字 かんじ"
```

The default snapshot already showed the reading there, as the text of a `generic` node, and now shows it as that node's name: `- generic "かんじ" [ref=e1]`.
