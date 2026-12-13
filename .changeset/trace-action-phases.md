---
"@usestrider/browser": patch
---

A trace now captures each action in the three phases Playwright's trace viewer shows: before it, as it writes its
first input, and after it. With `screenshots: "perAction"`, an action has a screenshot in each phase, named
`screenshots/<callId>-<phase>.png`, and a navigation, which writes no input, has one before and one after; a
page-associated expectation keeps its one screenshot after. With `domSnapshots: true`, an action has a DOM snapshot
at its input too, with its target marked, and `Page.screenshot` has snapshots before and after it. Before, an action
had one screenshot, after it, and no capture at its input, so the viewer's Before and Action tabs were empty.

The capture at an action's input runs before the input is sent, for actions whose input is a native write and for
those the page's engine applies, such as `selectOption` and `focus`. It can't be interrupted, and adds at most about
seven seconds to the action for each recording: the target's lookup within a second, the frames' snapshots within
five seconds together, and the screenshot within a second.

The failure traces of `@usestrider/vitest`, which turn on both `screenshots: "perAction"` and `domSnapshots` by
default, capture these phases too.
