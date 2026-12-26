/**
 * The launch profiles' contents (`LaunchProfile`): Chromium's arguments and Firefox's preferences for each named
 * profile. No imports, so the public module and the launchers share them without a load cycle.
 */

/** A launch profile's name. */
export type Profile = "stock" | "automation" | "concurrent"

/*
 * Each profile's arguments.
 *
 * - `automation` turns off first-run, sync, update and crash-report prompts, the browser's own background
 *   traffic, and the component extensions that would otherwise attach as targets. Chromium uses its default
 *   screenshot path (leaving CDPScreenshotNewSurface off due to upstream Chromium bug 590196353); capture can
 *   still drive rendering, and the profile does not promise that captures are unobservable to the page. Chromium
 *   also hides infobars: Chrome for Testing adds an "automated testing only" one to each new window shortly after
 *   it opens, which takes about 56 px from the page area and so changes the size a page had when it was created.
 *   It turns off AvoidCorsURLLoaderRestartOnRedirect: while request interception is on, Chromium 155 and 156
 *   drop the page's `Origin` on a cross-origin redirect's hop (DevTools' interceptor removes the header the CORS
 *   loader sets on the hop, and nothing sets it again), so a page with a route would send a redirected request
 *   without it. Chromium 157 fixes it upstream (chromium/chromium@79620941b27a); remove the switch on that roll.
 *   It turns off HttpsUpgrades and HttpsFirstBalancedMode, either of which rewrites a navigation to `http://` on a
 *   public host into `https://` before the request goes out (loopback and IP hosts are exempt), so a page's route on
 *   the `http:` URL never sees it and the page lands on another origin. Both are needed: Chromium skips the upgrade
 *   only when HttpsUpgrades is off and no HTTPS-First mode is on. Balanced mode ("Always use secure connections") is on
 *   by default in Chrome for Testing, through Chromium's field trial testing config, and a profile can have it saved;
 *   turning off only HttpsFirstBalancedModeAutoEnable would cover the default alone. Off, Chromium makes no such
 *   upgrade, as Firefox and WebKit make none, so a route on the `http:` URL sees the request, and a storage state's
 *   plain-HTTP origin is restored there. The "Always use secure connections" setting for public sites, saved in a
 *   `userDataDir`, is ignored. The setting for public and private sites, or Google's Advanced Protection, can still
 *   require HTTPS.
 *   It turns off EventTimingIgnorePresentationTimeFromUnexpectedFrameSource: with it on, Chromium 155 to 160 can fail
 *   a `CHECK` in `WindowPerformance::OnPresentationPromiseResolved` after an input event, crashing the renderer and
 *   every page that shares it, such as a popup and its opener. Chrome for Testing turns the feature on through
 *   Chromium's field trial testing config. Remove the switch once the pinned Chromium reaches 161.
 * - `concurrent` includes all automation settings and adds the throttling switches for many pages at once.
 *   Pages can observe those (timer cadence, background rendering), so they are opt-in.
 */
const chromiumAutomation: ReadonlyArray<string> = [
  "--no-first-run",
  "--no-default-browser-check",
  "--no-service-autorun",
  "--disable-infobars",
  "--disable-sync",
  "--disable-component-update",
  "--disable-background-networking",
  "--disable-default-apps",
  "--disable-client-side-phishing-detection",
  "--disable-domain-reliability",
  "--disable-breakpad",
  "--disable-hang-monitor",
  "--disable-prompt-on-repost",
  "--disable-component-extensions-with-background-pages",
  "--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode,EventTimingIgnorePresentationTimeFromUnexpectedFrameSource",
  "--metrics-recording-only",
  "--password-store=basic",
  "--use-mock-keychain"
]

export const chromiumArgs: Readonly<Record<Profile, ReadonlyArray<string>>> = {
  stock: [],
  automation: chromiumAutomation,
  concurrent: [
    ...chromiumAutomation,
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding"
  ]
}

export type Prefs = Readonly<Record<string, string | number | boolean>>

const firefoxAutomation: Prefs = {
  // The JSON viewer replaces a JSON response's document with a devtools page, whose text is the viewer's
  // buttons; off, the document is the JSON as served, as in Chromium and WebKit (QUIRKS.md, Q15)
  "devtools.jsonview.enabled": false,
  // A popup, or a link that opens a new page, opens as a window rather than a tab over its opener, which would
  // leave the opener rendering about once a second (QUIRKS.md, Q71)
  "browser.link.open_newwindow": 2,
  // A visible window preloads about:newtab into a browser of the default user context, which BiDi announces as a
  // top-level context in the window of the page; off, the window has only the page's contexts
  "browser.newtab.preload": false,
  "app.update.disabledForTesting": true,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.reportingpolicy.firstRun": false,
  // Firefox gathers targeting values for telemetry during startup, competing with work that delays the BiDi
  // session. Leave schema validation alone so Firefox can reject invalid recipes. Leave the enrollment database
  // alone so a reused profile remembers what rollouts changed
  "nimbus.telemetry.targetingContextEnabled": false
}

/**
 * Each profile's preferences. `automation` turns off update, first-run and data-reporting prompts and experiment
 * targeting telemetry, none of which a page can observe.
 * It turns off the JSON viewer, so a JSON response is the document the server sent.
 * It opens new pages as windows, so a page behind a popup keeps rendering.
 * It preloads no new-tab page, which a window would announce as a context of the default user context.
 * `concurrent` adds background-timer throttling off, which pages can observe, so it is opt-in.
 */
export const firefoxPrefs: Readonly<Record<Profile, Prefs>> = {
  stock: {},
  automation: firefoxAutomation,
  concurrent: { ...firefoxAutomation, "dom.timeout.enable_budget_timer_throttling": false }
}
