---
"@usestrider/browser": patch
---

`strider export test` gives each page a variable of its own for as long as the page, even when a later page takes the
name a closed page freed. The export identified pages by name, so a later page under a closed page's name, such as
`p2`, could share the closed page's variable or be declared twice, and a command that ran on a page while another took
its name could be written against the wrong page. The session now records which page each command named by the page's
id, taken as the command starts, and the export declares the later page under its own variable, `p2_2`, while every
statement keeps the variable of the page it ran on. A popup seen after the command it is attributed to is now declared
from that command even when its name belonged to another page in between, instead of being left to a placeholder.
