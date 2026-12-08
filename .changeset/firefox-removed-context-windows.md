---
"@usestrider/browser": patch
---

On Firefox, removing a context no longer leaves behind the record of each window its pages had to themselves. Firefox
answers the removal before such a page reports its end, and the record was dropped only when the page reported it.
Window bookkeeping now holds whichever of the two comes first. Rebuilding the model after lost events also forgets the
blank tabs that keep idle windows open when they have closed, so a new page no longer opens beside a tab that is gone.
