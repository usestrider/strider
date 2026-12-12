---
"@usestrider/browser": patch
---

A trace now captures each action in the three phases Playwright's trace viewer shows: before it, as it writes its
first input, and after it. With `screenshots: "perAction"`, an action has a screenshot in each phase, named
`screenshots/<callId>-<phase>.png`, and a navigation, which writes no input, has one before and one after; a
page-associated expectation keeps its one screenshot after. With `domSnapshots: true`, an action has a DOM snapshot
at its input too, with its target marked, and `Page.screenshot` has snapshots before and after it. Before, an action
had one screenshot, after it, and no capture at its input, so the viewer's Before and Action tabs were empty.
