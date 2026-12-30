---
"@usestrider/browser": patch
---

On Chromium, a key press now always completes when the pressed key's own `keydown` closes its page, as in `press` and `page.keyboard.press`, and `pressSequentially` does when its last character's closes it. It sometimes failed with `TargetGone`, though the page got the key. A page that closes on an earlier modifier, dead key, or character still fails the call.
