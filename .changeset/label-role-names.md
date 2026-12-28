---
"@usestrider/browser": minor
---

Leave out of a `<label>`, `<legend>`, `<caption>`, or `<figcaption>` the content of a descendant whose role takes no name from content, as Chromium does inside a label and as Strider already did inside a button. A `role="img"` icon, such as an icon font's ligature text, no longer goes into a field's name: `<label><span role="img">mail</span> Email <input></label>` is named `Email`, not `mail Email`, and an icon with a `title` gives the title instead of its text. The same holds for roles such as `group`, `alert`, and `separator`, and for MathML's `math`, so a field labelled only by a formula now has no name. A role query or name assertion that matched the old name no longer matches. Snapshots show the new names, both by default and with `snapshot({ sources: "aria" })`. Through `aria-labelledby` or `aria-describedby`, every descendant still counts.

An `<address>`, a `<details>`, an SVG group, and `role="math"` on an element other than `<math>` now count in names, as in Chromium: `<td><address>1 Main St</address></td>` is named `1 Main St`.
