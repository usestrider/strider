/**
 * The lifetime of the proxy fixtures' ports. Firefox keeps proxy credentials by proxy address for as long as the
 * browser runs, so a browser shared by cases must never meet two proxies at one address. Linux hands a port that was
 * just released back to the next `listen(0)`, so with this service provided, `proxy` and `socks` keep their port bound
 * until its scope closes: past their own scope they only refuse connections.
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"

export class ProxyPorts extends Context.Service<ProxyPorts, Scope.Scope>()("integration/ProxyPorts") {
  /** Holds the ports until the layer's scope closes, as a browser layer's does. */
  static readonly layer = Layer.effect(ProxyPorts, Effect.scope)
}
