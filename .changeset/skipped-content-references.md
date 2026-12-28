---
"@usestrider/browser": minor
---

Leave content the browser skips, in a closed `<details>` or under `content-visibility: hidden`, out of the names and descriptions that `aria-labelledby`, `aria-describedby`, `aria-errormessage`, `<label>`, legends, and captions give, as the browsers do. Before, `<button aria-labelledby="a">Save</button>` with `a` in a closed `<details>` was named by the text of `a`; it's now named `Save`. A role query or assertion that used the old name no longer matches. `includeHidden` still reads it, A closed `<details>` or `content-visibility: hidden` that is itself inside `display: none` skips nothing. A table's skipped caption no longer describes it, so its `title` does.
