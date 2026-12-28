---
"@usestrider/browser": patch
---

A click on a Firefox page with iframes usually no longer waits about 40 ms for an answer Firefox held back: the guards a click puts on and takes off the page's documents are now asked for one after another there. Arming and removal each take turns for at most 40 ms, after which what is left is sent together and can still be held back, as on a page with many iframes. A press that a guard in another document stopped, or saw land, still counts when that document ends before its guard is taken off.

A double-click on Firefox whose first click replaces or navigates the target's iframe is no longer sent again when a press is then stopped in another document, which gave the page three clicks in place of one.

In every browser, a release that reaches the target without its press no longer counts as a delivered click. When another document stopped the press, the gesture is sent again, where the action used to report success with no click.
