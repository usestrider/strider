/**
 * Chromium 155.0.8059.79's traffic for a page created in a new context and navigated with
 * \`goto({ waitUntil: "load" })\`, recorded by an integration run: the client's side of the connection, in order, with
 * the milliseconds since its first message. \`sent\` marks a command the client wrote, \`message\` what the browser
 * sent, and \`reply\` the command a reply answers. It ends at the navigated document's load.
 */
export default [
  {
    "at": 0,
    "sent": "Target.createBrowserContext"
  },
  {
    "at": 21,
    "message": {
      "id": 1617,
      "result": {
        "browserContextId": "4FFE19F52822CE4CFE64662D951545EB"
      }
    },
    "reply": "Target.createBrowserContext"
  },
  {
    "at": 22,
    "sent": "Browser.setDownloadBehavior"
  },
  {
    "at": 23,
    "message": {
      "id": 1618,
      "result": {}
    },
    "reply": "Browser.setDownloadBehavior"
  },
  {
    "at": 24,
    "sent": "Browser.setDownloadBehavior"
  },
  {
    "at": 25,
    "message": {
      "id": 1619,
      "result": {}
    },
    "reply": "Browser.setDownloadBehavior"
  },
  {
    "at": 26,
    "sent": "Target.createTarget"
  },
  {
    "at": 59,
    "message": {
      "method": "Target.attachedToTarget",
      "params": {
        "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD",
        "targetInfo": {
          "targetId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
          "type": "page",
          "title": "",
          "url": "about:blank",
          "attached": true,
          "canAccessOpener": false,
          "browserContextId": "4FFE19F52822CE4CFE64662D951545EB"
        },
        "waitingForDebugger": true
      }
    }
  },
  {
    "at": 60,
    "sent": "Page.enable"
  },
  {
    "at": 60,
    "sent": "Page.setLifecycleEventsEnabled"
  },
  {
    "at": 60,
    "sent": "Network.enable"
  },
  {
    "at": 60,
    "sent": "Page.getFrameTree"
  },
  {
    "at": 60,
    "sent": "Runtime.enable"
  },
  {
    "at": 60,
    "sent": "Log.enable"
  },
  {
    "at": 60,
    "sent": "Target.setAutoAttach"
  },
  {
    "at": 60,
    "sent": "Fetch.enable"
  },
  {
    "at": 60,
    "sent": "Page.setInterceptFileChooserDialog"
  },
  {
    "at": 60,
    "sent": "Runtime.runIfWaitingForDebugger"
  },
  {
    "at": 66,
    "message": {
      "id": 1620,
      "result": {
        "targetId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
      }
    },
    "reply": "Target.createTarget"
  },
  {
    "at": 73,
    "message": {
      "id": 1628,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Fetch.enable"
  },
  {
    "at": 107,
    "message": {
      "method": "Network.policyUpdated",
      "params": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 112,
    "message": {
      "method": "Page.frameStoppedLoading",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "id": 1621,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Page.enable"
  },
  {
    "at": 116,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "6D940BC1135CCC9E3533072467D83B82",
        "name": "commit",
        "timestamp": 615.096777
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "6D940BC1135CCC9E3533072467D83B82",
        "name": "DOMContentLoaded",
        "timestamp": 615.096874
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "6D940BC1135CCC9E3533072467D83B82",
        "name": "load",
        "timestamp": 615.097726
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "6D940BC1135CCC9E3533072467D83B82",
        "name": "networkAlmostIdle",
        "timestamp": 615.097587
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "6D940BC1135CCC9E3533072467D83B82",
        "name": "networkIdle",
        "timestamp": 615.097587
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "id": 1622,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Page.setLifecycleEventsEnabled"
  },
  {
    "at": 116,
    "message": {
      "id": 1623,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Network.enable"
  },
  {
    "at": 116,
    "message": {
      "id": 1624,
      "result": {
        "frameTree": {
          "frame": {
            "id": "1BD8CD6E16F6552D3CA0078F5583FFBA",
            "loaderId": "6D940BC1135CCC9E3533072467D83B82",
            "url": "about:blank",
            "domainAndRegistry": "",
            "securityOrigin": "://",
            "securityOriginDetails": {
              "isLocalhost": false
            },
            "mimeType": "text/html",
            "adFrameStatus": {
              "adFrameType": "none"
            },
            "secureContextType": "InsecureScheme",
            "crossOriginIsolatedContextType": "NotIsolated",
            "gatedAPIFeatures": []
          }
        }
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Page.getFrameTree"
  },
  {
    "at": 116,
    "message": {
      "method": "Runtime.executionContextCreated",
      "params": {
        "context": {
          "id": 2,
          "origin": "://",
          "name": "strider-pointer-recipients",
          "uniqueId": "-3842818059595728006.3366118759225963950",
          "auxData": {
            "isDefault": false,
            "type": "isolated",
            "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
          }
        }
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "method": "Runtime.executionContextCreated",
      "params": {
        "context": {
          "id": 1,
          "origin": "://",
          "name": "",
          "uniqueId": "-3967158870213939258.-4715303739530976601",
          "auxData": {
            "isDefault": true,
            "type": "default",
            "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
          }
        }
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 116,
    "message": {
      "id": 1625,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Runtime.enable"
  },
  {
    "at": 116,
    "message": {
      "id": 1626,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Log.enable"
  },
  {
    "at": 116,
    "message": {
      "id": 1627,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Target.setAutoAttach"
  },
  {
    "at": 116,
    "message": {
      "id": 1629,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Page.setInterceptFileChooserDialog"
  },
  {
    "at": 116,
    "message": {
      "id": 1630,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Runtime.runIfWaitingForDebugger"
  },
  {
    "at": 119,
    "sent": "Page.navigate"
  },
  {
    "at": 122,
    "message": {
      "method": "Page.frameStartedNavigating",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "url":
          "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "navigationType": "differentDocument"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 123,
    "message": {
      "method": "Page.frameStartedLoading",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 123,
    "message": {
      "method": "Network.requestWillBeSent",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "documentURL":
          "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
        "request": {
          "url":
            "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
          "method": "GET",
          "headers": {
            "Upgrade-Insecure-Requests": "1",
            "User-Agent":
              "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
            "sec-ch-ua": "\"Chromium\";v=\"155\", \"Not(A:Brand\";v=\"24\"",
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": "\"Linux\""
          },
          "mixedContentType": "none",
          "initialPriority": "VeryHigh",
          "referrerPolicy": "strict-origin-when-cross-origin",
          "isSameSite": true
        },
        "timestamp": 615.11253,
        "wallTime": 1794842340.067696,
        "initiator": {
          "type": "other"
        },
        "redirectHasExtraInfo": false,
        "type": "Document",
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "hasUserGesture": false
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 125,
    "message": {
      "method": "Fetch.requestPaused",
      "params": {
        "requestId": "interception-job-92.0",
        "request": {
          "url":
            "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
          "method": "GET",
          "headers": {
            "Accept":
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
            "Upgrade-Insecure-Requests": "1",
            "User-Agent":
              "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
            "sec-ch-ua": "\"Chromium\";v=\"155\", \"Not(A:Brand\";v=\"24\"",
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": "\"Linux\""
          },
          "initialPriority": "VeryHigh",
          "referrerPolicy": "strict-origin-when-cross-origin"
        },
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "resourceType": "Document",
        "networkId": "20475888D00C12ADC1B2FF62D7EAB4BF"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 125,
    "sent": "Fetch.continueRequest"
  },
  {
    "at": 126,
    "message": {
      "id": 1632,
      "result": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Fetch.continueRequest"
  },
  {
    "at": 131,
    "message": {
      "method": "Network.requestWillBeSentExtraInfo",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "associatedCookies": [],
        "headers": {
          "Accept":
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
          "Accept-Encoding": "gzip, deflate, br, zstd",
          "Accept-Language": "en-US,en;q=0.9",
          "Connection": "keep-alive",
          "Host": "127.0.0.1:38205",
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          "Upgrade-Insecure-Requests": "1",
          "User-Agent":
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
          "sec-ch-ua": "\"Chromium\";v=\"155\", \"Not(A:Brand\";v=\"24\"",
          "sec-ch-ua-mobile": "?0",
          "sec-ch-ua-platform": "\"Linux\""
        },
        "connectTiming": {
          "requestTime": 615.115495
        },
        "siteHasCookieInOtherPartition": false
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 131,
    "message": {
      "method": "Network.responseReceivedExtraInfo",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "blockedCookies": [],
        "headers": {
          "Connection": "keep-alive",
          "Date": "Mon, 16 Nov 2026 15:19:00 GMT",
          "Keep-Alive": "timeout=5",
          "Transfer-Encoding": "chunked",
          "content-type": "text/html; charset=utf-8"
        },
        "resourceIPAddressSpace": "Loopback",
        "statusCode": 200,
        "headersText":
          "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\nDate: Mon, 16 Nov 2026 15:19:00 GMT\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nTransfer-Encoding: chunked\r\n\r\n",
        "cookiePartitionKey": {
          "topLevelSite": "http://127.0.0.1",
          "hasCrossSiteAncestor": false
        },
        "cookiePartitionKeyOpaque": false,
        "exemptedCookies": []
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 131,
    "message": {
      "method": "Network.responseReceived",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "timestamp": 615.119317,
        "type": "Document",
        "response": {
          "url":
            "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
          "status": 200,
          "statusText": "OK",
          "headers": {
            "Connection": "keep-alive",
            "Date": "Mon, 16 Nov 2026 15:19:00 GMT",
            "Keep-Alive": "timeout=5",
            "Transfer-Encoding": "chunked",
            "content-type": "text/html; charset=utf-8"
          },
          "mimeType": "text/html",
          "charset": "utf-8",
          "connectionReused": true,
          "connectionId": 2250,
          "remoteIPAddress": "127.0.0.1",
          "remotePort": 38205,
          "fromDiskCache": false,
          "fromServiceWorker": false,
          "fromPrefetchCache": false,
          "encodedDataLength": 171,
          "timing": {
            "requestTime": 615.115495,
            "proxyStart": -1,
            "proxyEnd": -1,
            "dnsStart": -1,
            "dnsEnd": -1,
            "connectStart": -1,
            "connectEnd": -1,
            "sslStart": -1,
            "sslEnd": -1,
            "workerStart": -1,
            "workerReady": -1,
            "workerFetchStart": -1,
            "workerRespondWithSettled": -1,
            "sendStart": 2.292,
            "sendEnd": 2.462,
            "pushStart": 0,
            "pushEnd": 0,
            "receiveHeadersStart": 2.79,
            "receiveHeadersEnd": 2.844
          },
          "responseTime": 1794842340073.443,
          "protocol": "http/1.1",
          "alternateProtocolUsage": "unspecifiedReason",
          "securityState": "secure"
        },
        "hasExtraInfo": true,
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 131,
    "message": {
      "id": 1631,
      "result": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "isDownload": false
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    },
    "reply": "Page.navigate"
  },
  {
    "at": 134,
    "message": {
      "method": "Runtime.executionContextsCleared",
      "params": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 136,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "name": "init",
        "timestamp": 615.125357
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 138,
    "message": {
      "method": "Runtime.executionContextsCleared",
      "params": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 138,
    "message": {
      "method": "Page.frameNavigated",
      "params": {
        "frame": {
          "id": "1BD8CD6E16F6552D3CA0078F5583FFBA",
          "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
          "url":
            "http://127.0.0.1:38205/fixture?html=%3Cinput%20id%3D%22field%22%3E%3Cscript%3E%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys%20%3D%20%5B%5D%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20document.addEventListener(%22keydown%22%2C%20(event)%20%3D%3E%20%7B%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20window.keys.push(event.key%20%2B%20%22%3A%22%20%2B%20event.metaKey%20%2B%20%22%3A%22%20%2B%20(event.target.id%20%7C%7C%20event.target.localName))%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%7D)%0A%20%20%20%20%20%20%20%20%20%20%20%20%3C%2Fscript%3E",
          "domainAndRegistry": "",
          "securityOrigin": "http://127.0.0.1:38205",
          "securityOriginDetails": {
            "isLocalhost": true
          },
          "mimeType": "text/html",
          "adFrameStatus": {
            "adFrameType": "none"
          },
          "secureContextType": "SecureLocalhost",
          "crossOriginIsolatedContextType": "NotIsolated",
          "gatedAPIFeatures": []
        },
        "type": "Navigation"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 144,
    "message": {
      "method": "Network.policyUpdated",
      "params": {},
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 152,
    "message": {
      "method": "Network.dataReceived",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "timestamp": 615.12973,
        "dataLength": 278,
        "encodedDataLength": 0
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 153,
    "message": {
      "method": "Runtime.executionContextCreated",
      "params": {
        "context": {
          "id": 3,
          "origin": "http://127.0.0.1:38205",
          "name": "",
          "uniqueId": "4896671417243170995.-405968610251842305",
          "auxData": {
            "isDefault": true,
            "type": "default",
            "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
          }
        }
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 153,
    "message": {
      "method": "Runtime.executionContextCreated",
      "params": {
        "context": {
          "id": 4,
          "origin": "http://127.0.0.1:38205",
          "name": "strider-pointer-recipients",
          "uniqueId": "4936054851611734860.-3037611694966517653",
          "auxData": {
            "isDefault": false,
            "type": "isolated",
            "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
          }
        }
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 154,
    "message": {
      "method": "Network.loadingFinished",
      "params": {
        "requestId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "timestamp": 615.120126,
        "encodedDataLength": 461
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 154,
    "message": {
      "method": "Page.domContentEventFired",
      "params": {
        "timestamp": 615.135706
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 154,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "name": "DOMContentLoaded",
        "timestamp": 615.135706
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 157,
    "message": {
      "method": "Page.loadEventFired",
      "params": {
        "timestamp": 615.137511
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 157,
    "message": {
      "method": "Page.lifecycleEvent",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA",
        "loaderId": "20475888D00C12ADC1B2FF62D7EAB4BF",
        "name": "load",
        "timestamp": 615.137511
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  },
  {
    "at": 157,
    "message": {
      "method": "Page.frameStoppedLoading",
      "params": {
        "frameId": "1BD8CD6E16F6552D3CA0078F5583FFBA"
      },
      "sessionId": "78F2E39FED845A8F824E8DD3A0F852AD"
    }
  }
]
