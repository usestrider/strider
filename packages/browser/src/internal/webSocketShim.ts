import type { Matcher } from "./urlPattern.ts"

/**
 * Main-world constructor shim. This function is serialized; it must not close over host code. Given a secret, the
 * shim answers `find`'s event of that name with its holder, so every script of the same document that holds the
 * secret shares it, without anything on the page global.
 */
export const install = (secret?: string) => {
  const global = globalThis as any
  const Native = global.WebSocket
  // A page can replace its global `URL`, as with `var URL`.
  const NativeURL = global.URL
  const debug = global.console.debug.bind(global.console)
  const stringify = global.JSON.stringify.bind(global.JSON)
  const microtask = global.queueMicrotask.bind(global)
  const wellFormed = global.String.prototype.toWellFormed
  const blobBytes = global.Blob.prototype.arrayBuffer
  const findGetter = (prototype: any, name: string) => {
    for (let at = prototype; at !== null; at = Object.getPrototypeOf(at)) {
      const get = Object.getOwnPropertyDescriptor(at, name)?.get
      if (get !== undefined) return get
    }
    return undefined
  }
  const getter = (prototype: any, name: string) => {
    const get = findGetter(prototype, name)
    if (get === undefined) throw new TypeError(`No ${name} getter`)
    return get
  }
  const bufferLength = getter(global.ArrayBuffer.prototype, "byteLength")
  const blobSize = getter(global.Blob.prototype, "size")
  const isView = global.ArrayBuffer.isView
  // From the document's own prototypes: a page can declare its own `Node`, and a `<form name="baseURI">` takes the
  // place of `document.baseURI`. A worker has no document, or one its script made, which has no such getter.
  const baseURI = global.document == null
    ? undefined
    : findGetter(Object.getPrototypeOf(global.document), "baseURI")
  // Brand checks, which hold for a buffer or Blob from another window, where `instanceof` doesn't.
  const isBuffer = (value: any) => {
    if (typeof value !== "object" || value === null) return false
    try {
      bufferLength.call(value)
      return true
    } catch {
      return false
    }
  }
  const isBlob = (value: any) => {
    if (typeof value !== "object" || value === null) return false
    try {
      blobSize.call(value)
      return true
    } catch {
      return false
    }
  }
  const routes: Array<
    {
      name: string
      token: string
      match: (url: string) => boolean
      transport: string
      rank: number
      binding?: ((payload: string) => void) | undefined
      failed?: boolean
    }
  > = []
  // Observers watch the sockets no route answers, reporting what the page sends and receives without changing it.
  const observers: Array<
    {
      name: string
      token: string
      transport: string
      binding?: ((payload: string) => void) | undefined
      // Lifecycle reports (creation, open, error, close) its host hasn't acknowledged, across sockets.
      lifecycle: number
      // Past 1024 of them it got one overflow report, and nothing more.
      lost: boolean
    }
  > = []
  const addListener = global.EventTarget.prototype.addEventListener
  const nativeSend = Native.prototype?.send
  type Watched = {
    id: string
    // The observers registered when the socket was created: one registered later doesn't watch it.
    observers: Array<(typeof observers)[number]>
    chain: Promise<void>
    flows: Map<string, { sizes: Array<number>; bytes: number; overflowed: boolean }>
  }
  const watchedState = new global.WeakMap()
  // Until each closes, for the host's acknowledgements.
  const watchedById = new Map<string, Watched>()
  const getWatched = global.WeakMap.prototype.get.bind(watchedState)
  const setWatched = global.WeakMap.prototype.set.bind(watchedState)
  const sockets = new Map<string, Mock>()
  let next = 0
  let watchedNext = 0
  let pendingConstructors = 0
  let active = true
  let sequence = 0
  const emit = (
    route: { token: string; transport: string; binding?: ((payload: string) => void) | undefined },
    message: any
  ) => {
    const envelope = { token: route.token, sequence: ++sequence, ...message }
    if (route.transport === "console") debug({ __striderWebSocket: route.token, payload: stringify(envelope) })
    else route.binding?.(stringify(envelope))
  }
  // The page must not see the binding once the shim holds it, nor when a second run of the script brings it again.
  const hide = (name: string) => {
    if (Object.getOwnPropertyDescriptor(global, name)?.configurable) delete global[name]
  }
  const add = (name: string, token: string, pattern: Matcher, transport: string, rank: number) => {
    if (routes.some((route) => route.token === token)) {
      if (transport === "binding") hide(name)
      return
    }
    let match: (url: string) => boolean
    if (pattern.form === "glob") {
      const regex = new RegExp(`^${pattern.source}$`)
      match = (url) => regex.test(url)
    } else if (pattern.form === "urlPattern") {
      const compiled = new global.URLPattern(pattern.pattern)
      match = (url) => compiled.test(url)
    } else {
      const exact = pattern.url
      match = (url) => url === exact
    }
    const route = { name, token, match, transport, rank, binding: transport === "binding" ? global[name] : undefined }
    if (route.binding !== undefined) hide(name)
    routes.push(route)
    emit(route, { type: "ready", id: "" })
  }
  const observe = (name: string, token: string, transport: string) => {
    if (observers.some((observer) => observer.token === token)) {
      if (transport === "binding") hide(name)
      return
    }
    const observer = {
      name,
      token,
      transport,
      binding: transport === "binding" ? global[name] : undefined,
      lifecycle: 0,
      lost: false
    }
    if (observer.binding !== undefined) hide(name)
    observers.push(observer)
    if (nativeSend !== undefined && Native.prototype.send !== observedSend) Native.prototype.send = observedSend
    emit(observer, { type: "ready", id: "" })
  }
  /**
   * Ends a socket decided before the document was left, whose connection ended with the page: `error`, then `close`
   * 1006, as for a native one the browser cuts off.
   */
  const cutOff = (socket: any) => {
    sockets.delete(socket.id)
    socket.endTerminals()
    P(socket).native?.close()
    if (socket.readyState === 3) return
    socket.readyState = 3
    socket.fire("error", new global.Event("error"))
    socket.closed(1006, "", false, false)
  }
  /**
   * Gives a registration of a restored document or worker the channel the host put back, and starts its limits
   * afresh. `held` are the ids of the route's sockets the host has in the realm. One it doesn't have was left with the
   * page: still waiting for the handler, it is offered again, and already decided, it ends. Gives whether the shim has
   * the registration.
   */
  const reconnect = (token: string, name: string, held: Array<string> = []) => {
    const observer = observers.find((each) => each.token === token)
    const route = routes.find((each) => each.token === token)
    const each = observer ?? route
    if (each === undefined) return false
    if (each.transport === "binding") {
      if (typeof global[name] === "function") each.binding = global[name]
      hide(name)
    }
    if (observer !== undefined) {
      observer.lifecycle = 0
      observer.lost = false
      for (const state of watchedById.values()) state.flows.delete(token)
      return true
    }
    route!.failed = false
    for (const socket of sockets.values()) {
      if (P(socket).route !== route || socket.readyState === 3 || held.includes(socket.id)) continue
      if (!socket.pending) {
        cutOff(socket)
        continue
      }
      // The host that now hears of it grants it anew
      P(socket).queues = { page: pool(), server: pool() }
      emit(route!, { type: "create", id: socket.id, url: socket.url, protocols: socket.protocols })
    }
    return true
  }
  // Reports keep each socket's order, past the asynchronous reading of a Blob.
  const report = (state: Watched, message: any, to?: Array<(typeof observers)[number]>) => {
    state.chain = state.chain.then(async () => {
      const resolved = typeof message === "function" ? await message() : message
      for (const observer of to ?? state.observers) if (observers.includes(observer)) emit(observer, resolved)
    }).catch(() => {})
  }
  /**
   * Each observer's message reports of a socket that its host hasn't acknowledged, by their sizes: past 256 of them
   * or 4 MiB, the observer gets one overflow report and none of the socket's messages after it.
   */
  const flowOf = (state: Watched, token: string) => {
    let flow = state.flows.get(token)
    if (flow === undefined) {
      flow = { sizes: [], bytes: 0, overflowed: false }
      state.flows.set(token, flow)
    }
    return flow
  }
  const frame = (state: Watched, direction: "page" | "server", value: any) => {
    const bytes = size(value, Infinity)
    const omitted = bytes > 1048576
    const held = omitted ? 0 : bytes
    const to: Array<(typeof observers)[number]> = []
    for (const observer of state.observers) {
      if (!observers.includes(observer) || observer.lost) continue
      const flow = flowOf(state, observer.token)
      if (flow.overflowed) continue
      if (flow.sizes.length >= 256 || flow.bytes + held > 4194304) {
        flow.overflowed = true
        report(state, { type: "socketOverflow", id: state.id }, [observer])
        continue
      }
      flow.sizes.push(held)
      flow.bytes += held
      to.push(observer)
    }
    if (to.length === 0) return
    if (omitted) {
      report(state, { type: "socketMessage", id: state.id, direction, message: { _tag: "Omitted", size: bytes } }, to)
      return
    }
    // A copy, so the page changing a buffer after sending it doesn't change the report.
    const snapshot = isView(value)
      ? new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
      : isBuffer(value)
      ? new Uint8Array(new Uint8Array(value)).buffer
      : value
    report(
      state,
      async () => ({ type: "socketMessage", id: state.id, direction, message: await encode(snapshot) }),
      to
    )
  }
  /**
   * Reports a socket's creation, open, error or close to its observers within their credit: an observer past 1024
   * unacknowledged gets one overflow report instead, so its host never has to refuse one, and nothing after it.
   */
  const lifecycle = (state: Watched, message: any) => {
    const to: Array<(typeof observers)[number]> = []
    for (const observer of state.observers) {
      if (!observers.includes(observer) || observer.lost) continue
      if (observer.lifecycle >= 1024) {
        observer.lost = true
        report(state, { type: "observerOverflow", id: state.id }, [observer])
        continue
      }
      observer.lifecycle++
      to.push(observer)
    }
    if (to.length > 0) report(state, message, to)
  }
  const observedSend = function(this: any, value: any) {
    const state = getWatched(this)
    if (state === undefined) return nativeSend.call(this, value)
    const open = this.readyState === 1
    // Classified as the native union is, a buffer, a view, then a Blob, by brand rather than this window's
    // `instanceof`, and anything else converted to a string once, as ToString does, so a Symbol throws its
    // TypeError: the report is then the value the page sent.
    const sent = typeof value === "string" || isBuffer(value) || isView(value) || isBlob(value) ? value : `${value}`
    const result = nativeSend.call(this, sent)
    if (open && state.observers.length > 0) frame(state, "page", sent)
    return result
  }
  const watch = (native: any, url: string, protocols: Array<string>) => {
    const state: Watched = {
      id: `observed-${++watchedNext}`,
      observers: observers.slice(),
      chain: Promise.resolve(),
      flows: new Map()
    }
    setWatched(native, state)
    watchedById.set(state.id, state)
    lifecycle(state, { type: "socketCreated", id: state.id, url, protocols })
    addListener.call(
      native,
      "open",
      () => lifecycle(state, { type: "socketOpened", id: state.id, protocol: native.protocol })
    )
    addListener.call(native, "message", (event: any) => frame(state, "server", event.data))
    addListener.call(native, "error", () => lifecycle(state, { type: "socketError", id: state.id }))
    addListener.call(
      native,
      "close",
      (event: any) => {
        watchedById.delete(state.id)
        lifecycle(state, {
          type: "socketClosed",
          id: state.id,
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean
        })
      }
    )
    return native
  }
  const size = (value: any, limit = 1048576) => {
    if (typeof value === "string") {
      // Stop before allocating an encoded copy of a potentially unbounded string.
      let bytes = 0
      for (const c of value) {
        const n = c.codePointAt(0)!
        bytes += n <= 127 ? 1 : n <= 2047 ? 2 : n <= 65535 ? 3 : 4
        if (bytes > limit) break
      }
      return bytes
    }
    if (isView(value)) return value.byteLength
    if (isBuffer(value)) return bufferLength.call(value)
    if (isBlob(value)) return blobSize.call(value)
    return size(String(value))
  }
  const encode = async (value: any) => {
    if (typeof value === "string") return { _tag: "Text", data: value }
    let bytes: Uint8Array
    if (isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    else if (isBuffer(value)) bytes = new Uint8Array(value)
    else if (isBlob(value)) bytes = new Uint8Array(await blobBytes.call(value))
    else return { _tag: "Text", data: String(value) }
    let binary = ""
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return { _tag: "Binary", data: global.btoa(binary) }
  }
  const decode = (message: any, binaryType: string) => {
    if (message._tag === "Text") return message.data
    const binary = global.atob(message.data)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return binaryType === "arraybuffer" ? bytes.buffer : new global.Blob([bytes])
  }
  const validateClose = (code: number | undefined, reason: string) => {
    if (code !== undefined && (!Number.isInteger(code) || (code !== 1000 && (code < 3000 || code > 4999)))) {
      throw new global.DOMException("Close code must be 1000 or 3000–4999", "InvalidAccessError")
    }
    if (size(reason) > 123) {
      throw new global.DOMException("Close reason exceeds 123 bytes", "SyntaxError")
    }
  }
  const parse = (input: string, base: string): URL | undefined => {
    let url: URL
    try {
      url = new NativeURL(input, base)
    } catch {
      return undefined
    }
    if (url.protocol === "http:") url.protocol = "ws:"
    if (url.protocol === "https:") url.protocol = "wss:"
    return ["ws:", "wss:"].includes(url.protocol) && !url.hash ? url : undefined
  }
  const pool = () => ({
    credit: 0,
    grant: 0,
    bytes: 0,
    count: 0,
    sequence: 0,
    pending: new Map<number, number>(),
    chain: Promise.resolve()
  })
  // Socket internals live here, not on the page-visible object.
  const privateState = new global.WeakMap()
  const getState = global.WeakMap.prototype.get.bind(privateState)
  const setState = global.WeakMap.prototype.set.bind(privateState)
  const P = (socket: any): { route: typeof routes[number]; native: any; queues: { page: any; server: any } } =>
    getState(socket)
  class Mock extends global.EventTarget {
    // Native sockets of unrouted URLs and routed sockets are both instances of the page-visible constructor.
    static [Symbol.hasInstance](value: any) {
      return Native.prototype.isPrototypeOf(value) || Mock.prototype.isPrototypeOf(value)
    }
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSING = 2
    readonly CLOSED = 3
    readonly id!: string
    readonly url!: string
    readonly protocols!: Array<string>
    _binaryType = "blob"
    get binaryType() {
      return this._binaryType
    }
    set binaryType(value: string) {
      if (value === "blob" || value === "arraybuffer") this._binaryType = value
    }
    bufferedAmount = 0
    extensions = ""
    protocol = ""
    readyState = 0
    onopen: any = null
    onmessage: any = null
    onerror: any = null
    onclose: any = null
    pending = true
    closeNotified = false
    nativeTerminals = Promise.resolve()
    nativeError = false
    nativeClosed = false
    terminalEnded = false
    terminalWait: (() => void) | undefined
    constructor(input: string | URL, protocols?: string | Array<string>) {
      super()
      this.id = `${++next}`
      setState(this, { route: undefined, native: undefined, queues: { page: pool(), server: pool() } })
      // With a route, the browser must open the URL the routes were checked against: given the page's own input, it
      // would convert and resolve it again, possibly to one a route matches. So convert it once, here.
      const given = `${input}`
      let url: URL | undefined
      // The newest matching route of the highest rank: a page's routes come before its context's.
      let route: typeof routes[number] | undefined
      // With no route, nothing can be bypassed, and what the URL is stays the browser's to say.
      if (routes.length > 0) {
        // The URL the standard gives the socket, against the base of the document the window has now: a popup's
        // window can outlive its blank document, and a blank document's `location.href` can be empty.
        url = parse(
          given,
          baseURI === undefined || global.document === undefined ? global.location.href : baseURI.call(global.document)
        )
        // Refused here: the browser might read it as a URL a route answers, and connect to it.
        if (url === undefined) throw new global.DOMException("Invalid WebSocket URL", "SyntaxError")
        for (const each of routes) {
          if (each.match(url.href) && (route === undefined || each.rank >= route.rank)) route = each
        }
      }
      if (url === undefined || route === undefined) {
        const native = new Native(url?.href ?? given, protocols)
        if (observers.length === 0) return native
        const offered = protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : [...protocols]
        return watch(native, native.url, offered.map(String))
      }
      if (url.href.length > 8192) throw new global.DOMException("Routing URL exceeds 8192 characters", "SyntaxError")
      const offered: Array<string> = []
      for (const protocol of protocols === undefined ? [] : typeof protocols === "string" ? [protocols] : protocols) {
        if (offered.length >= 128) throw new global.DOMException("Routing protocol count exceeds 128", "SyntaxError")
        offered.push(String(protocol))
      }
      if (offered.reduce((n, protocol) => n + size(protocol), 0) > 8192) {
        throw new global.DOMException("Routing protocols exceed 8192 bytes", "SyntaxError")
      }
      if (
        new Set(offered).size !== offered.length ||
        offered.some((value) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value))
      ) {
        throw new global.DOMException("Invalid WebSocket protocols", "SyntaxError")
      }
      this.url = url.href
      this.protocols = offered
      P(this).route = route
      // Rejected constructors keep no entry in the shim's lookup table.
      if (route.failed || pendingConstructors >= 16) {
        this.pending = false
        this.readyState = 3
        microtask(() => {
          this.fire("error", new global.Event("error"))
          this.closed(1006, "constructor admission", false, false)
        })
        return
      }
      pendingConstructors++
      sockets.set(this.id, this)
      emit(route, { type: "create", id: this.id, url: this.url, protocols: offered })
    }
    fire(type: string, event: any) {
      this.dispatchEvent(event)
      const listener = (this as any)[`on${type}`]
      if (typeof listener === "function") {
        try {
          listener.call(this, event)
        } catch (error) {
          global.reportError?.(error)
        }
      }
    }
    opened(protocol: string) {
      if (this.readyState !== 0) return
      this.protocol = protocol
      this.readyState = 1
      if (this.pending) {
        pendingConstructors--
        this.pending = false
      }
      this.fire("open", new global.Event("open"))
    }
    endTerminals() {
      this.terminalEnded = true
      this.terminalWait?.()
    }
    terminal(notification: { type: "error" } | { type: "closed"; code: number; reason: string; wasClean: boolean }) {
      if (this.terminalEnded || (notification.type === "error" ? this.nativeError : this.nativeClosed)) return
      if (notification.type === "error") this.nativeError = true
      else this.nativeClosed = true
      const queue = P(this).queues.server
      const watermark = queue.sequence
      const encoded = queue.chain
      // Encoding is not delivery: the host acknowledges only after forwarding or deliberately dropping.
      // At most one native error and one close wait here; removal cancels independently of conversion chains.
      this.nativeTerminals = this.nativeTerminals.then(async () => {
        await encoded
        if (this.terminalEnded) return
        await new Promise<void>((resolve) => {
          this.terminalWait = () => {
            if (this.terminalEnded || ![...queue.pending.keys()].some((sequence) => sequence <= watermark)) {
              this.terminalWait = undefined
              resolve()
            }
          }
          this.terminalWait()
        })
        if (this.terminalEnded || this.closeNotified) return
        if (notification.type === "error") {
          emit(P(this).route, { type: "error", id: this.id })
          this.fire("error", new global.Event("error"))
        } else {
          emit(P(this).route, { ...notification, id: this.id, direction: "server", provenance: "native" })
          this.closed(notification.code, notification.reason, notification.wasClean, false)
        }
      }).catch(() => this.fail("native completion failed"))
    }
    closed(code: number, reason: string, clean: boolean, notify = true) {
      this.endTerminals()
      if (this.pending) {
        pendingConstructors--
        this.pending = false
      }
      this.readyState = 3
      if (this.closeNotified) return
      this.closeNotified = true
      this.fire("close", new global.CloseEvent("close", { code, reason, wasClean: clean }))
      if (notify) {
        emit(P(this).route, {
          type: "closed",
          id: this.id,
          code,
          reason,
          wasClean: clean,
          provenance: "synthetic",
          direction: "page"
        })
      }
    }
    fail(reason: string) {
      if (this.readyState === 3) return
      try {
        P(this).native?.close(4000, reason.slice(0, 80))
      } catch {}
      this.fire("error", new global.Event("error"))
      emit(P(this).route, { type: "fault", id: this.id, reason })
      this.closed(1006, reason, false)
    }
    enqueue(direction: "page" | "server", value: any) {
      if (
        typeof value !== "string" && !(value instanceof global.Blob) && !global.ArrayBuffer.isView(value) &&
        !(value instanceof global.ArrayBuffer)
      ) value = String(value)
      const queue = P(this).queues[direction]
      const bytes = size(value)
      if (bytes > 1048576 || queue.count >= 256 || queue.bytes + bytes > 4194304 || bytes > queue.credit) {
        this.fail("routing overflow")
        return
      }
      queue.credit -= bytes
      queue.bytes += bytes
      queue.count++
      const sequence = ++queue.sequence
      queue.pending.set(sequence, bytes)
      // Normalize browser strings and copy views only after credit is spent, before returning to the caller.
      const snapshot = typeof value === "string"
        ? wellFormed.call(value)
        : global.ArrayBuffer.isView(value)
        ? new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
        : value instanceof global.ArrayBuffer
        ? value.slice(0)
        : value
      queue.chain = queue.chain.then(async () => {
        const message = await encode(snapshot)
        if (this.readyState === 3 || this.closeNotified) return
        emit(P(this).route, { type: "message", id: this.id, direction, sequence, bytes, message })
      }).catch(() => this.fail("binary conversion failed"))
    }
    send(value: any) {
      if (this.readyState === 0) throw new global.DOMException("WebSocket is connecting", "InvalidStateError")
      if (this.readyState !== 1) return
      this.enqueue("page", value)
    }
    close(code?: number, reason = "") {
      validateClose(code, reason)
      if (this.readyState >= 2) return
      this.readyState = 2
      P(this).queues.page.chain = P(this).queues.page.chain.then(() => {
        emit(P(this).route, { type: "close", id: this.id, code, reason })
      })
    }
  }
  const dispatch = async (token: string, command: any) => {
    if (command.type === "observedLifecycle") {
      // The host acknowledges `count` lifecycle reports it took.
      const observer = observers.find((each) => each.token === token)
      if (observer === undefined || !Number.isSafeInteger(command.count) || command.count < 0) return
      observer.lifecycle = Math.max(0, observer.lifecycle - command.count)
      return
    }
    if (command.type === "observed") {
      // The host acknowledges the oldest `count` message reports it took of a socket.
      const flow = watchedById.get(command.id)?.flows.get(token)
      if (flow === undefined || !Number.isSafeInteger(command.count) || command.count < 0) return
      for (const held of flow.sizes.splice(0, command.count)) flow.bytes -= held
      return
    }
    if (command.type === "remove") {
      const observerIndex = observers.findIndex((observer) => observer.token === token)
      if (observerIndex >= 0) {
        const removed = observers.splice(observerIndex, 1)[0]!
        if (
          removed.binding !== undefined && global[removed.name] === removed.binding &&
          Object.getOwnPropertyDescriptor(global, removed.name)?.configurable
        ) delete global[removed.name]
        if (observers.length === 0 && nativeSend !== undefined) Native.prototype.send = nativeSend
        if (routes.length === 0 && observers.length === 0) deactivate()
        return
      }
      const routeIndex = routes.findIndex((route) => route.token === token)
      if (routeIndex < 0) return
      const removed = routes.splice(routeIndex, 1)[0]!
      if (
        removed.binding !== undefined && global[removed.name] === removed.binding &&
        Object.getOwnPropertyDescriptor(global, removed.name)?.configurable
      ) delete global[removed.name]
      const owned = [...sockets.values()].filter((socket) => P(socket).route.token === token)
      for (const socket of owned) {
        socket.endTerminals()
        socket.readyState = 2
        P(socket).native?.close(1000, "route removed")
        await Promise.all([P(socket).queues.page.chain, P(socket).queues.server.chain])
        socket.closed(1000, "route removed", true, false)
        sockets.delete(socket.id)
      }
      if (routes.length === 0 && observers.length === 0) deactivate()
      return
    }
    if (command.type === "faultRealm") {
      for (const route of routes) if (route.token === token) route.failed = true
      for (const socket of sockets.values()) if (P(socket).route.token === token) socket.fail("bridge overflow")
      return
    }
    const socket = sockets.get(command.id)
    if (socket === undefined || P(socket).route.token !== token) return
    if (command.type === "grant") {
      const queue = P(socket).queues[command.direction as "page" | "server"]
      const serial = command.serial ?? 1
      if (!Number.isSafeInteger(serial) || serial <= queue.grant) return
      if (
        serial !== queue.grant + 1 || !Number.isSafeInteger(command.bytes) || command.bytes < 0 ||
        command.bytes > 4194304
      ) {
        socket.fail("invalid grant")
        return
      }
      queue.grant = serial
      queue.credit += command.bytes
    } else if (command.type === "open") {
      socket.opened(command.protocol ?? "")
    } else if (command.type === "connect") {
      P(socket).native = new Native(socket.url, socket.protocols)
      P(socket).native.binaryType = "arraybuffer"
      P(socket).native.onopen = () => {
        emit(P(socket).route, { type: "opened", id: socket.id, protocol: P(socket).native.protocol })
        socket.opened(P(socket).native.protocol)
      }
      P(socket).native.onmessage = (event: any) => socket.enqueue("server", event.data)
      P(socket).native.onerror = () => socket.terminal({ type: "error" })
      P(socket).native.onclose = (event: any) =>
        socket.terminal({
          type: "closed",
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean
        })
    } else if (command.type === "send") {
      const value = decode(command.message, command.direction === "page" ? socket.binaryType : "arraybuffer")
      if (command.direction === "page") {
        if (socket.readyState === 1) {
          socket.fire(
            "message",
            new global.MessageEvent("message", { data: value, origin: new NativeURL(socket.url).origin })
          )
        }
      } else P(socket).native?.send(value)
    } else if (command.type === "ack") {
      const queue = P(socket).queues[command.direction as "page" | "server"]
      const bytes = queue.pending.get(command.sequence)
      if (bytes === undefined) return
      queue.pending.delete(command.sequence)
      queue.bytes -= bytes
      queue.count--
      queue.credit += bytes
      if (command.direction === "server") socket.terminalWait?.()
    } else if (command.type === "close") {
      validateClose(command.code, command.reason ?? "")
      // A page-side close of a connected route closes the server with the same code first, so the later
      // drain finds the native socket closing and doesn't close it again with its own code.
      const native = P(socket).native
      if (native !== undefined && (command.direction === "server" || native.readyState < 2)) {
        if (command.code === undefined) {
          if (command.reason) native.close(1000, command.reason)
          else native.close()
        } else native.close(command.code, command.reason)
      }
      if (command.direction === "page") socket.closed(command.code ?? 1005, command.reason ?? "", true)
    } else if (command.type === "fail") socket.fail(command.reason)
    else if (command.type === "drain") {
      socket.endTerminals()
      if (socket.readyState !== 3) socket.readyState = 2
      P(socket).native?.close(1000, "route removed")
      await Promise.all([P(socket).queues.page.chain, P(socket).queues.server.chain])
      socket.closed(1000, "route removed", true, false)
      sockets.delete(socket.id)
    }
  }
  const deactivate = () => {
    if (global.WebSocket === Mock) global.WebSocket = Native
    if (nativeConstructor !== undefined) {
      global.Object.defineProperty(Native.prototype, "constructor", nativeConstructor)
    }
    active = false
  }
  const activate = () => {
    if (active) return
    active = true
    global.WebSocket = Mock
    global.Object.defineProperty(Native.prototype, "constructor", {
      value: Mock,
      configurable: true,
      writable: true
    })
  }
  const holder = {
    add: (...args: [string, string, Matcher, string, number]) => {
      activate()
      add(...args)
    },
    /** Starts reporting the sockets no route answers to one more observer. */
    observe: (...args: [string, string, string]) => {
      activate()
      observe(...args)
    },
    reconnect,
    /** Removes the routes and observers the host no longer has, which an earlier revision's preload script added. */
    retain: (tokens: Array<string>) => {
      for (const each of [...routes, ...observers]) {
        if (tokens.includes(each.token)) continue
        // A decided socket of a route removed without this document hearing of it ended with the page it was left on
        for (const socket of sockets.values()) {
          if (P(socket).route === each && !socket.pending && socket.readyState !== 3) cutOff(socket)
        }
        void dispatch(each.token, { type: "remove" })
      }
    },
    dispatch
  }
  Object.defineProperty(Mock, "name", { value: "WebSocket", configurable: true })
  // Native sockets of unrouted URLs report the page-visible constructor too. Removal puts it back.
  const nativeConstructor = global.Object.getOwnPropertyDescriptor(Native.prototype, "constructor")
  global.Object.defineProperty(Native.prototype, "constructor", { value: Mock, configurable: true, writable: true })
  global.WebSocket = Mock
  if (secret !== undefined) {
    const answer = (event: any) => {
      event.detail.holder = holder
    }
    // On the visual viewport, whose listeners last through `document.open`, a restore, and Firefox's reuse of a
    // frame's first window for a same-origin document. A worker has none.
    try {
      addListener.call(global.visualViewport ?? global.performance, secret, answer)
    } catch {}
  }
  return Object.freeze(holder)
}

