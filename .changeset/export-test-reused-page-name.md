---
"@usestrider/browser": patch
---

`strider export test` declares a page that takes the name a closed page freed under a variable of its own. When a
page renamed to a name such as `p2` closed and the session gave `p2` to a later popup, the export used the closed
page's `p2` for the popup's statements and never declared it. The session now records where a page closes or is
released, and the export declares the later page where it declares any page no command opened, under its own
variable: in that case, in the placeholder of the `eval` that opened the popup, as `p2_2`. A command acting on the
closed page as it closed keeps its variable. A closed popup that no
statement named while it was open is no longer declared, or left to a placeholder, because a later page took its name.
