---
"@usestrider/browser": minor
---

Name an `option` by its label, as Chromium does, instead of by what it renders: its `label` attribute when that isn't empty, else its text as written. CSS `text-transform`, `::before` and `::after` content, an image's `alt`, and the names of elements inside the option no longer go into its name, hidden text inside it does, and non-breaking spaces are kept, also where a `<select>` gives its chosen options to another element's name. A role query or name assertion that matched the old name no longer does: `<option label="Small">S</option>` is now named `Small`, not `S`, and a snapshot shows that name without listing `S`.
