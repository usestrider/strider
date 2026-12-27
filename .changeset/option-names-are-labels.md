---
"@usestrider/browser": minor
---

Name an `option` by its label, as Chromium does, instead of by what it renders: its `label` attribute when that isn't empty, else its text as written. CSS `text-transform`, `::before` and `::after` content, an image's `alt`, and the names of elements inside the option no longer go into its name, hidden text inside it does, and non-breaking spaces are kept, also where a `<select>` gives its chosen options to another element's name. A role query or name assertion that matched the old name no longer does: `<option label="Small">S</option>` is now named `Small`, not `S`, and an option with neither a label nor text takes its `title`. A snapshot reads a `label` where it read the option's text, so it no longer lists `S`, and drops the label only when it's the option's only child and repeats its name. Stock WebKit shows an option's text outside a `<select>`, so a snapshot reads the text there.
