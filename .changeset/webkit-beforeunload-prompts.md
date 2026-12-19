---
"@usestrider/browser": patch
---

Document that launched stock WebKit (Automation mode) never opens `beforeunload` prompts on navigation, reload, or
close because WebKit answers leave for every automated page per WebDriver. The launched stock WebKit `prompts`
capability (still `partial`) now records this limitation alongside missing dialog kind and default text, and dialog
documentation clarifies that on launched stock WebKit `alert`, `confirm`, and `prompt` dialogs arrive as
`Dialog.Unknown` while `beforeunload` prompts are never opened or reported, whereas inspector-only attachment
(`WebKit.layerAttach`) runs no Automation session and leaves dialogs blocking the page unreported.
