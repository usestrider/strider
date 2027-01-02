/**
 * `strider export test` (CLI.md): a session's successful commands as one Vitest test.
 * Every command is one statement against the public API, so the test reads as the session ran: a ref becomes
 * the locator its snapshot names, a secret's `%name%`, wherever the session put one in, its `Config.Redacted`, a
 * wait the `next` it started, with its `--within` as `Deadline.within`, `remove r1` the `remove` of the handle the
 * route or dialog handler gave, and `page name` a variable of the new name.
 * Reads (`pages`, `tabs`, `snapshot`, `find`, `screenshot`, `history`) aren't repeated. What runs only in a session,
 * a segment and a tab taken with `control` until its `release`, is a marked placeholder, which `placeholders` lists.
 * A check of a text with a secret in it is left out, with a comment, since a failed check prints the text (Q248).
 * An attached browser's endpoint that may hold a credential, or that came from a variable, is read from a variable,
 * which `endpointVariable` names.
 *
 * A page the session came to know without a command that opened it is declared where a later statement names it,
 * as a reader would declare it: a popup with `Popup.next` from just before the command that opened it, or with the
 * wait the session had started on its opener; a page first found among the context's pages by its place there; and
 * a segment's in its placeholder. One the export can't declare so is a marked placeholder too (Q251).
 * Steps name pages by id as well as by name, and the test keys each page's variable by its id: the variable is the
 * page's own for as long as the page, and a later page that takes the name a closed page freed is declared under a
 * variable of its own (`p2_2`). Names give only what the test prints: a variable's base, and a placeholder's text.
 */
import * as Schema from "effect/Schema"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as Reason from "../../Reason.ts"
import type * as Snapshot from "../../Snapshot.ts"
import * as Keys from "../keys.ts"
import * as Secrets from "../secrets.ts"
import * as ToolkitImpl from "../toolkit.ts"
import * as Tools from "../tools.ts"

/** A popup a command opened, by its id and name, and its opener's. */
export interface Opened {
  readonly page: string
  readonly id: string
  readonly opener: string
  readonly openerId: string
}

/** A page a step gave the session, by the name it had after the step and its id. */
export interface Named {
  readonly name: string
  readonly id: string
}

/** A tool call the session ran, by its tool, with that tool's parameters. */
export type ToolStep<K extends Tools.ToolName = Tools.ToolName> = {
  readonly [Name in K]: {
    readonly _tag: "Tool"
    readonly tool: Name
    readonly params: Tools.Params<Name>
    /** The target as a query on its page (`queryOf`), read from the snapshot the call was checked against. */
    readonly target: string | undefined
    /** The handle the call printed, a wait's (`w1`), a registration's (`r1`) or a page's name, or its outcome's text. */
    readonly result: string | undefined
    /** The id of the page it names, taken as it started. */
    readonly pageId: string | undefined
    /** The id of the page it gave: the one `newPage` opened, `control` took, or `await` collected. */
    readonly resultId: string | undefined
    /** The popups it opened. */
    readonly popups?: ReadonlyArray<Opened> | undefined
  }
}[K]

/** A command the session ran, as the test repeats it, or how it came to know a page no command opened. */
/**
 * The options a recorded navigation's `goto` is written with: the toolkit waits for `domContentLoaded` unless told
 * otherwise and `Page.goto` returns at commit, so the test waits as the session did.
 */
const waited = (waitUntil: PageNavigation.LoadState | undefined) => {
  const resolved = waitUntil ?? ToolkitImpl.defaultWaitUntil
  return resolved === "commit" ? "" : `, { waitUntil: ${JSON.stringify(resolved)} }`
}

export type Step =
  | {
    readonly _tag: "Viewport"
    readonly page: string
    readonly id: string
    readonly viewport: { readonly width: number; readonly height: number }
  }
  | {
    readonly _tag: "NewPage"
    readonly page: string
    readonly id: string
    readonly url: string | undefined
    /** How far its navigation waited, when it was told; the toolkit's default otherwise. */
    readonly waitUntil?: PageNavigation.LoadState | undefined
    /** The popups it opened, such as one its page's first document opened. */
    readonly popups?: ReadonlyArray<Opened> | undefined
  }
  | { readonly _tag: "Remove"; readonly registration: string }
  | { readonly _tag: "Rename"; readonly from: string; readonly to: string; readonly id: string }
  | {
    readonly _tag: "Segment"
    readonly file: string
    /** The pages it gave the session: opened, returned, kept or popups. */
    readonly pages?: ReadonlyArray<Named> | undefined
  }
  | {
    readonly _tag: "Eval"
    /** The page it ran on, by the name it had then. */
    readonly page: string
    readonly id: string
    /** The pages it gave the session: popups. */
    readonly pages?: ReadonlyArray<Named> | undefined
  }
  | ToolStep
  /** A popup that opened while a popup wait the session had started on its opener was pending: the wait gives it. */
  | { readonly _tag: "Popup"; readonly page: string; readonly id: string; readonly wait: string }
  /** A page the session first found among its context's pages, at `index`, with no event saying what opened it. */
  | { readonly _tag: "Listed"; readonly page: string; readonly id: string; readonly index: number }

