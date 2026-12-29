---
"@usestrider/browser": minor
---

Uppercase Greek text in names on Firefox as Chromium does: `<h2 lang="el" style="text-transform: uppercase">μάιος</h2>` is now named `ΜΑΪΟΣ`, not `ΜΆΙΟΣ`. Accents and breathings are dropped, an iota subscript is written as `Ι`, and a lone accented eta keeps its tonos. A locator or expectation that matched the old name exactly no longer matches it.
