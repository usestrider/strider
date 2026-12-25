---
"@usestrider/browser": patch
---

Launch Firefox a little sooner: the `automation` and `concurrent` profiles turn off some startup work of Firefox's experiment loader (targeting telemetry, schema checks of experiment definitions, and the enrollment database that profiles share). Whether experiments and rollouts enroll is unchanged.