/** The page a tool call names, if its tool takes one. */
const pageOf = (step: ToolStep): string | undefined => "page" in step.params ? step.params.page : undefined

/** The matcher each state `expect` waits for is. */
const matchers: { readonly [State in typeof Tools.ExpectedState.Type]: string } = {
  visible: "toBeVisible",
  hidden: "toBeHidden",
  enabled: "toBeEnabled",
  disabled: "toBeDisabled",
  checked: "toBeChecked"
}

/** The module whose `next` waits for each event `next` names. */
const modules: { readonly [Event in typeof Tools.Event.Type]: keyof typeof imports } = {
  navigation: "PageNavigation",
  popup: "Popup",
  dialog: "Dialog",
  download: "Download",
  response: "NetworkResponse",
  console: "ConsoleMessage"
}

/** The tools that only read, which the test doesn't repeat. */
const reads = new Set(["pages", "tabs", "snapshot", "find", "screenshot", "history"])

/**
 * The pages the test's statements name, and so must declare, by id: a step's page (an evaluation's placeholder names
 * its page too), a renamed page, and the opener of a popup that is one of them, which the test waits on.
 */
const namedPages = (steps: ReadonlyArray<Step>): ReadonlySet<string> => {
  const named = new Set<string>()
  const opened: Array<Opened> = []
  for (const step of steps) {
    const ids = step._tag === "Viewport" || step._tag === "Eval" || step._tag === "Rename" ?
      [step.id] :
      step._tag === "Tool" && !reads.has(step.tool) && step.tool !== "release"
      ? [step.pageId].filter((id) => id !== undefined)
      : []
    for (const id of ids) named.add(id)
    if (step._tag === "Tool" || step._tag === "NewPage") opened.push(...step.popups ?? [])
  }
  for (let size = -1; size !== named.size;) {
    size = named.size
    for (const popup of opened) if (named.has(popup.id)) named.add(popup.openerId)
  }
  return named
}

/** Names as a sentence lists them: `a`, `a and b`, `a, b, and c`. */
const listed = (names: ReadonlyArray<string>) =>
  names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`

/** Where the session's browser came from, as the test's layer names it. */
export type Browser =
  | {
    readonly _tag: "Launch"
    readonly backend: "chromium" | "firefox" | "webkit"
    readonly executablePath: string
    /** The arguments the session added to the browser's command line, when it added any. */
    readonly args?: ReadonlyArray<string> | undefined
    /** `false` when the session showed the browser's window. */
    readonly headless?: false | undefined
  }
  | {
    readonly _tag: "Attach"
    readonly backend: "chromium" | "bidi" | "webkit"
    /** The endpoint the session connects to. */
    readonly endpoint: string
    /** The endpoint as `--attach` gave it, when the session connects to another: a BiDi one it added `/session` to. */
    readonly supplied?: string | undefined
    /** The variable that held the endpoint, when `--attach-env` named one: nothing written or printed may hold it. */
    readonly variable?: string | undefined
  }

const quote = (text: string) => JSON.stringify(text)

/** Text as it stands inside a template literal. */
const literal = (text: string) =>
  JSON.stringify(text).slice(1, -1).replace(/\\"/g, `"`).replace(/`|\$\{/g, (match) => `\\${match}`)

/** Whether a session launches WebKit, which reaches its browser over TCP. */
const launchesWebKit = (browser: Browser) => browser._tag === "Launch" && browser.backend === "webkit"

const isRef = Schema.is(Tools.Ref)

/** Whether a snapshot node is an iframe, whose children are its frame's tree. */
const isFrame = (node: Snapshot.Node): boolean => node.role._tag === "Aria" && node.role.role === "iframe"

/** A snapshot's iframe nodes, in the depth-first order the snapshot walks them, with or without refs inside. */
const framesOf = (root: Snapshot.Node): ReadonlyArray<Snapshot.Node> => {
  const frames: Array<Snapshot.Node> = []
  const visit = (node: Snapshot.Node) => {
    if (isFrame(node)) frames.push(node)
    node.children.forEach(visit)
  }
  visit(root)
  return frames
}

/** The refs of an iframe's own document: its frame's tree, without the trees of the frames inside it. */
const ownRefs = (iframe: Snapshot.Node): ReadonlyArray<string> => {
  const refs: Array<string> = []
  const visit = (node: Snapshot.Node) => {
    for (const child of node.children) {
      if (child.ref._tag === "Some") refs.push(child.ref.value)
      if (!isFrame(child)) visit(child)
    }
  }
  visit(iframe)
  return refs
}

/** Whether a ref names an element of the page's own document, with no frame prefix (`e12`, not `f2e12`). */
const isTopLevel = (ref: string): boolean => /^e\d+$/.test(ref)

/**
 * A query run in the frame of the snapshot's iframe at a place, or that iframe's own locator when `query` is
 * `undefined`. The place counts the snapshot's iframe nodes depth-first, as `framesOf` does, so the replay finds the
 * iframe in a fresh snapshot of its page, which counts as the recording's did: hidden iframes left out, slotted ones
 * where they render, and `<frame>` elements included. It waits for a snapshot with an iframe at that place, so its pipe
 * expression returns an effect of the locator.
 */
