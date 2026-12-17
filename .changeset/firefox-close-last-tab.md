---
"@usestrider/browser": patch
---

On Firefox, closing the browser's last tab, such as a launched browser's first tab or the last tab of a browser Strider attached to, now closes it. Firefox answers the close of its last tab with success and keeps the tab, so `page.close()` waited out its deadline; Strider now opens a hidden blank tab first, which the next new page reuses.
