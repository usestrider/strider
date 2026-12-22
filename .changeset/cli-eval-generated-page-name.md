---
"@usestrider/browser": patch
---

`strider eval` and `strider page viewport` accept a page's generated name, such as `p1` for a popup or a `page new` without `--name`, as every other page command does. They failed with `PageNotFound` (exit code 16), because they looked the page up as a segment's `CurrentSession.page` does, which takes only names given to a page. That lookup still refuses generated names.

`strider export test` now declares a page that only `eval` used, such as a popup, and waits for it as it does for a page any other command used. The placeholder it writes for an evaluation names the page the evaluation ran on: `// TODO strider eval on p2: …`. Source text and file paths are still left out.
