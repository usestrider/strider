---
"@usestrider/browser": patch
---

Report a dedicated worker's script response on Chromium. Chromium sends the script's request on the page's session and its response, data, and end on the worker's own, under the same request id, so the response, its body, and the request's end were never reported, and `NetworkResponse.next` for the script waited until its deadline. A redirect of the script, which Chromium announces only in the headers the network received, is now reported as its own hop, with its response.
