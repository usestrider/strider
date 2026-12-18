---
"@usestrider/browser": patch
---

On Firefox, a request answered with HTTP credentials now reports one request and its final response, as on Chromium,
instead of the 401 or 407 challenge and then the response to the retry on the same hop. A `NetworkResponse.next`
subscription with a body decoder, which took the challenge and never got its body, now gets the authenticated
response's body. Because Firefox BiDi does not indicate whether Firefox will retry a challenged 401 or 407, one that
Firefox declines without prompting (such as `fetch` with `credentials: "omit"`) is reported once its body ends, the
request fails, or its page closes.
