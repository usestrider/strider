/**
 * The public launch options, as each launcher takes them (`Browser.LaunchOptions`).
 */
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Browser from "../Browser.ts"
import type * as Model from "./model.ts"
import type * as Profiles from "./profiles.ts"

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

const proxyEnvironment = new Set(["http_proxy", "https_proxy", "all_proxy", "socks_proxy"])
const tlsEnvironment = new Set([
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "G_TLS_GNUTLS_PRIORITY",
  "GNUTLS_SYSTEM_PRIORITY_FILE"
])

/** Classifies settings inherited from the browser launch by its contexts. */
export const networkPolicy = (
  backend: "Chromium" | "Firefox" | "WebKit",
  options: Browser.LaunchOptions,
  prefs?: Profiles.Prefs
): Model.LaunchNetworkPolicy => {
  const args = backend === "Chromium" ? [...(options.profile?.args ?? []), ...(options.args ?? [])] : options.args ?? []
  const end = args.indexOf("--")
  const switches = args.slice(0, end < 0 ? args.length : end).map((arg) =>
    arg.split("=", 1)[0]!.replace(/^(?:--?|\/)/, "").toLowerCase()
  )
  const environment = options.env ?? globalThis.process?.env
  const variables = Object.keys(environment ?? {}).filter((key) => environment?.[key]?.trim())
  const names = Object.keys(prefs ?? {})
  const directProxy = (backend === "Chromium" && switches.includes("no-proxy-server")) ||
    (backend === "Firefox" && prefs?.["network.proxy.type"] === 0)
  if (
    !directProxy && (
      switches.some((name) => /^proxy-(?:server|auto-detect|pac-url|bypass-list|resolver)/.test(name)) ||
      variables.some((name) => proxyEnvironment.has(name.toLowerCase())) ||
      names.some((name) => name.startsWith("network.proxy.") && name !== "network.proxy.allow_hijacking_localhost")
    )
  ) return "proxy"
  if (
    switches.some((name) =>
      /^(?:ignore-certificate-errors|allow-insecure-localhost|ssl-|tls-|unsafely-treat-insecure-origin-as-secure)/.test(
        name
      )
    ) ||
    variables.some((name) => tlsEnvironment.has(name)) ||
    names.some((name) =>
      /^(?:security\.(?:tls\.|ssl|pki\.|cert|enterprise_roots\.|OCSP\.)|network\.stricttransportsecurity\.)/.test(name)
    )
  ) return "tls"
  if (
    environment === undefined || options.userDataDir !== undefined ||
    switches.some((name) =>
      /^(?:host-(?:resolver-)?rules$|dns-|enable-quic$|disable-quic$|origin-to-force-quic-on$|ip-address-space-overrides$)/
        .test(name)
    ) ||
    variables.includes("GIO_USE_PROXY_RESOLVER") ||
    names.some((name) => /^network\.(?:dns\.|trr\.|http\.http3\.|http\.spdy\.)/.test(name))
  ) return "unverified"
  return "direct"
}

/** A backend's `layerConfig`: its `layer`, with the options read from configuration. */
export const fromConfig = <Options extends Browser.LaunchOptions, E, R>(
  options: Config.Wrap<Options>,
  layer: (options: Options) => Layer.Layer<Browser.Browser, E, R>
): Layer.Layer<Browser.Browser, E | Config.ConfigError, R> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))
