---
"@usestrider/browser": patch
---

The new capability `network.responseBody.textBytes` says whether a textual response's body, such as JavaScript or
HTML, is read as the bytes the server sent. Chromium has it. Firefox and WebKit hand over such a body as the text they
decoded, so bytes that aren't valid text in its encoding aren't returned exactly, nor embedded in a HAR as base64:
Firefox gives a body that isn't valid UTF-8 as Latin-1 text, and WebKit replaces invalid bytes and drops a byte-order
mark. The body readers' and `Har.record`'s documentation say so.
