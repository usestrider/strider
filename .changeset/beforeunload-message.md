---
"@usestrider/browser": minor
---

A `Dialog.BeforeUnload` now has a `message`, the text the browser reports for the prompt: empty on Chromium, and
Firefox's fixed sentence. It is the browser's own, not the text a page's `beforeunload` listener sets.

This breaks values without it: a `Dialog.BeforeUnload` built or decoded without `message` no longer matches
`Dialog.Dialog`, and neither do the `BeforeUnload` entries of dialog histories saved with
`Subscription.History(Dialog.Dialog)`. Add `message: ""` to such values.
