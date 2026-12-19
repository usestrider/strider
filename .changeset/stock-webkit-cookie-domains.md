---
"@usestrider/browser": minor
---

Preserve host-only cookie domains on stock WebKit, so a cookie for `localhost` stays on that host and valid `__Host-` cookies are stored. Removal uses each matching cookie's exact name, domain, and path. Attached contexts can set cookies for domains their pages have yet to visit.

Stock WebKit now returns `Unsupported` (`cookies.nameless`) when setting an empty-name cookie, restoring a storage state that contains one, or removing a cookie match that includes one. This also applies to empty-name cookies previously accepted on IP addresses or same-host attached pages. Use named cookies and omit empty-name cookies from saved states before restoring them on stock WebKit.

Clearing the cookie jar also removes empty-name cookies set by pages.
