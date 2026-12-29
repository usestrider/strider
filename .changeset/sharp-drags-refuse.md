---
"@usestrider/browser": patch
---

`dragTo` with a target that matches several elements, or whose selector is invalid, now fails at once with the error `click` gives, naming the target's locator, instead of timing out with "Nothing matched the locator". Other errors from checking the target, such as `PromptBlocking`, are no longer reported that way either. A target that matches nothing yet is still waited for.
