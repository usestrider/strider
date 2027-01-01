---
"@usestrider/browser": patch
---

On Firefox, a page function whose promise rejects now fails with `EvaluationThrown` where it could fail with an
unrecognized protocol error ("Missing stack, unable to build exceptionDetails"). Such an error has no stack.