/** A bundle-local reference, never a property of the page global. */
export const holder = "__strider_webSocketRouting__"

/** What the console call that hands a socket's capture to the host bridge starts with, before its token. */
export const captureMarker = "__striderWebSocketCapture:"

/** A context's routes rank 0 and a page's 1: a socket goes to the newest matching route of the highest rank. */
export type Rank = 0 | 1

export const source = (
  name: string,
  token: string,
  pattern: Matcher,
  transport: "binding" | "console",
  rank: Rank,
  secret: string,
  bidi = false
) =>
  `${holder} ??= ${join(secret)};
  ${
    bidi ?
      `globalThis[${JSON.stringify(name)}](${holder});` :
      `console.debug(${JSON.stringify(captureMarker + token)}, ${holder});`
  }
  ${holder}.add(${JSON.stringify(name)},${JSON.stringify(token)},${JSON.stringify(pattern)},${
    JSON.stringify(transport)
  },${rank});`

/** An observation's preload script, as `source` writes a route's: it shares the realm's shim with every route. */
export const observeSource = (
  name: string,
  token: string,
  transport: "binding" | "console",
  secret: string,
  bidi = false
) =>
  `${holder} ??= ${join(secret)};
  ${
    bidi ?
      `globalThis[${JSON.stringify(name)}](${holder});` :
      `console.debug(${JSON.stringify(captureMarker + token)}, ${holder});`
  }
  ${holder}.observe(${JSON.stringify(name)},${JSON.stringify(token)},${JSON.stringify(transport)});`

