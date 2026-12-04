---
"@usestrider/browser": patch
---

Firefox's hidden new-tab browsers are no longer default-context pages. With new-tab preloading on, as in the stock profile or a profile of your own that keeps it, Firefox announces the `about:newtab` browser it keeps ready in each visible window as if it were a tab, though no tab holds it. Strider now checks such a context against Firefox's list of tabs before adding it, and adds it once a tab takes it, as when the window's new-tab command opens one.
