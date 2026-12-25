---
"@usestrider/browser": patch
---

When the browser has stopped answering, closing a scope with several pages whose contexts stay open now takes about
60 s in all, with the default budget, not 30 s for each page. A finalizer added between two of those pages may then run
before the later page has ended. A close or removal that got no reply now warns that `the browser didn't answer the
command`, not that it refused it. On Firefox, closing a page no longer waits for the blank tab that another page's close
is opening to keep its window. Nor can one of those blank tabs still show up as a page, or a new page be opened beside
one that has closed, after Strider rereads Firefox's list of tabs.