/** Whether an init script's source is a route's, as `source` writes it. */
export const isRoute = (script: string) => script.startsWith(`${holder} ??=`)

/** The holder of the shim already in the document that answers to `secret`, or `undefined`. */
export const find = (secret: string) =>
  `(() => { const box = {}; try { (globalThis.visualViewport ?? globalThis.performance).dispatchEvent(new globalThis.CustomEvent(${
    JSON.stringify(secret)
  }, { detail: box })) } catch {} return box.holder })()`

/** An expression for the document's holder: the one `find` gets, or a new shim's, which answers to `secret`. */
export const join = (secret: string) => `(${find(secret)} ?? (${install.toString()})(${JSON.stringify(secret)}))`

/** What a routing preload script ends with: only the routes the host has when it was registered stay. */
export const retain = (tokens: ReadonlyArray<string>) => `${holder}.retain(${JSON.stringify(tokens)});`

/**
 * Reconnects what a restored page's worker already has of a registration, and takes its channel off the worker's
 * global. A worker gets no shim or registration it didn't start with. Gives the shim where it has the registration.
 */
export const reconnectWorker = (secret: string, token: string, name: string, held: ReadonlyArray<string>) =>
  `() => { const holder = ${find(secret)}; const has = holder?.reconnect(${JSON.stringify(token)}, ${
    JSON.stringify(name)
  }, ${JSON.stringify(held)}) === true; delete globalThis[${JSON.stringify(name)}]; return has ? holder : undefined }`

export const command = (token: string, value: unknown) =>
  `(holder) => holder.dispatch(${JSON.stringify(token)},${JSON.stringify(value)})`
