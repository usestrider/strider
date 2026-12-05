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
