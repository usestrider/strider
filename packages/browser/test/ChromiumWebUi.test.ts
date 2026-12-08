/** Which URLs name a WebUI page Chromium can't open in a context it created over the protocol. */
import { assert, describe, it } from "@effect/vitest"
import { crashingWebUiHost } from "../src/internal/cdpAdapter/navigation.ts"

describe("crashingWebUiHost", () => {
  it("names each of the six hosts", () => {
    for (const host of ["apps", "extensions", "help", "history", "password-manager", "settings"]) {
      assert.strictEqual(crashingWebUiHost(`chrome://${host}`), host)
      assert.strictEqual(crashingWebUiHost(`chrome://${host}/subpage?q=1#top`), host)
    }
  })

  it("reads every spelling Chromium reads as the host", () => {
    for (
      const url of [
        "CHROME://SETTINGS",
        "Chrome://Settings/",
        "chrome:settings",
        "chrome:/settings",
        "chrome:///settings",
        "chrome:\\\\settings",
        "view-source:chrome://settings",
        "VIEW-SOURCE:chrome:settings",
        "  chrome://settings  ",
        "chrome://sett\tings",
        "chrome://se\nttings",
        "chrome://user@settings",
        "chrome://settings:80",
        "chrome://%73ettings"
      ]
    ) {
      assert.strictEqual(crashingWebUiHost(url), "settings", url)
    }
  })

  for (
    const [name, url] of [
      ["fullwidth host letters", "chrome://ｓｅｔｔｉｎｇｓ"],
      ["an ignored soft hyphen", "chrome://set\u00adtings"],
      ["percent-encoded fullwidth letters", "chrome://%EF%BD%93ettings"],
      ["whitespace after view-source", "view-source: chrome://settings"]
    ] as const
  ) {
    it(`recognizes ${name}`, () => {
      assert.strictEqual(crashingWebUiHost(url), "settings", url)
    })
  }

  it("does not unwrap nested view-source URLs that Chromium opens as about:blank", () => {
    assert.strictEqual(crashingWebUiHost("view-source:view-source:chrome://settings"), undefined)
  })

  it("ignores nonnumeric and out-of-range ports that Chromium discards", () => {
    for (const url of ["chrome://settings:bogus", "chrome://settings:99999", "chrome://settings:%3a"]) {
      assert.strictEqual(crashingWebUiHost(url), "settings", url)
    }
  })

  for (const url of ["chrome://settings:80:90", "chrome://settings:[]"]) {
    it(`passes an authority Chromium rejects: ${url}`, () => {
      assert.strictEqual(crashingWebUiHost(url), undefined)
    })
  }

  it("passes other pages and lookalikes", () => {
    for (
      const url of [
        "chrome://version",
        "chrome://settingsx",
        "chrome://xsettings",
        "chrome://settings.example",
        "https://settings",
        "https://example.com/chrome://settings",
        "view-source:https://settings",
        "about:settings",
        "chrome-extension://settings",
        "chrome://%zz"
      ]
    ) {
      assert.strictEqual(crashingWebUiHost(url), undefined, url)
    }
  })
})
