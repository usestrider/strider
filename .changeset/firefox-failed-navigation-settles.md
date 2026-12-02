---
"@usestrider/browser": patch
---

On Firefox, a navigation started by `goto` or `reload` whose document request fails while Firefox hasn't yet
answered the command now ends once Firefox has finished it (its error page commits, it reports the failure, or it
answers the command) rather than as soon as the request fails. One whose command was already answered still ends at
the failed request.
A `goto` right after a failed `goto` no longer races the error page Firefox was still loading, which could take the
new navigation's place and leave its `goto` waiting until its deadline. If a `goto` that overlaps a failed one still
loses that race, it now fails with the error instead of timing out. Navigations the page starts, such as a clicked
link, still end as soon as their document request fails.
