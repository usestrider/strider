---
"@usestrider/browser": patch
---

On Firefox, a `goto` that starts while the previous page's certificate or network error page is still loading now
commits its own page instead of failing with the previous navigation's error. Firefox can commit that error page
under the new navigation's identity before committing the new page; the error page is now the failed navigation's
document.
