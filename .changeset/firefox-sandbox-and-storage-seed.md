---
"@usestrider/browser": patch
---

Fix Firefox WebDriver BiDi sandbox realm correlation across cross-process iframe swaps and aborted navigations so live utility sandboxes are not stranded pending behind late or unrelated realms, and speed up storage-state export, import, and replacement by resolving partitioned seed frames directly from the frame model and reusing a single seed page and page-scoped route.
