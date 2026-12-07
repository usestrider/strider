---
"@usestrider/browser": patch
---

Firefox's hidden new-tab browsers are no longer default-context pages. With new-tab preloading on, as in the stock profile or a profile of your own that keeps it, Firefox announces the `about:newtab` browser it keeps ready in each visible window as if it were a tab, though no tab holds it. Strider now checks each new blank or new-tab context in the default context against Firefox's list of tabs before adding it as a page, with what happened in it meanwhile, so a blank tab opened outside Strider is a page one round trip later. A tab that takes the preloaded browser, as Firefox's new-tab command opens, is added once Firefox preloads the window's next browser, which it does at once, or once the tab navigates; otherwise only at the next resync of the browser's pages.
