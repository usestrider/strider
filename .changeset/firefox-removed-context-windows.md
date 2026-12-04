---
"@usestrider/browser": patch
---

On Firefox, removing a context whose pages each had a window to themselves no longer leaves a record of each page's
window behind for the rest of the session, and a window a removed context's page had reused is again kept for the next
page. Firefox answers the removal before such a page reports its end, and that record was dropped only on the report.
