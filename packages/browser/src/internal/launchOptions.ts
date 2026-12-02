/**
 * The public launch options, as each launcher takes them (`Browser.LaunchOptions`).
 */
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Browser from "../Browser.ts"

/** What every launcher takes from `Browser.LaunchOptions`. */
export const settings = (options: Browser.LaunchOptions) => ({
  executablePath: options.executablePath,
  headless: options.headless,
  args: options.args,
  profile: options.profile?.name,
  profileArgs: options.profile?.args,
  profilePrefs: options.profile?.prefs,
  userDataDir: options.userDataDir,
  temporaryDirectory: options.temporaryDirectory,
  env: options.env,
  coreDumps: options.coreDumps
})

/**
 * The default context's options for a launch that sets certificate acceptance itself, as Chromium's and Firefox's
 * do: the rest, which the default context takes for the connection's life.
 */
export const launchedDefaultContext = (options: Browser.LaunchOptions) =>
  options.defaultContext === undefined
    ? undefined
    : { ...options.defaultContext, acceptInsecureCerts: undefined }

/** A backend's `layerConfig`: its `layer`, with the options read from configuration. */
export const fromConfig = <Options extends Browser.LaunchOptions, E, R>(
  options: Config.Wrap<Options>,
  layer: (options: Options) => Layer.Layer<Browser.Browser, E, R>
): Layer.Layer<Browser.Browser, E | Config.ConfigError, R> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))