const atFrame = (place: number, query: string | undefined): string => `pipe((page) => Effect.gen(function*() {
          let iframe = page.locator(":not(*)")
          yield* Expect.that(page.snapshot().pipe(Effect.map((snapshot) => {
            // The snapshot's iframes, depth-first
            const frames = []
            const walk = [snapshot.root]
            for (let node = walk.pop(); node !== undefined; node = walk.pop()) {
              if (node.role._tag === "Aria" && node.role.role === "iframe") frames.push(node)
              walk.push(...[...node.children].reverse())
            }
            const found = frames[${place}]
            if (found === undefined || found.ref._tag !== "Some") return false
            iframe = snapshot.ref(found.ref.value)
            return true
          })), Condition.make(${
            quote(`an iframe at place ${place + 1} among the snapshot's iframes`)
          }, (found) => found))
          return ${query === undefined ? "iframe" : `page.frame(iframe).${query}`}
        }))`

/** A query scoped to the frame of the snapshot's iframe at a place, or the query itself for no place (`-1`). */
const inFrame = (place: number, query: string): string => place < 0 ? query : atFrame(place, query)

/**
 * A target as a query on its page, such as `getByRole("button")`; a ref as its snapshot named it. The test puts the
 * page's variable before it, which a page renamed later changes. A ref inside a frame is scoped to the frame of the
 * iframe whose document holds its element, and an iframe's own ref is that iframe: either is found in a fresh snapshot
 * by the iframe's place among the snapshot's iframes, since the ref's frame prefix is the recording page's. These, and
 * a framed unnamed or named password query, wait for a matching snapshot, so their pipe expressions return an effect
 * of the locator.
 */
export const queryOf = (
  target: string,
  snapshot: Snapshot.Snapshot | undefined
): string => {
  const recorded = snapshot === undefined ? undefined : [...snapshot.refs.keys()].find((ref) => ref === target)
  const node = recorded === undefined ? undefined : snapshot?.refs.get(recorded)
  // Password refs in frames need snapshot locators to retain their document.
  if (
    isRef(target) ||
    (node?.role._tag === "Inferred" && node.role.evidence.includes("password"))
  ) {
    if (node === undefined) return `locator("*") /* ${target}: no snapshot named it */`
    const name = node.name._tag === "None" ? undefined : node.name.value
    const frames = snapshot === undefined ? [] : framesOf(snapshot.root)
    // An iframe's own ref, at the page or in a frame, is the iframe a fresh snapshot has at its place
    if (isFrame(node)) {
      const place = frames.findIndex((iframe) => iframe.ref._tag === "Some" && iframe.ref.value === target)
      if (place >= 0) return atFrame(place, undefined)
    }
    // A framed ref's element is in the document of the iframe whose own refs include it
    const place = isTopLevel(target) ? -1 : frames.findIndex((iframe) => ownRefs(iframe).includes(target))
    if (node.role._tag === "Aria") {
      return inFrame(
        place,
        name === undefined
          ? `getByRole(${quote(node.role.role)})`
          : `getByRole(${quote(node.role.role)}, { name: ${quote(name)}, exact: true })`
      )
    }
    if (node.role.evidence.includes("password")) {
      if (name === undefined && isTopLevel(target)) return "locator(\"input[type=password]\")"
      // A frame's ref prefix is the recording page's, which a replay page doesn't give again: the frame is found by
      // its iframe's place among the snapshot's iframes, in the order the snapshot walks them
      const frame = snapshot === undefined
        ? -1
        : framesOf(snapshot.root).findIndex((iframe) => ownRefs(iframe).includes(target))
      // Match computed names, or unnamed framed controls, without choosing a first match.
      return `pipe((page) => Effect.gen(function*() {
          let matches = page.locator(":not(*)")
          yield* Expect.that(page.snapshot().pipe(Effect.flatMap((snapshot) => Effect.gen(function*() {
            let found = false
            let documentPrefix${
              name === undefined
                ? `
            // The nodes of the document of the snapshot's iframe at the recorded place, without its frames' trees
            const frames = []
            const walk = [snapshot.root]
            for (let node = walk.pop(); node !== undefined; node = walk.pop()) {
              if (node.role._tag === "Aria" && node.role.role === "iframe") frames.push(node)
              walk.push(...[...node.children].reverse())
            }
            const candidates = []
            const inside = frames[${frame}] === undefined ? [] : [...frames[${frame}].children]
            for (let node = inside.pop(); node !== undefined; node = inside.pop()) {
              candidates.push(node)
              if (!(node.role._tag === "Aria" && node.role.role === "iframe")) inside.push(...node.children)
            }`
                : `
            const candidates = snapshot.refs.values()`
            }
            for (const node of candidates) {
              if (node.ref._tag !== "Some") continue
              const ref = node.ref.value
              if (node.role._tag === "Inferred" && node.role.evidence.includes("password") &&
                ${
                  name === undefined
                    ? `node.name._tag === "None"`
                    : `node.name._tag !== "None" && node.name.value === ${quote(name)}`
                }) {
                const prefix = ref.slice(0, ref.indexOf("e"))
                if (found && prefix !== documentPrefix) {
                  return yield* Effect.fail(new Error("Ambiguous password matches across documents: narrow the exported locator manually to one frame or document."))
                }
                documentPrefix = prefix
                const current = snapshot.ref(ref)
                matches = found ? matches.or(current) : current
                found = true
              }
            }
            return found
          }))), Condition.make(${
            quote(
              name === undefined
                ? `an unnamed password control in the document of the snapshot's iframe ${frame + 1}`
                : "a password control with the recorded accessible name"
            )
          }, (found) => found))
          return matches
        }))`
    }
    return inFrame(
      place,
      name === undefined
        ? `locator("*") /* ${target}: a ${node.role.role} element with no name */`
        : `getByText(${quote(name)}, { exact: true })`
    )
  }
  const [kind, ...rest] = target.split("=")
  const value = rest.join("=")
  const exact = /^"(.*)"$/.exec(value)?.[1]
  switch (kind) {
    case "role": {
      const match = /^([a-z]+)(?:\[name="(.*)"\])?$/.exec(value)
      return match?.[2] === undefined
        ? `getByRole(${quote(match?.[1] ?? value)})`
        : `getByRole(${quote(match[1]!)}, { name: ${quote(match[2])}, exact: true })`
    }
    case "text":
      return exact === undefined
        ? `getByText(${quote(value)})`
        : `getByText(${quote(exact)}, { exact: true })`
    case "label":
      return exact === undefined
        ? `getByLabel(${quote(value)})`
        : `getByLabel(${quote(exact)}, { exact: true })`
    case "testid":
      return `getByTestId(${quote(exact ?? value)})`
    default:
      return `locator(${quote(value)})`
  }
}

/**
 * Whether a query waits for a snapshot: a framed ref's, an iframe's own, or a snapshot-based password query, which
 * all start so. Any other query starts with a locator method's name, so a selector's text can't produce this.
 */
const waitsForSnapshot = (query: string): boolean => query.startsWith("pipe((page) => Effect.gen(")

/** A query on a page's variable. Snapshot-based queries wait for a matching snapshot first, so they're yielded. */
const queryOn = (page: string, query: string): string =>
  waitsForSnapshot(query) ? `(yield* ${page}.${query})` : `${page}.${query}`

/** A locator expression for a target, on the page variable `page`. */
export const locatorOf = (page: string, target: string, snapshot: Snapshot.Snapshot | undefined): string =>
  queryOn(page, queryOf(target, snapshot))

/** A JavaScript name for a page's name. */
const variable = (name: string) => {
  const camel = name.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
  return /^[A-Za-z_$][\w$]*$/.test(camel) ? camel : `page_${camel.replace(/\W/g, "_")}`
}

/** The names the test file declares besides its pages, which a page's variable mustn't take. */
const reserved = [
  "browser",
  "context",
  "describe",
  "it",
  "layer",
  "saved",
  "Bidi",
  "Chromium",
  "Effect",
  "FileSystem",
  "Firefox",
  "HttpServerResponse",
  "Layer",
  "NodeServices",
  "NodeSocket",
  "Redacted",
  "Schema",
  "SocketConnector",
  "WebKit"
]

const imports = {
  Browser: "Browser",
  Condition: "Condition",
  Config: "Config",
  Deadline: "Deadline",
  Dialog: "Dialog",
  Download: "Download",
  Expect: "Expect",
  NetworkResponse: "NetworkResponse",
  PageNavigation: "PageNavigation",
  Popup: "Popup",
  Route: "Route",
  ConsoleMessage: "ConsoleMessage",
  StorageState: "StorageState"
} as const

/**
 * Whether the test file can hold an endpoint, given as `--attach` was: one that parses, with `//` right after its
 * scheme, no username or password, and no `?` or `#` anywhere, even with nothing after it. Any other may hold a
 * credential. The text itself is read for all but the username and password, since parsing adds a missing `//` and
 * drops an empty query or fragment. A token in the path isn't recognized.
 */
