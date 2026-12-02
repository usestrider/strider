---
"@usestrider/browser": patch
---

On Firefox, a failed navigation now ends once Firefox has finished it (its error page commits, it reports the
failure, or its command fails) rather than as soon as its document request fails. A `goto` right after a failed
`goto` no longer races the error page Firefox was still loading, which could take the new navigation's place and
leave its `goto` waiting until its deadline. If a `goto` that overlaps a failed one still loses that race, it now
fails with the error instead of timing out.
