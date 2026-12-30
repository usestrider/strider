---
"@usestrider/browser": patch
---

On Firefox, `click()` and `dblclick()` no longer fail with `NS_ERROR_FAILURE` or
`NS_ERROR_XPC_SECURITY_MANAGER_VETO` when the press navigates the page or its iframe. They complete where the target
got the press. `page.mouse`, and actions with `receivesPointer` off, complete too.