const isPublic = (supplied: string): boolean => {
  const url = URL.parse(supplied)
  return url !== null && url.username === "" && url.password === "" &&
    /^\s*[a-z][a-z\d+.-]*:\/\//i.test(supplied) && !/[?#]/.test(supplied)
}

/** The variable the test reads its browser's endpoint from: one that holds none of the session's secrets. */
const endpointVariableOf = (secrets: Readonly<Record<string, string>>): string => {
  const taken = new Set(Object.values(secrets))
  const name = "BROWSER_WS_ENDPOINT"
  if (!taken.has(name)) return name
  let n = 2
  while (taken.has(`${name}_${n}`)) n++
  return `${name}_${n}`
}

/**
 * The test file, what each of its placeholders stands for, and the variable it reads its browser's endpoint from when
 * the file can't hold that, both of which `export test` lists.
 */
export const render = (options: {
  readonly name: string
  readonly browser: Browser
  readonly secrets: Readonly<Record<string, string>>
  readonly state: string | undefined
  /** The session `start --fork` copied the state of, which no file holds. */
  readonly fork?: string | undefined
  /** The profile `start --user-data-dir` gave the session's browser, which that browser keeps locked. */
  readonly userDataDir?: string | undefined
  readonly viewport?: { readonly width: number; readonly height: number } | undefined
  readonly steps: ReadonlyArray<Step>
}): {
  readonly text: string
  readonly placeholders: ReadonlyArray<string>
  readonly endpointVariable: string | undefined
} => {
  const used = new Set<keyof typeof imports | "Redacted">(["Browser"])
  const placeholders: Array<string> = []
  const contextOptions = [
    options.viewport === undefined
      ? undefined
      : `emulation: { viewport: { width: ${options.viewport.width}, height: ${options.viewport.height} } }`
  ].filter((value) => value !== undefined).join(", ")
  const settings = contextOptions === "" ? undefined : contextOptions
  // What the test can't start from, it says, and starts without
  const started = [
    ...(options.fork === undefined ? [] : [
      `// The session started from session ${options.fork}'s state (start --fork), which no file holds: this test's context starts empty`
    ]),
    ...(options.userDataDir === undefined ? [] : [
      `// The session's browser ran on the profile at ${options.userDataDir} (start --user-data-dir), which that browser keeps locked: profile replay is unsupported; this test's starts with an empty one`
    ])
  ]
  const body: Array<string> = options.browser._tag === "Attach" && options.browser.backend === "webkit"
    ? [...started, "const context = yield* (yield* Browser.Browser).defaultContext.control"]
    : options.state === undefined
    ? [...started, `const context = yield* Browser.newContext(${settings === undefined ? "" : `{ ${settings} }`})`]
    : [
      ...started,
      `const saved = yield* (yield* FileSystem.FileSystem).readFileString(${quote(options.state)})`,
      `const context = yield* Browser.newContext({ storageState: yield* Schema.decodeEffect(StorageState.Json)(saved)${
        settings === undefined ? "" : `, ${settings}`
      } })`
    ]
  if (options.state !== undefined) used.add("StorageState")
  // A route or dialog handler the session removed keeps its handle, whose remove ends it where the session did
  const removed = new Set(options.steps.flatMap((step) => step._tag === "Remove" ? [step.registration] : []))
  const handle = (step: Step) =>
    step._tag === "Tool" && step.result !== undefined && removed.has(step.result) ? `const ${step.result} = ` : ""
  // Each page's variable, by its id: a page renamed is the variable of its new name
  const taken = new Set([...reserved, ...Object.keys(imports)])
  const fresh = (base: string) => {
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`
    taken.add(name)
    return name
  }
  const variables = new Map<string, string>()
  const declare = (id: string, page: string) => {
    const name = fresh(variable(page))
    variables.set(id, name)
    return name
  }
  // A page no command opened is declared only where a statement names it
  const named = namedPages(options.steps)
  /** By id, the popups a wait the session started gives, declared from it when a statement first names them. */
  const pending = new Map<string, string>()
  /** A page's variable, declared first if it's a page the session only saw, or a placeholder if no step opened it. */
  const use = (id: string, page: string): string => {
    const known = variables.get(id)
    if (known !== undefined) return known
    const wait = pending.get(id)
    pending.delete(id)
    const declared = declare(id, page)
    if (wait !== undefined) {
      body.push(`const ${declared} = yield* ${wait}`)
      return declared
    }
    placeholders.push(`page ${page}, which no command the test repeats opened`)
    body.push(
      `// TODO page ${page}: the session had it, but no command the test repeats opened it; declare it here, as ${declared}`
    )
    return declared
  }
  /**
   * A command's popups that a statement names: each opener's first is waited for with `Popup.next` from just before
   * the command, or, for the page the command opens, from just after it's declared. `Popup.next` gives an opener's
   * first popup alone, so a second popup of one opener, or a popup of a popup, that the same command opened is a
   * placeholder, whether or not a statement names the popups before it.
   */
  const popupsOf = (popups: ReadonlyArray<Opened> | undefined, self: string | undefined) => {
    // Which popup is an opener's first is decided over all of them, in the order they opened, named or not
    const all = popups ?? []
    const ours = new Set(all.map((popup) => popup.id))
    const firsts = new Set<string>()
    const waits = all.flatMap((popup) => {
      const first = !firsts.has(popup.openerId) && !ours.has(popup.openerId)
      firsts.add(popup.openerId)
      return named.has(popup.id) ? [{ ...popup, first, wait: undefined as string | undefined }] : []
    })
    const subscribe = (own: boolean) => {
      for (const each of waits) {
        if (!each.first || (each.openerId === self) !== own) continue
        used.add("Popup")
        const opener = use(each.openerId, each.opener)
        each.wait = fresh(`${opener}Popups`)
        body.push(`const ${each.wait} = yield* Popup.next(${opener})`)
      }
    }
    return {
      before: () => subscribe(false),
      declared: () => subscribe(true),
      after: () => {
        for (const each of waits) {
          if (each.wait !== undefined) {
            body.push(`const ${declare(each.id, each.page)} = yield* ${each.wait}`)
            continue
          }
          const declared = declare(each.id, each.page)
          placeholders.push(`page ${each.page}, a popup that Popup.next can't single out`)
          body.push(
            `// TODO page ${each.page}: one of several popups the command above opened, which Popup.next can't single out; declare it here, as ${declared}`
          )
        }
      }
    }
  }
  // A secret's `%name%` anywhere in a fill's value or a URL is its value, which the session put in as the call ran;
  // any other `%…%`, such as a URL's `%C3%`, is text, as the session sent it (Q250)
  const split = (text: string) => Secrets.split(text, Object.keys(options.secrets))
  const hasSecret = (text: string) => split(text).length > 1
  const secret = (name: string) => {
    used.add("Config")
    return `yield* Config.Redacted(${quote(options.secrets[name]!)})`
  }
  /** A string with the secrets' values put in where the session put them, built from each secret's config. */
  const revealed = (text: string) => {
    const parts = split(text)
    if (parts.length === 1) return quote(text)
    used.add("Redacted")
    const value = (name: string) => `Redacted.value(${secret(name)})`
    if (parts.length === 3 && parts[0] === "" && parts[2] === "") return value(parts[1]!)
    return `\`${parts.map((part, index) => index % 2 === 1 ? `\${${value(part)}}` : literal(part)).join("")}\``
  }
  /** A fill's value: one with a secret in it stays redacted, as the session filled it. */
  const filled = (text: string) => {
    const parts = split(text)
    if (parts.length === 3 && parts[0] === "" && parts[2] === "") return secret(parts[1]!)
    return parts.length > 1 ? `Redacted.make(${revealed(text)})` : quote(text)
  }
  const viewports = new Map<string, string>()
  for (const step of options.steps) {
    const input = step._tag === "Tool" ? step.params : step._tag === "NewPage" ? step.url : undefined
    for (const diagnostic of Secrets.diagnostics(input, Object.keys(options.secrets))) {
      body.push(
        `// ${
          diagnostic.replace(
            /[\r\n\u2028\u2029]/g,
            (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
          )
        }`
      )
    }
    if (step._tag === "Viewport") {
      const page = use(step.id, step.page)
      const registration = fresh(`${page}Viewport`)
      body.push(
        `const ${registration} = yield* ${page}.emulate({ viewport: { width: ${step.viewport.width}, height: ${step.viewport.height} } })`
      )
      const previous = viewports.get(page)
      if (previous !== undefined) body.push(`yield* ${previous}.remove`)
      viewports.set(page, registration)
      continue
    }
    if (step._tag === "Eval") {
      const target = use(step.id, step.page)
      const pages = (step.pages ?? []).filter((page) => named.has(page.id) && !variables.has(page.id)).map((page) =>
        declare(page.id, page.name)
      )
      const declaring = pages.length === 0 ? "" : `, declaring ${listed(pages)}`
      placeholders.push(`strider eval on ${target}: restore browser evaluation and its side effects${declaring}`)
      body.push(
        `// TODO strider eval on ${target}: restore browser evaluation and its side effects; source omitted for capture${declaring}`
      )
      continue
    }
    if (step._tag === "Segment") {
      // A segment runs only inside a session: its code goes here by hand, declaring the pages later steps name
      const pages = (step.pages ?? []).filter((page) => named.has(page.id) && !variables.has(page.id)).map((page) =>
        declare(page.id, page.name)
      )
      const declaring = pages.length === 0 ? "" : `, declaring ${listed(pages)}`
      placeholders.push(`strider run ${step.file}, which runs only in a session${declaring}`)
      body.push(`// TODO strider run ${step.file}: a segment runs only in a session; put its steps here${declaring}`)
      continue
    }
    if (step._tag === "Popup") {
      if (!variables.has(step.id)) pending.set(step.id, step.wait)
      continue
    }
    if (step._tag === "Listed") {
      // As a reader waits for a page no event announces: by its place among the context's pages
      if (named.has(step.id) && !variables.has(step.id)) {
        body.push(
          `const ${declare(step.id, step.page)} = (yield* context.pages.waitFor((pages) => pages.length >= ${
            step.index + 1
          }))[${step.index}]!`
        )
      }
      continue
    }
    if (step._tag === "NewPage") {
      const popups = popupsOf(step.popups, step.id)
      popups.before()
      const page = declare(step.id, step.page)
      body.push(`const ${page} = yield* context.newPage`)
      popups.declared()
      if (step.url !== undefined) body.push(`yield* ${page}.goto(${revealed(step.url)}${waited(step.waitUntil)})`)
      popups.after()
      continue
    }
    if (step._tag === "Remove") {
      body.push(`yield* ${step.registration}.remove`)
      continue
    }
    if (step._tag === "Rename") {
      // `page name`: later steps name the page by its new name, which is a variable of its own from here
      const from = use(step.id, step.from)
      const to = declare(step.id, step.to)
      body.push(`const ${to} = ${from}`)
      const viewport = viewports.get(from)
      if (viewport !== undefined) {
        viewports.delete(from)
        viewports.set(to, viewport)
      }
      continue
    }
    if (reads.has(step.tool)) continue
    if (step.tool === "control") {
      // A tab the session took from the browser: the test takes it with control, or opens its own page, under the
      // variable later steps use
      const tab = step.params.tab ?? step.params.url
      placeholders.push(`strider control ${tab}, a tab of the browser's own`)
      body.push(
        `// TODO strider control ${tab}: a tab of the browser's own; take it with page.control in the test${
          step.result === undefined || step.resultId === undefined ? "" : `, as ${declare(step.resultId, step.result)}`
        }`
      )
      continue
    }
    if (step.tool === "release") {
      // Where the session gave the tab back, which ends the scope control took it in
      const name = step.params.page
      placeholders.push(`strider release -p ${name}, which gives back a tab the test takes by hand`)
      body.push(
        `// TODO strider release -p ${name}: the session gave the tab back here; close the scope it was taken in`
      )
      continue
    }
    const pageName = pageOf(step)
    // A recorded call that names a page took its id as it started
    const page = pageName === undefined ? "page" : use(step.pageId ?? pageName, pageName)
    // Snapshot-based queries wait with Expect.that and a Condition; any other query uses neither
    if (step.target !== undefined && waitsForSnapshot(step.target)) {
      used.add("Condition")
      used.add("Expect")
    }
    const target = step.target === undefined ? "" : queryOn(page, step.target)
    // Through strider mcp, newPage opens a page under the name the toolkit gave it
    const opens = step.tool === "newPage" ? step.result ?? step.params.name ?? "page" : undefined
    const opensId = opens === undefined ? undefined : step.resultId ?? opens
    const popups = popupsOf(step.popups, opensId)
    popups.before()
    switch (step.tool) {
      case "newPage": {
        const opened = declare(opensId!, opens!)
        body.push(`const ${opened} = yield* context.newPage`)
        popups.declared()
        if (step.params.url !== undefined) {
          body.push(`yield* ${opened}.goto(${revealed(step.params.url)}${waited(step.params.waitUntil)})`)
        }
        break
      }
      case "goto":
        body.push(`yield* ${page}.goto(${revealed(step.params.url)}${waited(step.params.waitUntil)})`)
        break
      case "back":
        body.push(`yield* ${page}.back()`)
        break
      case "click":
        body.push(`yield* ${target}.click()`)
        break
      case "fill":
        body.push(`yield* ${target}.fill(${filled(step.params.value)})`)
        break
      case "press": {
        // A chord the session pressed, such as Meta+k, is its key with the library's modifiers held
        const chord = Keys.chord(step.params.key)
        const pressed = chord instanceof Reason.InvalidInput || chord.modifiers.length === 0
          ? quote(step.params.key)
          : `${quote(chord.key)}, { modifiers: [${chord.modifiers.map(quote).join(", ")}] }`
        body.push(
          step.params.target === undefined
            ? `yield* ${page}.keyboard.press(${pressed})`
            : `yield* ${target}.press(${pressed})`
        )
        break
      }
      case "select":
        body.push(
          `yield* ${target}.selectOption([${
            step.params.values.map((label) => `{ label: ${quote(label)} }`).join(", ")
          }])`
        )
        break
      case "scroll":
        body.push(`yield* ${target}.scrollIntoView()`)
        break
      case "expect": {
        used.add("Expect")
        body.push(`yield* ${target}.pipe(Expect.${matchers[step.params.state]})`)
        const text = step.params.text
        if (text !== undefined) {
          // A text with a secret in it isn't checked: a failed check prints the text it expected
          body.push(
            hasSecret(text)
              ? `// Left out: the session's check that this contains ${
                quote(text)
              }, which has a secret in it, since a failed check prints the text it expected`
              : `yield* ${target}.pipe(Expect.toContainText(${quote(text)}))`
          )
        }
        break
      }
      case "next": {
        const wait = step.result ?? "wait"
        const module = modules[step.params.event]
        used.add(module)
        // --within is the deadline the wait took at next, as Deadline.within around next gives it. A duration
        // parses with any whitespace before its unit, and Duration.Input's type takes one space
        const within = step.params.within === undefined
          ? ""
          : `.pipe(Deadline.within(${quote(step.params.within.replace(/\s+/, " "))}))`
        if (within !== "") used.add("Deadline")
        body.push(
          `const ${wait} = yield* ${module}.next(${page}${
            module === "NetworkResponse" ? `, { url: ${quote(step.params.url ?? "")} }` : ""
          })${within}`
        )
        break
      }
      case "await": {
        // A popup the session collected has the id the toolkit reported, and its name is in the result; a popup a
        // statement named before the session collected it is declared already
        const popupId = step.resultId
        const popup = popupId === undefined || step.result === undefined
          ? undefined
          : /^popup (.+?), at /s.exec(step.result)?.[1]
        if (popupId !== undefined) pending.delete(popupId)
        body.push(
          popup === undefined || popupId === undefined || variables.has(popupId)
            ? `yield* ${step.params.wait}`
            : `const ${declare(popupId, popup)} = yield* ${step.params.wait}`
        )
        break
      }
      case "route": {
        used.add("Route")
        const { action, body: text, contentType, pattern, status } = step.params
        const decision = action === "abort"
          ? "Route.abort()"
          : action === "continue"
          ? "Route.continue"
          : `Route.fulfill(HttpServerResponse.text(${quote(text ?? "")}, { status: ${status ?? 200}${
            contentType === undefined ? "" : `, contentType: ${quote(contentType)}`
          } }))`
        body.push(`${handle(step)}yield* ${page}.route(${quote(pattern)}, () => ${decision})`)
        break
      }
      case "dialog": {
        used.add("Dialog")
        const { decision, text } = step.params
        body.push(
          handle(step) + (decision === "accept" && text !== undefined
            // As in the session, a dialog of unknown kind, as every dialog on WebKit is, gets the text too
            ? `yield* Dialog.handle(${page}, (dialog) => dialog._tag === "Prompt" || dialog._tag === "Unknown" ? dialog.respond(${
              quote(text)
            }) : dialog._tag === "BeforeUnload" ? dialog.leave : dialog.accept)`
            : `yield* Dialog.handle(${page}, Dialog.${decision === "accept" ? "acceptAll" : "dismissAll"})`)
        )
        break
      }
    }
    popups.after()
  }
  const layer = options.browser._tag === "Launch"
    ? {
      chromium: { module: "chromium", name: "Chromium" },
      firefox: { module: "firefox", name: "Firefox" },
      webkit: { module: "webkit", name: "WebKit" }
    }[options.browser.backend]
    : options.browser.backend === "chromium"
    ? { module: "chromium", name: "Chromium" }
    : options.browser.backend === "webkit"
    ? { module: "webkit", name: "WebKit" }
    : { module: "bidi", name: "Bidi" }
  const attachedTo = options.browser._tag === "Attach" ? options.browser : undefined
  const endpointVariable = attachedTo === undefined ||
      (attachedTo.variable === undefined && isPublic(attachedTo.supplied ?? attachedTo.endpoint))
    ? undefined
    : endpointVariableOf(options.secrets)
  if (endpointVariable !== undefined) used.add("Config").add("Redacted")
  // The session adds /session to a BiDi endpoint given without a path, which Bidi.layerConnect takes as it is
  const endpointPath = attachedTo?.backend === "bidi" && URL.parse(attachedTo.endpoint)?.pathname === "/session"
    ? ", with the path /session"
    : ""
  const connect = (endpoint: string) =>
    `${layer.name}.${attachedTo?.backend === "webkit" ? "layerAttach" : "layerConnect"}(${endpoint})`
  const browserLayer = options.browser._tag === "Launch"
    ? `${layer.name}.layer({ ${
      [
        `executablePath: ${quote(options.browser.executablePath)}`,
        ...(options.browser.args === undefined ? [] : [`args: [${options.browser.args.map(quote).join(", ")}]`]),
        ...(options.browser.headless === undefined ? [] : ["headless: false"])
      ].join(", ")
    } })`
    : endpointVariable === undefined
    ? connect(quote(options.browser.endpoint))
    : [
      `Layer.unwrap(Effect.gen(function*() {`,
      `  const endpoint = yield* Config.Redacted(${quote(endpointVariable)})`,
      `  return ${connect("Redacted.value(endpoint)")}`,
      `}))`
    ].join("\n")
  const library = [...used].flatMap((each) => each === "Config" || each === "Redacted" ? [] : [imports[each]]).sort()
  const needsResponse = options.steps.some((step) =>
    step._tag === "Tool" && step.tool === "route" && step.params.action === "fulfill"
  )
  // Attaching to a browser and launching Firefox need a WebSocket constructor, which NodeServices doesn't provide
  const needsWebSocket = options.browser._tag === "Attach" || options.browser.backend === "firefox"
  // A test that reads a state file needs the FileSystem its browser's layer is built with
  const provide = options.state === undefined ? "Layer.provide" : "Layer.provideMerge"
  const lines = [
    `// Exported from the strider session ${options.name}. Each statement is one command the session ran.`,
    `import * as NodeServices from "@effect/platform-node/NodeServices"`,
    `import { describe, layer } from "@effect/vitest"`,
    `import { ${library.join(", ")} } from "@usestrider/browser"`,
    `import { ${layer.name} } from "@usestrider/browser/${layer.module}"`,
    `import { ${
      [
        ...(used.has("Config") ? ["Config"] : []),
        "Effect",
        ...(options.state === undefined ? [] : ["FileSystem"]),
        "Layer",
        ...(used.has("Redacted") ? ["Redacted"] : []),
        ...(options.state === undefined ? [] : ["Schema"])
      ].join(", ")
    } } from "effect"`,
    ...(needsResponse ? [`import { HttpServerResponse } from "effect/http"`] : []),
    ...(needsWebSocket || launchesWebKit(options.browser)
      ? [`import * as NodeSocket from "@effect/platform-node/NodeSocket"`]
      : []),
    ...(launchesWebKit(options.browser)
      ? [`import { SocketConnector } from "@usestrider/browser/protocol"`]
      : []),
    ``,
    ...(endpointVariable === undefined ? [] : [
      `// Set ${endpointVariable} to the endpoint the session attached to${endpointPath}: it may hold a credential, so it isn't written here`
    ]),
    launchesWebKit(options.browser)
      ? `const browser = ${browserLayer}.pipe(${provide}(Layer.mergeAll(NodeServices.layer, SocketConnector.layer((endpoint) => NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })))))`
      : needsWebSocket
      ? `const browser = ${browserLayer}.pipe(${provide}(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))`
      : `const browser = ${browserLayer}.pipe(${provide}(NodeServices.layer))`,
    ``,
    `describe(${quote(options.name)}, () => {`,
    `  layer(browser, { excludeTestServices: true })((it) => {`,
    `    it.effect(${quote(options.name)}, () =>`,
    `      Effect.scoped(Effect.gen(function*() {`,
    ...body.map((line) => `        ${line}`),
    `      })))`,
    `  })`,
    `})`,
    ``
  ]
  return { text: lines.join("\n"), placeholders, endpointVariable }
}
