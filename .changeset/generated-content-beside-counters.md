---
"@usestrider/browser": minor
---

Keep the strings and quote marks of a `::before` or `::after` that also holds a `counter()`, an image, or a quote keyword, in names and snapshot text, as Chromium does. Before, the whole pseudo-element was left out, and `<q>` had no quote marks. A `name` matched with `exact: true` or an anchored regular expression can stop matching where a page numbers its headings with CSS or uses `<q>`: with `h2::before { content: counter(n) ". " }`, `<h2>Intro</h2>` is now named `. Intro`, not `Intro`, and `<h2>The <q>best</q> one</h2>` is now named `The “best” one`, not `The best one`. A string `name` matches by substring, so it still finds the first, but one that spans an inserted mark, such as `The best one`, no longer matches.

The `::before` and `::after` of an element that isn't rendered, as in a `display: none` subtree, no longer go into a name, as in Chromium: where `aria-labelledby` names a `hidden` element, or a query or assertion uses `includeHidden`, its generated strings are left out.
