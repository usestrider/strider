/**
 * The query and actionability engine: one engine of ours, evaluated in each document's utility
 * world, the same on every backend, so a locator means the same thing in every browser.
 *
 * `engine` is self-contained: it refers to nothing outside its own body but the page's globals, because its
 * source crosses into the page as text (`install`), which also writes into it what it is given from outside, such as
 * the roles it knows (`AriaRole.all`). It is installed once per realm, out of the page's reach. L1 sends it requests
 * as JSON and reads JSON back (`Request`, `Response`).
 *
 * It reads the DOM members of anything that can be any element, or the document, through the prototypes' own
 * getters and methods, taken once as it loads (`dom`, and each labelable element's `labels`), never through the
 * object: a form's named controls are properties of the form that win over its members (`<input name="localName">`
 * makes `form.localName` the input), and where the engine shares the page's world, as on stock WebKit, a document's
 * named images, forms, embeds, objects and iframes do the same. Members of a value already known not to be a form,
 * such as an input's `value` or a shadow root's `activeElement`, are read directly.
 *
 * It tells nodes apart by brand, never with `instanceof`: by node type, read through `Node`'s own getter, and an
 * HTML or SVG element by its namespace, with an HTML element's interface given by its local name. A node keeps the
 * prototypes of the window that made it, so one adopted from an iframe's document is no instance of this window's
 * `Element`, and a page can replace the globals `instanceof` would read where the engine shares its world.
 *
 * It takes every constructor it calls with `new`, such as `MutationObserver`, and the DOM interfaces whose prototypes'
 * members it takes as it loads (`dom`), such as `Element`, once, and its cooperative part gets them from it, so a page
 * that deletes or replaces one afterward changes nothing. Where it shares the page's world, the page may do so before
 * the engine is installed: there it takes first the ones a script kept (`keepConstructors`), which launched stock
 * WebKit runs as each document starts, before the page's own scripts. A popup's opener can still change the popup's
 * window before that, and a browser Strider attached to keeps none. A constructor the engine finds nowhere fails only
 * the requests that come to need it, naming it, even partway through an expectation's round; the engine installs
 * without it. A DOM interface it takes members from is needed to install.
 *
 * The numbers it compares, such as node types and `NodeFilter.SHOW_ELEMENT`, are its own constants. It walks a node's
 * children through the `firstChild` and `nextSibling` getters, and a node list by index, never a `NodeList`'s
 * iterator. Globals it calls as it goes, such as `getComputedStyle`, and the members of a value it reads directly, are
 * still the page's where the engine shares its world.
 *
 * - **The tree** is the document's elements and those of every open shadow root, in tree order, a shadow
 *   root's elements right after its host. Closed shadow roots are invisible to scripts, so to the engine too;
 *   iframes are entered only through `frame()`, whose steps L1 resolves with the engine of each document
 *   on the way.
 * - **Text** is an element's text content in the flat tree (a shadow host's shadow tree, a slot's assigned
 *   nodes), skipping `script`, `style`, `noscript` and `template`, with a button-like `input`'s value, and
 *   whitespace collapsed and trimmed. Not `innerText`, which depends on layout and differs between engines;
 *   `toHaveText` and `toContainText` read an HTML element's `innerText` only when asked to (`useInnerText`).
 *   A text matcher, in a query, a filter, or an expectation, is handed the text, label, or attribute as written: a
 *   string compares with both sides' whitespace collapsed, and a regular expression tests it as it is.
 * - **`getByText`** matches the smallest element that says it: its text matches and no child element's does.
 *   The document's `head` isn't searched.
 * - **`getByRole`** takes the first role token the engine knows from `role`, or else the implicit role under
 *   HTML-AAM, and computes the accessible name under accname 1.2, reading text from content in its CSS
 *   `text-transform`, and a block's first letter in its `::first-letter`'s, as Chromium does, where text matchers and
 *   snapshots read it as written.
 * - **Actions** take an initial stability sample immediately, then check at each animation frame until the
 *   checks pass or the round's cap runs out. The checks (CONCEPTS.md §8) are visible, enabled, notInert,
 *   inViewport (scrolling into view once), stable across `frames` rendering updates, and receivesPointer at
 *   the action point, which the target's nearest enclosing button or link in the flat tree, or else the target,
 *   must receive; an `input`, `textarea`, `select`, or editable target must receive it itself. The rendered check
 *   independently gates the first check on a rendering update.
 * - **A measure**, an element capture's, checks only visible and stable, scrolling nothing. Its document may render
 *   no frame, as an iframe out of view does, so a measure waits 100 ms for each frame at most; once one doesn't
 *   come, it samples the box every 100 ms on a timer instead, since the page's timers can still move the element.
 */

import * as Schema from "effect/Schema"
import * as AriaRole from "../AriaRole.ts"
import type * as Browser from "../Browser.ts"
import type * as Adapter from "./adapter.ts"

/**
 * How a query matches text. An expectation's string compares without case when it has `ignoreCase`; a regular
 * expression carries its case in its flags.
 */
export type TextMatcher =
  | {
    readonly _tag: "String"
    readonly value: string
    readonly exact: boolean
    readonly ignoreCase?: boolean | undefined
  }
  | { readonly _tag: "RegExp"; readonly source: string; readonly flags: string }

/** One step of a locator, applied to the matches of the steps before it. */
export type Step =
  | {
    readonly _tag: "Role"
    readonly role: string
    readonly name: TextMatcher | null
    readonly description: TextMatcher | null
    readonly includeHidden: boolean
    readonly level?: number | undefined
    readonly checked?: boolean | undefined
    readonly pressed?: boolean | undefined
    readonly expanded?: boolean | undefined
    readonly selected?: boolean | undefined
    readonly disabled?: boolean | undefined
  }
  | { readonly _tag: "Text"; readonly matcher: TextMatcher }
  | { readonly _tag: "Label"; readonly matcher: TextMatcher }
  | { readonly _tag: "Placeholder"; readonly matcher: TextMatcher }
  | { readonly _tag: "AltText"; readonly matcher: TextMatcher }
  | { readonly _tag: "Title"; readonly matcher: TextMatcher }
  /** Elements whose `attribute`, the context's test-id attribute when the locator was made, matches. */
  | { readonly _tag: "TestId"; readonly matcher: TextMatcher; readonly attribute: string }
  | { readonly _tag: "Css"; readonly selector: string }
  /** An XPath expression's element nodes, from the document or, chained, from each element so far. */
  | { readonly _tag: "XPath"; readonly expression: string }
  | { readonly _tag: "Nth"; readonly index: number }
  | { readonly _tag: "First" }
  | { readonly _tag: "Last" }
  | {
    readonly _tag: "Filter"
    readonly hasText: TextMatcher | null
    readonly hasNotText: TextMatcher | null
    readonly has: ReadonlyArray<Step> | null
    readonly hasNot: ReadonlyArray<Step> | null
    readonly visible: boolean | null
  }
  | { readonly _tag: "And"; readonly other: ReadonlyArray<Step> }
  | { readonly _tag: "Or"; readonly other: ReadonlyArray<Step> }
  /**
   * Another locator's steps, run from each element so far, so its `nth`, `first` and `last` count within each one:
   * every element they find, once, in document order.
   */
  | { readonly _tag: "Chain"; readonly steps: ReadonlyArray<Step> }
  /**
   * A frame boundary: the steps before it find an iframe, and those after it resolve in
   * the iframe's document. L1 splits steps at each one before resolution; validation receives the complete query.
   */
  | { readonly _tag: "Frame" }
  /**
   * A search across frames: the steps after it, up to the next frame boundary, resolve in whichever one document
   * of the current one and the frames under it, at any depth, they match in. L1 resolves it before the engine
   * sees the steps.
   */
  | { readonly _tag: "AnyFrame" }
  /**
   * A snapshot's ref: the one node it was given to, in the document and engine that gave
   * it, never another. L1 checks the document; the engine its generation and the node.
   */
  | { readonly _tag: "Ref"; readonly document: string; readonly generation: number; readonly ref: string }

/** Which actionability checks an action runs. */
export interface Checks {
  readonly rendered: boolean
  readonly visible: boolean
  readonly enabled: boolean
  readonly editable: boolean
  readonly notInert: boolean
  readonly inViewport: boolean
  /** Frames the rect must stay unchanged across; 0 skips the check. */
  readonly stable: number
  readonly receivesPointer: boolean
}

/** Why a target or its action preparation isn't ready. */
export const NotReady = Schema.Union([
  Schema.TaggedStruct("NoMatch", {}),
  Schema.TaggedStruct("NotVisible", {}),
  Schema.TaggedStruct("Disabled", {}),
  Schema.TaggedStruct("ReadOnly", {}),
  /**
   * `by` is the element with the `inert` attribute; `dialog` the open modal dialog outside the target, when there is
   * one: a native one, or a rendered `aria-modal` dialog that isn't inert itself.
   */
  Schema.TaggedStruct("Inert", { by: Schema.String, dialog: Schema.optional(Schema.String) }),
  Schema.TaggedStruct("BlockedByModal", { dialog: Schema.String }),
  /**
   * `unscrolled` when the inViewport check is off, so the element wasn't scrolled toward the viewport, though an iframe
   * on the way to it may have been.
   */
  Schema.TaggedStruct("OutsideViewport", { unscrolled: Schema.optional(Schema.Boolean) }),
  // `frame` names the iframe that moved, on the way to the element's document; without it, the element did
  Schema.TaggedStruct("NotStable", { frame: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct("NoRenderingOpportunity", {}),
  Schema.TaggedStruct("Covered", { by: Schema.String }),
  /** The hit test skips `element`, the target or an iframe holding it, because its `pointer-events` is `none`. */
  Schema.TaggedStruct("NoPointerEvents", { element: Schema.String }),
  /** The guard stopped the gesture: its first trusted event landed on another element. */
  Schema.TaggedStruct("Intercepted", { by: Schema.String }),
  Schema.TaggedStruct("NoSuchOption", { option: Schema.String }),
  /** A chosen option, or its optgroup, is disabled. */
  Schema.TaggedStruct("DisabledOption", { option: Schema.String }),
  /** A different text control held focus before preparing the target for insertion. */
  Schema.TaggedStruct("PreparingFocus", { from: Schema.String }),
  /** The backend can't map a point through an iframe on the way to the target, for the reason `why` gives. */
  Schema.TaggedStruct("UnmappableFrame", { backend: Schema.String, why: Schema.String })
])
export type NotReady = typeof NotReady.Type

/** An option of a `<select>`, by value, label or index. */
export type Choice =
  | { readonly value: string; readonly label?: never; readonly index?: never }
  | { readonly label: string; readonly value?: never; readonly index?: never }
  | { readonly index: number; readonly value?: never; readonly label?: never }

/**
 * What an action does in the page once its checks pass: answer the action point, and
 * guard the gesture that follows; or focus, scroll, prepare a fill, choose options, or read whether it is checked.
 */
export type Action =
  | {
    readonly _tag: "Point"
    readonly position: { readonly x: number; readonly y: number } | null
    readonly guard: boolean
    /**
     * Where the guard sends its verdict as it decides: the function in this world the adapter named, and the token
     * that tells the action it belongs to.
     */
    readonly verdict?: { readonly binding: string; readonly token: string } | undefined
    /**
     * The token the guard names itself by when it reports what it decided on the channel `run` was given, as its
     * document ends, for a caller that then has no removal to ask.
     */
    readonly reportAs?: string | undefined
    /** The id the armed guard takes, which only a `disarm` naming it removes. */
    readonly guardId?: string | undefined
    readonly checked?: boolean | undefined
  }
  | {
    readonly _tag: "Focus"
    /**
     * With `recipient`, refuses when another element then has the focus, as keys sent to the page would reach that.
     *
     * @default false
     */
    readonly recipient?: boolean | undefined
    /**
     * Whether to put the caret at the start of an `<input>` that wasn't focused, for the keys typed next.
     *
     * @default false
     */
    readonly forTyping?: boolean | undefined
  }
  | { readonly _tag: "SelectText" }
  | { readonly _tag: "Blur" }
  | { readonly _tag: "Scroll" }
  | {
    readonly _tag: "Fill"
    readonly value: string
    /**
     * The watch to keep on a field a native insertion fills, or an empty fill's Delete key edits, which
     * `insertionRead` answers from. None is kept, and the answer's `watched` is false, where the field already holds
     * the value. With `binding`, the watch also calls that function with its token once the input gets its `input`,
     * or, where it gets none and isn't lost, from a task after its `beforeinput`, or after a `keydown` the page
     * canceled, as when the page handles it.
     */
    readonly watch?: { readonly token: string; readonly binding?: string | undefined }
  }
  | { readonly _tag: "Select"; readonly choices: ReadonlyArray<Choice> }
  | { readonly _tag: "Checked" }
  | { readonly _tag: "FileInput" }
  /** Answer the element's box in its viewport, and the document's scroll offset, from the round that passed. */
  // `frame` says the element measured is an iframe on the way to another's document
  | { readonly _tag: "Measure"; readonly frame?: true }
  | { readonly _tag: "None" }

/** Whether the action can change the element in its applying round, before native input dispatch. */
export const appliesInRound = (action: Action): boolean =>
  action._tag === "Focus" || action._tag === "Scroll" || action._tag === "Fill" ||
  action._tag === "Select" || action._tag === "SelectText" || action._tag === "Blur"

/**
 * Whether the action moves the focus in its applying round. That round runs as a user gesture, since a browser may
 * refuse a script's focus without one, as stock WebKit does in a cross-origin frame.
 */
export const focusesInRound = (action: Action): boolean =>
  action._tag === "Focus" || action._tag === "Fill" || action._tag === "SelectText"

/** A one-shot read of the one match. */
export type Read =
  | { readonly _tag: "Text" }
  | { readonly _tag: "InnerText" }
  | { readonly _tag: "Value" }
  | { readonly _tag: "Html" }
  | { readonly _tag: "Attribute"; readonly name: string }
  | { readonly _tag: "Editable" }
  | { readonly _tag: "Enabled" }
  | { readonly _tag: "Checked"; readonly followLabel?: boolean; readonly uncheck?: boolean }

/** What an expectation waits for. */
export type Expectation =
  | { readonly _tag: "Attached" }
  | { readonly _tag: "Detached" }
  | { readonly _tag: "Viewport"; readonly ratio: number; readonly inViewport: boolean }
  | {
    readonly _tag: "CSS"
    readonly name: string
    readonly expected: TextMatcher
    readonly not: boolean
    readonly pseudo: "before" | "after" | null
  }
  | { readonly _tag: "Visible" }
  | { readonly _tag: "Hidden" }
  | { readonly _tag: "Enabled" }
  | { readonly _tag: "Disabled" }
  /** The one match is checked, unchecked, or, with `"indeterminate"`, in its mixed state. */
  | { readonly _tag: "Checked"; readonly expected: "checked" | "unchecked" | "indeterminate" }
  | { readonly _tag: "Focused" }
  | { readonly _tag: "Editable" }
  | { readonly _tag: "Empty" }
  /**
   * The whole text of the one match, or with `list`, of each match in order; with `useInnerText`, the rendered
   * `innerText` instead of the text content.
   */
  | {
    readonly _tag: "Text"
    readonly expected: ReadonlyArray<TextMatcher>
    readonly list: boolean
    readonly useInnerText: boolean
  }
  | { readonly _tag: "Role"; readonly expected: string }
  | { readonly _tag: "AccessibleName"; readonly expected: TextMatcher; readonly ignoreCase: boolean }
  /** The one match's accessible description or error message matches; with `not`, it doesn't. */
  | {
    readonly _tag: "AccessibleDescription" | "AccessibleErrorMessage"
    readonly expected: TextMatcher
    readonly ignoreCase: boolean
    readonly not: boolean
  }
  /** The raw class string of one match, or each match in order. */
  | { readonly _tag: "Class"; readonly expected: ReadonlyArray<TextMatcher>; readonly list: boolean }
  /**
   * The one match's class list holds each of its entry's names, or with `list`, as many matches as entries, each
   * holding its entry's names, in order; an empty list holds when nothing matches.
   */
  | {
    readonly _tag: "ContainsClass"
    readonly expected: ReadonlyArray<ReadonlyArray<string>>
    readonly list: boolean
  }
  /**
   * The one match's text contains its entry, or with `list`, the entries are contained in a subsequence of the
   * matches, in order; an empty list holds when nothing matches.
   */
  | {
    readonly _tag: "ContainsText"
    readonly expected: ReadonlyArray<TextMatcher>
    readonly list: boolean
    readonly useInnerText: boolean
  }
  | { readonly _tag: "Value"; readonly expected: TextMatcher }
  | { readonly _tag: "Values"; readonly expected: ReadonlyArray<TextMatcher> }
  | { readonly _tag: "Attribute"; readonly name: string; readonly expected: TextMatcher | null }
  | { readonly _tag: "Count"; readonly count: number }
  | { readonly _tag: "Title"; readonly expected: TextMatcher }
  /**
   * The one match's accessibility tree, or with `document` the page's from its document node, matches a pattern;
   * with `not`, it doesn't.
   */
  | { readonly _tag: "Aria"; readonly pattern: Pattern; readonly document: boolean; readonly not: boolean }

/** A pattern over the accessibility tree, as `AriaPattern` builds it. */
export type Pattern =
  | {
    readonly _tag: "Node"
    readonly role: string
    readonly name: TextMatcher
    readonly children: PatternChildren
    readonly states: PatternStates
  }
  | { readonly _tag: "Text"; readonly value: TextMatcher }
  /** A node, at the subject or at any depth beneath it, whose children match. */
  | { readonly _tag: "Anywhere"; readonly children: PatternChildren }

/** The level and states a node pattern compares; an omitted one isn't compared. */
export interface PatternStates {
  readonly level?: number | undefined
  readonly checked?: boolean | "mixed" | undefined
  readonly pressed?: boolean | "mixed" | undefined
  readonly expanded?: boolean | undefined
  readonly selected?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly invalid?: boolean | undefined
  readonly focused?: boolean | undefined
}

/** How a pattern's children are matched. */
export type PatternChildren =
  | { readonly _tag: "Exactly"; readonly patterns: ReadonlyArray<Pattern> }
  | { readonly _tag: "Including"; readonly patterns: ReadonlyArray<Pattern> }
  | { readonly _tag: "Unchecked" }

/** Why a ref no longer points at its node (`Locator.StaleRef`). */
export const Stale = Schema.Literals(["Replaced", "Detached", "Suspended", "BindingLost", "OtherSnapshot"])
export type Stale = typeof Stale.Type

/** A node of a document's accessibility tree. */
export interface SnapNode {
  readonly ref: string | null
  readonly role:
    | { readonly _tag: "Aria"; readonly role: string }
    | {
      readonly _tag: "Inferred"
      readonly role: "clickable" | "editable" | "focusable"
      readonly evidence: ReadonlyArray<string>
    }
  readonly name:
    | {
      readonly _tag: "Accessible"
      readonly value: string
      readonly from?: "text" | undefined
      readonly fieldContent?: boolean | undefined
    }
    | {
      readonly _tag: "Inferred"
      readonly value: string
      readonly from: string
      readonly fieldContent?: boolean | undefined
    }
    | { readonly _tag: "None" }
  readonly states: ReadonlyArray<string>
  /** A heading's, list item's, row's or tree item's level, when it has one. */
  readonly level?: number | undefined
  readonly editable?: boolean | undefined
  readonly validationMessage: string | null
  readonly children: ReadonlyArray<SnapNode>
  /** An iframe, whose frame's tree L1 stitches in. */
  readonly frame: boolean
}

export const SnapNode: Schema.Codec<SnapNode> = Schema.Struct({
  ref: Schema.NullOr(Schema.String),
  role: Schema.Union([
    Schema.TaggedStruct("Aria", { role: Schema.String }),
    Schema.TaggedStruct("Inferred", {
      role: Schema.Literals(["clickable", "editable", "focusable"]),
      evidence: Schema.Array(Schema.String)
    })
  ]),
  name: Schema.Union([
    Schema.TaggedStruct("Accessible", {
      value: Schema.String,
      from: Schema.optional(Schema.Literal("text")),
      fieldContent: Schema.optional(Schema.Boolean)
    }),
    Schema.TaggedStruct("Inferred", {
      value: Schema.String,
      from: Schema.String,
      fieldContent: Schema.optional(Schema.Boolean)
    }),
    Schema.TaggedStruct("None", {})
  ]),
  states: Schema.Array(Schema.String),
  level: Schema.optional(Schema.Number),
  editable: Schema.optional(Schema.Boolean),
  validationMessage: Schema.NullOr(Schema.String),
  children: Schema.Array(Schema.suspend((): Schema.Codec<SnapNode> => SnapNode)),
  frame: Schema.Boolean
})

/** A failure no waiting can mend: the one match isn't the kind of element the operation needs. */
export const Final = Schema.Union([
  Schema.TaggedStruct("WrongElement", {
    expected: Schema.String,
    element: Schema.String,
    hint: Schema.optional(Schema.String)
  }),
  Schema.TaggedStruct("NotEditable", { element: Schema.String }),
  Schema.TaggedStruct("Refused", { element: Schema.String, value: Schema.String })
])
export type Final = typeof Final.Type

const Clip = Schema.Struct({ left: Schema.Number, top: Schema.Number, right: Schema.Number, bottom: Schema.Number })
export type Clip = typeof Clip.Type

/**
 * How the iframes that embed a document show it, as the documents they are in judge them: `visible` when every one
 * is visible, `rendered` when every one is rendered but one is fully transparent, `hidden` when all have boxes
 * but one isn't rendered, and `boxless` when one has no layout box.
 */
export type FrameShown = "visible" | "rendered" | "hidden" | "boxless"

/**
 * A request routed into a frame carries how the iframes on the way show its document, and, for an action that checks
 * it, whether one of them is inert. Only that it is: the reason quotes the embedding page, which the document asked
 * may not read, so the caller keeps it and puts it in the answer.
 */
interface Embedded {
  readonly frameShown?: FrameShown
  readonly frameInert?: boolean
}

/** What the engine's `element` is asked: the one match of `steps`, or all of them. */
interface ElementRequest extends Embedded {
  readonly steps: ReadonlyArray<Step>
  /** The complete query, before frame routing splits it. */
  readonly validationSteps?: ReadonlyArray<Step>
  readonly all?: boolean
  readonly frame?: boolean
  /** For an iframe on an action's way: scrolled into view, so its frame renders (QUIRKS.md, Q110). */
  readonly scroll?: boolean
  /**
   * For an iframe: answer it with its identity, which later requests check, and how it shows its document here,
   * `[element, identity, shown]`.
   */
  readonly identify?: boolean
  /**
   * With `identify`: add why this document makes the iframe inert, as JSON, or `null` when it doesn't. An inert
   * iframe isn't scrolled into view.
   */
  readonly inert?: boolean
  /** Answer the control the element stands for, as a form action acts on: a label's control. */
  readonly control?: boolean
  /**
   * In place of `steps`: the element showing a document that the last guarded action's target has at this point,
   * answered as `identify` does, with its tag name for an identity.
   */
  readonly at?: { readonly x: number; readonly y: number }
}

/** What a `change` wait counts as a change: every signal, only animation frames, or only DOM mutations. */
export type ChangeSignals = "all" | "frames" | "mutations"

/** A request to the engine. */
export type Request =
  | { readonly op: "validationStart"; readonly token: string; readonly full: boolean }
  | { readonly op: "validationStop"; readonly token: string }
  | { readonly op: "count"; readonly steps: ReadonlyArray<Step> }
  /** Every match's count, and the first ten described, as a strictness failure gives them, whatever their count. */
  | { readonly op: "candidates"; readonly steps: ReadonlyArray<Step> }
  | { readonly op: "visible"; readonly steps: ReadonlyArray<Step> }
  | {
    readonly op: "act"
    readonly steps: ReadonlyArray<Step>
    readonly checks: Checks
    /** Visible bounds inherited from parent frames, in this document’s viewport coordinates. */
    readonly clip?: Clip
    /**
     * This frame's viewport origin in top-level page viewport coordinates, when inside one or more frames that are
     * all only moved.
     */
    readonly frameOrigin?: { readonly x: number; readonly y: number }
    /** Milliseconds this round may wait for the checks to pass. */
    readonly cap: number
    /** Read one sample for a round blocked by an ancestor iframe, without waiting, scrolling, or applying. */
    readonly diagnoseBlockedFrame?: true
    /**
     * Return after the first permitted readiness sample only when that sample recorded a blocker. Otherwise the
     * round waits like any other, retaining rendering requirements.
     */
    readonly sample?: boolean
    readonly action: Action
    /**
     * Whether to do what `action` asks once the checks pass: only under the page's input permit. Without it, the
     * round only checks, and answers the point and what it read.
     */
    readonly apply: boolean
    /** Capture stability for immediate revalidation, or consume the returned token. Expires at the next frame. */
    readonly stability?: string
    /**
     * Where the cycle of scroll alignments for a covered target stands, as an earlier round of the action
     * answered it (`NotReady.alignment`). Absent until a round finds the target covered.
     */
    readonly alignment?: number
    /**
     * The samples the last round of the attempt, or of the capture, answered (`NotReady.samples`), for this one to go
     * on from.
     */
    readonly samples?: StabilitySamples
  }
  /**
   * Removes the guard an action armed, and says whether it stopped the gesture: only the guard `guard` names, so a
   * removal that arrives late never takes down a later action's guard.
   */
  | { readonly op: "disarm"; readonly guard: string }
  | {
    readonly op: "fillGuard"
    readonly steps: ReadonlyArray<Step>
    readonly ancestor: boolean
    /** For an iframe on the way: the identity its lookup answered, which the guarded iframe must still have. */
    readonly identity?: string
    /** The id this guard takes, which only a `fillDisarm` naming it (or naming none) removes. */
    readonly guard?: string | undefined
    /**
     * For the target's guard, where the browser's own input edits it: the text it inserts, or empty for the Delete
     * key. The guard then watches for that input putting nothing in, which `fillDisarm` answers as `nothing`.
     */
    readonly text?: string | undefined
  }
  | { readonly op: "fillDisarm"; readonly guard?: string | undefined }
  /**
   * Waits for what the fill guard armed next makes of the input sent through it, answering as soon as it is known:
   * from the input's own event, before a page that its handler closes is gone, and otherwise at `fillDisarm`. Sent
   * before `fillGuard`, so it is waiting when the input arrives.
   */
  | { readonly op: "fillWatch" }
  /**
   * Inserts text with the editing command in this document's focused element, after a cancelable `beforeinput`
   * when `beforeInput` is set; answers `InFrame` when the focus is in a frame's document instead.
   */
  | {
    readonly op: "insert"
    readonly text: string
    readonly beforeInput: boolean
    /** The document has child frames: answer `FocusHidden` where the focus may be in one the script can't see. */
    readonly frames?: boolean
    /** The focus was found to be in this document, so insert here without asking where it is. */
    readonly here?: boolean
    /** This document said it has the focus: answer `FocusLeft` where it no longer does. */
    readonly claimed?: boolean
    /** For a fill: answer that nothing was inserted when the element is unchanged and can't take text. */
    readonly fill?: boolean
  }
  /**
   * Answers what the watch of a native fill saw of its insertion and removes it. Its token is then over: a round
   * that arrives after this arms no watch for it.
   */
  | { readonly op: "insertionRead"; readonly watch: string }
  | { readonly op: "hasFocus" }
  | { readonly op: "read"; readonly steps: ReadonlyArray<Step>; readonly read: Read }
  /**
   * The one match, named by the first of the queries a person would write that finds only it in this document:
   * its test id by `testIdAttribute`, role and name, label, placeholder, alt text, title, text, then CSS from its id
   * or `name`, then its tag and position.
   */
  | { readonly op: "normalize"; readonly steps: ReadonlyArray<Step>; readonly testIdAttribute: string }
  | {
    readonly op: "expect"
    readonly steps: ReadonlyArray<Step>
    readonly token?: string | undefined
    readonly expectation: Expectation
    /** Milliseconds this round may wait in the page for the expectation to hold. */
    readonly cap: number
    /**
     * Whether the last round answered with a provisional observation: this round then answers as soon as it has a
     * complete one, before its cap.
     */
    readonly provisional?: boolean | undefined
  }
  | { readonly op: "expectStop"; readonly token: string }
  /**
   * A wait for the first change the page makes (a mutation, an `input`, `change` or focus event, an animation frame)
   * since `token` was armed, or `cap` milliseconds: what a check made outside the engine waits on before it checks
   * again. It answers at once when the change came before it, and with `token: null` arms only. Either way it arms
   * the watch `next` names as it answers, for the next wait: the caller names it before sending, so it can release a
   * watch whose answer never reaches it. Its steps only route it to the document their match is in.
   * `signals` narrows what counts as a change: `frames` only an animation frame, `mutations` only a mutation.
   */
  | {
    readonly op: "change"
    readonly steps: ReadonlyArray<Step>
    readonly token: string | null
    /** The token the watch armed for the next wait is known by, chosen by the caller. */
    readonly next: string
    readonly cap: number
    /** @default "all" */
    readonly signals?: ChangeSignals | undefined
  }
  /** Releases a watch `change` armed, ending a wait on it without arming another. */
  | { readonly op: "unwatch"; readonly token: string }
  | { readonly op: "title" }
  | { readonly op: "role"; readonly steps: ReadonlyArray<Step> }
  /**
   * An iframe on the way to a frame's element: the map from its frame's viewport to this
   * document's, after scrolling it into view when asked and it isn't; and, given a point in the
   * frame's viewport, what the pointer would hit there in this document.
   */
  | {
    readonly op: "frame"
    /** The iframe's box as its samples saw it hold still: the answer says whether it is still there. */
    readonly seen?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    /**
     * Once read, the iframe is watched under this token for this many rendering updates, without holding up the
     * answer. Not one the reading scrolled.
     */
    readonly watch?: { readonly token: string; readonly frames: number }
    /**
     * The token of an earlier reading's watch: the answer waits for it, `cap` at most, and says the iframe moved unless
     * it held still throughout and still does. A watch that is gone says nothing, so it counts as moved, and one that
     * has seen too few rendering updates answers `unrendered`, and `blank` too when it has seen none.
     */
    readonly collect?: string
    /**
     * Milliseconds available for each wait, on an earlier reading's watch and on the native clipping observation a
     * scroll may need; 1000 when omitted, as for reads that never scroll. An observation that isn't answered in them
     * answers `unrendered`, and `blank` too when no rendering update came while it waited.
     */
    readonly cap?: number
    readonly steps: ReadonlyArray<Step>
    readonly scroll: boolean
    /** Whether the caller requires the iframe to be visible; a hidden iframe isn't scrolled when so. */
    readonly visible?: boolean
    readonly clip?: Clip
    readonly point: { readonly x: number; readonly y: number } | null
    /**
     * The iframe's plane, read from the browser, for one that isn't simply translated: the map from its frame's
     * viewport to this document's, with the iframe's border box and content box origin.
     */
    readonly plane?: FramePlane | undefined
    /** The identity the iframe's lookup answered: the answer says whether the iframe found has it still. */
    readonly identity?: string
    /** Answer why this document makes the iframe inert, if it does; an inert one isn't scrolled or hit-tested. */
    readonly inert?: boolean
  }
  /**
   * Whether an iframe on the way to an input action's element holds the focus: this document's focused element,
   * through open shadow roots, must be the iframe, or input sent to the page stops short of the frame. With
   * `orNothing`, no element in particular having the focus passes too, as it does for keys.
   */
  | {
    readonly op: "frameFocus"
    readonly steps: ReadonlyArray<Step>
    readonly identity: string
    readonly orNothing: boolean
  }
  /**
   * Waits in an ancestor document until the iframe named by `steps` and `identity` no longer matches with visibility
   * `current` and inertness `inert` (or stops being a single match, changes identity, or throws while resolving), or
   * `cap` milliseconds pass.
   */
  | {
    readonly op: "frameVisibility"
    readonly steps: ReadonlyArray<Step>
    readonly identity: string
    readonly current: FrameShown
    /** Whether this document made the iframe inert, to watch for a change in that too. */
    readonly inert?: boolean
    readonly cap: number
    readonly token?: string | undefined
  }
  /**
   * The accessibility tree of the document, or of the one match's subtree, with inferred
   * interactivity when asked, down to `depth` levels below the root.
   */
  | {
    readonly op: "snapshot"
    readonly steps: ReadonlyArray<Step> | null
    readonly interactivity: boolean
    readonly provenance?: boolean | undefined
    readonly depth: number | null
  }
  /** Why a locator matches nothing: the nearest match of its steps, and close names. */
  | { readonly op: "explain"; readonly steps: ReadonlyArray<Step> }
  /** The one match's box in its viewport, and its document's scroll offset. */
  | { readonly op: "rect"; readonly steps: ReadonlyArray<Step> }
  /**
   * Stops the document's animations for a capture, its open shadow roots' included, until every token that stopped
   * them has resumed (`animationsResume`): a finite one is finished, firing its end events, and an infinite one
   * cancelled; those that start meanwhile, in roots there then too, are stopped as they start. Answers with the
   * document's child frame count once a frame's walk finds nothing playing and no new shadow root: after the page's
   * next animation frame, once the end events' handlers have run, and after each further frame while those
   * handlers start animations, play them again or attach shadow roots.
   */
  | { readonly op: "animationsStop"; readonly token: string }
  /**
   * Ends `animationsStop`'s token. When it is the last stop of the document still active, the infinite animations
   * cancelled play again, and those that start are no longer stopped.
   */
  | { readonly op: "animationsResume"; readonly token: string }
  /**
   * The document's HTML: each of its child nodes in order, the doctype and any comment or processing instruction
   * outside the document element included. With `includeShadow`, each open shadow root is serialized inside its host as
   * declarative shadow DOM, a `<template shadowrootmode="open">` before the host's children.
   */
  | { readonly op: "html"; readonly includeShadow?: boolean | undefined }
  /** The part of the document the viewport shows, in the document's CSS pixels, scrollbars excluded. */
  | { readonly op: "viewport" }
  /** Draws the page's overlays as they now are, over the document, or removes them all when there are none. */
  | { readonly op: "overlay"; readonly overlays: ReadonlyArray<OverlayItem>; readonly hidden: boolean }
  /**
   * Covers every element the steps match with a box of `color` over its border box, for a capture: the boxes
   * stay until `unmask` with the same token.
   */
  | { readonly op: "mask"; readonly steps: ReadonlyArray<Step>; readonly color: string; readonly token: string }
  /** Removes the boxes `mask` drew with this token, and no others. */
  | { readonly op: "unmask"; readonly token: string }
  /**
   * Adopts a stylesheet of `css` into the document and each of its open shadow roots, for a capture: it stays
   * until `unstyle` with the same token. With `caret`, a focused element whose caret the stylesheet can't hide,
   * such as one whose own inline declaration is `!important`, gets a transparent caret in its inline style too,
   * as does each element focused while any capture holds the caret hidden; those come back as they were when the
   * last such capture is unstyled. A token already styled adds nothing.
   */
  | { readonly op: "style"; readonly css: string; readonly caret: boolean; readonly token: string }
  /** Removes the stylesheet `style` adopted with this token, and no other. */
  | { readonly op: "unstyle"; readonly token: string }

/** One overlay: the caller's HTML, or a chapter's title card, fading out once it is `leaving`. */
export type OverlayItem =
  | { readonly _tag: "Html"; readonly id: string; readonly html: string }
  | {
    readonly _tag: "Chapter"
    readonly id: string
    readonly title: string
    readonly description: string | null
    readonly leaving: boolean
  }
  | {
    readonly _tag: "Action"
    readonly id: string
    readonly title: string
    readonly position: string
    readonly titleStyle: string
    readonly point: { readonly x: number; readonly y: number } | null
    readonly pointStyle: string | null
    readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null
    readonly highlightStyle: string | null
  }
  /** The cursor, at the last annotated action's point: moved in place, so it glides there from where it was. */
  | { readonly _tag: "Cursor"; readonly id: string; readonly x: number; readonly y: number }

/** A candidate of an ambiguous match. */
export const Candidate = Schema.Struct({ description: Schema.String, visible: Schema.Boolean })
export type Candidate = typeof Candidate.Type

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number })

/** An iframe's plane, as the browser's geometry reads it. */
export interface FramePlane {
  readonly matrix: readonly [number, number, number, number, number, number, number, number, number]
  readonly width: number
  readonly height: number
  readonly contentX: number
  readonly contentY: number
}

/**
 * What the engine answers, decoded from the JSON it returns: where the engine shares the page's world, as on stock
 * WebKit, a page's script can answer in its place, so nothing it says is taken on trust.
 */
/** A matcher `normalize` generates: always the exact string. */
const ExactMatcher = Schema.TaggedStruct("String", { value: Schema.String, exact: Schema.Literal(true) })

/** The steps `normalize` generates: one query, or CSS and a position. */
type NormalizedStep = typeof NormalizedStep.Type
const NormalizedStep = Schema.Union([
  Schema.TaggedStruct("TestId", { matcher: ExactMatcher, attribute: Schema.String }),
  Schema.TaggedStruct("Role", {
    role: Schema.String,
    name: Schema.NullOr(ExactMatcher),
    description: Schema.Null,
    includeHidden: Schema.Boolean
  }),
  Schema.TaggedStruct("Label", { matcher: ExactMatcher }),
  Schema.TaggedStruct("Placeholder", { matcher: ExactMatcher }),
  Schema.TaggedStruct("AltText", { matcher: ExactMatcher }),
  Schema.TaggedStruct("Title", { matcher: ExactMatcher }),
  Schema.TaggedStruct("Text", { matcher: ExactMatcher }),
  Schema.TaggedStruct("Css", { selector: Schema.String }),
  Schema.TaggedStruct("Nth", { index: Schema.Number })
])

/**
 * What a round that ended not ready has sampled of the element's box. The action or capture carries it to its next
 * round, and the engine keeps none of it, so samples add up across rounds too short to take them all, as when frames
 * come far apart or a timer is throttled in an iframe out of view.
 */
export const StabilitySamples = Schema.Struct({
  /** The element sampled, by an id only the engine that gave it knows. */
  element: Schema.String,
  /** Its box at the last sample. */
  box: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }),
  /** How many samples in a row, the last included, had that box. */
  still: Schema.Number,
  /** How many samples the check has to go by, at most the number it needs: at that many, a moving box is reported. */
  taken: Schema.Number,
  /** Whether sampling has moved to the timer. */
  timed: Schema.Boolean,
  /** When the last sample was taken, by the page's clock, so a timer sample waits a full interval from it. */
  sampledAt: Schema.Number
})
export type StabilitySamples = typeof StabilitySamples.Type

export const Response = Schema.Union([
  Schema.TaggedStruct("Validation", { lines: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Count", { count: Schema.Number }),
  Schema.TaggedStruct("Visible", { count: Schema.Number, visible: Schema.Boolean }),
  Schema.TaggedStruct("Ready", {
    element: Schema.String,
    scrolled: Schema.Boolean,
    /** Stability evidence for an immediate check of the same element and rectangle. */
    stability: Schema.optionalKey(Schema.String),
    /** Locally reachable default candidates for parent hit tests. */
    candidates: Schema.optionalKey(Schema.Array(Point)),
    /** The action point, for `Point`. */
    point: Schema.NullOr(Point),
    /** For a guarded `Point`: the point, or a candidate, is over an element of the target that shows a document. */
    shows: Schema.optionalKey(Schema.Boolean),
    /** Whether an HTML drag would start from it: it or an ancestor is `draggable`. */
    draggable: Schema.Boolean,
    /** For `Checked`: whether it is checked. */
    checked: Schema.NullOr(Schema.Boolean),
    /** For `Fill`: whether the value is to be typed (focused, contents selected) or was set. */
    fill: Schema.NullOr(Schema.Literals(["type", "set", "guarded"])),
    /** For a fill: the field is watched, and `insertionRead` answers what became of its input. */
    watched: Schema.optional(Schema.Boolean),
    /** For a fill with `"\n"`: the field is an `input`, so a native insertion is sent `"\r\n"`. */
    crlf: Schema.optional(Schema.Boolean),
    /** For `Select`, once applied: the values of the options it selected, in document order. */
    selected: Schema.NullOr(Schema.Array(Schema.String)),
    /** For `Measure`: the element's box in its viewport, and the document's scroll offset, as the round read them. */
    box: Schema.optionalKey(Schema.Struct({
      rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }),
      scroll: Point
    }))
  }),
  Schema.TaggedStruct("NotReady", {
    reason: NotReady,
    /** Each reason seen this round, de-duplicated in order. */
    history: Schema.Array(NotReady),
    scrolled: Schema.Boolean,
    /** Where the cycle of scroll alignments for a covered target stands, for the action's next round. */
    alignment: Schema.optionalKey(Schema.Number),
    /**
     * Whether the round recorded reportable evidence in history. An incomplete stability baseline adds none,
     * even with rendered disabled; an observed blocker or established instability does.
     */
    checked: Schema.Boolean,
    /** Once a round that checks stability has sampled a box: what the next round goes on from, if it is sent back. */
    samples: Schema.optionalKey(StabilitySamples)
  }),
  Schema.TaggedStruct("Final", { final: Final }),
  Schema.TaggedStruct("Guarded", {
    blocked: Schema.NullOr(Schema.String),
    /** Whether the target guard decided: a press or click landed in the element, or an event landed outside it. */
    decided: Schema.optional(Schema.Boolean)
  }),
  Schema.TaggedStruct("Overlaid", {}),
  /**
   * The document's child frames whose documents have animations to stop, as it answers `animationsStop`: each
   * frame it can't read, and each it can read with animations in it or a frame under it.
   */
  Schema.TaggedStruct("Animations", { frames: Schema.Number }),
  /** How many elements a `mask` covered, or 0 for `unmask`. */
  Schema.TaggedStruct("Masked", { count: Schema.Number }),
  /** A `mask` whose color isn't a CSS color: nothing was drawn. */
  Schema.TaggedStruct("InvalidColor", {}),
  /** A `style` adopted, or an `unstyle` removed. */
  Schema.TaggedStruct("Styled", {}),
  /**
   * An `insert`'s outcome: `declined` when an armed fill guard stopped it, and otherwise whether the text reached the
   * page, which may have canceled its `beforeinput`: `false` when the editing command inserted nothing.
   */
  Schema.TaggedStruct("Inserted", { inserted: Schema.Boolean, declined: Schema.Boolean }),
  Schema.TaggedStruct("Insertion", { nothing: Schema.Boolean }),
  /** The focused element shows a document: the `index`th element, from 0, that a `selector` query finds. */
  Schema.TaggedStruct("InFrame", { selector: Schema.String, index: Schema.Number }),
  /**
   * The focus may be in a frame inside a closed shadow root, so nothing was inserted. `kept` when the element that
   * has the focus, as far as the script sees, takes text itself or is only the body.
   */
  Schema.TaggedStruct("FocusHidden", { kept: Schema.Boolean }),
  /** The document no longer has the focus it said it had, so nothing was inserted. */
  Schema.TaggedStruct("FocusLeft", {}),
  Schema.TaggedStruct("HasFocus", { focused: Schema.Boolean }),
  Schema.TaggedStruct("FillGuard", {
    blocked: Schema.NullOr(Schema.String),
    unsafe: Schema.Boolean,
    accepted: Schema.Boolean,
    /**
     * Whether the browser's input went through: the document's `input` event came, or a key's release with no
     * `beforeinput` canceled. Absent for input the engine inserts itself, which `Inserted` answers for.
     */
    taken: Schema.optionalKey(Schema.Boolean),
    /**
     * Answered by `fillDisarm` alone: none of the text went in, or nothing was deleted, though the guard stopped no
     * event. Absent for input the engine inserts itself, which `Inserted` answers for.
     */
    nothing: Schema.optionalKey(Schema.Boolean),
    /**
     * Whether the page is closing, as once a handler has called `window.close()`: its end is coming, though this
     * answer can be read first.
     */
    closing: Schema.optionalKey(Schema.Boolean),
    /** Given an identity, whether the iframe guarded has it: the same iframe, holding the same frame. */
    held: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.TaggedStruct("Read", { value: Schema.NullOr(Schema.Union([Schema.String, Schema.Boolean])) }),
  /** The steps that find the one match, and only it, in its document: `normalize`'s answer. */
  Schema.TaggedStruct("Normalized", { steps: Schema.Array(NormalizedStep) }),
  Schema.TaggedStruct("NoMatch", {}),
  Schema.TaggedStruct("Expected", {
    passed: Schema.Boolean,
    /** What the last check saw, for the expectation's history. */
    observed: Schema.Unknown,
    /** Whether it re-checked in the page after a change. */
    changed: Schema.Boolean,
    /**
     * Whether `observed` is provisional: a viewport expectation's one match, before the browser has measured how
     * much of it is in view.
     */
    provisional: Schema.optional(Schema.Boolean)
  }),
  Schema.TaggedStruct("Watching", {
    /** Whether the page changed since the token waited on was armed; a token this document never armed counts. */
    changed: Schema.Boolean,
    /** A watch armed as this answer was made, for the next wait. */
    token: Schema.String
  }),
  Schema.TaggedStruct("Strict", {
    candidates: Schema.Array(Candidate),
    count: Schema.Number,
    /** How many of all the matches are visible, the ones past the ten described included. */
    visible: Schema.Number,
    /** How many frames matched, for a search across frames that matched in more than one. */
    frames: Schema.optionalKey(Schema.Number)
  }),
  Schema.TaggedStruct("InvalidSelector", {
    selector: Schema.String,
    message: Schema.String,
    kind: Schema.optionalKey(Schema.Literals(["role", "xpath"]))
  }),
  Schema.TaggedStruct("Title", { title: Schema.String }),
  Schema.TaggedStruct("Roles", {
    roles: Schema.Array(Schema.Struct({ role: Schema.NullOr(Schema.String), name: Schema.String }))
  }),
  Schema.TaggedStruct("Frame", {
    /**
     * The map from the frame's viewport to this document's, row by row. `null` when the iframe isn't simply
     * translated and no `plane` was given, or the iframe isn't where the plane given says: nothing else but
     * `scrolled`, `shown`, `inert`, and `held` is answered then.
     */
    matrix: Schema.NullOr(Schema.Tuple([
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number,
      Schema.Number
    ])),
    /** Visible content bounds, in the child viewport’s coordinates. */
    viewport: Clip,
    /** Whether it was scrolled into view. */
    scrolled: Schema.Boolean,
    /**
     * Why the iframe isn't hit at the point given (`Covered`, `NoPointerEvents`, or with `scroll` off an unscrolled
     * `OutsideViewport`), or `null` when it is.
     */
    covered: Schema.NullOr(NotReady),
    /** This document's scroll offset. */
    scroll: Point,
    /** Given an identity, whether the iframe found has it: the same iframe, holding the same frame. */
    held: Schema.optionalKey(Schema.Boolean),
    /** Given `seen`, the iframe's description, when its box is no longer the one seen. */
    moved: Schema.optionalKey(Schema.String),
    /**
     * Whether the browser rendered too little to judge: given `collect`, to say the iframe held still; given `scroll`,
     * to say whether a scroller hides it, in which case there is no `matrix`.
     */
    unrendered: Schema.optionalKey(Schema.Boolean),
    /** With `unrendered`, whether no rendering update at all came. */
    blank: Schema.optionalKey(Schema.Boolean),
    /** Given `collect`, the iframe's box, for a later reading's `seen`. */
    box: Schema.optionalKey(
      Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })
    ),
    /** How the iframe shows the document it holds, in this document alone. */
    shown: Schema.optionalKey(Schema.Literals(["visible", "rendered", "hidden", "boxless"])),
    /** Given `inert`, why this document makes the iframe inert, when it does. */
    inert: Schema.optionalKey(NotReady)
  }),
  /**
   * A `frameFocus`'s answer: whether the steps still find the iframe with the identity given, and who has this
   * document's focus instead of it, or `null` when the iframe has it, or nothing does and that passes.
   */
  Schema.TaggedStruct("FrameFocus", { held: Schema.Boolean, active: Schema.NullOr(Schema.String) }),
  /**
   * A `frameVisibility`'s answer: whether the iframe's visibility, inertness, identity, or match changed before `cap`
   * ran out.
   */
  Schema.TaggedStruct("FrameVisibility", { changed: Schema.Boolean }),
  Schema.TaggedStruct("Snapshot", { root: SnapNode, generation: Schema.Number }),
  Schema.TaggedStruct("Explained", {
    /** Whether the steps match something now, so there is nothing to explain. */
    matched: Schema.Boolean,
    /** The text of the longest matching prefix's first match, two levels deep. */
    nearest: Schema.NullOr(Schema.String),
    /** Elements under it whose role is the last step's and whose name is close to its name. */
    suggestions: Schema.Array(Schema.Struct({ role: Schema.String, name: Schema.String })),
    /** How many of the steps matched. */
    prefix: Schema.Number
  }),
  Schema.TaggedStruct("Rect", {
    rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }),
    scroll: Point
  }),
  Schema.TaggedStruct("Viewport", {
    rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })
  }),
  Schema.TaggedStruct("StaleRef", { why: Stale })
])
export type Response = typeof Response.Type

/** Decodes one reason, as the lookup of an inert iframe answers it: JSON text. */
export const decodeNotReady = Schema.decodeUnknownEffect(Schema.fromJsonString(NotReady))

/** Decodes the engine's answer: the JSON text it returns. */
export const decodeResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(Response))

/**
 * A snapshot tree as text: indented YAML, one line per node. Self-contained, so the engine
 * takes its source too.
 */
export function renderText(root: SnapNode): string {
  const lines: Array<string> = []
  const line = (node: SnapNode, indent: string) => {
    if (node.role._tag === "Aria" && node.role.role === "text") {
      lines.push(`${indent}- text: ${JSON.stringify(node.name._tag === "None" ? "" : node.name.value)}`)
      return
    }
    let out = `${indent}- ${node.role.role}`
    if (node.name._tag !== "None") out += ` ${JSON.stringify(node.name.value)}`
    if (node.level !== undefined) out += ` [level=${node.level}]`
    for (const state of node.states) out += ` [${state}]`
    if (node.validationMessage != null) out += ` [validationMessage=${JSON.stringify(node.validationMessage)}]`
    if (node.ref !== null) out += ` [ref=${node.ref}]`
    if (node.role._tag === "Inferred") out += ` [inferred: ${node.role.evidence.join(", ")}]`
    if (node.name._tag === "Inferred") out += ` [name from: ${node.name.from}]`
    lines.push(node.children.length > 0 ? `${out}:` : out)
    for (const child of node.children) line(child, `${indent}  `)
  }
  line(root, "")
  return lines.join("\n")
}

/**
 * Text uppercased as Greek, as Chromium's scripts and CSS map it. Accents and breathings are dropped, an iota
 * subscript becomes a capital iota, and an iota or upsilon after a vowel that loses an accent takes a dialytika, so
 * that the two aren't read as a diphthong. An eta with an accent that is a word of its own, "or", keeps a tonos.
 * ECMA-402 doesn't require this mapping, and Firefox's `toLocaleUpperCase("el")` keeps the accents. Self-contained,
 * so the engine takes its source too.
 */
export function upperGreek(text: string): string {
  // The diacritics a Greek letter takes with it: accents, macron and breve, dialytika, breathings, and iota subscript.
  const diacritics = "\u0300\u0301\u0302\u0303\u0304\u0306\u0308\u0311\u0313\u0314\u0342\u0343\u0344\u0345"
  const accents = "\u0300\u0301\u0302\u0303\u0311\u0342\u0344"
  // Whether a cased letter is next at an index, after any case-ignorable characters: a word goes on there.
  const casedNext = /\p{Case_Ignorable}*(?!\p{Case_Ignorable})\p{Cased}/uy
  let upper = ""
  let afterCased = false
  // How the vowel just before lost an accent: one it was written with, or a combining mark.
  let accented: "none" | "precomposed" | "combining" = "none"
  let index = 0
  while (index < text.length) {
    const character = String.fromCodePoint(text.codePointAt(index)!)
    index += character.length
    const parts = character.normalize("NFD")
    const base = parts.charAt(0)
    // A letter of the Greek blocks, not Coptic's, which they share, or the ohm sign, which decomposes to an omega.
    if (!/(?![\u03e2-\u03ef])[\u0370-\u03ff]/.test(base) || !/\p{L}/u.test(base)) {
      upper += character.toUpperCase()
      if (!/\p{Case_Ignorable}/u.test(character)) afterCased = /\p{Cased}/u.test(character)
      accented = "none"
      continue
    }
    let letter = base.toUpperCase()
    const own = parts.slice(1)
    let marks = own
    while (index < text.length && diacritics.includes(text.charAt(index))) marks += text.charAt(index++)
    const ownAccent = [...own].some((mark) => accents.includes(mark))
    const accent = [...marks].some((mark) => accents.includes(mark))
    let dialytika = own.includes("\u0308") ? "precomposed" : /[\u0308\u0344]/.test(marks) ? "combining" : "none"
    if ((letter === "\u0399" || letter === "\u03a5") && accented !== "none" && dialytika !== "precomposed") {
      dialytika = accented
    }
    // A letter with a precomposed dialytika, its own or one it was given, gives none to the next.
    accented = !"\u0391\u0395\u0397\u0399\u039f\u03a5\u03a9".includes(letter) || dialytika === "precomposed"
      ? "none"
      : ownAccent
      ? "precomposed"
      : accent
      ? "combining"
      : "none"
    const subscripts = marks.split("\u0345").length - 1
    let tonos = ""
    casedNext.lastIndex = index
    if (letter === "\u0397" && accent && subscripts === 0 && !afterCased && !casedNext.test(text)) {
      if (ownAccent) letter = "\u0389"
      else tonos = "\u0301"
    }
    let diaeresis = dialytika === "none" ? "" : "\u0308"
    if (dialytika === "precomposed" && (letter === "\u0399" || letter === "\u03a5")) {
      letter = letter === "\u0399" ? "\u03aa" : "\u03ab"
      diaeresis = ""
    }
    upper += letter + diaeresis + tonos + "\u0399".repeat(subscripts)
    // The iota subscript written on its own, U+037A, is cased but case-ignorable.
    if (!/\p{Case_Ignorable}/u.test(character)) afterCased = true
  }
  return upper
}

/**
 * Every constructor the engine and its cooperative part call with `new`, and every DOM interface whose prototype's
 * members the engine takes as it loads.
 */
const constructorNames = [
  "ArrayBuffer",
  "BigInt",
  "CSSStyleDeclaration",
  "CSSStyleSheet",
  "DOMImplementation",
  "DOMRectList",
  "DOMTokenList",
  "Date",
  "Document",
  "Element",
  "Event",
  "EventTarget",
  "HTMLButtonElement",
  "HTMLCollection",
  "HTMLElement",
  "HTMLFrameElement",
  "HTMLIFrameElement",
  "HTMLInputElement",
  "HTMLMeterElement",
  "HTMLOutputElement",
  "HTMLProgressElement",
  "HTMLSelectElement",
  "HTMLTemplateElement",
  "HTMLTextAreaElement",
  "InputEvent",
  "IntersectionObserver",
  "Map",
  "MutationObserver",
  "Node",
  "NodeList",
  "Promise",
  "Range",
  "RegExp",
  "SVGElement",
  "Selection",
  "Set",
  "ShadowRoot",
  "Text",
  "TypeError",
  "URL",
  "WeakMap",
  "WeakRef",
  "XMLSerializer",
  "XPathResult"
] as const

/**
 * A script that keeps a document's own constructors for an engine that shares the page's world, under the registered
 * symbol the engine reads them from. Run before any script of the page's, so one that deletes or replaces a
 * constructor before the engine is installed changes nothing the engine uses. One that throws when read is left out,
 * and the others are kept. It runs once per window.
 */
export const keepConstructors =
  `(() => { const key = Symbol.for("@usestrider/browser/constructors"); if (Object.hasOwn(globalThis, key)) return; ` +
  `const kept = {}; for (const name of ${JSON.stringify(constructorNames)}) { ` +
  `try { kept[name] = globalThis[name] } catch {} } ` +
  `Object.defineProperty(globalThis, key, { value: Object.freeze(kept) }) })();`

/**
 * A script that keeps the window's `closed` and `Event.prototype.defaultPrevented` getters for an engine that shares
 * the page's world. On bootstrapped documents (`early: true`, run before page scripts), it also registers early
 * capture listeners for `beforeinput` and `input` through `EventTarget.prototype.addEventListener` so an earlier page
 * listener that consumes them cannot hide them from the fill guard. On initial documents snapshotted after page
 * scripts may have run (`early: false`), it only captures those descriptors with a no-op observer. It runs once per
 * window.
 */
export const keepWindow = (early: boolean): string =>
  `(() => { try { const key = Symbol.for("@usestrider/browser/window"); if (Object.hasOwn(globalThis, key)) return; ` +
  `const closed = Object.getOwnPropertyDescriptor(globalThis, "closed")?.get; ` +
  `const defaultPrevented = typeof Event === "function" && Event.prototype != null ? Object.getOwnPropertyDescriptor(Event.prototype, "defaultPrevented")?.get : undefined; ` +
  (early
    ? `let observer = null; ` +
      `const add = typeof EventTarget === "function" && EventTarget.prototype != null ? EventTarget.prototype.addEventListener : undefined; ` +
      `if (typeof add === "function") { ` +
      `Reflect.apply(add, globalThis, ["beforeinput", (event) => { if (observer !== null && event.isTrusted) observer(true, event) }, true]); ` +
      `Reflect.apply(add, globalThis, ["input", (event) => { if (observer !== null && event.isTrusted) observer(false, event) }, true]); ` +
      `} ` +
      `Object.defineProperty(globalThis, key, { value: Object.freeze({ early: true, closed, defaultPrevented, observe: (fn) => { observer = fn } }) }) `
    : `Object.defineProperty(globalThis, key, { value: Object.freeze({ early: false, closed, defaultPrevented, observe: () => {} }) }) `) +
  `} catch {} })();`

type RenderedTableBox = "table-cell" | "table-caption" | null

/**
 * The engine. Self-contained: its source is evaluated in the page, with `renderText`'s and `upperGreek`'s, so what it
 * takes from another module, such as the roles it knows, it is given.
 */
export function engine(
  render: (root: SnapNode) => string,
  uppercaseGreek: (text: string) => string,
  webkit: boolean,
  renderedTableBox: RenderedTableBox,
  optionLabelIsBefore: boolean,
  roles: ReadonlyArray<string>
) {
  // Constructors
  // Each one the engine calls with `new`, taken once as the engine loads and shadowing the global of its name, so a
  // page that deletes or replaces one afterward changes nothing here. Where the engine shares the page's world, the
  // originals kept as the document started (`keepConstructors`) come first. One that's missing stops only what
  // needs it, never the install: `new` throws, naming it, but for the collections, which the engine makes as it
  // loads. A missing collection's stand-in is empty, so clearing it does nothing, and any other use of it throws.
  const keptConstructors = (globalThis as any)[Symbol.for("@usestrider/browser/constructors")] as
    | Partial<typeof globalThis>
    | undefined
  const TypeError = keptConstructors?.TypeError ?? globalThis.TypeError as TypeErrorConstructor | undefined
  const missingConstructor = (name: string): any => {
    const refuse = (): never => {
      const message = `The page has no ${name}`
      throw TypeError === undefined ? message : new TypeError(message)
    }
    if (name !== "Map" && name !== "Set" && name !== "WeakMap") {
      return function() {
        refuse()
      }
    }
    const collection = function() {}
    for (
      const member of ["add", "delete", "entries", "forEach", "get", "has", "keys", "set", "size", "values"]
        .concat(Symbol.iterator as any)
    ) Object.defineProperty(collection.prototype, member, { get: refuse })
    collection.prototype.clear = () => {}
    return collection
  }
  const constructorOf = <K extends (typeof constructorNames)[number]>(name: K): (typeof globalThis)[K] =>
    keptConstructors?.[name] ?? globalThis[name] ?? missingConstructor(name)
  const CSSStyleSheet = constructorOf("CSSStyleSheet")
  const Event = constructorOf("Event")
  const InputEvent = constructorOf("InputEvent")
  const IntersectionObserver = constructorOf("IntersectionObserver")
  const Map = constructorOf("Map")
  const MutationObserver = constructorOf("MutationObserver")
  const Promise = constructorOf("Promise")
  const RegExp = constructorOf("RegExp")
  const Set = constructorOf("Set")
  const WeakMap = constructorOf("WeakMap")
  const WeakRef = constructorOf("WeakRef")
  const XMLSerializer = constructorOf("XMLSerializer")
  // The DOM interfaces whose members the engine takes from their prototypes as it loads (`dom` below), so a page that
  // replaced one before the engine was installed changes nothing either where the originals were kept. Unlike the
  // constructors above, the engine can't install without them.
  const CSSStyleDeclaration = constructorOf("CSSStyleDeclaration")
  const DOMImplementation = constructorOf("DOMImplementation")
  const Document = constructorOf("Document")
  const Element = constructorOf("Element")
  const EventTarget = constructorOf("EventTarget")
  const HTMLButtonElement = constructorOf("HTMLButtonElement")
  const HTMLElement = constructorOf("HTMLElement")
  const HTMLFrameElement = constructorOf("HTMLFrameElement")
  const HTMLIFrameElement = constructorOf("HTMLIFrameElement")
  const HTMLInputElement = constructorOf("HTMLInputElement")
  const HTMLMeterElement = constructorOf("HTMLMeterElement")
  const HTMLOutputElement = constructorOf("HTMLOutputElement")
  const HTMLProgressElement = constructorOf("HTMLProgressElement")
  const HTMLSelectElement = constructorOf("HTMLSelectElement")
  const HTMLTemplateElement = constructorOf("HTMLTemplateElement")
  const HTMLTextAreaElement = constructorOf("HTMLTextAreaElement")
  const Node = constructorOf("Node")
  const NodeList = constructorOf("NodeList")
  const HTMLCollection = constructorOf("HTMLCollection")
  const DOMRectList = constructorOf("DOMRectList")
  const DOMTokenList = constructorOf("DOMTokenList")
  const Range = constructorOf("Range")
  const SVGElement = constructorOf("SVGElement")
  const URL = constructorOf("URL")
  const Selection = constructorOf("Selection")
  const ShadowRoot = constructorOf("ShadowRoot")
  const Text = constructorOf("Text")
  const XPathResult = constructorOf("XPathResult")

  // Time
  // The page's own timers and frames, never a page clock's (`clock.ts`): where the engine shares the page's world,
  // a clock installed first leaves the real ones under this symbol, and one installed later finds these taken
  const realTimers = (globalThis as any)[Symbol.for("@usestrider/browser/clock/real")] as
    | {
      readonly setTimeout: (callback: () => void, delay: number) => number
      readonly clearTimeout: (id: number) => void
      readonly cancelAnimationFrame: (id: number) => void
      readonly requestAnimationFrame: (callback: () => void) => number
      readonly now: () => number
    }
    | undefined
  const setTimer = realTimers?.setTimeout ?? globalThis.setTimeout.bind(globalThis)
  const clearTimer = realTimers?.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)
  const onFrame = realTimers?.requestAnimationFrame ?? globalThis.requestAnimationFrame.bind(globalThis)
  const cancelFrame = realTimers?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame.bind(globalThis)
  const now = realTimers?.now ?? performance.now.bind(performance)

  // The DOM
  // Each DOM member the engine reads from an element or a document, taken from its prototype as the engine loads
  // and called on the object, never read through it. A form exposes each named control as a property that wins
  // over the form's own members, so in a form holding `<input name="localName">`, `form.localName` is the input;
  // a document does the same for its named images, forms, embeds, objects and iframes where the engine shares the
  // page's world (`document.activeElement` is `<img name="activeElement">`).
  const call = Reflect.apply
  const getter = <P extends object, K extends keyof P & string>(prototype: P, name: K): (receiver: P) => P[K] => {
    const get = Object.getOwnPropertyDescriptor(prototype, name)!.get!
    return (receiver) => call(get, receiver, [])
  }
  const method = <P extends object, K extends keyof P & string>(prototype: P, name: K) => {
    const member = prototype[name] as (...args: Array<any>) => any
    return (
      receiver: P,
      ...args: P[K] extends (...args: infer A) => any ? A : never
    ): P[K] extends (...args: Array<any>) => infer R ? R : never => call(member, receiver, args)
  }
  // The viewport observer's methods, taken as the engine loads, as the DOM's members are, so a page that patches
  // them afterward changes nothing the engine observes
  const intersections = {
    create: (callback: IntersectionObserverCallback, options?: IntersectionObserverInit) =>
      new IntersectionObserver(callback, options),
    observe: method(IntersectionObserver.prototype, "observe"),
    disconnect: method(IntersectionObserver.prototype, "disconnect")
  }
  // The node types the engine tells nodes apart by (`nodeTypeOf`), as the DOM standard numbers them
  const ELEMENT_NODE = 1
  const TEXT_NODE = 3
  const CDATA_SECTION_NODE = 4
  const PROCESSING_INSTRUCTION_NODE = 7
  const COMMENT_NODE = 8
  const DOCUMENT_NODE = 9
  const DOCUMENT_FRAGMENT_NODE = 11
  // `NodeFilter.SHOW_ELEMENT`, as the DOM standard numbers it, so a page that removes `NodeFilter` changes nothing
  const SHOW_ELEMENT = 0x1
  const dom = {
    nodeType: getter(Node.prototype, "nodeType"),
    nodeName: getter(Node.prototype, "nodeName"),
    nodeValue: getter(Node.prototype, "nodeValue"),
    parentNode: getter(Node.prototype, "parentNode"),
    parentElement: getter(Node.prototype, "parentElement"),
    childNodes: getter(Node.prototype, "childNodes"),
    firstChild: getter(Node.prototype, "firstChild"),
    nextSibling: getter(Node.prototype, "nextSibling"),
    textContent: getter(Node.prototype, "textContent"),
    baseURI: getter(Node.prototype, "baseURI"),
    documentURL: getter(Document.prototype, "URL"),
    isConnected: getter(Node.prototype, "isConnected"),
    getRootNode: method(Node.prototype, "getRootNode"),
    contains: method(Node.prototype, "contains"),
    localName: getter(Element.prototype, "localName"),
    namespaceURI: getter(Element.prototype, "namespaceURI"),
    id: getter(Element.prototype, "id"),
    classList: getter(Element.prototype, "classList"),
    outerHTML: getter(Element.prototype, "outerHTML"),
    children: getter(Element.prototype, "children"),
    options: getter(HTMLSelectElement.prototype, "options"),
    selectedOptions: getter(HTMLSelectElement.prototype, "selectedOptions"),
    firstElementChild: getter(Element.prototype, "firstElementChild"),
    nextElementSibling: getter(Element.prototype, "nextElementSibling"),
    previousElementSibling: getter(Element.prototype, "previousElementSibling"),
    scrollWidth: getter(Element.prototype, "scrollWidth"),
    scrollHeight: getter(Element.prototype, "scrollHeight"),
    clientWidth: getter(Element.prototype, "clientWidth"),
    clientHeight: getter(Element.prototype, "clientHeight"),
    clientLeft: getter(Element.prototype, "clientLeft"),
    clientTop: getter(Element.prototype, "clientTop"),
    // The options overload, which `method` can't pick from the two, so the scroll is instant whatever CSS says
    scrollBy: method(Element.prototype, "scrollBy") as unknown as (receiver: Element, options: ScrollToOptions) => void,
    scrollTo: method(Element.prototype, "scrollTo") as unknown as (receiver: Element, options: ScrollToOptions) => void,
    scrollLeft: getter(Element.prototype, "scrollLeft"),
    scrollTop: getter(Element.prototype, "scrollTop"),
    shadowRoot: getter(Element.prototype, "shadowRoot"),
    attachShadow: method(Element.prototype, "attachShadow"),
    getHTML: method(Element.prototype, "getHTML"),
    appendChild: method(Node.prototype, "appendChild"),
    removeChild: method(Node.prototype, "removeChild"),
    templateContent: getter(HTMLTemplateElement.prototype, "content"),
    implementation: getter(Document.prototype, "implementation"),
    createHTMLDocument: method(DOMImplementation.prototype, "createHTMLDocument"),
    importNode: method(Document.prototype, "importNode"),
    assignedSlot: getter(Element.prototype, "assignedSlot"),
    textAssignedSlot: getter(Text.prototype, "assignedSlot"),
    previousSibling: getter(Node.prototype, "previousSibling"),
    getAttribute: method(Element.prototype, "getAttribute"),
    getAttributeNS: method(Element.prototype, "getAttributeNS"),
    hasAttribute: method(Element.prototype, "hasAttribute"),
    hasAttributeNS: method(Element.prototype, "hasAttributeNS"),
    getAttributeNames: method(Element.prototype, "getAttributeNames"),
    matches: method(Element.prototype, "matches"),
    closest: method(Element.prototype, "closest"),
    querySelector: method(Element.prototype, "querySelector"),
    querySelectorAll: method(Element.prototype, "querySelectorAll"),
    getBoundingClientRect: method(Element.prototype, "getBoundingClientRect"),
    getClientRects: method(Element.prototype, "getClientRects"),
    checkVisibility: method(Element.prototype, "checkVisibility"),
    scrollIntoView: method(Element.prototype, "scrollIntoView"),
    dispatchEvent: method(EventTarget.prototype, "dispatchEvent"),
    addEventListener: method(EventTarget.prototype, "addEventListener"),
    removeEventListener: method(EventTarget.prototype, "removeEventListener"),
    contentEditable: getter(HTMLElement.prototype, "contentEditable"),
    isContentEditable: getter(HTMLElement.prototype, "isContentEditable"),
    offsetWidth: getter(HTMLElement.prototype, "offsetWidth"),
    offsetHeight: getter(HTMLElement.prototype, "offsetHeight"),
    tabIndex: getter(HTMLElement.prototype, "tabIndex"),
    innerText: getter(HTMLElement.prototype, "innerText"),
    activeElement: getter(Document.prototype, "activeElement"),
    setSelectionRange: method(HTMLInputElement.prototype, "setSelectionRange"),
    modifySelection: method(Selection.prototype, "modify"),
    documentElement: getter(Document.prototype, "documentElement"),
    scrollingElement: getter(Document.prototype, "scrollingElement"),
    body: getter(Document.prototype, "body"),
    doctype: getter(Document.prototype, "doctype"),
    title: getter(Document.prototype, "title"),
    designMode: getter(Document.prototype, "designMode"),
    readyState: getter(Document.prototype, "readyState"),
    execCommand: method(Document.prototype, "execCommand"),
    queryCommandEnabled: method(Document.prototype, "queryCommandEnabled"),
    hasFocus: method(Document.prototype, "hasFocus"),
    createRange: method(Document.prototype, "createRange"),
    rangeSelectNodeContents: method(Range.prototype, "selectNodeContents"),
    rangeGetClientRects: method(Range.prototype, "getClientRects"),
    getElementById: method(Document.prototype, "getElementById"),
    elementFromPoint: method(Document.prototype, "elementFromPoint"),
    elementsFromPoint: method(Document.prototype, "elementsFromPoint"),
    shadowElementFromPoint: method(ShadowRoot.prototype, "elementFromPoint"),
    shadowElementsFromPoint: method(ShadowRoot.prototype, "elementsFromPoint"),
    documentFirstElementChild: getter(Document.prototype, "firstElementChild"),
    documentQuerySelectorAll: method(Document.prototype, "querySelectorAll"),
    createElement: method(Document.prototype, "createElement"),
    evaluate: method(Document.prototype, "evaluate"),
    snapshotLength: getter(XPathResult.prototype, "snapshotLength"),
    snapshotItem: method(XPathResult.prototype, "snapshotItem"),
    serializeToString: method(XMLSerializer.prototype, "serializeToString")
  }
  // Node kinds
  // Told by brand, through the getters taken above, never with `instanceof`: a node keeps the prototypes of the
  // window that made it, so one adopted from another document, such as an iframe's, is no instance of this window's
  // `Element`, and where the engine shares the page's world, the page can replace the global an `instanceof` reads.
  // An HTML element is an element in the HTML namespace, and its interface is its local name's: the HTML standard
  // gives each local name one, so `<input>` is always an `HTMLInputElement`.
  const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml"
  const SVG_NAMESPACE = "http://www.w3.org/2000/svg"
  const shadowHost = getter(ShadowRoot.prototype, "host")
  const nodeListLength = getter(NodeList.prototype, "length")
  const collectionLength = getter(HTMLCollection.prototype, "length")
  const rectListLength = getter(DOMRectList.prototype, "length")
  const tokenListLength = getter(DOMTokenList.prototype, "length")
  /** A node's type, or 0 for a value that isn't a node. */
  const nodeTypeOf = (value: unknown): number => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return 0
    try {
      return dom.nodeType(value as Node)
    } catch {
      return 0
    }
  }
  const isElement = (value: unknown): value is Element => nodeTypeOf(value) === ELEMENT_NODE
  /** A text node, a CDATA section included, as `instanceof Text` would have it. */
  const isText = (value: unknown): value is Text => {
    const type = nodeTypeOf(value)
    return type === TEXT_NODE || type === CDATA_SECTION_NODE
  }
  const isCharacterData = (value: unknown): value is CharacterData => {
    const type = nodeTypeOf(value)
    return type === TEXT_NODE || type === CDATA_SECTION_NODE || type === PROCESSING_INSTRUCTION_NODE ||
      type === COMMENT_NODE
  }
  const isDocument = (value: unknown): value is Document => nodeTypeOf(value) === DOCUMENT_NODE
  /** A shadow root: a document fragment that has a host, which a shadow root's own getter reads. */
  const isShadowRoot = (value: unknown): value is ShadowRoot => {
    if (nodeTypeOf(value) !== DOCUMENT_FRAGMENT_NODE) return false
    try {
      shadowHost(value as ShadowRoot)
      return true
    } catch {
      return false
    }
  }
  const isHTMLElement = (value: unknown): value is HTMLElement =>
    isElement(value) && dom.namespaceURI(value) === HTML_NAMESPACE
  const isSVGElement = (value: unknown): value is SVGElement =>
    isElement(value) && dom.namespaceURI(value) === SVG_NAMESPACE
  type HTMLTags = HTMLElementTagNameMap & HTMLElementDeprecatedTagNameMap
  /** An HTML element of the given local name, so of that name's interface. */
  const isHTML = <K extends keyof HTMLTags>(value: unknown, localName: K): value is HTMLTags[K] =>
    isHTMLElement(value) && dom.localName(value) === localName
  const isMedia = (value: unknown): value is HTMLMediaElement => isHTML(value, "audio") || isHTML(value, "video")
  /** The serializer the doctype is read with, made on first use, so a page without one still gets the engine. */
  let xmlSerializer: XMLSerializer | undefined
  /** `document.evaluate`'s result type, read once, like the methods above, so a replaced `XPathResult` can't change it. */
  const ORDERED_NODE_SNAPSHOT_TYPE = XPathResult.ORDERED_NODE_SNAPSHOT_TYPE
  /** The window's listeners, through the methods taken above, so one the page puts on its window is never called. */
  const listen = (type: string, listener: (event: any) => void, capture = false): void =>
    dom.addEventListener(window, type, listener, capture)
  const unlisten = (type: string, listener: (event: any) => void, capture = false): void =>
    dom.removeEventListener(window, type, listener, capture)
  const windowEvent = Object.getOwnPropertyDescriptor(globalThis, "event")?.get
  /** The event a listener of the window is handling now, the page's own listeners included, where the browser says. */
  const currentEvent = (): Event | undefined => windowEvent === undefined ? undefined : call(windowEvent, window, [])
  const fnToString = Function.prototype.toString
  const isNativeClosedGetter = (getter: unknown): getter is () => boolean => {
    if (typeof getter !== "function") return false
    try {
      return /^function (?:get )?closed\(\) \{\s*\[native code\]\s*\}$/.test(call(fnToString, getter, []))
    } catch {
      return false
    }
  }
  const keptWindow = (globalThis as any)[Symbol.for("@usestrider/browser/window")] as
    | {
      readonly early: boolean
      readonly closed: (() => boolean) | undefined
      readonly defaultPrevented: (() => boolean) | undefined
      readonly observe: (fn: ((beforeInput: boolean, event: Event) => void) | null) => void
    }
    | undefined
  const windowClosed = (() => {
    if (keptWindow?.early === true && keptWindow.closed !== undefined) return keptWindow.closed
    const own = keptWindow?.closed ?? Object.getOwnPropertyDescriptor(globalThis, "closed")?.get
    if (isNativeClosedGetter(own)) return own
    // A dynamically created same-origin iframe or a popup opened from a same-origin opener whose own `closed` was
    // already replaced can borrow the native getter kept before scripts ran in its top window or opener
    for (const other of [window.top, window.opener]) {
      if (other === null || other === window) continue
      try {
        const candidate = (other as any)[Symbol.for("@usestrider/browser/window")]
        if (candidate?.early === true && typeof candidate.closed === "function") {
          return candidate.closed as () => boolean
        }
      } catch {}
    }
    return undefined
  })()
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
  const eventDefaultPrevented = keptWindow?.defaultPrevented ??
    getOwnPropertyDescriptor(Event.prototype, "defaultPrevented")?.get
  const defaultPrevented = (event: Event): boolean =>
    eventDefaultPrevented === undefined ? event.defaultPrevented : call(eventDefaultPrevented, event, []) === true
  const eventType = getOwnPropertyDescriptor(Event.prototype, "type")?.get as (() => string) | undefined
  const readEventType = (event: Event): string => eventType === undefined ? event.type : call(eventType, event, [])
  /** Whether the page has begun to close. A frame removed from its page has no top window, and says nothing of it. */
  const pageClosing = (): boolean => {
    const page = window.top
    if (windowClosed === undefined || page === null) return false
    try {
      return call(windowClosed, page, []) === true
    } catch {
      return false
    }
  }
  /**
   * Runs a setup that starts several things, such as an observer, listeners and a timer. One that throws partway
   * releases what it had started, and its error goes on to the caller.
   */
  const setUp = (start: () => void, release: () => void): void => {
    try {
      start()
    } catch (error) {
      release()
      throw error
    }
  }
  // The labelable elements, each with its own `labels` getter
  /** Each labelable element's `labels` getter, by its local name. */
  const nativeLabels = new Map<string, () => NodeListOf<HTMLLabelElement> | null>(
    ([
      ["button", HTMLButtonElement],
      ["input", HTMLInputElement],
      ["meter", HTMLMeterElement],
      ["output", HTMLOutputElement],
      ["progress", HTMLProgressElement],
      ["select", HTMLSelectElement],
      ["textarea", HTMLTextAreaElement]
    ] as const).map(([name, type]) => [name, Object.getOwnPropertyDescriptor(type.prototype, "labels")!.get!])
  )
  const htmlFocus = HTMLElement.prototype.focus
  const svgFocus = SVGElement.prototype.focus
  const htmlBlur = HTMLElement.prototype.blur
  const svgBlur = SVGElement.prototype.blur
  /**
   * The input types that edit text as a text field, with the page's selection inside them while focused, but throw
   * from `setSelectionRange`.
   */
  const textFieldsWithoutSelectionApi: ReadonlySet<string> = new Set(["number", "email"])
  /** Focuses an HTML or SVG element. */
  const focus = (element: HTMLElement | SVGElement): void =>
    call(isSVGElement(element) ? svgFocus : htmlFocus, element, [])
  /** An element's own `blur`, or `undefined` for one that has none. */
  const blurOf = (element: Element): (() => void) | undefined => {
    const blur = isHTMLElement(element)
      ? htmlBlur
      : isSVGElement(element)
      ? svgBlur
      : "blur" in element && typeof element.blur === "function"
      ? element.blur
      : undefined
    return blur === undefined ? undefined : () => call(blur, element, [])
  }

  // The tree
  const SKIPPED = new Set(["script", "style", "noscript", "template"])

  /**
   * The element the page's overlays are drawn in, under a closed shadow root: `null` while there are none. Queries,
   * snapshots and the document's HTML leave it out, and it ignores the pointer, so no hit test finds it.
   */
  let overlayHost: Element | null = null
  let overlayRoot: ShadowRoot | null = null
  /**
   * What drawing overlays needs, built on a document's first `overlay` request: a page that never shows one
   * builds none of it.
   */
  const makeOverlays = () => {
    const overlayItems = new Map<string, Element>()
    const OVERLAY_HOST = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block"
    const OVERLAY_STYLE = `*{pointer-events:none!important}` +
      `.item{position:absolute;inset:0}` +
      `.chapter{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;` +
      `background:rgba(0,0,0,.4);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);color:#fff;` +
      `font:600 40px system-ui,sans-serif;text-align:center;opacity:1;transition:opacity .2s}` +
      `.chapter.leaving{opacity:0}.description{font-size:20px;font-weight:400;opacity:.85}` +
      `.action-title{position:absolute;max-width:60%;padding:6px 10px;border-radius:4px;background:rgba(0,0,0,.75);` +
      `color:#fff;font:14px system-ui,sans-serif}` +
      `.cursor{position:absolute;left:0;top:0;width:20px;height:20px;background:rgb(20,20,20);` +
      `clip-path:polygon(0 0,0 100%,70% 70%);transition:transform .2s}`
    const TITLE_AT: Record<string, string> = {
      "top-left": "top:12px;left:12px",
      "top": "top:12px;left:50%;transform:translateX(-50%)",
      "top-right": "top:12px;right:12px",
      "bottom-left": "bottom:12px;left:12px",
      "bottom": "bottom:12px;left:50%;transform:translateX(-50%)",
      "bottom-right": "bottom:12px;right:12px"
    }
    const cursorStyle = (x: number, y: number) => `transform:translate(${x}px,${y}px)`
    const actionElement = (each: Extract<OverlayItem, { _tag: "Action" }>): Element => {
      const element = overlayElement("item")
      if (each.box !== null && each.highlightStyle !== null) {
        const highlight = overlayElement("highlight")
        setAttribute(
          highlight,
          "style",
          `position:absolute;left:${each.box.x}px;top:${each.box.y}px;width:${each.box.width}px;` +
            `height:${each.box.height}px;${each.highlightStyle}`
        )
        appendChild(element, highlight)
      }
      if (each.point !== null && each.pointStyle !== null) {
        const point = overlayElement("point")
        setAttribute(
          point,
          "style",
          `position:absolute;left:${each.point.x}px;top:${each.point.y}px;transform:translate(-50%,-50%);` +
            each.pointStyle
        )
        appendChild(element, point)
      }
      const title = overlayElement("action-title", each.title)
      setAttribute(title, "style", `${TITLE_AT[each.position] ?? TITLE_AT["top-right"]};${each.titleStyle}`)
      appendChild(element, title)
      return element
    }
    const innerHTMLSetter = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")!.set!
    const textContentSetter = Object.getOwnPropertyDescriptor(Node.prototype, "textContent")!.set!
    const appendChild = method(Node.prototype, "appendChild")
    const removeElement = method(Element.prototype, "remove")
    const setAttribute = method(Element.prototype, "setAttribute")
    const attachShadow = method(Element.prototype, "attachShadow")
    const overlayElement = (className: string, text?: string): Element => {
      const element = dom.createElement(document, "div")
      setAttribute(element, "class", className)
      if (text !== undefined) call(textContentSetter, element, [text])
      return element
    }

    const overlay = (request: Extract<Request, { op: "overlay" }>): Response => {
      if (request.overlays.length === 0) {
        if (overlayHost !== null) removeElement(overlayHost)
        overlayHost = overlayRoot = null
        overlayItems.clear()
        return { _tag: "Overlaid" }
      }
      const root = dom.documentElement(document)
      if (root === null) return { _tag: "Overlaid" }
      if (overlayHost === null || overlayRoot === null) {
        overlayHost = dom.createElement(document, "strider-overlay")
        overlayRoot = attachShadow(overlayHost, { mode: "closed" })
        const style = dom.createElement(document, "style")
        call(textContentSetter, style, [OVERLAY_STYLE])
        appendChild(overlayRoot, style)
      }
      // Drawn again where the page removed it, last in the document so it stacks over what came before
      if (dom.parentNode(overlayHost) !== root || dom.nextElementSibling(overlayHost) !== null) {
        appendChild(root, overlayHost)
      }
      setAttribute(overlayHost, "style", request.hidden ? `${OVERLAY_HOST};display:none` : OVERLAY_HOST)
      const wanted = new Set(request.overlays.map((each) => each.id))
      for (const [id, element] of overlayItems) {
        if (!wanted.has(id)) {
          removeElement(element)
          overlayItems.delete(id)
        }
      }
      for (const each of request.overlays) {
        let element = overlayItems.get(each.id)
        if (element === undefined) {
          if (each._tag === "Html") {
            element = overlayElement("item")
            call(innerHTMLSetter, element, [each.html])
          } else if (each._tag === "Action") {
            element = actionElement(each)
          } else if (each._tag === "Cursor") {
            element = overlayElement("cursor")
          } else {
            element = overlayElement("item chapter")
            appendChild(element, overlayElement("title", each.title))
            if (each.description !== null) appendChild(element, overlayElement("description", each.description))
          }
          appendChild(overlayRoot, element)
          overlayItems.set(each.id, element)
        }
        if (each._tag === "Cursor") setAttribute(element, "style", cursorStyle(each.x, each.y))
        if (each._tag === "Chapter") {
          setAttribute(element, "class", each.leaving ? "item chapter leaving" : "item chapter")
        }
      }
      return { _tag: "Overlaid" }
    }
    return overlay
  }
  let drawOverlays: ((request: Extract<Request, { op: "overlay" }>) => Response) | undefined

  /**
   * The element a capture's masks are drawn in, under a closed shadow root of its own: `null` while there are
   * none. Like the overlays' host, queries, snapshots and the document's HTML leave it out, and it ignores the
   * pointer.
   */
  let maskHost: Element | null = null
  let maskRoot: ShadowRoot | null = null
  /** Each capture's boxes, by its token, so one capture's end removes only its own. */
  const maskBoxes = new Map<string, Array<Element>>()
  /** Whether a node is one of the library's own drawings, which the page a query sees never includes. */
  const drawn = (node: Node): boolean => node === overlayHost || node === maskHost
  const maskDom = {
    appendChild: method(Node.prototype, "appendChild"),
    remove: method(Element.prototype, "remove"),
    setAttribute: method(Element.prototype, "setAttribute"),
    attachShadow: method(Element.prototype, "attachShadow"),
    style: getter(HTMLElement.prototype, "style"),
    setProperty: method(CSSStyleDeclaration.prototype, "setProperty"),
    getPropertyValue: method(CSSStyleDeclaration.prototype, "getPropertyValue")
  }
  const MASK_HOST = "all:initial;position:absolute;left:0;top:0;width:0;height:0;overflow:visible;" +
    "z-index:2147483647;pointer-events:none;display:block"
  const mask = (request: Extract<Request, { op: "mask" }>): Response => {
    // CSS drops a value it can't parse, which would draw an unseen box, so the color is checked by reading it back
    // from a detached probe before anything is drawn
    const probe = dom.createElement(document, "div") as HTMLElement
    maskDom.setProperty(maskDom.style(probe), "background-color", request.color)
    if (maskDom.getPropertyValue(maskDom.style(probe), "background-color") === "") return { _tag: "InvalidColor" }
    const found = resolve(request.steps, shownOf(request))
    const root = dom.documentElement(document)
    if (found.length === 0 || root === null) return { _tag: "Masked", count: 0 }
    if (maskHost === null || maskRoot === null) {
      maskHost = dom.createElement(document, "strider-mask")
      maskRoot = maskDom.attachShadow(maskHost, { mode: "closed" })
    }
    // Last in the document, so it stacks over what came before
    if (dom.parentNode(maskHost) !== root || dom.nextElementSibling(maskHost) !== null) {
      maskDom.appendChild(root, maskHost)
    }
    maskDom.setAttribute(maskHost, "style", MASK_HOST)
    // Boxes are placed from the host's own place, wherever its containing block puts it, so each stays over its
    // element in the document, in a full-page capture and past the viewport too
    const origin = dom.getBoundingClientRect(maskHost)
    const boxes = maskBoxes.get(request.token) ?? []
    for (const element of found) {
      const rect = boundingRect(element)
      const box = dom.createElement(document, "div") as HTMLElement
      maskDom.setAttribute(
        box,
        "style",
        `position:absolute;left:${rect.x - origin.x}px;top:${rect.y - origin.y}px;width:${rect.width}px;` +
          `height:${rect.height}px;pointer-events:none`
      )
      maskDom.setProperty(maskDom.style(box), "background-color", request.color)
      maskDom.appendChild(maskRoot, box)
      boxes.push(box)
    }
    maskBoxes.set(request.token, boxes)
    return { _tag: "Masked", count: found.length }
  }
  const unmask = (token: string): Response => {
    for (const box of maskBoxes.get(token) ?? []) maskDom.remove(box)
    maskBoxes.delete(token)
    if (maskBoxes.size === 0 && maskHost !== null) {
      maskDom.remove(maskHost)
      maskHost = maskRoot = null
    }
    return { _tag: "Masked", count: 0 }
  }

  /**
   * Each capture's stylesheet, by its token, and the roots it was adopted into. An adopted stylesheet adds no node,
   * so the document's HTML and queries never see it.
   */
  const captureStyles = new Map<
    string,
    {
      readonly sheet: CSSStyleSheet
      readonly roots: Array<DocumentOrShadowRoot>
      /** Whether the capture holds the caret hidden. */
      readonly caret: boolean
    }
  >()
  /**
   * The page's one inline caret override, shared by every capture that hides the caret: the tokens holding it,
   * and each element it made transparent, with its inline caret color, priority and `style` attribute before. It
   * follows focus while held, and puts every element back when the last capture lets go.
   */
  const caretTokens = new Set<string>()
  const caretSaved = new Map<
    HTMLElement,
    { readonly value: string; readonly priority: string; readonly attribute: boolean }
  >()
  const styleDom = {
    replaceSync: method(CSSStyleSheet.prototype, "replaceSync"),
    adopted: (root: DocumentOrShadowRoot) =>
      Object.getOwnPropertyDescriptor(
        isShadowRoot(root) ? ShadowRoot.prototype : Document.prototype,
        "adoptedStyleSheets"
      )!,
    shadowActiveElement: getter(ShadowRoot.prototype, "activeElement"),
    getPropertyValue: method(CSSStyleDeclaration.prototype, "getPropertyValue"),
    getPropertyPriority: method(CSSStyleDeclaration.prototype, "getPropertyPriority"),
    setProperty: method(CSSStyleDeclaration.prototype, "setProperty"),
    removeProperty: method(CSSStyleDeclaration.prototype, "removeProperty"),
    removeAttribute: method(Element.prototype, "removeAttribute"),
    style: getter(HTMLElement.prototype, "style")
  }
  /**
   * The focused element, inside the open shadow roots that hold it: the only one that paints a caret. Each open
   * shadow root on the way is passed to `visit`.
   */
  const deepActiveElement = (visit?: (shadow: ShadowRoot) => void): Element | null => {
    let element = dom.activeElement(document)
    for (;;) {
      const shadow = element === null ? null : dom.shadowRoot(element)
      const inner = shadow === null ? null : styleDom.shadowActiveElement(shadow)
      if (inner === null || inner === undefined) return element
      visit?.(shadow!)
      element = inner
    }
  }
  /**
   * Makes the focused element's caret transparent in its inline style when the stylesheet couldn't, as an inline
   * `!important` color or a stronger `!important` rule keeps it, recording what it was the first time. It is
   * applied again on every focus, as the page may have changed the inline color since.
   */
  const hideFocusedCaret = () => {
    const element = deepActiveElement(followFocusIn)
    if (!(isHTMLElement(element))) return
    const color = getComputedStyle(element).caretColor
    if (color === "transparent" || color === "rgba(0, 0, 0, 0)") return
    const declaration = styleDom.style(element)
    if (!caretSaved.has(element)) {
      caretSaved.set(element, {
        value: styleDom.getPropertyValue(declaration, "caret-color"),
        priority: styleDom.getPropertyPriority(declaration, "caret-color"),
        attribute: dom.hasAttribute(element, "style")
      })
    }
    styleDom.setProperty(declaration, "caret-color", "transparent", "important")
  }
  /**
   * The open shadow roots listened to while the caret is held, besides the document. Focus moving between two
   * elements of one shadow root never leaves it, as `focusin`'s target and related target both retarget to the
   * host, so each root focus is in or enters gets a listener of its own.
   */
  const caretRoots = new Set<ShadowRoot>()
  const onFocusIn = () => hideFocusedCaret()
  const followFocusIn = (shadow: ShadowRoot) => {
    if (caretRoots.has(shadow)) return
    caretRoots.add(shadow)
    dom.addEventListener(shadow, "focusin", onFocusIn, true)
  }
  const holdCaret = (token: string) => {
    if (caretTokens.size === 0) dom.addEventListener(document, "focusin", onFocusIn, true)
    caretTokens.add(token)
    hideFocusedCaret()
  }
  const releaseCaret = (token: string) => {
    if (!caretTokens.delete(token) || caretTokens.size > 0) return
    dom.removeEventListener(document, "focusin", onFocusIn, true)
    for (const shadow of caretRoots) dom.removeEventListener(shadow, "focusin", onFocusIn, true)
    caretRoots.clear()
    // An element that left the document is put back too, so nothing of the capture's stays on it
    for (const [element, saved] of caretSaved) {
      const declaration = styleDom.style(element)
      if (saved.value === "") styleDom.removeProperty(declaration, "caret-color")
      else styleDom.setProperty(declaration, "caret-color", saved.value, saved.priority)
      // An element that had no style attribute is left without one
      if (!saved.attribute && declaration.length === 0) styleDom.removeAttribute(element, "style")
    }
    caretSaved.clear()
  }
  const style = (request: Extract<Request, { op: "style" }>): Response => {
    if (captureStyles.has(request.token)) return { _tag: "Styled" }
    const sheet = new CSSStyleSheet()
    styleDom.replaceSync(sheet, request.css)
    const roots: Array<DocumentOrShadowRoot> = [document]
    for (const element of elementsUnder(document)) {
      const shadow = dom.shadowRoot(element)
      if (shadow !== null) roots.push(shadow)
    }
    for (const root of roots) {
      const adopted = styleDom.adopted(root)
      call(adopted.set!, root, [[...call(adopted.get!, root, []) as ReadonlyArray<CSSStyleSheet>, sheet]])
    }
    captureStyles.set(request.token, { sheet, roots, caret: request.caret })
    if (request.caret) holdCaret(request.token)
    return { _tag: "Styled" }
  }
  const unstyle = (token: string): Response => {
    const entry = captureStyles.get(token)
    if (entry === undefined) return { _tag: "Styled" }
    captureStyles.delete(token)
    for (const root of entry.roots) {
      const adopted = styleDom.adopted(root)
      const sheets = call(adopted.get!, root, []) as ReadonlyArray<CSSStyleSheet>
      call(adopted.set!, root, [sheets.filter((sheet) => sheet !== entry.sheet)])
    }
    if (entry.caret) releaseCaret(token)
    return { _tag: "Styled" }
  }

  /**
   * Every element under `root`, in tree order, with each open shadow root's elements after its host. An element
   * root's own open shadow root counts as under it, before its light children.
   */
  const elementsUnder = (root: Document | Element | ShadowRoot): Array<Element> => {
    const out: Array<Element> = []
    const visit = (node: Document | Element | ShadowRoot) => {
      for (
        let child = isElement(node)
          ? dom.firstElementChild(node)
          : isDocument(node)
          ? dom.documentFirstElementChild(node)
          : node.firstElementChild;
        child !== null;
        child = dom.nextElementSibling(child)
      ) {
        // The overlays' host is the library's own drawing, never part of the page a query sees
        if (drawn(child)) continue
        out.push(child)
        const shadow = dom.shadowRoot(child)
        if (shadow !== null) visit(shadow)
        visit(child)
      }
    }
    const shadow = isElement(root) ? dom.shadowRoot(root) : null
    if (shadow !== null) visit(shadow)
    visit(root)
    return out
  }

  /** The parent in the composed tree: the parent element, or a shadow root's host. */
  const composedParent = (element: Element): Element | null => {
    const parent = dom.parentElement(element)
    if (parent !== null) return parent
    const root = dom.parentNode(element)
    return isShadowRoot(root) ? root.host : null
  }

  /**
   * The parent in the flat tree: an assigned node's slot, otherwise its composed parent. Rendering, hit testing and
   * event dispatch follow this tree, where slotted content sits under its slot rather than its host. Hit testing and
   * pointer containment, inertness, and a `display: contents` element's visibility all walk it.
   */
  const flatParent = (element: Element): Element | null => dom.assignedSlot(element) ?? composedParent(element)

  /** Whether `ancestor` contains `node` in the flat tree, which reaches every composed ancestor too. */
  const flatContains = (ancestor: Element, node: Element): boolean => {
    for (let current: Element | null = node; current !== null; current = flatParent(current)) {
      if (current === ancestor) return true
    }
    return false
  }

  /**
   * A node list's nodes, by index through the `length` getter taken as the engine loads, never the list's iterator,
   * which the page can replace where the engine shares its world.
   */
  const nodesOf = <T extends Node>(list: NodeListOf<T>): Array<T> => {
    const nodes: Array<T> = []
    for (let index = 0, length = nodeListLength(list); index < length; index++) nodes.push(list[index]!)
    return nodes
  }
  /** A collection's items, by index through its interface's `length` getter, as `nodesOf` reads a node list. */
  const itemsOf = <L extends object, T>(length: (list: L) => number, list: L): Array<T> => {
    const items: Array<T> = []
    for (let index = 0, count = length(list); index < count; index++) {
      items.push((list as unknown as ArrayLike<T>)[index]!)
    }
    return items
  }
  /** An `HTMLCollection`'s elements, such as an element's `children` or a select's `options`. */
  const elementsOf = <T extends Element>(collection: HTMLCollectionOf<T> | HTMLCollection): Array<T> =>
    itemsOf<HTMLCollection, T>(collectionLength, collection)
  /** A `DOMRectList`'s rectangles. */
  const rectsOf = (list: DOMRectList): Array<DOMRect> => itemsOf<DOMRectList, DOMRect>(rectListLength, list)
  /** A `DOMTokenList`'s tokens. */
  const tokensOf = (list: DOMTokenList): Array<string> => itemsOf<DOMTokenList, string>(tokenListLength, list)

  /**
   * A node's children, through the getters taken as the engine loads, never a `NodeList`'s iterator, which the page
   * can replace where the engine shares its world.
   */
  const childNodesOf = (node: Node): Array<Node> => {
    const children: Array<Node> = []
    for (let child = dom.firstChild(node); child !== null; child = dom.nextSibling(child)) children.push(child)
    return children
  }

  /** A node's children in the flat tree: a host's shadow tree, a slot's assigned nodes. */
  const flatChildNodes = (node: Node): Array<Node> => {
    if (isHTML(node, "slot")) {
      const assigned = node.assignedNodes({ flatten: true })
      return assigned.length > 0 ? assigned : childNodesOf(node)
    }
    const shadow = isElement(node) ? dom.shadowRoot(node) : null
    if (shadow !== null) return childNodesOf(shadow)
    return childNodesOf(node)
  }

  /** Look for fallback boxes, including text distributed through slots and shadow trees. */
  const hasFallbackBox = (node: Node): boolean => {
    if (isText(node)) {
      const range = dom.createRange(document)
      dom.rangeSelectNodeContents(range, node)
      return dom.rangeGetClientRects(range).length > 0
    }
    if (!(isElement(node))) return false
    return dom.getClientRects(node).length > 0 ||
      (getComputedStyle(node).display === "contents" && flatChildNodes(node).some(hasFallbackBox))
  }

  const objectFallback = new Map<HTMLObjectElement, boolean>()

  /**
   * DOM fallback is laid out when a flat-tree child has a box, or when an inline object's dimension stays
   * automatic. Its client size alone is inconclusive, since a replaced image can have zero size. A child window
   * can outlive an embedded document's display in WebKit. Generated text is checked separately.
   */
  const rendersObjectFallback = (object: HTMLObjectElement): boolean => {
    const known = objectFallback.get(object)
    if (known !== undefined) return known
    const style = getComputedStyle(object)
    const renders = (style.display === "inline" && (style.width === "auto" || style.height === "auto") &&
      dom.checkVisibility(object)) || flatChildNodes(object).some(hasFallbackBox)
    objectFallback.set(object, renders)
    return renders
  }

  /**
   * The flat-tree child nodes whose content a node renders: none for a textarea, whose child text is its default
   * value, and only the first summary of a closed details or the displayed fallback of an object, unless
   * `hidden` asks for hidden content too.
   */
  const renderedChildNodes = (node: Node, hidden = false): Array<Node> => {
    if (isHTML(node, "textarea")) return []
    const children = flatChildNodes(node)
    if (hidden || children.length === 0) return children
    if (isHTML(node, "details") && !node.open) {
      const summary = children.find((child) => isElement(child) && dom.localName(child) === "summary")
      return summary === undefined ? [] : [summary]
    }
    if (isHTML(node, "object") && !rendersObjectFallback(node)) return []
    return children
  }

  /** Whether `parent`, the flat-tree parent of `child`, renders it: `renderedChildNodes`, asked from the child. */
  const rendersChild = (parent: Element, child: Element): boolean =>
    !(isHTML(parent, "textarea") || isHTML(parent, "details") ||
      isHTML(parent, "object")) ||
    renderedChildNodes(parent).includes(child)

  /**
   * Whether an element's `::before` and `::after` draw nothing because it's SVG, a `<foreignObject>` apart, whose
   * content browsers lay out as HTML's. Computed style can't say so, as Chromium and Firefox report the `content` a
   * stylesheet gives such a pseudo-element, though they never draw it.
   */
  const drawsNoContent = (element: Element): boolean =>
    isSVGElement(element) && dom.localName(element) !== "foreignObject"

  /**
   * Whether an element is SVG that lays out as a block of its own: a `<text>` or a `<foreignObject>`. Its computed
   * `display` doesn't say so everywhere, as Firefox reports `inline` for both.
   */
  const svgBlock = (element: Element): boolean => {
    if (!isSVGElement(element)) return false
    const name = dom.localName(element)
    return name === "text" || name === "foreignObject"
  }

  /**
   * Whether a node's text runs into its neighbours': text and inline elements do, and `<br>` always separates. A
   * `display: contents` element has no box, so it adds no boundary of its own and its children decide.
   */
  const runsInline = (node: Node): boolean => {
    if (!(isElement(node))) return true
    if (svgBlock(node)) return false
    const display = getComputedStyle(node).display
    return display === "contents" || (display === "inline" && dom.localName(node) !== "br")
  }

  /**
   * A space a name adds between two boxes, apart from the white space the page wrote, so an element can drop the
   * ones at its own ends. It's a vertical tab: white space to `trim` and to `flatString`, which turn it into a
   * space, but not to HTML.
   */
  const SEPARATOR = "\v"
  const separated = (text: string): string => `${SEPARATOR}${text}${SEPARATOR}`

  /**
   * Whether a box of this `display` takes its own line, as a block does, and a float or an absolute box too. No ruby
   * box does: Firefox gives `<rb>` a `display` of its own, `ruby-base`.
   */
  const blockLevel = (display: string): boolean =>
    display !== "none" && display !== "contents" && !display.startsWith("ruby") && display !== "math" &&
    !display.startsWith("inline")

  /** Inline roles whose names are set apart from the text around them. */
  const CONTROL_ROLES: ReadonlySet<string> = new Set([
    "button",
    "checkbox",
    "combobox",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "radio",
    "searchbox",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "textbox"
  ])

  /**
   * Elements that keep the spaces inside them from reaching outside for what they are, with nothing else about them,
   * as Chromium keeps them.
   */
  const HOLDING_ELEMENTS: ReadonlySet<string> = new Set([
    "abbr",
    "code",
    "del",
    "dfn",
    "em",
    "ins",
    "label",
    "mark",
    "rt",
    "ruby",
    "s",
    "strong",
    "sub",
    "sup",
    "time"
  ])

  const flatChildElements = (element: Element): Array<Element> => {
    const out: Array<Element> = []
    for (const child of flatChildNodes(element)) {
      if (!(isElement(child))) continue
      if (isHTML(child, "slot")) out.push(...flatChildElements(child))
      else out.push(child)
    }
    return out
  }

  const inHead = (element: Element): boolean => {
    for (let current: Element | null = element; current !== null; current = composedParent(current)) {
      if (dom.localName(current) === "head") return true
    }
    return false
  }

  // Text
  const collapse = (text: string): string => text.replace(/\s+/g, " ").trim()
  /**
   * accname's flat string: soft hyphens and zero-width spaces dropped, other whitespace runs collapsed to one space,
   * non-breaking spaces kept, and the ends trimmed.
   */
  const flatString = (text: string): string =>
    text.split("\u00a0").map((chunk) => chunk.replace(/[\u200b\u00ad]/g, "").replace(/\s+/g, " ")).join("\u00a0").trim()

  const buttonLikeInput = (element: Element): element is HTMLInputElement =>
    isHTML(element, "input") && ["button", "submit", "reset"].includes(element.type)

  const rawText = new Map<Node, string>()
  const textOfNode = (node: Node): string => {
    if (dom.nodeType(node) === TEXT_NODE) return dom.nodeValue(node) ?? ""
    if (!(isElement(node))) return ""
    const cached = rawText.get(node)
    if (cached !== undefined) return cached
    let text = ""
    if (SKIPPED.has(dom.localName(node))) text = ""
    else if (buttonLikeInput(node)) text = node.value
    else for (const child of flatChildNodes(node)) text += textOfNode(child)
    rawText.set(node, text)
    return text
  }

  /** An element's text: flat-tree text content, whitespace collapsed. */
  const textOf = (element: Element): string => collapse(textOfNode(element))

  /**
   * Whether a text, as written, matches: a regular expression tests it as it is, line breaks and repeated spaces
   * included; a string compares with both sides' whitespace collapsed.
   */
  const matches = (matcher: TextMatcher, text: string): boolean => {
    if (matcher._tag === "RegExp") return new RegExp(matcher.source, matcher.flags).test(text)
    const actual = collapse(text)
    const expected = collapse(matcher.value)
    return matcher.exact ? actual === expected : actual.toLowerCase().includes(expected.toLowerCase())
  }

  // Roles
  const KNOWN_ROLES: ReadonlySet<string> = new Set(roles)

  /** Roles that prohibit a name for the element itself (accname 1.2, step 1). */
  const NAME_PROHIBITED = new Set([
    "caption",
    "code",
    "definition",
    "deletion",
    "emphasis",
    "generic",
    "insertion",
    "mark",
    "paragraph",
    "presentation",
    "strong",
    "subscript",
    "suggestion",
    "superscript",
    "term",
    "time"
  ])

  /**
   * Roles that also give their content as a descendant of another element's content, or of a native label, legend,
   * caption, or figcaption, after w3c/aria#1821, as Chromium does; Firefox counts a group or an alert too. A
   * descendant of another role, such as a nested tree item's group or an image, contributes none of its content, apart
   * from `countsDespiteRole`'s and, in those native ones, what a `<symbol>` holds where it's written.
   */
  const NAME_FROM_CONTENT_DESCENDANT = new Set([
    "caption",
    "code",
    "contentinfo",
    "definition",
    "deletion",
    "emphasis",
    "generic",
    "insertion",
    "list",
    "listitem",
    "mark",
    "none",
    "paragraph",
    "presentation",
    "region",
    "row",
    "rowgroup",
    "section",
    "strong",
    "subscript",
    "superscript",
    "table",
    "term",
    "time"
  ])

  /** Roles whose name comes from their content (accname 1.2, step 2F). */
  const NAME_FROM_CONTENT = new Set([
    "button",
    "cell",
    "checkbox",
    "columnheader",
    "gridcell",
    "heading",
    "link",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "row",
    "rowheader",
    "switch",
    "tab",
    "tooltip",
    "treeitem"
  ])

  // A form or section is a landmark only when an author names it with ARIA; a title alone doesn't make one.
  const hasAccessibleNameAttribute = (element: Element): boolean =>
    (dom.getAttribute(element, "aria-label") ?? "").trim() !== "" || dom.hasAttribute(element, "aria-labelledby")

  // HTML integer parsing only needs to succeed here: ASCII whitespace, optional sign, then a digit.
  // Trailing text is ignored; Number/trim accept different inputs (notably non-ASCII whitespace).
  const HTML_INTEGER_PREFIX = /^[\t\n\f\r ]*[+-]?[0-9]/
  const DISABLABLE_TAGS = new Set(["button", "fieldset", "input", "optgroup", "option", "select", "textarea"])
  const NATIVE_FOCUSABLE_TAGS = new Set(["button", "select", "textarea"])
  /** Whether an element is a link: an `a` or `area` with an `href`, or an SVG `a` with the older `xlink:href`. */
  const linked = (element: Element): boolean => {
    const name = dom.localName(element)
    return ((name === "a" || name === "area") && dom.hasAttribute(element, "href")) ||
      (name === "a" && isSVGElement(element) && dom.hasAttributeNS(element, "http://www.w3.org/1999/xlink", "href"))
  }

  const focusable = (element: Element): boolean => {
    const tag = dom.localName(element)
    // Custom-element definitions live in the main world. A hyphen conservatively includes form-associated hosts.
    // Keep the native selector for these and built-in controls: it includes disabled fieldsets and legend exceptions.
    if ((DISABLABLE_TAGS.has(tag) || tag.includes("-")) && dom.matches(element, ":disabled")) return false
    const tabindex = dom.getAttribute(element, "tabindex")
    if (
      (tabindex !== null && HTML_INTEGER_PREFIX.test(tabindex)) ||
      NATIVE_FOCUSABLE_TAGS.has(tag) ||
      (isHTML(element, "input") && element.type !== "hidden")
    ) return true
    const link = linked(element)
    // Only an HTML element has `isContentEditable`, so another link, as in SVG, is judged by what is declared alone
    if (!isHTMLElement(element)) return link && !declaredEditable(element)
    if (!dom.isContentEditable(element) || !declaredEditable(element)) return link
    // In an editor only the editing host takes focus, not even a link does; an editable page's body has it by default
    return designHost(element) === element || element === dom.body(document)
  }

  /**
   * Whether the nearest declared `contenteditable`, or else design mode, makes an element editable. Chromium says all
   * content of a design-mode document `isContentEditable`, so this reads what each element declares.
   */
  const declaredEditable = (element: Element): boolean => {
    for (let node: Element | null = element; node !== null; node = dom.parentElement(node)) {
      const declared = isHTMLElement(node) ? dom.contentEditable(node) : "inherit"
      if (declared !== "inherit") return declared !== "false"
    }
    return dom.designMode(document) === "on" && !isShadowRoot(dom.getRootNode(element))
  }

  // ARIA 1.2 global properties; deprecated globals follow the pinned role-query contract.
  const GLOBAL_ARIA = new Set([
    "aria-atomic",
    "aria-busy",
    "aria-controls",
    "aria-current",
    "aria-describedby",
    "aria-details",
    "aria-dropeffect",
    "aria-flowto",
    "aria-grabbed",
    "aria-hidden",
    "aria-keyshortcuts",
    "aria-live",
    "aria-owns",
    "aria-relevant"
  ])
  // Presentation conflicts retain the pinned role-query naming exceptions, distinct from accname root rules.
  const PRESENTATION_NAME_PROHIBITED = new Set([
    "caption",
    "code",
    "deletion",
    "emphasis",
    "generic",
    "insertion",
    "paragraph",
    "presentation",
    "strong",
    "subscript",
    "superscript"
  ])
  const presentationConflict = (element: Element, implicit: string | null): boolean => {
    if (focusable(element)) return true
    // An implicit generic role is HTML-AAM's fallback for an element with no role of its own, so the naming
    // exceptions, which are for the role, don't apply to it.
    const role = implicit === "generic" ? "" : implicit ?? ""
    // One attribute snapshot avoids probing every possible global property on every presentation candidate.
    for (const attribute of dom.getAttributeNames(element)) {
      if (GLOBAL_ARIA.has(attribute)) return true
      if (
        (attribute === "aria-label" || attribute === "aria-labelledby") &&
        !PRESENTATION_NAME_PROHIBITED.has(role)
      ) return true
      // Only an explicit generic role prohibits aria-roledescription, and a presentation candidate has none.
      if (attribute === "aria-roledescription") return true
    }
    return false
  }

  // Only required structural children inherit presentation, never arbitrary descendants or nested lists/tables.
  // https://www.w3.org/TR/wai-aria-1.2/#presentation
  const PRESENTATION_PARENTS = new Map<string, ReadonlyArray<string>>([
    ["dd", ["dl", "div"]],
    ["div", ["dl"]],
    ["dt", ["dl", "div"]],
    ["li", ["ol", "ul"]],
    ["caption", ["table"]],
    ["tbody", ["table"]],
    ["tfoot", ["table"]],
    ["thead", ["table"]],
    ["td", ["tr"]],
    ["th", ["tr"]],
    ["tr", ["thead", "tbody", "tfoot", "table"]]
  ])

  const inputRole = (input: HTMLInputElement): string | null => {
    // A suggestion list makes a combobox only when its id names a datalist in the input's tree.
    const listId = dom.getAttribute(input, "list")
    const datalist = listId === null || listId === "" ? null : byId(input, listId)
    const list = datalist !== null && dom.localName(datalist) === "datalist"
    // An unsupported type, such as week or month where a browser has no picker for it, reads as "text".
    switch (input.type) {
      case "button":
      case "file":
      case "image":
      case "reset":
      case "submit":
        return "button"
      case "checkbox":
        return "checkbox"
      case "radio":
        return "radio"
      case "range":
        return "slider"
      case "number":
        return "spinbutton"
      case "search":
        return list ? "combobox" : "searchbox"
      case "email":
      case "tel":
      case "text":
      case "url":
        return list ? "combobox" : "textbox"
      case "date":
      case "datetime-local":
      case "month":
      case "time":
      case "week":
        return "textbox"
      default:
        return null
    }
  }

  /**
   * The role an element's `role` attribute gives it: the first of its tokens, split on ASCII whitespace and ASCII
   * lower-cased, that names a known role, so `role="Button"` is a button; `null` when none does.
   */
  const explicitRole = (element: Element): string | null => {
    const value = dom.getAttribute(element, "role")
    if (value === null) return null
    for (const token of asciiLowercase(value).split(/[\t\n\f\r ]+/)) {
      if (KNOWN_ROLES.has(token)) return token
    }
    return null
  }

  /**
   * Role tokens by which a page marks an element as an image, whose content stays out of its own name and the names
   * around it.
   */
  const IMAGE_ROLES: ReadonlySet<string> = new Set(["image", "graphics-document", "graphics-symbol"])

  /**
   * The roles Chromium knows beyond `KNOWN_ROLES`: ARIA 1.3's newer ones, and those of the graphics and digital
   * publishing modules. A role query and a snapshot pass them over, as Playwright's do, so a footnote's
   * `<a href role="doc-noteref">` is still a link. A name from content goes by them, as Chromium's does.
   */
  const UNQUERIED_ROLES: ReadonlySet<string> = new Set([
    "comment",
    "doc-abstract",
    "doc-acknowledgments",
    "doc-afterword",
    "doc-appendix",
    "doc-backlink",
    "doc-biblioentry",
    "doc-bibliography",
    "doc-biblioref",
    "doc-chapter",
    "doc-colophon",
    "doc-conclusion",
    "doc-cover",
    "doc-credit",
    "doc-credits",
    "doc-dedication",
    "doc-endnote",
    "doc-endnotes",
    "doc-epigraph",
    "doc-epilogue",
    "doc-errata",
    "doc-example",
    "doc-footnote",
    "doc-foreword",
    "doc-glossary",
    "doc-glossref",
    "doc-index",
    "doc-introduction",
    "doc-noteref",
    "doc-notice",
    "doc-pagebreak",
    "doc-pagefooter",
    "doc-pageheader",
    "doc-pagelist",
    "doc-part",
    "doc-preface",
    "doc-prologue",
    "doc-pullquote",
    "doc-qna",
    "doc-subtitle",
    "doc-tip",
    "doc-toc",
    "graphics-document",
    "graphics-object",
    "graphics-symbol",
    "image",
    "sectionfooter",
    "sectionheader",
    "suggestion"
  ])

  /** The roles in `UNQUERIED_ROLES` whose content counts in the content around them, as Chromium has it. */
  const CONTENT_ROLES: ReadonlySet<string> = new Set([
    "doc-backlink",
    "doc-biblioref",
    "doc-glossref",
    "doc-noteref",
    "doc-subtitle",
    "graphics-object"
  ])

  /** The first `role` token in `KNOWN_ROLES` or `UNQUERIED_ROLES`; `null` for none. */
  const markedRole = (element: Element): string | null => {
    const value = dom.getAttribute(element, "role")
    if (value === null) return null
    for (const token of asciiLowercase(value).split(/[\t\n\f\r ]+/)) {
      if (KNOWN_ROLES.has(token) || UNQUERIED_ROLES.has(token)) return token
    }
    return null
  }

  /**
   * The role that decides what an element gives the name around it, and the spaces its box adds there: its first known
   * `role` token when a role query passes that one over, and `roleOf`'s otherwise.
   */
  const roleInContent = (element: Element): string | null => {
    const marked = markedRole(element)
    return marked !== null && UNQUERIED_ROLES.has(marked) ? marked : roleOf(element)
  }

  /** Whether an element's role marks it as an image. `img` is left to the element's role. */
  const markedAsImage = (element: Element): boolean => {
    const role = markedRole(element)
    return role !== null && IMAGE_ROLES.has(role)
  }

  /**
   * Whether an element is an `svg` that is a container for what it draws, as in Chromium: one its `role` attribute
   * gives no role but the one it has by itself. A `graphics-object` one counts too, through `countsDespiteRole`.
   */
  const svgContainer = (element: Element): boolean => {
    if (!isSVGElement(element) || dom.localName(element) !== "svg") return false
    const role = markedRole(element)
    return role === null || role === "none" || role === "presentation"
  }

  /** The SVG elements that draw something other than text: containers, shapes, and images. */
  const SVG_DRAWN = new Set([
    "a",
    "circle",
    "ellipse",
    "foreignObject",
    "g",
    "image",
    "line",
    "path",
    "polygon",
    "polyline",
    "rect",
    "svg",
    "use"
  ])

  /** The other SVG elements that render, and so can take focus. */
  const SVG_UNDRAWN = new Set(["switch", "text", "textPath", "tspan"])
  const FOCUS_HANDLERS = ["onblur", "onfocus", "onfocusin", "onfocusout"]

  /** Whether Chromium lets a rendered SVG element take focus: a focus handler attribute is enough, and so is a link outside an editor. */
  const svgFocusable = (element: Element): boolean =>
    focusable(element) || FOCUS_HANDLERS.some((name) => dom.hasAttribute(element, name))

  /**
   * Whether an SVG element's `title` attribute counts in the name of an element around it, as in Chromium. One that
   * renders and takes focus counts. Otherwise its `role` attribute decides, where it has one: a role that can't be
   * named, such as `strong`, doesn't count, and any other does. With no role, only an element that draws something
   * other than text counts, or a link. That leaves out an `a` inside a `<text>` that isn't a link, and what never
   * renders, such as `<defs>`.
   */
  const svgTitleCounts = (element: Element): boolean => {
    const name = dom.localName(element)
    const drawn = SVG_DRAWN.has(name)
    if ((drawn || SVG_UNDRAWN.has(name)) && svgFocusable(element)) return true
    const role = markedRole(element)
    // A presentation role gets here only when something cancels it, such as a global ARIA attribute
    if (role !== null && role !== "none" && role !== "presentation") return !NAME_PROHIBITED.has(role)
    return drawn && (name !== "a" || linked(element) || dom.closest(element, "text") === null)
  }

  const SECTIONING_TAGS = new Set(["article", "aside", "main", "nav", "section"])
  const SECTIONING_ROLES = new Set(["article", "complementary", "main", "navigation", "region"])
  // An ancestor scopes a header or footer when its explicit role is a sectioning role, or when it is a sectioning
  // element with no role token the engine knows: unknown and empty tokens are ignored, as they are for its own role.
  const sectioningAncestor = (element: Element): boolean => {
    for (let current = composedParent(element); current !== null; current = composedParent(current)) {
      const explicit = explicitRole(current)
      if (explicit === null ? SECTIONING_TAGS.has(dom.localName(current)) : SECTIONING_ROLES.has(explicit)) return true
    }
    return false
  }

  /** A th's role: from `scope`, or else from its row and its table. */
  const headerCellRole = (th: Element): string | null => {
    switch ((dom.getAttribute(th, "scope") ?? "").toLowerCase()) {
      case "col":
      case "colgroup":
        return "columnheader"
      case "row":
      case "rowgroup":
        return "rowheader"
    }
    const row = dom.parentElement(th)
    if (row === null || dom.localName(row) !== "tr") return "columnheader"
    const cells = elementsOf(dom.children(row)).filter((each) => {
      const tag = dom.localName(each)
      return tag === "td" || tag === "th"
    })
    // A header beside data in its row heads that row.
    if (
      cells.some((each) => dom.localName(each) === "td" && (dom.textContent(each) ?? "").trim() !== "")
    ) return "rowheader"
    // A header alone in a table of one row heads nothing.
    const table = dom.closest(row, "table")
    if (cells.length === 1 && table !== null && (table as HTMLTableElement).rows.length === 1) return null
    return "columnheader"
  }

  /** The implicit role under HTML-AAM, for the elements the engine knows; `null` for none. */
  const implicitRole = (element: Element): string | null => {
    switch (dom.localName(element)) {
      case "a":
      case "area":
        return linked(element) ? "link" : dom.localName(element) === "a" ? "generic" : null
      case "address":
      case "details":
      case "fieldset":
      case "hgroup":
      case "optgroup":
        return "group"
      case "article":
        return "article"
      case "aside":
        return "complementary"
      case "blockquote":
        return "blockquote"
      case "button":
        return "button"
      case "caption":
        return "caption"
      case "code":
        return "code"
      case "datalist":
        return "listbox"
      case "dd":
        return "definition"
      case "del":
      case "s":
        return "deletion"
      case "dialog":
        return "dialog"
      case "dt":
        return "term"
      case "em":
        return "emphasis"
      case "figure":
        return "figure"
      case "footer":
        return sectioningAncestor(element) ? "generic" : "contentinfo"
      case "form":
        return hasAccessibleNameAttribute(element) ? "form" : null
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6":
        return "heading"
      case "header":
        return sectioningAncestor(element) ? "generic" : "banner"
      case "hr":
        return "separator"
      case "html":
        return "document"
      case "img":
        return dom.getAttribute(element, "alt") === "" && (dom.getAttribute(element, "title") ?? "").trim() === "" &&
            !presentationConflict(element, "img")
          ? "presentation"
          : "img"
      case "input":
        return inputRole(element as HTMLInputElement)
      case "ins":
        return "insertion"
      case "li":
        return "listitem"
      case "main":
        return "main"
      case "mark":
        return "mark"
      case "math":
        return "math"
      case "menu":
      case "ol":
      case "ul":
        return "list"
      case "meter":
        return "meter"
      case "nav":
        return "navigation"
      case "option":
        return "option"
      case "output":
        return "status"
      case "p":
        return "paragraph"
      case "progress":
        return "progressbar"
      case "search":
        return "search"
      case "section":
        return hasAccessibleNameAttribute(element) ? "region" : "generic"
      case "select": {
        const select = element as HTMLSelectElement
        return select.multiple || select.size > 1 ? "listbox" : "combobox"
      }
      case "strong":
        return "strong"
      case "sub":
        return "subscript"
      case "sup":
        return "superscript"
      case "svg":
        return "img"
      case "table":
        return "table"
      case "tbody":
      case "tfoot":
      case "thead":
        return "rowgroup"
      case "td": {
        const table = dom.closest(element, "table")
        const role = table === null ? null : explicitRole(table)
        return role === "grid" || role === "treegrid" ? "gridcell" : "cell"
      }
      case "textarea":
        return "textbox"
      case "th":
        return headerCellRole(element)
      case "time":
        return "time"
      case "tr":
        return "row"
      case "b":
      case "bdi":
      case "bdo":
      case "data":
      case "div":
      case "i":
      case "pre":
      case "q":
      case "samp":
      case "small":
      case "span":
      case "u":
        return "generic"
      default:
        return null
    }
  }

  const roleCache = new Map<Element, string | null>()

  /** Shared role computation, including ARIA presentation conflict resolution and required-child inheritance. */
  const roleOf = (element: Element): string | null => {
    if (roleCache.has(element)) return roleCache.get(element)!
    const explicit = explicitRole(element)
    let role = explicit
    if (explicit === null || explicit === "none" || explicit === "presentation") {
      const implicit = implicitRole(element)
      role = explicit ?? implicit
      if (explicit !== null) {
        // A conflict cancels the first recognized presentation token, not advances to a fallback token.
        if (presentationConflict(element, implicit)) role = implicit
      } else if (implicit !== null) {
        const parents = PRESENTATION_PARENTS.get(dom.localName(element))
        const parent = parents === undefined ? null : composedParent(element)
        if (parent !== null && parents!.includes(dom.localName(parent))) {
          const inherited = roleOf(parent)
          if ((inherited === "none" || inherited === "presentation") && !presentationConflict(element, implicit)) {
            role = inherited
          }
        }
      }
    }
    roleCache.set(element, role)
    return role
  }

  // Hidden, visible
  /** A fieldset lays out its first eligible legend as a block, even when its computed display stays inline. */
  const renderedLegend = (element: HTMLLegendElement, style: CSSStyleDeclaration): boolean => {
    const fieldset = dom.parentElement(element)
    if (!(isHTML(fieldset, "fieldset")) || getComputedStyle(fieldset).display === "contents") return false
    const eligible = (style: CSSStyleDeclaration): boolean =>
      style.display !== "none" && style.display !== "contents" && style.cssFloat === "none" &&
      style.position !== "absolute" && style.position !== "fixed"
    if (!eligible(style)) return false
    for (
      let sibling = dom.previousElementSibling(element);
      sibling !== null;
      sibling = dom.previousElementSibling(sibling)
    ) {
      if (isHTML(sibling, "legend") && eligible(getComputedStyle(sibling))) return false
    }
    return true
  }

  /** HTML rendering can give an element an atomic inline box without changing its computed display. */
  const atomicInline = (element: Element, style: CSSStyleDeclaration): boolean => {
    // Stock WebKit reports inline-block for native buttons and selects. It keeps the contents of inline
    // fieldsets and of buttons and selects styled inline with appearance: none.
    if (
      isHTML(element, "button") || isHTML(element, "fieldset") ||
      isHTML(element, "select")
    ) return !webkit
    if (isHTML(element, "legend")) return renderedLegend(element, style)
    if (
      isHTML(element, "input") || isHTML(element, "textarea") ||
      isHTML(element, "meter") || isHTML(element, "progress")
    ) return style.appearance !== "none"
    // Replaced content can skip rendering even when the element reports inline. A broken image can fall back
    // to non-replaced phrasing content. Chromium and Firefox render an inline object's fallback when it has
    // no resource. A child window identifies an embedded document; there is no equivalent for an object image.
    // Stock WebKit applies containment to the inline object's fallback too.
    return isHTML(element, "canvas") || isMedia(element) ||
      isHTML(element, "iframe") || isHTML(element, "embed") ||
      (isHTML(element, "img") && element.naturalWidth > 0) ||
      (isHTML(element, "object") && (webkit || element.contentWindow !== null))
  }

  /**
   * Whether accessibility skips an element's contents. Content-visibility applies to what can take size containment,
   * which a table can't. For table cells and captions, use the browser's rendering behavior, including when all the
   * content is text or pseudo-elements.
   */
  const skipsContent = (element: Element, style = getComputedStyle(element)): boolean => {
    if (style.contentVisibility !== "hidden") return false
    const display = style.display
    if (display === "inline" || display === "inline list-item") return atomicInline(element, style)
    return !NO_SIZE_CONTAINMENT.has(display)
  }

  const NO_SIZE_CONTAINMENT = new Set([
    "none",
    "contents",
    "ruby",
    "inline ruby",
    "ruby-base",
    "ruby-text",
    "ruby-base-container",
    "ruby-text-container",
    "table",
    "inline-table",
    "table-row",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
    "table-column",
    "table-column-group",
    ...(renderedTableBox ? [renderedTableBox] : [])
  ])

  /**
   * Whether a `display: contents` element shows what it holds. It has no box of its own, so it's judged by its
   * computed `visibility` and by its nearest flat-tree ancestor with a box: that one must not be `display: none`,
   * inside one, or skipping its content (`content-visibility: hidden`, or `auto` off screen with
   * `contentVisibilityAuto`). Each ancestor up to that one must also render the child on the way. With
   * `opacityProperty`, opacity 0 hides it too: its own, a `display: contents` ancestor's on the way up, or that boxed
   * ancestor's or one above it. When reading a generated fallback string, `generatedIn` exempts only the owning
   * object's child check.
   */
  const contentsShown = (
    element: Element,
    options?: { readonly contentVisibilityAuto?: boolean; readonly opacityProperty?: boolean },
    generatedIn?: HTMLObjectElement
  ): boolean => {
    const opacityProperty = options?.opacityProperty ?? false
    const own = getComputedStyle(element)
    if (own.visibility !== "visible" || (opacityProperty && own.opacity === "0")) return false
    let child = element
    for (let current = flatParent(element); current !== null; child = current, current = flatParent(current)) {
      if (current !== generatedIn && !rendersChild(current, child)) return false
      const style = getComputedStyle(current)
      if (style.display === "contents") {
        if (opacityProperty && style.opacity === "0") return false
        continue
      }
      // Actionability checks the boxed ancestor's content-visibility alongside its native visibility.
      const skips = options === undefined ? skipsContent(current, style) : style.contentVisibility === "hidden"
      return !skips && dom.checkVisibility(current, {
        contentVisibilityAuto: options?.contentVisibilityAuto ?? false,
        opacityProperty
      })
    }
    return true
  }

  /**
   * The nearest `<select>` among an element's flat-tree ancestors, or `null` outside one. Nothing inside a closed
   * select has a box, not its options nor their content nor a container around them, so what it holds is judged by
   * its styles and its select instead.
   */
  const selectOf = (element: Element): Element | null => {
    // Every element on the way below the select shares the answer, so each ancestor is walked once per call
    const path: Array<Element> = []
    let found: Element | null = null
    for (let current: Element | null = element; current !== null;) {
      const known = selectsAbove.get(current)
      if (known !== undefined) {
        found = known
        break
      }
      path.push(current)
      const parent: Element | null = flatParent(current)
      if (parent !== null && dom.localName(parent) === "select") {
        found = parent
        break
      }
      current = parent
    }
    for (const each of path) selectsAbove.set(each, found)
    return found
  }
  const selectsAbove = new Map<Element, Element | null>()

  /**
   * Presence of an element inside a select: `absent` (pruning its subtree immediately) when the select itself is
   * hidden from accessibility, when the element or an ancestor below the select is `display: none`, or when an
   * ancestor up to and including the select doesn't render its child or skips its content; otherwise
   * `shown` when the element's own computed `visibility` is `visible` and `hidden` when not, so a `visibility: hidden`
   * container inside a shown select still lets a walk reach a visible descendant.
   */
  const selectPresence = (element: Element, select: Element): "absent" | "hidden" | "shown" => {
    if (hiddenFromAccessibility(select)) return "absent"
    const own = getComputedStyle(element)
    let currentStyle = own
    for (let current: Element | null = element; current !== null && current !== select;) {
      if (currentStyle.display === "none") return "absent"
      const parent = flatParent(current)
      if (parent === null) break
      if (!rendersChild(parent, current)) return "absent"
      const parentStyle = getComputedStyle(parent)
      if (skipsContent(parent, parentStyle)) return "absent"
      current = parent
      currentStyle = parentStyle
    }
    return own.visibility === "visible" ? "shown" : "hidden"
  }

  /**
   * Whether an element inside a select is hidden: the select itself is hidden from accessibility, the element or an
   * ancestor below the select is `display: none`, an ancestor up to and including the select doesn't render its child
   * or skips its content, or the element's own computed `visibility` isn't `visible`.
   */
  const hiddenInSelect = (element: Element, select: Element): boolean => selectPresence(element, select) !== "shown"

  /** Whether an element's own `aria-hidden` hides it: `true` in any case, as Chromium reads it. */
  const ariaHidden = (element: Element): boolean => /^true$/i.test(dom.getAttribute(element, "aria-hidden") ?? "")

  /**
   * Excluded from the accessibility tree: `aria-hidden` on it or a flat-tree ancestor, inert, `display: none` on it or an
   * ancestor, its own `visibility: hidden`, or content an ancestor skips. A `display: contents` element keeps its
   * semantics, so what it holds doesn't decide it. An element inside a select, which has no box while the select is
   * closed, is judged by its styles and then by its select.
   */
  const hiddenFromAccessibility = (element: Element): boolean => {
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      if (ariaHidden(current)) return true
    }
    if (inert(element)) return true
    const select = selectOf(element)
    if (select !== null) return hiddenInSelect(element, select)
    if (getComputedStyle(element).display === "contents") return !contentsShown(element)
    return !dom.checkVisibility(element, { visibilityProperty: true })
  }

  /** What an element's flat-tree ancestors and its own style say about it. */
  interface Ancestry {
    readonly element: Element
    readonly style: CSSStyleDeclaration
    /** It or a flat-tree ancestor is `display: none`. */
    readonly undisplayed: boolean
    /**
     * A flat-tree ancestor has `content-visibility: hidden`, or is a closed `details` that doesn't render the child on
     * the way, and neither it nor anything above it is `display: none`.
     */
    readonly skipped: boolean
  }
  const ancestries = new Map<Element, Ancestry>()
  const ancestryOf = (element: Element): Ancestry => {
    // Each ancestor is walked once per call: from the nearest one already answered, or the root, down to the element
    const path: Array<Element> = []
    let above: Ancestry | undefined
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      above = ancestries.get(current)
      if (above !== undefined) break
      path.push(current)
    }
    for (let current = path.pop(); current !== undefined; current = path.pop()) {
      const style = getComputedStyle(current)
      const skips = above !== undefined && !above.undisplayed &&
        ((isHTML(above.element, "details") && !rendersChild(above.element, current)) ||
          skipsContent(above.element, above.style))
      above = {
        element: current,
        style,
        undisplayed: above?.undisplayed === true || style.display === "none",
        skipped: above?.skipped === true || skips
      }
      ancestries.set(current, above)
    }
    return above!
  }

  /** Whether an element or a flat-tree ancestor is `display: none`. */
  const undisplayed = (element: Element): boolean => ancestryOf(element).undisplayed

  /**
   * Whether the browser skips an element: a flat-tree ancestor has `content-visibility: hidden`, or is a closed
   * `details` that doesn't render the child on the way. Only an ancestor that is displayed skips anything, so a
   * closed `details` or `content-visibility: hidden` that is itself inside `display: none` skips nothing.
   */
  const inSkippedContent = (element: Element): boolean =>
    // A box that renders isn't skipped, so most labels and targets need no walk
    !dom.checkVisibility(element) && ancestryOf(element).skipped

  /**
   * Whether a referenced element or a label, legend or caption is there to be read: one the browser skips counts as
   * absent, unless hidden content is asked for.
   */
  const readable = (element: Element, includeHidden: boolean): boolean => includeHidden || !inSkippedContent(element)

  // Inertness
  /** What the document holds that makes anything inert, read once per call, so a page without it walks nothing. */
  let inertness: { readonly attribute: boolean; readonly modal: HTMLDialogElement | null } | undefined
  const inertnessOf = (): { readonly attribute: boolean; readonly modal: HTMLDialogElement | null } => {
    if (inertness !== undefined) return inertness
    let attribute = false
    let modal: HTMLDialogElement | null = null
    for (const element of documentElements()) {
      if (!attribute && dom.hasAttribute(element, "inert")) attribute = true
      if (isHTML(element, "dialog") && dom.matches(element, ":modal")) modal = element
    }
    return inertness = { attribute, modal }
  }

  /**
   * The topmost open modal dialog. The DOM exposes no top-layer order, so it is the last open modal dialog in tree
   * order, open shadow roots included: a dialog opened later but earlier in the document is taken for one beneath.
   */
  const topmostModal = (): HTMLDialogElement | null => inertnessOf().modal

  /**
   * The element whose `inert` attribute makes `element` inert, on the flat tree, through slots. The topmost modal
   * dialog doesn't inherit its ancestors' inertness.
   */
  const inertAncestor = (element: Element): Element | null => {
    const { attribute, modal } = inertnessOf()
    if (!attribute) return null
    // Every element on the way shares the answer, so each ancestor is walked once per call
    const path: Array<Element> = []
    let found: Element | null = null
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      const known = inertAncestors.get(current)
      if (known !== undefined) {
        found = known
        break
      }
      path.push(current)
      if (dom.hasAttribute(current, "inert")) {
        found = current
        break
      }
      if (current === modal) break
    }
    for (const each of path) inertAncestors.set(each, found)
    return found
  }
  const inertAncestors = new Map<Element, Element | null>()

  /** The topmost modal dialog when `element` is outside it, which makes `element` inert. */
  const blockingModal = (element: Element): HTMLDialogElement | null => {
    const modal = topmostModal()
    if (modal === null) return null
    const path: Array<Element> = []
    let inside = false
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      const known = insideModal.get(current)
      if (known !== undefined) {
        inside = known
        break
      }
      path.push(current)
      if (current === modal) {
        inside = true
        break
      }
    }
    for (const each of path) insideModal.set(each, inside)
    return inside ? null : modal
  }
  const insideModal = new Map<Element, boolean>()

  /** The topmost modal dialog's flat-tree ancestors, which it escapes the inertness of. */
  const modalAncestors = (): ReadonlySet<Element> => {
    if (escaped !== undefined) return escaped
    escaped = new Set()
    const modal = topmostModal()
    for (let current = modal && flatParent(modal); current !== null; current = flatParent(current)) {
      escaped.add(current)
    }
    return escaped
  }
  let escaped: Set<Element> | undefined

  /** HTML's inertness: `inert` on the element or a flat-tree ancestor, or outside the topmost open modal dialog. */
  const inert = (element: Element): boolean => inertAncestor(element) !== null || blockingModal(element) !== null

  /** Text that takes up space on the page: non-blank, with a non-empty rect. */
  const renderedText = (node: Text): boolean => {
    if ((dom.nodeValue(node) ?? "").trim() === "") return false
    const range = dom.createRange(document)
    dom.rangeSelectNodeContents(range, node)
    return rectsOf(dom.rangeGetClientRects(range)).some((rect) => rect.width > 0 && rect.height > 0)
  }

  /**
   * CONCEPTS.md §8: observations include opacity; action readiness ignores it. A `display: contents` element is
   * rendered when one of its flat-tree children is: an element, or text it shows. A slot among them is judged as an
   * element of its own, so the text it holds is shown or hidden by the slot's style, which that text inherits.
   */
  const renderedHere = (element: Element, opacityProperty: boolean): boolean => {
    if (getComputedStyle(element).display === "contents") {
      let text = false
      for (const child of flatChildNodes(element)) {
        if (isElement(child)) {
          if (renderedHere(child, opacityProperty)) return true
        } else if (isText(child)) text ||= renderedText(child)
      }
      return text && contentsShown(element, { contentVisibilityAuto: true, opacityProperty })
    }
    if (!dom.checkVisibility(element, { contentVisibilityAuto: true, opacityProperty, visibilityProperty: true })) {
      return false
    }
    const rect = dom.getBoundingClientRect(element)
    return rect.width > 0 && rect.height > 0
  }

  /** Whether this is a page's own document, which no iframe embeds. */
  const topLevel = window.top === window
  /** How the iframes on a request's way show the document it's answered in, as the request carries it. */
  const shownOf = (request: object): FrameShown | undefined => (request as Embedded).frameShown

  /**
   * An element is rendered when its own document renders it and the iframes that embed the document are rendered
   * too: content inherits nothing from the iframe's styles, so its own checks alone count it as shown. `shown` is how
   * those iframes show the document, as the request being judged read them on its way here, so each request is judged
   * by its own reading, in every continuation. A frame's document judged without it is a request routed without
   * it, which fails rather than guess.
   */
  const rendered = (element: Element, opacityProperty: boolean, shown: FrameShown | undefined): boolean => {
    const embedding = shown ?? (topLevel ? "visible" : undefined)
    if (embedding === undefined) throw new Error("A frame's visibility was judged without its iframes' visibility")
    return (embedding === "visible" || (embedding === "rendered" && !opacityProperty)) &&
      renderedHere(element, opacityProperty)
  }

  const visible = (element: Element, shown: FrameShown | undefined): boolean => rendered(element, true, shown)

  /** How an iframe shows the document it holds, in this document alone. */
  const frameShown = (iframe: Element): FrameShown =>
    renderedHere(iframe, true)
      ? "visible"
      : renderedHere(iframe, false)
      ? "rendered"
      : hasBox(iframe)
      ? "hidden"
      : "boxless"

  /** Whether the element's own border box has a positive width and height. */
  const ownArea = (element: Element): boolean => {
    const box = dom.getBoundingClientRect(element)
    return box.width > 0 && box.height > 0
  }

  /**
   * Whether the element, or for `display: contents` the flat-tree content it shows, has a layout box, whatever its CSS
   * visibility or size: what a scroll needs. An element under `display: none` has none.
   */
  const hasBox = (element: Element): boolean => {
    if (dom.getClientRects(element).length > 0) return true
    if (getComputedStyle(element).display !== "contents") return false
    for (const child of flatChildNodes(element)) {
      if (isElement(child) ? hasBox(child) : isText(child) && renderedText(child)) return true
    }
    return false
  }

  // Accessible names (accname 1.2)
  /**
   * Where an element's own name came from, of the sources its description could otherwise come from, or `label`
   * for `aria-label` or `aria-labelledby`, kept apart for names that count hidden content, as the names are.
   */
  type NameSource = "label" | "native" | "content" | "title"
  const nameSources = new Map<Element, NameSource>()
  const hiddenNameSources = new Map<Element, NameSource>()

  /** What a name has read so far. */
  interface NameReads {
    /** The elements read, or left out as hidden. Content and native labels read none of them again. */
    readonly visited: Set<Element>
    /** The elements whose own text, not what their `aria-labelledby` names, is in the name. */
    readonly given: Set<Element>
    /** What ARIA references have met again so far, against `REPEAT_LIMIT`. */
    readonly repeated: { cost: number }
  }

  const nameReads = (): NameReads => ({ visited: new Set(), given: new Set(), repeated: { cost: 0 } })

  interface NameContext extends NameReads {
    /** The elements the innermost ARIA reference has read, so it reads each once. */
    readonly traversed: Set<Element>
    /**
     * Whether an ARIA reference reads elements whose text the name already has: the named element's own references and
     * a description's do, and so does a reference to a hidden element, but not one to shown text from content or from
     * a native label, legend, or caption.
     */
    readonly rereads: boolean
    /** Inside an element whose text counts against `REPEAT_LIMIT` as a whole, so nothing under it counts its own. */
    readonly charging: boolean
    /**
     * Inside a combobox's content that an ARIA reference reads: the descendant role rule applies there, and elements
     * are read once, again, and against `REPEAT_LIMIT` as the reference's own are. A native label, legend, or caption
     * in that content doesn't take it: its traversal reads each element once.
     */
    readonly referencedContent: boolean
    /** Inside an `aria-labelledby` traversal, so `aria-labelledby` isn't followed again. */
    readonly labelledBy: boolean
    /**
     * The element a reference or label traversal started from was hidden, so its hidden descendants count, but for
     * those the browser skips.
     */
    readonly hiddenReference: boolean
    /**
     * Where the node is: the target itself, a descendant in the target's own content, or inside the innermost
     * traversal that started elsewhere: an ARIA reference (`aria-labelledby`, `aria-describedby` or
     * `aria-errormessage`), where every descendant counts, or a native label, legend or caption, where a descendant
     * counts as it does in the target's own content. Only inside an ARIA reference does a table with a caption give its
     * cells.
     */
    readonly embedded: "self" | "descendant" | "reference" | "native"
    /** The element the innermost reference or label traversal started from, or `null` outside one. */
    readonly referent: Element | null
    readonly includeHidden: boolean
    /** The elements whose copies, each drawn by a `<use>`, the traversal is inside, the innermost last. */
    readonly copies: ReadonlyArray<Element>
    /** The copies inside another copy read for this name so far, and what each copied `<switch>` chooses. */
    readonly copied: { nested: number; readonly branches: SwitchBranches }
    /** How many elements deep in copies the traversal is, counted through every copy it's inside. */
    readonly copyDepth: number
    /** Inside a `<symbol>` where it's written, which draws nothing, so in an element's content only its text counts. */
    readonly undrawn: boolean
    /**
     * What a traversal reports back: whether a field's text is in the name, the last element named by its content,
     * the last named by its CSS content's alternative text, whether a block box was inside, and what of it Chromium's
     * tree holds.
     */
    readonly contribution: {
      fieldContent: boolean
      contentNamed: Node | null
      altNamed: Node | null
      block: boolean
      /** The last element the traversal left out as hidden. */
      unseen: Node | null
      /** The last element whose content read found nothing in Chromium's tree. */
      bare: Node | null
      /** Whether the last child element taken into content renders, and whether it's in Chromium's tree. */
      renders: boolean
      inTree: boolean
    }
  }

  /** Whether an SVG element of this name is one a `<use>` can draw a copy of. */
  const useTarget = (name: string): boolean =>
    // Asked of each name, since a set made from another reads it as the engine loads, on a page that may have none
    name !== "foreignObject" && (SVG_DRAWN.has(name) || name === "switch" || name === "symbol" || name === "text")

  /** Whether a `<use>`'s copy keeps an element that its target contains. */
  const keptInCopy = (element: Element): boolean =>
    isSVGElement(element) && (useTarget(dom.localName(element)) || SVG_UNDRAWN.has(dom.localName(element)))

  /** Whether an element is an SVG `<title>` or `<desc>`. */
  const isTitleOrDesc = (element: Element): boolean =>
    isSVGElement(element) && (dom.localName(element) === "title" || dom.localName(element) === "desc")

  /** Whether a `<use>`'s copy keeps an element without drawing it, so only a reference, or its parent's name, reads it. */
  const keptUndrawn = (element: Element): boolean =>
    isTitleOrDesc(element) || (isSVGElement(element) && dom.localName(element) === "metadata")

  const withoutFragment = (url: string): string => url.replace(/#.*$/s, "")

  /** Whether a URL with a fragment is this document's own address. One that can't be parsed isn't. */
  const inThisDocument = (url: string): boolean => {
    // Outside the `try`, so a page without the constructor fails the query instead of reading as another document
    const own = new URL(dom.documentURL(document)).href
    try {
      return withoutFragment(new URL(url, dom.baseURI(document)).href) === withoutFragment(own)
    } catch {
      return false
    }
  }

  /**
   * Whether an element is in a copy of `target`: it is `target`, or inside it through elements that `keeps` accepts,
   * itself included.
   */
  const inCopy = (element: Element, target: Element, keeps: (element: Element) => boolean): boolean => {
    for (let current: Element | null = element; current !== null; current = dom.parentElement(current)) {
      if (current === target) return true
      if (!keeps(current)) return false
    }
    return false
  }

  /** Whether a copy holds an element, given that it holds its parent. An ARIA name reference finds what it holds. */
  const heldInCopy = (element: Element): boolean => keptInCopy(element) || keptUndrawn(element)

  /**
   * The child a copied `<switch>` chooses: the first with no condition on the browser, so not one for a language or an
   * extension. A `<title>`, `<desc>` or `<metadata>` takes no condition, and is chosen though it draws nothing.
   */
  const switchBranch = (element: Element): Element | undefined =>
    elementsOf(dom.children(element)).find((child) =>
      keptUndrawn(child) || (keptInCopy(child) && !dom.hasAttribute(child, "systemLanguage") &&
        !dom.hasAttribute(child, "requiredExtensions"))
    )

  /** What each copied `<switch>` chooses, kept for one name, since every child of a `<switch>` asks. */
  type SwitchBranches = Map<Element, Element | undefined>

  /** Whether a copy draws an element, given that it draws its parent: a `<switch>` draws one child. */
  const drawnInCopy = (element: Element, branches: SwitchBranches): boolean => {
    if (!keptInCopy(element)) return false
    const parent = dom.parentElement(element)
    if (parent === null || !isSVGElement(parent) || dom.localName(parent) !== "switch") return true
    if (!branches.has(parent)) branches.set(parent, switchBranch(parent))
    return branches.get(parent) === element
  }

  /**
   * How many copies inside another copy one name reads. Symbols that use each other, twice a level, hold exponentially
   * many copies, even in a sprite the browser never draws. A `<use>` on the page itself isn't limited, as the page
   * bounds those.
   */
  const NESTED_COPIES = 500

  /**
   * How many elements deep in copies one name reads. A browser nests what it parses 512 deep at most, which bounds the
   * traversal of a page, but each symbol that uses another adds its own depth, until the traversal overflows the stack.
   */
  const COPY_DEPTH = 256
  /**
   * How much one name's ARIA references meet again before they give nothing more. Each element met again costs one,
   * whether it's read or passed over, and so does each UTF-16 code unit of the text it gives, counted once where
   * elements met again are nested. First reads cost nothing, and comments aren't counted. A description's references
   * share one total, and each `aria-errormessage` target has its own.
   */
  const REPEAT_LIMIT = 10_000

  /** A URL's fragment, percent-decoded, or as written where its escapes aren't UTF-8. */
  const decodedFragment = (fragment: string): string => {
    try {
      return decodeURIComponent(fragment)
    } catch {
      return fragment
    }
  }

  /**
   * The element a `<use>` draws a copy of, from the same tree: the one its `href`, or else its older `xlink:href`,
   * names. `null` for one in another document, which can't be read, for an element that isn't drawn so, and for one
   * the `<use>` is inside, or is already a copy of, which would never end.
   */
  const usedElement = (use: Element, copies: ReadonlyArray<Element>): Element | null => {
    const href = (dom.getAttribute(use, "href") ??
      dom.getAttributeNS(use, "http://www.w3.org/1999/xlink", "href") ?? "").trim()
    const hash = href.indexOf("#")
    // A fragment alone names this document whatever its base
    if (hash < 0 || (hash > 0 && !inThisDocument(href))) return null
    const id = decodedFragment(href.slice(hash + 1))
    const target = id === "" ? null : byId(use, id)
    if (target === null || !isSVGElement(target) || !useTarget(dom.localName(target))) return null
    if (copies.includes(target)) return null
    for (let current: Element | null = use; current !== null; current = composedParent(current)) {
      if (current === target) return null
    }
    return target
  }

  /**
   * Whether an element is the `<symbol>` a copy is of. A `<symbol>` is drawn only in a copy, and some browsers give it
   * `display: none` where it's written.
   */
  const copiedSymbol = (element: Element, copies: ReadonlyArray<Element>): boolean =>
    element === copies[copies.length - 1] && dom.localName(element) === "symbol"

  /**
   * Whether an element is hidden in the copy a `<use>` draws of it: by its own `aria-hidden`, `display` or
   * `visibility`, and not by what is around it where it's written, such as a hidden sprite. The traversal reaches it
   * from the target down, and stops at what hides the rest.
   */
  const hiddenInCopy = (element: Element, copies: ReadonlyArray<Element>): boolean => {
    if (ariaHidden(element)) return true
    const style = getComputedStyle(element)
    if (style.display === "none" && !copiedSymbol(element, copies)) return true
    if (style.visibility === "visible") return false
    // Inherited from what hides the sprite, unless the parent is visible
    const parent = flatParent(element)
    return parent === null || getComputedStyle(parent).visibility === "visible"
  }

  /** What separates the ids of an ID reference list: ASCII whitespace, so a non-breaking space can be part of an id. */
  const ID_SEPARATOR = /[\t\n\f\r ]+/

  const byId = (element: Element, id: string): Element | null => {
    const root = dom.getRootNode(element)
    return isDocument(root) || isShadowRoot(root)
      ? (isDocument(root) ? dom.getElementById(root, id) : root.getElementById(id))
      : null
  }

  /** The element-reflecting property of each ID reference attribute, read through its getter where the browser has it. */
  const reflected = (name: string): ((element: Element) => ReadonlyArray<Element> | null) | undefined => {
    const get = Object.getOwnPropertyDescriptor(Element.prototype, name)?.get
    return get === undefined ? undefined : (element) => call(get, element, [])
  }
  const REFERENCES = {
    "aria-describedby": reflected("ariaDescribedByElements"),
    "aria-errormessage": reflected("ariaErrorMessageElements"),
    "aria-labelledby": reflected("ariaLabelledByElements"),
    "aria-owns": reflected("ariaOwnsElements")
  }

  /**
   * The elements an ID reference attribute names: those its ids name, in order, or, when it names no ids, those set
   * through its element-reflecting property (`ariaLabelledByElements`), which leaves the attribute empty.
   */
  const referencedElements = (element: Element, attribute: keyof typeof REFERENCES): Array<Element> => {
    const ids = (dom.getAttribute(element, attribute) ?? "").split(ID_SEPARATOR).filter((id) => id !== "")
    if (ids.length > 0) {
      return ids.flatMap((id) => {
        const target = byId(element, id)
        return target === null ? [] : [target]
      })
    }
    return Array.from(REFERENCES[attribute]?.(element) ?? [])
  }

  /** The elements an element owns through `aria-owns`, inside a `<use>`'s copy only those the copy draws. */
  const ownedElements = (element: Element, context: NameContext): Array<Element> => {
    const owned = referencedElements(element, "aria-owns")
    const target = context.copies[context.copies.length - 1]
    return target === undefined
      ? owned
      : owned.filter((each) => inCopy(each, target, (kept) => drawnInCopy(kept, context.copied.branches)))
  }

  const RANGE_ROLES = new Set(["meter", "progressbar", "scrollbar", "slider", "spinbutton"])
  /** Whether a role's value is read ahead of the control's own `aria-labelledby`. */
  const valueFirstRole = (role: string | null): boolean =>
    role === "combobox" || role === "listbox" || role === "menu" || (role !== null && RANGE_ROLES.has(role))

  /** The elements an element contains, inside a `<use>`'s copy only those the copy draws. */
  const drawnDescendants = (element: Element, context: NameContext): Array<Element> => {
    const all = nodesOf(dom.querySelectorAll(element, "*"))
    if (context.copies.length === 0) return all
    // In document order, so each element's parent is decided before it
    const drawn = new Set<Element | null>([element])
    return all.filter((each) => {
      const draws = drawn.has(dom.parentElement(each)) && drawnInCopy(each, context.copied.branches)
      if (draws) drawn.add(each)
      return draws
    })
  }

  /** The elements an element contains or owns through `aria-owns`, in that order. */
  const ownedDescendants = (element: Element, context: NameContext): Array<Element> => [
    ...drawnDescendants(element, context),
    ...ownedElements(element, context).flatMap((owned) => [owned, ...drawnDescendants(owned, context)])
  ]

  /**
   * A native option's label, as Chromium names it: its `label` attribute unless that's empty, else its text as
   * written, without its CSS, images or the names of the elements in it.
   */
  const optionLabel = (option: Element): string => {
    const label = dom.getAttribute(option, "label") ?? ""
    return label !== "" ? label : flatString(textOfNode(option))
  }

  /**
   * The value of a combobox with nothing selected: an `<input>`'s value, or else its content, as for a button. Any
   * other element has one only if it can take focus or is a `<button>`.
   */
  const comboboxValue = (element: Element, context: NameContext): string | null => {
    if (isHTML(element, "input")) return element.value
    if (!isHTML(element, "button") && !focusable(element)) return null
    // Read as the control's own content is, not as a reference's: what's hidden in it stays out
    const content = contentOf(element, {
      ...context,
      embedded: "descendant",
      referencedContent: readByReference(context),
      hiddenReference: false
    })
    context.contribution.contentNamed = element
    return content
  }

  /**
   * What an embedded control contributes to another element's name (accname 2E), or `null` when it has no value, so
   * it's named as any other element is.
   */
  const embeddedValue = (element: Element, role: string | null, context: NameContext): string | null => {
    if (role !== null && RANGE_ROLES.has(role)) {
      const stated = dom.getAttribute(element, "aria-valuetext") ?? dom.getAttribute(element, "aria-valuenow")
      if (stated !== null) return stated
      if (isHTML(element, "input")) return element.value
      if (isHTML(element, "meter")) return dom.getAttribute(element, "value") ?? String(element.value)
      return isHTML(element, "progress") ? dom.getAttribute(element, "value") : null
    }
    if (role === "menu") return null
    if (role === "combobox" || role === "listbox") {
      if (isHTML(element, "select")) {
        // A native select gives its chosen options' labels: its own, not a name of theirs. With none chosen, a
        // dropdown shows an empty value, and a list box has no value
        const chosen = elementsOf(dom.selectedOptions(element))
        if (chosen.length === 0 && (element.multiple || element.size > 1)) return null
        return chosen.map(optionLabel).join(" ")
      }
      const listbox = role === "combobox"
        ? ownedDescendants(element, context).find((each) => roleOf(each) === "listbox")
        : element
      const selected = listbox === undefined ?
        [] :
        ownedDescendants(listbox, context).filter((each) =>
          roleOf(each) === "option" && (dom.getAttribute(each, "aria-selected") ?? "").toLowerCase() === "true"
        )
      if (selected.length === 0) return role === "combobox" ? comboboxValue(element, context) : null
      // An embedded control is never the target itself, so its options keep the traversal they're in: a
      // reference's every descendant counts, and the target's own content keeps the descendant role rule
      return selected.map((option) => nameOfElement(option, context)).join(" ")
    }
    if (isHTML(element, "input") || isHTML(element, "textarea")) return element.value
    return dom.textContent(element) ?? ""
  }

  const labelsOf = (element: Element): Array<HTMLLabelElement> => {
    const labels = isHTMLElement(element) ? nativeLabels.get(dom.localName(element)) : undefined
    const list = labels === undefined ? null : call(labels, element, [])
    return list === null ? [] : nodesOf(list)
  }

  // The predefined counter styles, by what Chromium's word breaking reads their counters as ending in: a
  // letter, or a mark, symbol, ideograph, kana, or syllable that ends a word. The others end in a digit.
  const LETTER_COUNTER_STYLES: ReadonlySet<string> = new Set(
    ("armenian upper-armenian lower-armenian georgian hebrew lower-roman upper-roman lower-alpha lower-latin " +
      "upper-alpha upper-latin lower-greek hangul-consonant ethiopic-halehame ethiopic-halehame-am " +
      "ethiopic-halehame-ti-er ethiopic-halehame-ti-et").split(" ")
  )
  const BREAKING_COUNTER_STYLES: ReadonlySet<string> = new Set(
    ("disc circle square disclosure-open disclosure-closed hiragana hiragana-iroha katakana katakana-iroha " +
      "hangul korean-hangul-formal korean-hanja-informal korean-hanja-formal japanese-informal japanese-formal " +
      "simp-chinese-informal simp-chinese-formal trad-chinese-informal trad-chinese-formal cjk-ideographic " +
      "cjk-decimal cjk-earthly-branch cjk-heavenly-stem ethiopic-numeric").split(" ")
  )

  /**
   * A character that a word continues from, or doesn't, as it would from the counter a `counter()` or
   * `counters()` renders, which its style decides without its value; `""` for the style `none`.
   */
  const counterEnd = (style: string): string => {
    const name = style.toLowerCase()
    if (name === "none") return ""
    if (BREAKING_COUNTER_STYLES.has(name)) return "\ufffc"
    return LETTER_COUNTER_STYLES.has(name) ? "a" : "0"
  }

  /**
   * The marks `quotes: auto` gives by language, as Chromium takes them from CLDR, each with the tags that have them:
   * the outer pair's opening mark, the inner pair, then the outer pair's closing mark. Other languages have
   * `DEFAULT_QUOTES`.
   */
  const LANGUAGE_QUOTES: ReadonlyArray<readonly [marks: string, tags: string]> = [
    ["«‹›»", "am az-cyrl fa fr-ch"],
    ["”’‘“", "ar ur"],
    ["„„““", "bg lt"],
    ["«“”»", "ca el es-us it pt-pt pt-ao pt-ch pt-cv pt-gq pt-gw pt-lu pt-mo pt-mz pt-st pt-tl"],
    ["„‚‘“", "bs-cyrl cs de et hr sk sl"],
    ["”’’”", "fi he sv"],
    ["««»»", "fr"],
    ["„»«”", "hu"],
    ["「『』」", "ja zh-hant"],
    ["«‘’»", "nb nn no"],
    ["‘‘’’", "nl ti-er"],
    ["„«»”", "pl ro"],
    ["«„“»", "ru uk"],
    ["„’’”", "sr"],
    ["«”“»", "fr-ca"],
    ["»›‹«", "kk-arab"]
  ]
  const DEFAULT_QUOTES = "“‘’”"

  /** The opening and closing marks of each level a computed `quotes` value gives in a language. */
  const quotePairs = (quotes: string, language: () => string): ReadonlyArray<readonly [string, string]> => {
    if (quotes === "none") return []
    // A list of the author's own: its strings in pairs
    const own: Array<string> = []
    for (let i = 0; i < quotes.length;) {
      if (quotes[i] === "\"" || quotes[i] === "'") {
        const [mark, next] = cssString(quotes, i)
        own.push(mark)
        i = next
      } else i++
    }
    if (own.length > 0) {
      const pairs: Array<readonly [string, string]> = []
      for (let i = 0; i + 1 < own.length; i += 2) pairs.push([own[i]!, own[i + 1]!])
      return pairs
    }
    // A tag matches with any case and `_` for `-`, then with subtags dropped from its end
    let tag = language().toLowerCase().replaceAll("_", "-")
    let marks: string | undefined
    while (marks === undefined && tag !== "") {
      marks = LANGUAGE_QUOTES.find(([, tags]) => tags.split(" ").includes(tag))?.[0]
      tag = tag.slice(0, Math.max(tag.lastIndexOf("-"), 0))
    }
    const [open, innerOpen, innerClose, close] = [...marks ?? DEFAULT_QUOTES] as [string, string, string, string]
    return [[open, close], [innerOpen, innerClose]]
  }

  /**
   * The depth of quotes after one `open-quote`, `close-quote`, `no-open-quote`, or `no-close-quote` keyword, which
   * never goes below zero.
   */
  const quoteDepthAfter = (depth: number, keyword: string): number =>
    keyword.endsWith("open-quote") ? depth + 1 : Math.max(depth - 1, 0)

  /** Each element's depth of quotes after its `::before`, kept until the tree caches clear. */
  const quoteDepths = new Map<Element, number>()

  /**
   * The depth of quotes after a pseudo-element's content, from the depth before it. The content's strings and
   * alternative text hold no quote keyword.
   */
  const depthAfterPseudo = (element: Element, pseudo: "::before" | "::after", depth: number): number => {
    if (drawsNoContent(element)) return depth
    const style = getComputedStyle(element, pseudo)
    if (style.display === "none" || !style.content.includes("-quote")) return depth
    const visible = style.content.replace(/"(?:\\[\s\S]|[^"\\])*"/g, "").split("/")[0]!
    for (const keyword of visible.match(/(?<![-\w\\(])(?:no-)?(?:open|close)-quote(?![-\w\\)])/gi) ?? []) {
      depth = quoteDepthAfter(depth, keyword.toLowerCase())
    }
    return depth
  }

  /**
   * The depth of quotes among an element's children, counted from the `::before` of each of its flat-tree ancestors
   * and its own: what comes before them in the document is taken to close what it opens.
   */
  const quoteDepthInside = (element: Element): number => {
    let depth = quoteDepths.get(element)
    if (depth === undefined) {
      const parent = flatParent(element)
      depth = depthAfterPseudo(element, "::before", parent === null ? 0 : quoteDepthInside(parent))
      quoteDepths.set(element, depth)
    }
    return depth
  }

  /**
   * Reads each quote keyword of one `content` value, in order, as the mark it renders: none where the element isn't
   * rendered. A `q` element takes its marks in the language of its parent in the DOM, which is the host for one at
   * the top of a shadow tree or assigned to a slot, found through its DOM ancestors and shadow hosts, without
   * following slot assignments. Any other element takes them in its own, found through the flat tree.
   */
  const quoteReader = (
    element: Element,
    pseudo: "::before" | "::after" | undefined,
    style: CSSStyleDeclaration | undefined
  ): (keyword: string) => string => {
    let read: ((keyword: string) => string) | undefined
    return (keyword) => {
      if (read === undefined) {
        if (!rendersPseudos(element)) read = () => ""
        else {
          const parent = flatParent(element)
          const language = () =>
            isHTML(element, "q")
              ? languageOf(composedParent(element) ?? element, composedParent)
              : languageOf(element)
          const pairs = quotePairs((style ?? getComputedStyle(element, pseudo)).quotes, language)
          let depth = pseudo === "::before"
            ? (parent === null ? 0 : quoteDepthInside(parent))
            : quoteDepthInside(element)
          read = (next) => {
            const before = depth
            depth = quoteDepthAfter(depth, next)
            if (next === "open-quote") return pairs[Math.min(before, pairs.length - 1)]?.[0] ?? ""
            if (next === "close-quote" && before > 0) return pairs[Math.min(before, pairs.length) - 1]?.[1] ?? ""
            return ""
          }
        }
      }
      return read(keyword)
    }
  }

  /** Reads a quoted CSS string from its opening quote, returning its value and the index after it. */
  const cssString = (value: string, from: number): [string, number] => {
    const quote = value[from]
    let out = ""
    let i = from + 1
    while (i < value.length && value[i] !== quote) {
      if (value[i] === "\\") {
        const hex = /^[0-9a-fA-F]{1,6}[ \t\n]?/.exec(value.slice(i + 1))
        if (hex !== null) {
          out += String.fromCodePoint(Number.parseInt(hex[0].trim(), 16))
          i += 1 + hex[0].length
        } else {
          out += value[i + 1] ?? ""
          i += 2
        }
        continue
      }
      out += value[i]
      i++
    }
    return [out, i + 1]
  }

  /**
   * The text a computed CSS `content` value gives: its alternative text after `/` when there is one, otherwise its
   * strings, `attr()` values, and quote marks joined. Anything else, such as `url()` or `counter()`, adds nothing,
   * as in Chromium's accessibility tree, though an image between two of them leaves a space. A value on the element
   * itself without alternative text gives `undefined`. `part` asks for one part instead: the alternative text alone,
   * `undefined` without one, or the visible content before the `/`. There, a `counter()` or `counters()` reads as
   * `counterEnd` of its style, and any other value that isn't a string or a quote, such as an image, as an object
   * replacement character (U+FFFC). The visible content leaves out `close-quote`'s mark, which the walk that
   * `capitalize` reads back through doesn't see. `literal` is the visible content with each counter left out. `style`
   * is the computed style of the element or pseudo-element, when the caller has it. `starts` receives, by the offset
   * in the result where each later string or mark begins, the code unit rendered before it.
   */
  const parseCssContent = (
    element: Element,
    value: string,
    pseudo: "::before" | "::after" | undefined,
    part?: "alternative" | "visible" | "literal",
    style?: CSSStyleDeclaration,
    starts?: Map<number, string>
  ): string | undefined => {
    // The value of an `other` token is what the visible content reads it as, and of a `quote` token its keyword
    type Token = { readonly kind: "string" | "attr" | "slash" | "quote" | "counter" | "other"; readonly value: string }
    const tokens: Array<Token> = []
    let i = 0
    while (i < value.length) {
      const c = value[i]!
      if (/\s/.test(c)) {
        i++
      } else if (c === "\"" || c === "'") {
        const [text, next] = cssString(value, i)
        tokens.push({ kind: "string", value: text })
        i = next
      } else if (c === "/") {
        tokens.push({ kind: "slash", value: c })
        i++
      } else {
        const attr = /^attr\(\s*([-\w]+)\s*\)/i.exec(value.slice(i))
        if (attr !== null) {
          tokens.push({ kind: "attr", value: attr[1]! })
          i += attr[0].length
          continue
        }
        // Another value, such as url(…) or counter(…): up to the next space or slash outside parentheses
        const start = i
        // Where its arguments start: after the opening parenthesis and each comma outside a string
        const args: Array<number> = []
        let depth = 0
        while (i < value.length && (depth > 0 || !/[\s/]/.test(value[i]!))) {
          // An escaped character, as in a counter's name, delimits nothing
          if (value[i] === "\\") {
            i += 2
            continue
          }
          if (value[i] === "\"" || value[i] === "'") {
            i = cssString(value, i)[1]
            continue
          }
          if (value[i] === "(") {
            if (depth++ === 0) args.push(i + 1)
          } else if (value[i] === ")") depth--
          else if (value[i] === "," && depth === 1) args.push(i + 1)
          i++
        }
        const other = value.slice(start, i)
        if (/^(no-)?(open|close)-quote$/i.test(other)) {
          tokens.push({ kind: "quote", value: other.toLowerCase() })
          continue
        }
        const counter = /^(counters?)\(/i.exec(other)
        let read = "\ufffc"
        if (counter !== null && part === "literal") read = ""
        else if (counter !== null) {
          // The style follows the counter's name, and for `counters()` the separator; left out, it is decimal
          const from = args[counter[1]!.length === "counter".length ? 1 : 2]
          read = counterEnd(from === undefined ? "decimal" : value.slice(from, i - 1).trim())
        }
        tokens.push({ kind: counter === null ? "other" : "counter", value: read })
      }
    }
    const slash = tokens.findIndex((token) => token.kind === "slash")
    if (slash === -1 && (part === "alternative" || (part === undefined && pseudo === undefined))) return undefined
    const visible = part === "visible" || part === "literal"
    const parts = slash === -1 ? tokens : visible ? tokens.slice(0, slash) : tokens.slice(slash + 1)
    const mark = quoteReader(element, pseudo, style)
    let out = ""
    // Chromium puts a space where an image comes between two pieces of text, which a counter after the image undoes
    let gap = false
    // The last code unit rendered so far, which the accessible text doesn't always hold
    let rendered = ""
    for (const token of parts) {
      if (token.kind === "counter" || token.kind === "other") {
        if (visible) out += token.value
        else gap = token.kind === "other" && out !== ""
        rendered = token.value.slice(-1) || rendered
        continue
      }
      const text = token.kind === "string"
        ? token.value
        : token.kind === "attr"
        ? dom.getAttribute(element, token.value) ?? ""
        : mark(token.value)
      // Chromium capitalizes a word after `close-quote` as though the mark weren't there yet
      const unseen = token.kind === "quote" && token.value === "close-quote"
      if (part === "visible" && unseen) continue
      const piece = gap ? ` ${text}` : text
      if (piece !== "" && rendered !== "") starts?.set(out.length, rendered)
      out += piece
      if (!unseen) rendered = text.slice(-1) || rendered
      gap = false
    }
    return out
  }

  /**
   * A replaced inline object can have a nonzero client size. Otherwise the pseudo-element's origins supply
   * evidence: an unresolved percentage means it has no layout box. Both origins can also be authored in pixels,
   * so in that case keep the generated string without treating it as evidence for any DOM children.
   */
  const readsObjectPseudo = (object: HTMLObjectElement, style: CSSStyleDeclaration): boolean =>
    !(getComputedStyle(object).display === "inline" && (dom.clientWidth(object) > 0 || dom.clientHeight(object) > 0)) &&
    !style.perspectiveOrigin.includes("%") && !style.transformOrigin.includes("%")

  /**
   * Whether an element's `::before` and `::after` render, as far as its boxes tell: it has a box, or it's inside a
   * `<select>` that has one, where the element needn't have its own, and nothing below the select is `display: none`.
   * An SVG element's draw nothing whatever its boxes (`drawsNoContent`).
   */
  const rendersPseudos = (element: Element): boolean => {
    const select = selectOf(element)
    if (select === null) return laidOut(element)
    for (let current: Element | null = element; current !== null && current !== select; current = flatParent(current)) {
      if (getComputedStyle(current).display === "none") return false
    }
    return laidOut(select)
  }

  /**
   * The CSS content an element or one of its pseudo-elements contributes to a name or to snapshot text, or
   * `undefined` for none (`parseCssContent`). A pseudo-element with content gives a string, empty where all of it is
   * a counter or an image. An SVG element gives none, a `<foreignObject>` apart (`drawsNoContent`). A
   * `display: none` or `visibility: hidden` pseudo-element contributes nothing, nor does one of an element with no
   * box, as in a `display: none` subtree, which has none although `getComputedStyle` gives its `content`. A rendered
   * `display: contents` element has no box of its own and keeps its generated text, as does what a `<select>` holds
   * (`rendersPseudos`). One that isn't laid out inline is separated by spaces: `contents`, `inline list-item`, and the
   * ruby displays are, as `inline` is.
   */
  const cssContent = (
    element: Element,
    pseudo?: "::before" | "::after",
    hidden = false,
    object = isHTML(element, "object") ? element : undefined,
    style = getComputedStyle(element, pseudo)
  ): string | undefined => {
    if (drawsNoContent(element)) return undefined
    const value = style.content
    if (value === "" || value === "none" || value === "normal") return undefined
    if (style.display === "none" || style.visibility === "hidden") return undefined
    if (pseudo !== undefined && !rendersPseudos(element)) return undefined
    const content = parseCssContent(element, value, pseudo, undefined, style)
    if (content === undefined || pseudo === undefined) return content
    if (!hidden && object !== undefined && !rendersObjectFallback(object) && !readsObjectPseudo(object, style)) {
      return undefined
    }
    const { display } = style
    return laysOutInline(display) || display === "contents" || display === "" || display.startsWith("ruby")
      ? content
      : separated(content)
  }

  /** The parent of a node in the flat tree: an assigned node's slot, a shadow root's host, else its parent element. */
  const nodeParent = (node: Node): Element | null => {
    if (isElement(node)) return flatParent(node)
    const slot = isText(node) ? dom.textAssignedSlot(node) : null
    if (slot !== null) return slot
    const parent = dom.parentNode(node)
    return isShadowRoot(parent) ? parent.host : isElement(parent) ? parent : null
  }

  /**
   * The node before another in the flat tree, among its parent's children: an assigned node's previous sibling
   * assigned to the same slot, otherwise its previous sibling. A slot assigned to that slot is one of them, and a walk
   * reads its own assigned nodes as its children.
   */
  const previousFlatSibling = (node: Node): Node | null => {
    const slot = assignedSlotOf(node)
    if (slot === null) return dom.previousSibling(node)
    // Nodes assigned to the same slot are its host's children, in tree order, so the others are skipped
    for (let sibling = dom.previousSibling(node); sibling !== null; sibling = dom.previousSibling(sibling)) {
      if (assignedSlotOf(sibling) === slot) return sibling
    }
    return null
  }

  const assignedSlotOf = (node: Node): HTMLSlotElement | null =>
    isElement(node) ? dom.assignedSlot(node) : isText(node) ? dom.textAssignedSlot(node) : null

  const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace"

  /**
   * The language of an element's text: the `xml:lang`, else the `lang`, of the element or of its nearest ancestor
   * with either, else the document's language. `parentOf` gives the ancestors, those of the flat tree by default.
   */
  const languageOf = (element: Element, parentOf = flatParent): string => {
    for (let current: Element | null = element; current !== null; current = parentOf(current)) {
      const lang = dom.getAttributeNS(current, XML_NAMESPACE, "lang") ?? dom.getAttribute(current, "lang")
      if (lang !== null) return lang
    }
    return documentLanguage()
  }

  /** The document's language as `documentLanguage` read it, kept until the tree caches clear. */
  let documentLang: string | undefined

  /**
   * The document's language, as Chromium takes it: the `content` of the last `<meta http-equiv="content-language">`
   * in the document, as written, so a list such as `tr, en` names no language the case mapping knows. It is read
   * once a request, and kept until the tree caches clear.
   */
  const documentLanguage = (): string => {
    if (documentLang !== undefined) return documentLang
    let lang = ""
    for (const meta of nodesOf(dom.documentQuerySelectorAll(document, "meta[http-equiv][content]"))) {
      if ((dom.getAttribute(meta, "http-equiv") ?? "").toLowerCase() === "content-language") {
        lang = dom.getAttribute(meta, "content") ?? ""
      }
    }
    documentLang = lang
    return lang
  }

  /**
   * The languages whose case mappings differ from the language-neutral ones, which Chromium applies: Turkish and
   * Azerbaijani dotted and dotless `i`, Lithuanian's retained dot, and Greek's accents, which uppercase drops, but for
   * the tonos of a lone accented eta.
   */
  const CASED_LANGUAGES = new Set(["tr", "az", "lt", "el"])

  /**
   * Text upper- or lowercased in a language, as Chromium maps it: by the language's own mapping when its tag's
   * primary subtag, in any case and ended by `-`, `_`, `@` or the tag's end, names one of `CASED_LANGUAGES`, so
   * `tr_TR` and `TR` are Turkish, else by the language-neutral mapping. Firefox's `toLocaleUpperCase` keeps Greek
   * accents, so every browser uses `upperGreek` for Greek uppercase.
   */
  const changeCase = (text: string, upper: boolean, lang: string): string => {
    const primary = /^([A-Za-z]+)(?:[-_@]|$)/.exec(lang)?.[1]?.toLowerCase()
    if (primary !== undefined && CASED_LANGUAGES.has(primary)) {
      if (upper && primary === "el") return uppercaseGreek(text)
      return upper ? text.toLocaleUpperCase(primary) : text.toLocaleLowerCase(primary)
    }
    return upper ? text.toUpperCase() : text.toLowerCase()
  }

  /**
   * The characters of the Basic Multilingual Plane whose Unicode simple titlecase mapping differs from their
   * uppercase, other than the Greek ranges `titleUnit` computes: the Latin digraphs, whose titlecase is a letter of
   * its own, and the Greek capitals with prosgegrammeni and lowercase with ypogegrammeni outside U+1F80 to U+1FAF.
   */
  const TITLECASE: Record<string, string> = {
    "Ǆ": "ǅ",
    "ǅ": "ǅ",
    "ǆ": "ǅ",
    "Ǉ": "ǈ",
    "ǈ": "ǈ",
    "ǉ": "ǈ",
    "Ǌ": "ǋ",
    "ǋ": "ǋ",
    "ǌ": "ǋ",
    "Ǳ": "ǲ",
    "ǲ": "ǲ",
    "ǳ": "ǲ",
    "ᾳ": "ᾼ",
    "ᾼ": "ᾼ",
    "ῃ": "ῌ",
    "ῌ": "ῌ",
    "ῳ": "ῼ",
    "ῼ": "ῼ"
  }

  /**
   * One UTF-16 code unit in its Unicode simple titlecase mapping, as Chromium maps it for `capitalize`:
   * - a surrogate, half of a character outside the Basic Multilingual Plane, stays as it is;
   * - Georgian Mkhedruli letters (U+10D0 to U+10FF) titlecase to themselves, though they uppercase to Mtavruli;
   * - Greek letters with ypogegrammeni and capitals with prosgegrammeni (U+1F80 to U+1FAF) titlecase to the
   *   capital with prosgegrammeni, as do the other three pairs and the Latin digraphs in `TITLECASE`;
   * - any other character takes its uppercase when that is one code unit, and stays as it is when it has none,
   *   as `ß`, `ŉ` and the ligatures, whose uppercase is longer.
   */
  const titleUnit = (unit: string): string => {
    const code = unit.charCodeAt(0)
    if ((code >= 0xd800 && code <= 0xdfff) || (code >= 0x10d0 && code <= 0x10ff)) return unit
    if (code >= 0x1f80 && code <= 0x1faf) return String.fromCharCode(code | 0x08)
    const title = TITLECASE[unit]
    if (title !== undefined) return title
    const upper = unit.toUpperCase()
    return upper.length === 1 ? upper : unit
  }

  /** The word segmenter `capitalize` breaks text with, made on its first use. */
  let wordSegmenter: Intl.Segmenter | undefined

  /**
   * Text in `capitalize`, as Chromium transforms it: each word break, found with `before`, the last code unit of the
   * text rendered before it, puts the code unit after it in titlecase. A no-break space separates words as a space.
   */
  const capitalize = (text: string, before: string): string => {
    wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" })
    const joined = (before === " " ? " " : before) + text.replace(/ /g, " ")
    let out = ""
    let at = 0
    for (const { index } of wordSegmenter.segment(joined)) {
      if (index === 0) continue
      out += text.slice(at, index - 1) + (text[index - 1] === " " ? " " : titleUnit(joined[index]!))
      at = index
    }
    return out + text.slice(at)
  }

  /** The case `text-transform` gives text, of the three a name applies: `full-width` and the others are ignored. */
  const caseTransform = (style: CSSStyleDeclaration): "uppercase" | "lowercase" | "capitalize" | undefined => {
    const value = style.textTransform
    if (value === "none") return undefined
    for (const keyword of value.split(" ")) {
      if (keyword === "uppercase" || keyword === "lowercase" || keyword === "capitalize") return keyword
    }
    return undefined
  }

  /** Whether an element has a layout box, or, with `display: contents`, sits in one. */
  const laidOut = (element: Element): boolean => {
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      if (dom.getClientRects(current).length > 0) return true
      if (getComputedStyle(current).display !== "contents") return false
    }
    return false
  }

  /** Elements whose box is atomic, never one text flows through, though their `display` is `inline`. */
  const INLINE_REPLACED = new Set([
    "br",
    "img",
    "input",
    "select",
    "textarea",
    "button",
    "video",
    "audio",
    "canvas",
    "iframe",
    "embed",
    "object",
    "svg",
    "math"
  ])

  /**
   * Whether a box of this `display` value is an inline box, as Chromium lays it out: `inline`, and also `ruby`,
   * `ruby-base`, and `inline list-item`.
   */
  const laysOutInline = (display: string): boolean =>
    display === "inline" || display === "ruby" || display === "ruby-base" || display === "inline list-item"

  /**
   * How a walk back through rendered text treats an element's box, as Chromium's walk over its layout tree does:
   * - `none`: no box, nothing to read (`display: none`);
   * - `contents`: no box of its own, so its children's boxes stand in its place (`display: contents`);
   * - `inline`: an inline box text flows through, read through to what is before it (`laysOutInline`);
   * - `outOfFlow`: an absolutely or fixed positioned box, read through as an inline is, though its content isn't
   *   part of the line around it;
   * - `atomic`: a replaced element, such as an image, a control, or a line break, which reads as a space;
   * - `inlineLevel`: an inline-level box with content of its own, such as an `inline-block`, or a float: read into,
   *   to its last letter, and its content starts a word;
   * - `block`: an in-flow block-level box. In a block container, inline content beside it is a block of its own, so
   *   a walk back from that content ends at it. In an inline box nothing puts that content apart, so the walk reads
   *   into it (`inInline`), as it does when no inline content follows the block.
   */
  type BoxKind = "none" | "contents" | "inline" | "outOfFlow" | "atomic" | "inlineLevel" | "block"
  const boxKind = (element: Element, style: CSSStyleDeclaration): BoxKind => {
    const display = style.display
    if (display === "none") return "none"
    if (display === "contents") return "contents"
    if (style.position === "absolute" || style.position === "fixed") return "outOfFlow"
    const name = dom.localName(element)
    if (isSVGElement(element) && name !== "svg") {
      return display === "inline" && (name === "tspan" || name === "textPath" || name === "a") ? "inline" : "block"
    }
    if (INLINE_REPLACED.has(name)) return "atomic"
    if (style.cssFloat !== "none" && style.cssFloat !== "") return "inlineLevel"
    if (laysOutInline(display)) return "inline"
    return display.startsWith("inline") || display.startsWith("ruby") ? "inlineLevel" : "block"
  }

  /**
   * Whether the box a node's own box is in is an inline one, looking past `display: contents` ancestors, which make
   * none. A pseudo-element's box is in its host's, so for one, `parent` is the host.
   */
  const inInline = (parent: Element | null): boolean => {
    for (let box = parent; box !== null; box = nodeParent(box)) {
      const style = getComputedStyle(box)
      if (style.display !== "contents") return boxKind(box, style) === "inline"
    }
    return false
  }

  /** Whether a walk back reads through an element's box to what is before it. */
  const readThrough = (kind: BoxKind): boolean => kind === "inline" || kind === "contents" || kind === "outOfFlow"

  /**
   * The visible string a pseudo-element generates, before any alternative text, or `""` when it generates none. A
   * counter reads as a character that stands for how its style ends, and an image or another value that isn't a
   * string or a quote as an object replacement character, as an `<img>` reads (`parseCssContent`).
   */
  const generatedString = (
    element: Element,
    pseudo: "::before" | "::after",
    style = getComputedStyle(element, pseudo)
  ): string => {
    const value = style.content
    if (value === "" || value === "none" || value === "normal" || style.display === "none") return ""
    return parseCssContent(element, value, pseudo, "visible", style) ?? ""
  }

  /**
   * How a walk back through rendered text treats a pseudo-element's box, by its own computed style, as `BoxKind`
   * treats an element's: `none` when it generates no box (no `content`, `display: none`, or a host that draws none,
   * as `drawsNoContent` says), `outOfFlow` when absolutely or fixed positioned, `float` when floated, `inline` for an
   * inline box (`laysOutInline`, or `display: contents`, which makes no box for `position` or `float` to apply to),
   * `inlineLevel` for another inline-level box, such as an `inline-block`, and `block` for a block-level one, which
   * ends a walk back only where the nearest box around it, its host's or else an ancestor's, isn't an inline one. The
   * host's name plays no part, so a button's `::before` is not a replaced element.
   */
  type GeneratedKind = "none" | "outOfFlow" | "float" | "inline" | "inlineLevel" | "block"
  const generatedKind = (element: Element, style: CSSStyleDeclaration): GeneratedKind => {
    if (drawsNoContent(element)) return "none"
    const display = style.display
    if (style.content === "none" || style.content === "normal" || display === "none") return "none"
    if (display === "contents") return "inline"
    if (style.position === "absolute" || style.position === "fixed") return "outOfFlow"
    if (style.cssFloat !== "none" && style.cssFloat !== "") return "float"
    if (laysOutInline(display)) return "inline"
    return display.startsWith("inline") || display.startsWith("ruby") ? "inlineLevel" : "block"
  }

  /**
   * One step of a walk back through a pseudo-element's box, as `stepBack` takes one through an element of the same
   * kind: an inline box gives the last code unit of its string, or nothing when empty, and is inline content; a
   * positioned box gives its last code unit, or nothing, and the walk goes on past it; a block-level box is a word
   * break when inline content follows it in the walk and the nearest box around it, its host's or else an
   * ancestor's, isn't an inline one, and otherwise, like a float or another inline-level box, gives its last code
   * unit, or a space when empty.
   */
  const stepBackGenerated = (
    element: Element,
    pseudo: "::before" | "::after",
    walk: { inline: boolean }
  ): string | undefined => {
    const style = getComputedStyle(element, pseudo)
    const kind = generatedKind(element, style)
    if (kind === "none") return undefined
    const text = generatedString(element, pseudo, style)
    const last = text === "" ? undefined : text[text.length - 1]
    switch (kind) {
      case "inline":
        walk.inline = true
        return last
      case "outOfFlow":
        return last
      case "block":
        if (walk.inline && !inInline(element)) return " "
        return last ?? " "
      default:
        walk.inline = true
        return last ?? " "
    }
  }

  /**
   * What a walk back through rendered text finds at the start of an element's content: a step back through its
   * `::before` (`stepBackGenerated`), continuing `walk`, else nothing, for a box the walk reads through, else a space.
   */
  const startOfContent = (
    element: Element,
    style = getComputedStyle(element),
    walk = { inline: false }
  ): string | undefined => {
    const before = stepBackGenerated(element, "::before", walk)
    if (before !== undefined) return before
    return readThrough(boxKind(element, style)) ? undefined : " "
  }

  /** The `display` of a flex, grid, or table box, which draws no text of only white space, even preserved. */
  const WHITE_SPACE_DROPPING_DISPLAY = /flex|grid|^(inline-)?table$|^table-(row|column|header|footer)/

  /** Text of only collapsible white space, which renders only where `whiteSpaceRenders` says. */
  const blank = (value: string): boolean => /^[ \t\n\r\f]*$/.test(value)

  /**
   * Whether a text node of only collapsible white space renders, as Chromium decides whether such a node gets a
   * layout box. Where its `white-space` preserves newlines (`pre`, `pre-wrap`, `pre-line`, or `break-spaces`), it
   * renders unless the box it's in, looking past `display: contents`, is a flex, grid, or table box (a table, row
   * group, row, or column, not a cell or caption). Otherwise it depends on what comes before it in its parent, not
   * what follows it. It renders after inline content, such as text that doesn't end in white space, an inline box,
   * even an empty one, an inline-level box other than a line break, or inline generated content, and, with nothing
   * before it, first in an inline box. It renders nothing after text ending in white space, white space alone
   * included, since either it renders and this node follows it, or it doesn't for the reason this node doesn't, after
   * a block-level box or generated content, or a line break, or first in a block container. Comments, empty text,
   * boxes and generated content out of flow or floated, and elements not displayed are passed over, and a
   * `display: contents` box's children and generated content stand in its place.
   */
  const whiteSpaceRenders = (node: Text): boolean => {
    const own = nodeParent(node)
    if (own !== null && preservesNewlines(getComputedStyle(own))) {
      for (let box: Element | null = own; box !== null; box = nodeParent(box)) {
        const display = getComputedStyle(box).display
        if (display !== "contents") return !WHITE_SPACE_DROPPING_DISPLAY.test(display)
      }
    }
    for (let current: Node = node;;) {
      for (let sibling = previousFlatSibling(current); sibling !== null; sibling = previousFlatSibling(sibling)) {
        const found = inlineBefore(sibling)
        if (found !== undefined) return found
      }
      const parent = nodeParent(current)
      if (parent === null) return false
      const style = getComputedStyle(parent)
      const before = generatedBefore(parent, "::before")
      if (before !== undefined) return before
      if (style.display !== "contents") return boxKind(parent, style) === "inline"
      current = parent
    }
  }

  /**
   * For a pseudo-element before white space, as `inlineBefore` reads a node, by the pseudo-element's own computed
   * style: `undefined` when it generates no box (no `content`, or `display: none`) or one out of flow or floated,
   * `false` for a block-level box, and `true` for an inline or inline-level one.
   */
  const generatedBefore = (element: Element, pseudo: "::before" | "::after"): boolean | undefined => {
    const kind = generatedKind(element, getComputedStyle(element, pseudo))
    if (kind === "none" || kind === "outOfFlow" || kind === "float") return undefined
    return kind !== "block"
  }

  /**
   * For a node before white space, `whiteSpaceRenders`'s step back: `true` for inline content, `false` for text
   * ending in white space (white space alone included), a block-level box, or a line break, or `undefined` when the
   * node, such as empty text, is passed over.
   */
  const inlineBefore = (node: Node): boolean | undefined => {
    if (isText(node)) {
      const value = dom.nodeValue(node) ?? ""
      return value === "" ? undefined : !blank(value[value.length - 1]!)
    }
    if (!(isElement(node)) || SKIPPED.has(dom.localName(node))) return undefined
    const style = getComputedStyle(node)
    switch (boxKind(node, style)) {
      case "none":
      case "outOfFlow":
        return undefined
      case "contents": {
        const after = generatedBefore(node, "::after")
        if (after !== undefined) return after
        const children = renderedChildNodes(node)
        for (let i = children.length - 1; i >= 0; i--) {
          const found = inlineBefore(children[i]!)
          if (found !== undefined) return found
        }
        return generatedBefore(node, "::before")
      }
      case "block":
        return false
      case "atomic":
        return dom.localName(node) !== "br"
      default:
        return style.cssFloat === "none" || style.cssFloat === "" ? true : undefined
    }
  }

  /**
   * One step of a walk back through rendered text: the last code unit `node` renders, `" "` for a word break, or
   * `undefined` when it renders nothing and the walk goes on before it. `inline` says whether inline content
   * follows the node, which makes a block-level box in a block container a word break, since that content sits in a
   * block of its own; a block-level box in an inline one is read into all the same. An inline box is inline content
   * even when empty, and nodes that render nothing, such as comments, leave `inline` as it was. White space alone is
   * a word break when it renders, which its `white-space` decides where it preserves newlines, and otherwise what
   * precedes it, not what follows (`whiteSpaceRenders`). An inline box's content is on the same line as what follows
   * it, so the walk goes on into it; every other box's content is read by a walk of its own, which starts with no
   * inline content after it, so a block at the end of an inline-block's, a float's, or a positioned box's content is
   * read into.
   */
  const stepBack = (node: Node, walk: { inline: boolean }): string | undefined => {
    if (isText(node)) {
      const value = dom.nodeValue(node) ?? ""
      if (blank(value)) return value !== "" && whiteSpaceRenders(node) ? " " : undefined
      walk.inline = true
      return value[value.length - 1]
    }
    if (!(isElement(node)) || SKIPPED.has(dom.localName(node))) return undefined
    const style = getComputedStyle(node)
    const kind = boxKind(node, style)
    switch (kind) {
      case "none":
        return undefined
      case "contents": {
        const after = stepBackGenerated(node, "::after", walk)
        if (after !== undefined) return after
        const children = renderedChildNodes(node)
        for (let i = children.length - 1; i >= 0; i--) {
          const found = stepBack(children[i]!, walk)
          if (found !== undefined) return found
        }
        return stepBackGenerated(node, "::before", walk)
      }
      case "outOfFlow":
        return lastRenderedIn(node, true, style)
      case "atomic":
        walk.inline = true
        return " "
      case "block":
        if (walk.inline && !inInline(nodeParent(node))) return " "
        return lastRenderedIn(node, true, style)
      case "inline":
        walk.inline = true
        return lastRenderedIn(node, true, style, walk)
      default:
        walk.inline = true
        return lastRenderedIn(node, true, style)
    }
  }

  /**
   * The last code unit an element's content renders, a step back through its `::after` only with `after`
   * (`stepBackGenerated`), then its children, then its start. `walk` is the
   * walk it continues, for an inline box, whose content shares the line after it; without one, a walk of its own
   * starts, with no inline content after it.
   */
  const lastRenderedIn = (
    element: Element,
    after: boolean,
    style = getComputedStyle(element),
    walk = { inline: false }
  ): string | undefined => {
    const generated = after ? stepBackGenerated(element, "::after", walk) : undefined
    if (generated !== undefined) return generated
    const children = renderedChildNodes(element)
    for (let i = children.length - 1; i >= 0; i--) {
      const found = stepBack(children[i]!, walk)
      if (found !== undefined) return found
    }
    return startOfContent(element, style, walk)
  }

  /** Whether an element has an in-flow block-level child box, which puts its inline content in blocks of its own. */
  const holdsBlock = (element: Element): boolean =>
    renderedChildNodes(element).some((child) => {
      if (!(isElement(child)) || SKIPPED.has(dom.localName(child))) return false
      const style = getComputedStyle(child)
      const kind = boxKind(child, style)
      return kind === "block" || (kind === "contents" && holdsBlock(child))
    })

  /**
   * The last UTF-16 code unit of the text rendered before a node, which `capitalize` reads to find whether the node's
   * text starts a word, as Chromium reads it: back through text, generated content, and the boxes `stepBack` reads
   * through or into, to a word break, as the start of the document is. Leaving a positioned box, its content is no
   * longer part of the line after it, so the block before it is read into, unless the box holds a block, which puts
   * the node's text in a block of its own.
   */
  const characterBefore = (node: Node): string => {
    const walk = { inline: true }
    for (let current = node;;) {
      for (let sibling = previousFlatSibling(current); sibling !== null; sibling = previousFlatSibling(sibling)) {
        const found = stepBack(sibling, walk)
        if (found !== undefined) return found
      }
      const parent = nodeParent(current)
      if (parent === null) return " "
      const style = getComputedStyle(parent)
      const start = startOfContent(parent, style, walk)
      if (start !== undefined) return start
      if (boxKind(parent, style) === "outOfFlow") {
        if (walk.inline && holdsBlock(parent)) return " "
        walk.inline = false
      }
      current = parent
    }
  }

  /** Whether an element's `white-space` keeps the newlines in its text, each of which ends a line. */
  const preservesNewlines = (style: CSSStyleDeclaration): boolean => /pre|preserve|break-spaces/.test(style.whiteSpace)

  /**
   * The white space a first letter comes after, as Chromium skips it: what `\s` matches, but U+2029, U+202F, and
   * U+FEFF, each of which is a letter.
   */
  const FIRST_LETTER_SPACES = /^(?:(?![\u2029\u202f\ufeff])\s)*/
  const firstLetterSpaces = (text: string): string => FIRST_LETTER_SPACES.exec(text)![0]

  /** Whether text holds no more than the white space a first letter comes after, and ends no line. */
  const onlySpaces = (text: string, style: () => CSSStyleDeclaration | undefined): boolean => {
    if (firstLetterSpaces(text).length !== text.length) return false
    const held = text.includes("\n") ? style() : undefined
    return held === undefined || !preservesNewlines(held)
  }

  /**
   * How a `::first-letter` meets a box of a `display`:
   * - `inline`: an outer block's reaches in, and the box has none of its own;
   * - `block`: an outer block's reaches in, and the box's own applies;
   * - `own`: the box's own applies, and no outer block's reaches in;
   * - `apart`: neither.
   */
  const firstLetterBox = (display: string): "inline" | "block" | "own" | "apart" => {
    switch (display) {
      case "inline":
      case "contents":
      case "ruby":
      case "ruby-base":
      case "inline list-item":
        return "inline"
      case "block":
      case "list-item":
      case "flow-root":
      case "flow-root list-item":
        return "block"
      case "inline-block":
      case "inline flow-root list-item":
      case "table-cell":
      case "table-caption":
        return "own"
      default:
        return "apart"
    }
  }

  /**
   * How a `::first-letter` meets an element of a `display`. A button's own applies whatever its box, and no outer
   * block's reaches in, short of a flex, grid, `ruby`, `inline list-item`, or `-webkit-` box, which has neither.
   */
  const elementFirstLetterBox = (element: Element, display: string): ReturnType<typeof firstLetterBox> =>
    dom.localName(element) !== "button"
      ? firstLetterBox(display)
      : /flex|grid|ruby|inline list-item|-webkit-/.test(display)
      ? "apart"
      : "own"

  /**
   * Whether a box that a first letter meets as `meets`, in the box of `parent`, starts no line of the block around
   * it: a flex or grid item, or a block inside an inline.
   */
  const startsNoLine = (parent: Element | null, meets: ReturnType<typeof firstLetterBox>): boolean => {
    let box = parent
    while (box !== null && getComputedStyle(box).display === "contents") box = flatParent(box)
    if (box === null) return true
    const outer = getComputedStyle(box).display
    return /flex|grid/.test(outer) || (meets === "block" && elementFirstLetterBox(box, outer) === "inline")
  }

  /** Whether a pseudo-element renders nothing that takes a block's first letter, which a counter doesn't. */
  const generatedPassesFirstLetter = (element: Element, pseudo: "::before" | "::after"): boolean => {
    const style = getComputedStyle(element, pseudo)
    const kind = generatedKind(element, style)
    if (kind === "none" || kind === "outOfFlow" || kind === "float") return true
    if (firstLetterBox(style.display) !== "inline") return false
    return onlySpaces(parseCssContent(element, style.content, pseudo, "literal", style) ?? "", () => style)
  }

  /**
   * Whether a node renders nothing that takes a block's first letter from what follows it, as Chromium looks for that
   * letter: white space, floats, positioned boxes, and inline boxes that hold no more than these are
   * passed over, while other text, hidden or not, and every other box take the letter or leave the block without one.
   */
  const passesFirstLetter = (node: Node): boolean => {
    let passes = passedFirstLetter.get(node)
    if (passes === undefined) passedFirstLetter.set(node, passes = looksPastForFirstLetter(node))
    return passes
  }

  /**
   * Each `passesFirstLetter`, kept until the tree caches clear: every later name in a block walks what comes before
   * it.
   */
  const passedFirstLetter = new Map<Node, boolean>()
  const looksPastForFirstLetter = (node: Node): boolean => {
    if (isText(node)) {
      return onlySpaces(dom.nodeValue(node) ?? "", () => {
        const parent = nodeParent(node)
        return parent === null ? undefined : getComputedStyle(parent)
      })
    }
    if (!(isElement(node)) || SKIPPED.has(dom.localName(node))) return true
    const style = getComputedStyle(node)
    if (style.display === "none") return true
    if (style.display !== "contents") {
      if (style.position === "absolute" || style.position === "fixed") return true
      if (style.cssFloat !== "none" && style.cssFloat !== "") return true
      const name = dom.localName(node)
      if (firstLetterBox(style.display) !== "inline" || INLINE_REPLACED.has(name) || name === "wbr") return false
    }
    return generatedPassesFirstLetter(node, "::before") && renderedChildNodes(node).every(passesFirstLetter) &&
      generatedPassesFirstLetter(node, "::after")
  }

  /**
   * Whether a pseudo-element makes no box in the flow: it has no content, or is floated or positioned. A
   * `display: contents` one with any content, `""` included, counts as a box, as Chromium counts it.
   */
  const generatedMakesNoBox = (element: Element, pseudo: "::before" | "::after"): boolean => {
    const style = getComputedStyle(element, pseudo)
    const kind = generatedKind(element, style)
    return kind === "none" || kind === "outOfFlow" || kind === "float"
  }

  /**
   * Whether a node makes no box in the flow. An in-flow block after a box that does isn't on the first line of the
   * block around them, however little that box renders.
   */
  const makesNoBox = (node: Node): boolean => {
    let none = madeNoBox.get(node)
    if (none === undefined) madeNoBox.set(node, none = looksForNoBox(node))
    return none
  }

  /** Each `makesNoBox`, kept as `passedFirstLetter` is. */
  const madeNoBox = new Map<Node, boolean>()
  const looksForNoBox = (node: Node): boolean => {
    if (isText(node)) {
      const text = dom.nodeValue(node) ?? ""
      if (!blank(text)) return false
      const parent = text === "" ? null : nodeParent(node)
      return parent === null || !preservesNewlines(getComputedStyle(parent))
    }
    if (!(isElement(node)) || SKIPPED.has(dom.localName(node))) return true
    const style = getComputedStyle(node)
    if (style.display === "none") return true
    if (style.display !== "contents") {
      return style.position === "absolute" || style.position === "fixed" ||
        (style.cssFloat !== "none" && style.cssFloat !== "")
    }
    return generatedMakesNoBox(node, "::before") && renderedChildNodes(node).every(makesNoBox) &&
      generatedMakesNoBox(node, "::after")
  }

  /**
   * Whether everything before a node among its parent's children passes the first letter on to it. Before text and
   * inline boxes, which share a line with an empty inline box, that is `passesFirstLetter`; before an in-flow
   * `block`, it is `makesNoBox`.
   */
  const firstAmongSiblings = (node: Node, block: boolean): boolean => {
    const passes = block ? makesNoBox : passesFirstLetter
    for (let sibling = previousFlatSibling(node); sibling !== null; sibling = previousFlatSibling(sibling)) {
      if (!passes(sibling)) return false
    }
    return true
  }

  // The table box that renders its contents is a caption's on Chromium alone
  const chromium = renderedTableBox === "table-caption"

  /**
   * The inherited properties of a `::first-letter` that are compared, which one with no rule has from its block.
   * One a browser doesn't have reads as `""` for both.
   */
  const FIRST_LETTER_INHERITED = [
    "color",
    "font-family",
    "font-size",
    "font-size-adjust",
    "font-stretch",
    "font-style",
    "font-weight",
    "font-language-override",
    "font-palette",
    "font-synthesis-small-caps",
    "font-synthesis-style",
    "font-synthesis-weight",
    "font-variant-alternates",
    "font-variant-caps",
    "font-variant-east-asian",
    "font-variant-emoji",
    "font-variant-ligatures",
    "font-variant-numeric",
    "font-variant-position",
    "font-feature-settings",
    "font-kerning",
    "font-optical-sizing",
    "font-variation-settings",
    "letter-spacing",
    "line-height",
    "text-shadow",
    "text-transform",
    "word-spacing",
    "-webkit-text-fill-color",
    "-webkit-text-stroke-color",
    "-webkit-text-stroke-width"
  ]

  /**
   * Whether some rule styles a block's `::first-letter`, of the style `letter`, where the block's own is `style`.
   * Chromium computes a `transform-origin` of `50% 50%` only for a letter with no rule, except in a block whose
   * layout `content-visibility: auto` skips. Firefox and WebKit have no such sign, so there a rule is seen where
   * the letter differs from the block in one of the listed inherited properties. One that changes none of them,
   * such as one that sets only a margin, background, float, border, underline, or `initial-letter`, isn't seen,
   * nor is one that gives the letter nothing new, as `bold` on a bold heading does. WebKit computes an outer
   * block's rule for some nested blocks it doesn't reach, so there the answer may be about that rule.
   */
  const styledFirstLetter = (style: CSSStyleDeclaration, letter: CSSStyleDeclaration): boolean =>
    chromium
      ? letter.transformOrigin !== "50% 50%"
      : FIRST_LETTER_INHERITED.some((property) =>
        letter.getPropertyValue(property) !== style.getPropertyValue(property)
      )

  /** Whether a block around has a `::first-letter` of this `text-transform`, other than that block's own. */
  const outerFirstLetterHas = (block: Element, transform: string): boolean => {
    for (let box = flatParent(block); box !== null; box = flatParent(box)) {
      const style = getComputedStyle(box)
      if (style.display === "contents") continue
      const meets = elementFirstLetterBox(box, style.display)
      if (meets === "inline") continue
      if (meets === "apart") return false
      const outer = getComputedStyle(box, "::first-letter").textTransform
      if (outer === transform && outer !== style.textTransform) return true
      if (meets === "own") return false
    }
    return false
  }

  /**
   * Whether a block comes first in its parent as WebKit counts it to give the block an outer one's `::first-letter`:
   * no text comes before it among its siblings, nor an element whose computed `display` can have a first letter,
   * floated and positioned ones included.
   */
  const comesFirst = (block: Element): boolean => {
    for (let sibling = previousFlatSibling(block); sibling !== null; sibling = previousFlatSibling(sibling)) {
      if (isText(sibling)) {
        if (!blank(dom.nodeValue(sibling) ?? "")) return false
      } else if (isElement(sibling)) {
        // The computed `display`, for a button too
        const display = getComputedStyle(sibling).display
        if (/^(block|list-item|flow-root|inline-block|table-cell|table-caption)$/.test(display)) return false
      }
    }
    return true
  }

  /**
   * Whether the `::first-letter` WebKit computes for a block, whose `text-transform` isn't the block's, can be an
   * outer block's. WebKit gives a block with no such rule the one of a block around it wherever the block
   * `comesFirst`, without asking whether its parent comes first in turn, and computed style doesn't say whose it
   * is. It can be an outer one's where `outerFirstLetterHas` says so. This misses a block's own rule of the same
   * `text-transform` as an outer block's rule and not the block's own, where the block comes first. Its letter is
   * then read as the rule styles it only if an outer one reaches it.
   */
  const canBeOuterFirstLetter = (block: Element, transform: string): boolean =>
    // Asked first: the walk over the siblings grows with their number, and each block of a row would make it
    outerFirstLetterHas(block, transform) && comesFirst(block)

  /** A text in its `text-transform`: its first letter mapped apart from the rest, and all of it mapped at once. */
  type Cased = readonly [split: string, whole: string]

  /**
   * Whether WebKit renders a text node as `split`, its first letter's case changed apart from the rest's, and not as
   * `whole`, its case changed at once, which it does only where some `::first-letter` rule reaches the letter. The
   * `innerText` of its parent has the case as rendered. It can't say where the text isn't visible, is directly in a
   * shadow root or is itself slotted, nor where an underscore or `@` ends the language's primary subtag, as in
   * `el_GR`, whose case mapping WebKit doesn't apply. `whole` anywhere in that `innerText`, such as in a sibling,
   * hides the rule.
   */
  const casedApart = (node: Text, [split, whole]: Cased): boolean => {
    const parent = nodeParent(node)
    if (
      parent === null || !isHTMLElement(parent) || getComputedStyle(parent).visibility !== "visible" ||
      /^[a-z]+[_@]/i.test(languageOf(parent))
    ) return false
    const rendered = collapse(dom.innerText(parent))
    return rendered.includes(collapse(split)) && !rendered.includes(collapse(whole))
  }

  /**
   * How the first letter of a text node, or of an element's `::before` or `::after`, is cased, by the innermost
   * block container it is first in that has a `::first-letter` rule: the rule's style where its `text-transform`
   * isn't the block's own; `"apart"` where it is, so the letter keeps the text's transform but is mapped apart from
   * the rest; or `undefined` for no rule. A block whose letter has the block's `text-transform` is looked at for
   * other properties of a rule only where that can change the name: where an outer block's transform would pass it,
   * or, with `apart`, where mapping the letter apart from the rest gives different text. `styledFirstLetter` says
   * which rules are seen: on Firefox and WebKit, only those that change a listed inherited property. With `apart`,
   * WebKit's computed style can't say whose rule it is in a block that `comesFirst`, so there the rule counts only
   * where the letter is `casedApart`: its parent's `innerText` shows it changed case apart from the rest, and nowhere
   * has the text changed case at once, as a sibling might. That isn't asked of `::before` or `::after` text.
   */
  const firstLetterStyle = (
    node: Node,
    pseudo?: "::before" | "::after",
    known?: CSSStyleDeclaration,
    apart?: Cased
  ): CSSStyleDeclaration | "apart" | undefined => {
    let element: Element
    // The blocks passed whose `::first-letter` has their own `text-transform`, innermost first
    const passed: Array<readonly [CSSStyleDeclaration, CSSStyleDeclaration]> = []
    // Whether the walk has yet to read the `::before` of the element it is at
    let before = true
    // Whether the box the walk climbs from is an in-flow block, which only boxless content may come before
    let block = false
    if (isElement(node)) {
      element = node
      const generated = getComputedStyle(element, pseudo)
      const kind = generatedKind(element, generated)
      if (kind === "none" || kind === "outOfFlow" || kind === "float") return undefined
      const box = firstLetterBox(generated.display)
      if (box !== "inline" && box !== "block") return undefined
      if (startsNoLine(element, box)) return undefined
      block = box === "block"
      if (pseudo === "::after") {
        if (!renderedChildNodes(element).every(block ? makesNoBox : passesFirstLetter)) return undefined
      } else before = false
    } else {
      const parent = nodeParent(node)
      if (parent === null || !firstAmongSiblings(node, false)) return undefined
      element = parent
    }
    // The style of the element a text node is in, when the caller has it
    let held = isElement(node) ? undefined : known
    for (;;) {
      if (before && !(block ? generatedMakesNoBox : generatedPassesFirstLetter)(element, "::before")) return undefined
      before = true
      const style = held ?? getComputedStyle(element)
      held = undefined
      const display = style.display
      if (display !== "contents") {
        const name = dom.localName(element)
        // A button is the only box of those that are never read through whose text is its own to style
        if (isSVGElement(element) || (INLINE_REPLACED.has(name) && name !== "button")) return undefined
        const meets = elementFirstLetterBox(element, display)
        if (meets === "apart") return undefined
        if (meets !== "inline") {
          const letter = getComputedStyle(element, "::first-letter")
          if (letter.textTransform === style.textTransform) {
            if (apart === undefined) passed.push([style, letter])
            else if (
              styledFirstLetter(style, letter) &&
              (!webkit || !comesFirst(element) || (isText(node) && casedApart(node, apart)))
            ) return "apart"
          } else if (!(webkit && canBeOuterFirstLetter(element, letter.textTransform))) {
            // An outer transform applies only past blocks that come first, so WebKit's rule for one reaches the letter
            return passed.some(([own, its]) => styledFirstLetter(own, its)) ? "apart" : letter
          }
        }
        if (
          meets === "own" || style.position === "absolute" || style.position === "fixed" ||
          (style.cssFloat !== "none" && style.cssFloat !== "")
        ) return undefined
        if (startsNoLine(flatParent(element), meets)) return undefined
        block = meets === "block"
      }
      const parent = nodeParent(element)
      if (parent === null || !firstAmongSiblings(element, block)) return undefined
      element = parent
    }
  }

  /**
   * Each `firstLetterStyle`, of a text node or of an element's `::before` or `::after`, kept until the tree caches
   * clear: many names can read the same text.
   */
  const firstLetters = new Map<Node, Map<string, ReturnType<typeof firstLetterStyle>>>()
  const cachedFirstLetterStyle = (
    node: Node,
    apart: Cased | undefined,
    pseudo?: "::before" | "::after",
    parentStyle?: CSSStyleDeclaration
  ): ReturnType<typeof firstLetterStyle> => {
    let found = firstLetters.get(node)
    if (found === undefined) firstLetters.set(node, found = new Map())
    const key = `${apart !== undefined}${pseudo}`
    if (found.has(key)) return found.get(key)
    const letter = firstLetterStyle(node, pseudo, parentStyle, apart)
    found.set(key, letter)
    return letter
  }

  /** The letters a `::first-letter` styles: any punctuation before and after the first character other than space. */
  const PUNCTUATION = /^[\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Po}]*/u

  /** The grapheme segmenter a first letter is found with, made on its first use. */
  let graphemeSegmenter: Intl.Segmenter | undefined

  /**
   * How many code units at the start of a text a `::first-letter` styles: leading white space, punctuation, one
   * character, and the punctuation after it, or none when no character follows the space and punctuation.
   */
  const firstLetterLength = (text: string): number => {
    const spaces = firstLetterSpaces(text).length
    const start = spaces + PUNCTUATION.exec(text.slice(spaces))![0].length
    const rest = text.slice(start)
    if (rest === "" || firstLetterSpaces(rest) !== "") return 0
    graphemeSegmenter ??= new Intl.Segmenter()
    const letter = graphemeSegmenter.segment(rest)[Symbol.iterator]().next().value!.segment
    return start + letter.length + PUNCTUATION.exec(rest.slice(letter.length))![0].length
  }

  /**
   * Rendered text as a name from content reads it: in its computed `text-transform`, `uppercase`, `lowercase` or
   * `capitalize`, read from `style`, the style of `element`, the element or pseudo-element it renders in, with
   * `before` giving the code unit rendered before it, for `capitalize`. Its first letter is cased as
   * `firstLetter` says, which is asked to look for a rule that keeps the transform only where mapping the letter
   * apart from the rest gives different text. Only text with a layout box is transformed: text that isn't rendered, as
   * in a `display: none` subtree, is read as written. Where the text joins generated strings, each is transformed for
   * itself: `runs` gives, by the offset where one begins, the code unit rendered before it, and is read only where some
   * part of the text has a first letter or is transformed. There is no first letter where what renders ahead of the
   * letter isn't in the text, as a counter or an image after punctuation, or where an image comes first.
   */
  const transformed = (
    text: string,
    element: Element,
    style: CSSStyleDeclaration,
    before: () => string,
    firstLetter: (apart?: Cased) => ReturnType<typeof firstLetterStyle>,
    runs?: () => ReadonlyMap<number, string>
  ): string => {
    if (text === "") return text
    const transform = caseTransform(style)
    // A newline kept ahead of the letter ends the first line, which leaves the block without a first letter
    const length = preservesNewlines(style) && firstLetterSpaces(text).includes("\n") ? 0 : firstLetterLength(text)
    let letter = length === 0 ? undefined : firstLetter()
    if ((transform === undefined && letter === undefined) || !laidOut(element)) return text
    const cased = (part: string, as: ReturnType<typeof caseTransform>, previous: () => string): string => {
      if (part === "" || as === undefined) return part
      if (as === "capitalize") return capitalize(part, previous())
      return changeCase(part, as === "uppercase", languageOf(element))
    }
    let read: ReadonlyMap<number, string> | undefined
    const starts = (): ReadonlyMap<number, string> | undefined => read ??= runs?.()
    // A part of the text, which begins at `from`, a string at a time
    const casedRuns = (
      from: number,
      part: string,
      as: ReturnType<typeof caseTransform>,
      previous: () => string
    ): string => {
      if (as === undefined) return part
      let out = ""
      let at = 0
      for (let end = 1; end <= part.length; end++) {
        if (end < part.length && !starts()?.has(from + end)) continue
        const unit = starts()?.get(from + at)
        out += cased(part.slice(at, end), as, unit === undefined ? previous : () => unit)
        at = end
      }
      return out
    }
    // Asked once: it walks back over what renders before the text
    let previous: string | undefined
    const preceding = (): string => previous ??= before()
    // The rest is a run of its own, which continues the word the first letter starts
    const head = text.slice(0, length)
    const split = (as: ReturnType<typeof caseTransform>): string =>
      casedRuns(0, head, as, preceding) + casedRuns(length, text.slice(length), transform, () => head[length - 1]!)
    if (letter === undefined) {
      const whole = casedRuns(0, text, transform, preceding)
      const parted = length === 0 ? whole : split(transform)
      if (parted === whole) return whole
      letter = firstLetter([parted, whole])
      if (letter === undefined) return whole
    }
    // Only white space, which a first letter passes over, is ahead of it up to `spaces`, and the letter itself
    // begins at `begins`, after any punctuation: what renders later comes too late to stop it
    const spaces = firstLetterSpaces(text).length
    const begins = spaces + PUNCTUATION.exec(text.slice(spaces))![0].length
    for (const [at, unit] of starts() ?? []) {
      if (at <= begins && (at <= spaces ? unit === "\ufffc" : unit !== text[at - 1])) {
        return casedRuns(0, text, transform, preceding)
      }
    }
    return split(letter === "apart" ? transform : caseTransform(letter))
  }

  /**
   * A text node's text as a name from content reads it: in its parent's `text-transform` when it's rendered.
   * `style` is its parent's computed style, when the caller has it.
   */
  const textForName = (node: Text, style?: CSSStyleDeclaration): string => {
    const value = dom.nodeValue(node) ?? ""
    const parent = nodeParent(node)
    if (parent === null || value === "") return value
    return transformed(
      value,
      parent,
      style ?? getComputedStyle(parent),
      () => characterBefore(node),
      (apart) => cachedFirstLetterStyle(node, apart, undefined, style)
    )
  }

  /**
   * The CSS content an element or one of its pseudo-elements contributes to a name from content: `cssContent`'s, in
   * the `text-transform` of the pseudo-element, or of the element for its own content. Alternative text after `/`
   * is what the author wrote to be read, so it goes in as written.
   */
  const cssContentOfName = (
    element: Element,
    pseudo?: "::before" | "::after",
    hidden = false,
    object = isHTML(element, "object") ? element : undefined,
    style = getComputedStyle(element, pseudo)
  ): string | undefined => {
    const content = cssContent(element, pseudo, hidden, object, style)
    if (content === undefined) return content
    // An empty inline-block pseudo-element is no box to set apart in a name
    if (content === separated("") && style.display.startsWith("inline-")) return ""
    if (parseCssContent(element, style.content, pseudo, "alternative", style) !== undefined) {
      // A pseudo-element's alternative text is set apart, as a name an attribute gives is
      return pseudo === undefined ? content : separated(content)
    }
    // Before `::before` is the element's own box; before its own content, its `::before`; before `::after`, its
    // children too
    const before = (): string =>
      pseudo === "::before"
        ? (readThrough(boxKind(element, getComputedStyle(element))) ? characterBefore(element) : " ")
        : (pseudo === "::after" ? lastRenderedIn(element, false) : startOfContent(element)) ?? characterBefore(element)
    // Where each generated string begins in the content, which `separated` may have moved by one
    const runs = (): ReadonlyMap<number, string> => {
      const starts = new Map<number, string>()
      if (pseudo === undefined) return starts
      const read = parseCssContent(element, style.content, pseudo, undefined, style, starts)
      return content === read ? starts : new Map([...starts].map(([offset, unit]) => [offset + 1, unit]))
    }
    return transformed(content, element, style, before, (apart) => cachedFirstLetterStyle(element, apart, pseudo), runs)
  }

  /**
   * A boxless fallback can still contribute generated strings. Apply the normal child and visibility rules below
   * the object. Its own child gate stays closed to ordinary traversal until layout establishes DOM fallback.
   */
  const generatedObjectChildren = (element: Element, forName = false): string => {
    if (!(isHTML(element, "object")) || rendersObjectFallback(element)) return ""
    const read = (children: ReadonlyArray<Node>): string => {
      let value = ""
      for (const child of children) {
        if (
          !(isElement(child)) || SKIPPED.has(dom.localName(child)) || drawn(child) ||
          getComputedStyle(child).display !== "contents"
        ) continue
        const present = presence(child, element)
        if (present === "absent" || present === "inert" || (forName && present === "hidden")) continue
        const generated = forName ? cssContentOfName : cssContent
        if (present === "shown") value += generated(child, "::before", false, element) ?? ""
        value += read(renderedChildNodes(child))
        if (present === "shown") value += generated(child, "::after", false, element) ?? ""
      }
      return value
    }
    return read(flatChildNodes(element))
  }

  /**
   * Whether an element of this role is a ruby annotation: an `<rt>` with no role of its own, which gives a reading of
   * the text beside it. Its content is in no name around it, a native label's, legend's, or caption's included, as
   * Chromium has it. It counts where an ARIA reference reaches it, and in the annotation's own name.
   */
  const rubyAnnotation = (element: Element, role: string | null): boolean => role === null && isHTML(element, "rt")

  /**
   * A node's part of a name. `style` is the computed style of the node's parent, when the caller has it. The text of
   * an `<rp>` is the parentheses around an annotation for a browser without ruby, so like the annotation it gives
   * nothing, even where a page displays it, except where hidden content counts.
   */
  const nameOfNode = (node: Node, context: NameContext, style?: CSSStyleDeclaration): string => {
    if (dom.nodeType(node) === TEXT_NODE) {
      const parent = nodeParent(node)
      if (
        parent !== null && isHTML(parent, "rp") && roleOf(parent) === null && !context.includeHidden &&
        !context.hiddenReference
      ) return ""
      const value = textForName(node as Text, style)
      if (value !== "" && inField(node)) context.contribution.fieldContent = true
      return value
    }
    if (!(isElement(node))) return ""
    return nameOfElement(node, context)
  }

  /** Whether an element is read for an ARIA reference, which can read it again, against `REPEAT_LIMIT`. */
  const readByReference = (context: NameContext): boolean =>
    context.embedded === "reference" || context.referencedContent

  // Propagate only the chosen, nonempty name. Failed naming alternatives must not taint a public label.
  const nameOfElement = (element: Element, context: NameContext): string => {
    const had = context.given.has(element)
    // An element a reference meets again counts the whole text it gives, the copies and new wrappers inside included
    const again = readByReference(context) && !context.charging && context.visited.has(element)
    const previous = context.contribution.fieldContent
    if (provenance) context.contribution.fieldContent = false
    const value = nameOfElementValue(element, again ? { ...context, charging: true } : context)
    if (again) context.repeated.cost += value.length
    if (provenance) {
      context.contribution.fieldContent = previous || (context.contribution.fieldContent && value.trim() !== "")
    }
    // An element that gave nothing, such as one whose role keeps its content out, hasn't given its text
    if (!had && value.trim() === "") context.given.delete(element)
    return value
  }

  /** The element whose own name `accessibleName` is computing, or `null` outside that computation. */
  let nameRoot: Element | null = null

  /**
   * Records which of the sources HTML-AAM also reads for a description gave the root its own name, however the
   * computation reached it, as through an `aria-labelledby` that names the root itself. Another element's
   * sources only contribute, and aren't recorded. A name that counts hidden content records into its own map,
   * which the description that counts hidden content reads. An `aria-labelledby` that names the root keeps the
   * source its traversal of the root found.
   */
  const nameSource = (context: NameContext, element: Element, source: NameSource): void => {
    if (element !== nameRoot) return
    const sources = context.includeHidden ? hiddenNameSources : nameSources
    if (source !== "label" || !sources.has(element)) sources.set(element, source)
  }

  /** Whether the traversal leaves an element out as hidden. */
  const skippedAsHidden = (element: Element, context: NameContext): boolean => {
    if (context.copies.length === 0) {
      return context.hiddenReference ? inSkippedContent(element) : hiddenFromAccessibility(element)
    }
    // A hidden reference reads all of a copy, as it does any content
    return !context.hiddenReference && hiddenInCopy(element, context.copies)
  }

  /**
   * The nodes an element's content is read from, each with the context it's read in: its rendered children, or, for a
   * `<use>`, the element it draws a copy of.
   */
  const contentNodes = (
    element: Element,
    context: NameContext,
    hidden: boolean
  ): ReadonlyArray<readonly [Node, NameContext]> => {
    if (isSVGElement(element) && dom.localName(element) === "use") {
      const nested = context.copies.length > 0
      // Asked before the lookup, so a name past the limit does no more work for the copies it leaves out
      if (nested && context.copied.nested >= NESTED_COPIES) return []
      const target = usedElement(element, context.copies)
      if (target === null) return []
      if (nested) context.copied.nested++
      // Each copy is read afresh, so one element can be in the name once for each
      const reads = { visited: new Set<Element>(), given: new Set<Element>(), traversed: new Set<Element>() }
      return [[target, { ...context, ...reads, copies: [...context.copies, target], undrawn: false }]]
    }
    const copied = context.copies.length > 0
    const inSwitch = copied && isSVGElement(element) && dom.localName(element) === "switch"
    return renderedChildNodes(element, hidden).flatMap((node): Array<readonly [Node, NameContext]> => {
      if (!isElement(node)) return inSwitch ? [] : [[node, context]]
      if (SKIPPED.has(dom.localName(node)) || (copied && !drawnInCopy(node, context.copied.branches))) return []
      return [[node, isSVGElement(node) && dom.localName(node) === "symbol" ? { ...context, undrawn: true } : context]]
    })
  }

  /**
   * An element's content as name from content reads it: its `::before`, then its own CSS content, which replaces
   * its children, or its children and the elements it owns through `aria-owns`, then its `::after`. `context` is
   * the one its children are read in, but for their depth in copies.
   */
  const contentOf = (element: Element, context: NameContext): string => {
    if (context.copyDepth >= COPY_DEPTH) return ""
    const child = context.copies.length === 0 ? context : { ...context, copyDepth: context.copyDepth + 1 }
    const hidden = child.includeHidden || child.hiddenReference
    const style = hidden ? undefined : getComputedStyle(element)
    // A hidden reference reads what its element skips only when the element is inside `display: none`, where its
    // skipping has no effect
    const everything = child.includeHidden || (child.hiddenReference && undisplayed(element))
    const renders = everything || !skipsContent(element, style)
    const outerBlock = child.contribution.block
    child.contribution.block = false
    const before = renders ? cssContentOfName(element, "::before", hidden) : undefined
    let content = before ?? ""
    // A `span` with nothing to say for itself leaves no node in Chromium's tree, so only what's in the tree fills it;
    // any other element is filled by whatever renders in it, hidden or not
    const span = isHTML(element, "span")
    let filled = false
    const own = renders ? cssContentOfName(element, undefined, false, undefined, style) : undefined
    if (own !== undefined) {
      // Content on the element itself replaces its children.
      content += own
      if (
        parseCssContent(element, (style ?? getComputedStyle(element)).content, undefined, "alternative") !== undefined
      ) {
        child.contribution.altNamed = element
      }
    } else {
      if (renders) {
        if (!hidden) content += generatedObjectChildren(element, true)
        // An object's fallback is read as hidden content is, whether or not the browser shows it
        const nodes = contentNodes(element, child, isHTML(element, "object") ? hidden : everything)
        for (const [node, nodeContext] of nodes) {
          // A slot's fallback content can be a nested slot's, whose text renders in that slot's style
          const name = nameOfNode(node, nodeContext, nodeParent(node) === element ? style : undefined)
          if (isElement(node)) {
            const part = childName(node, name, nodeContext)
            content += part
            filled ||= span ? child.contribution.inTree && part !== "" : child.contribution.renders
          } else {
            content += name
            filled ||= /[^\t\n\f\r ]/.test(name)
          }
        }
      }
      // Elements it owns through aria-owns follow its children
      const owned = ownedElements(element, child)
      // An owned element renders elsewhere, so it's spaced from what it follows when another block holds it
      const ownBlock = !hidden && owned.length > 0 ? blockOf(element) : null
      let previousBlock = ownBlock
      for (const target of owned) {
        const name = nameOfElement(target, child)
        const part = childName(target, name, child)
        if (hidden || name.trim() === "") content += part
        else {
          const block = blockOf(nodeParent(target))
          content += block === previousBlock ? part : SEPARATOR + part
          previousBlock = block
        }
      }
      if (previousBlock !== ownBlock) content += SEPARATOR
    }
    const after = renders ? cssContentOfName(element, "::after", hidden) : undefined
    content += after ?? ""
    if (!filled && before === undefined && own === undefined && after === undefined) {
      child.contribution.bare = element
    }
    const blockInside = child.contribution.block
    // A block is seen past inline elements only: a block or an inline-block is set apart for itself
    const seenThrough = style === undefined || laysOutInline(style.display) || style.display === "contents"
    child.contribution.block = outerBlock || (seenThrough && blockInside)
    // An inline element or a ruby annotation that Chromium keeps in its tree stops the spaces at its ends, but a block
    // inside it still sets it apart from what follows
    if (
      style === undefined || !(laysOutInline(style.display) || style.display === "ruby-text") ||
      !(before !== undefined || after !== undefined || keptInTree(element))
    ) return content
    const held = content.replace(/^\v+|\v+$/g, "")
    const block = blockInside || (before?.startsWith(SEPARATOR) === true && blockBox(element, "::before")) ||
      (after?.startsWith(SEPARATOR) === true && blockBox(element, "::after"))
    if (block) child.contribution.block = true
    return block ? held + SEPARATOR : held
  }

  /** Whether a role, resolved, leaves an element no semantics of its own. */
  const presentational = (role: string | null): boolean => role === "none" || role === "presentation"

  /**
   * Whether Chromium keeps an element in its tree for what it is, whatever it holds: one that isn't presentational
   * and is among `HOLDING_ELEMENTS`, or has a role, an id, a title, a language, ARIA attributes, focus, or a place in
   * the flat tree other than in the DOM, or, unless it's a `span`, a `label` parent. An inline one's ends stop the
   * spaces inside it, and an empty inline-block one is still set apart. An `<rp>` with no role is never kept: Chromium
   * drops it from its tree, whatever `id`, `title`, or `tabindex` it has.
   */
  const keptInTree = (element: Element): boolean => {
    const role = roleInContent(element)
    if (presentational(role) || (role === null && isHTML(element, "rp"))) return false
    if (role !== null && role !== "generic") return true
    const explicit = explicitRole(element)
    if (explicit !== null && !presentational(explicit)) return true
    const name = dom.localName(element)
    const parent = nodeParent(element)
    return HOLDING_ELEMENTS.has(name) || linked(element) ||
      (name === "a" && (dom.getAttribute(element, "name") ?? "") !== "") ||
      (name !== "span" && parent !== null && isHTML(parent, "label")) ||
      ["id", "title", "lang"].some((attribute) => (dom.getAttribute(element, attribute) ?? "") !== "") ||
      dom.hasAttribute(element, "tabindex") ||
      dom.getAttributeNames(element).some((attribute) => attribute.startsWith("aria-")) ||
      parent !== dom.parentNode(element)
  }

  /**
   * Whether Chromium keeps an atomic inline for its DOM parent having other element children, of any kind, hidden
   * ones included. A presentational element, an `svg`, a `canvas`, and an embedded object aren't kept for it.
   */
  const keptForSiblings = (element: Element): boolean =>
    !isSVGElement(element) && !["canvas", "embed", "object"].includes(dom.localName(element)) &&
    !presentational(roleInContent(element)) &&
    (dom.previousElementSibling(element) !== null || dom.nextElementSibling(element) !== null)

  /** Whether an inline element's descendants include a block in the flow, outside any `svg`. */
  const wrapsBlock = (element: Element): boolean =>
    flatChildNodes(element).some((node) => {
      if (!isElement(node) || isSVGElement(node)) return false
      const display = getComputedStyle(node).display
      if (display === "inline" || display === "contents") return wrapsBlock(node)
      return blockLevel(display) && blockBox(node)
    })

  /** Whether an element or pseudo-element is a block in the flow, not a float or an absolute box. */
  const blockBox = (element: Element, pseudo?: "::before" | "::after"): boolean => {
    const style = getComputedStyle(element, pseudo)
    return blockLevel(style.display) && style.float === "none" && style.position !== "absolute" &&
      style.position !== "fixed"
  }

  /**
   * Whether an element has a box of its own in a line, whatever its `display`, and a place in Chromium's tree: a
   * native form control, `math`, or an element whose content is replaced. An `svg` or `canvas` with nothing in it and no
   * role, an `embed` without a `type`, and an `object` showing its fallback content have none.
   */
  const hasOwnBox = (element: Element): boolean => {
    const tag = dom.localName(element)
    const role = (): boolean => {
      const marked = markedRole(element)
      return marked !== null && !presentational(marked)
    }
    const filled = (): boolean =>
      flatChildNodes(element).some((node) =>
        isElement(node) || (isText(node) && /[^\t\n\f\r ]/.test(dom.nodeValue(node) ?? ""))
      )
    if (isSVGElement(element)) return tag === "svg" && (filled() || role())
    if (!isHTMLElement(element)) return tag === "math"
    switch (tag) {
      case "audio":
      case "button":
      case "iframe":
      case "input":
      case "meter":
      case "output":
      case "progress":
      case "select":
      case "textarea":
      case "video":
        return true
      case "canvas":
        return filled() || role()
      case "embed":
        return (dom.getAttribute(element, "type") ?? "") !== ""
      case "object":
        return !filled() || !rendersObjectFallback(element as HTMLObjectElement)
      default:
        return false
    }
  }

  /** The nearest element, from this one up, whose box holds lines of its own rather than joining its parent's. */
  const blockOf = (element: Element | null): Element | null => {
    let current = element
    while (current !== null && /^(inline$|contents$|ruby|math$)/.test(getComputedStyle(current).display)) {
      current = nodeParent(current)
    }
    return current
  }

  /**
   * A child element's name as its parent's content takes it, with the spaces its box gives it, as Chromium gives
   * them: none for what renders nothing or isn't in its tree, a line break for `<br>`, and one around a block, an
   * inline-block, an element with no box or with one of its own, a control, or one named by something other than its
   * content. Where hidden content counts, nothing has a box to go by, and only an element that isn't inline is set
   * apart. It reads `name` just after the traversal that gave it, whose findings it goes by.
   */
  const childName = (element: Element, name: string, context: NameContext): string => {
    const tag = dom.localName(element)
    context.contribution.renders = false
    context.contribution.inTree = false
    if (context.includeHidden || context.hiddenReference) {
      context.contribution.renders = true
      context.contribution.inTree = true
      return runsInline(element) && tag !== "wbr" ? name : separated(name)
    }
    const style = getComputedStyle(element)
    const display = style.display
    if (display === "none" && !copiedSymbol(element, context.copies)) return ""
    context.contribution.renders = true
    // Unseen as the traversal found it, `inert` included, and hidden from view or by its own `aria-hidden`
    const unseen = context.contribution.unseen === element
    const hidden = style.visibility !== "visible" || ariaHidden(element)
    const blank = name.trim() === ""
    context.contribution.inTree = !unseen
    // A `<br>` is a line break in the text, which stays at an element's ends, unlike the space a box adds
    if (tag === "br") {
      if (unseen || presentational(roleInContent(element))) return ""
      return display === "contents" ? separated("") : "\n"
    }
    // `inert` and a presentation role leave a `<wbr>` in Chromium's tree
    if (tag === "wbr") return hidden || display === "contents" ? "" : separated("")
    // A slot with neither assigned nodes nor fallback content has no place in Chromium's tree
    if (display === "contents") {
      const empty = isHTML(element, "slot") && element.assignedNodes().length === 0 &&
        childNodesOf(element).length === 0
      return (blank && hidden) || empty ? "" : separated(name)
    }
    const outOfFlow = style.float !== "none" || style.position === "absolute" || style.position === "fixed"
    if (svgBlock(element) || (blockLevel(display) && !outOfFlow)) {
      context.contribution.block = true
      return separated(name)
    }
    // `inert` takes an image, a frame, and an empty button or output out of the tree, and leaves other boxes in it
    const dropped = hidden || (unseen && (tag === "img" || tag === "iframe" ||
      ((tag === "button" || tag === "output") && !element.hasChildNodes())))
    if (blank && unseen && (dropped || !hasOwnBox(element))) {
      // A hidden inline element adds nothing of its own, but a block inside it still parts its neighbours
      if (display !== "inline" || isSVGElement(element) || !wrapsBlock(element)) return ""
      context.contribution.block = true
      return separated("")
    }
    if (blockLevel(display)) return separated(name)
    context.contribution.inTree = !dropped
    if (tag === "img" || hasOwnBox(element)) return presentational(roleInContent(element)) ? name : separated(name)
    if (display.startsWith("inline-")) {
      // An inline-block with nothing in it isn't in Chromium's tree, unless it's kept for what it is, or for having
      // element siblings
      if (
        blank && context.contribution.bare === element && !keptInTree(element) && !keptForSiblings(element)
      ) {
        context.contribution.inTree = false
        return ""
      }
      return separated(name)
    }
    const role = roleInContent(element)
    const attributeNamed = !blank && context.contribution.contentNamed !== element
    return attributeNamed || (role !== null && CONTROL_ROLES.has(role)) ? separated(name) : name
  }

  /**
   * The text an element renders, by the rules an HTML element's `innerText` follows, for an element that has no
   * `innerText`, such as an SVG or MathML text box: its text content when it isn't rendered itself, else the text
   * of its descendants that are rendered and visible, in their `text-transform`, so not what an SVG `title` holds.
   * `aria-hidden` descendants stay in, as they do in `innerText`.
   */
  const editorText = (element: Element): string => {
    const rendered = (each: Element): boolean =>
      dom.getClientRects(each).length > 0 || getComputedStyle(each).display === "contents"
    if (!rendered(element)) return dom.textContent(element) ?? ""
    let text = ""
    const walk = (parent: Element): void => {
      const style = getComputedStyle(parent)
      const visible = style.visibility === "visible"
      for (const node of childNodesOf(parent)) {
        if (isElement(node)) {
          if (rendered(node)) walk(node)
        } else if (isText(node) && visible) text += textForName(node, style)
      }
    }
    walk(element)
    return text
  }

  /**
   * The text of an editor in a `<use>`'s copy, as `editorText` gives one on the page: what the copy draws in it, without
   * the names of its descendants, or what a `<use>` in it draws. A copy has no boxes to ask about, so this follows what
   * the copy is built from.
   */
  const copiedEditorText = (element: Element, context: NameContext): string => {
    if (context.copyDepth >= COPY_DEPTH || (isSVGElement(element) && dom.localName(element) === "use")) return ""
    const inside = { ...context, copyDepth: context.copyDepth + 1 }
    const style = getComputedStyle(element)
    let text = ""
    for (const [node, nodeContext] of contentNodes(element, inside, true)) {
      if (isText(node)) text += textForName(node, style)
      else if (isElement(node) && (context.includeHidden || !skippedAsHidden(node, nodeContext))) {
        const inner = copiedEditorText(node, nodeContext)
        text += dom.localName(node) === "text" ? separated(inner) : inner
      }
    }
    return text
  }

  /**
   * Whether an element's content counts in the content around it though a role query may give it a role that gives
   * none, as in Chromium: an `address`, a `details` with no role of its own, or an SVG group, `role="math"`, and a
   * first known `role` token in `CONTENT_ROLES`. MathML's `math` never does.
   */
  const countsDespiteRole = (element: Element, role: string | null): boolean => {
    if (dom.localName(element) === "math") return false
    if (role === "math" || (role !== null && CONTENT_ROLES.has(role))) return true
    return role === "group" && (isHTML(element, "address") || isSVGElement(element) ||
      (isHTML(element, "details") && explicitRole(element) === null))
  }

  const nameOfElementValue = (element: Element, context: NameContext): string => {
    // An ARIA reference meeting an element again costs, ahead of anything that takes work, and past the limit it gives
    // nothing. A first read is never limited.
    if (
      readByReference(context) && context.visited.has(element) && ++context.repeated.cost > REPEAT_LIMIT
    ) return ""
    // 2A: hidden, unless asked for. A traversal from a hidden reference reads hidden content, but not what the browser
    // skips. Ahead of the visited check, so a second visit still reports the element as unseen
    if (!context.includeHidden && skippedAsHidden(element, context)) {
      context.visited.add(element)
      context.contribution.unseen = element
      return ""
    }
    // Content and native labels read an element once. An ARIA reference can read it again, once for each reference,
    // unless the name has its text already and the reference doesn't repeat it. The named element is never repeated.
    if (readByReference(context)) {
      if (context.traversed.has(element)) return ""
      if (context.given.has(element) && (!context.rereads || element === nameRoot)) return ""
    } else if (context.visited.has(element)) return ""
    // Marked before its aria-labelledby and aria-owns are followed, so neither brings content back to it
    context.visited.add(element)
    context.traversed.add(element)
    // A `<symbol>` where it's written draws nothing, so in an element's own content it gives its text, and the titles
    // and descriptions its elements refer to, and no other name of theirs. A label or a reference reads its titles and
    // labels as it does any others.
    const undrawn = context.undrawn && context.embedded === "descendant" && isSVGElement(element) &&
      dom.localName(element) !== "text"
    // An editor inside another element's name, reached as a descendant or through a reference, gives the text it
    // renders, as Chromium gives it: ahead of its own aria-labelledby, aria-label and any range value, whatever its
    // role, and without the names of its children or its hidden descendants, unless it isn't rendered itself, when
    // it gives all its text, as innerText does. Only the element whose name is being computed is exempt, even when
    // its aria-labelledby names itself.
    if (!undrawn && element !== nameRoot && hintNamesFirst(element, markedRole(element))) {
      context.given.add(element)
      const value = context.copies.length > 0
        ? copiedEditorText(element, context)
        : isHTMLElement(element)
        ? dom.innerText(element)
        : editorText(element)
      if (value.trim() !== "") context.contribution.fieldContent = true
      return value
    }
    // 2E for a native text field inside another element's name, reached as a descendant or through a reference: one
    // with text to give contributes it, whatever its role, ahead of its aria-labelledby, aria-label and label, as in
    // Chromium. An empty one, or a password field, which gives no text, is named as any other element is. Only the
    // element whose name is being computed is exempt, even when its aria-labelledby names itself.
    const role = element === nameRoot ? roleOf(element) : roleInContent(element)
    // Chromium reads a disabled field with a presentation role as content, not as a control, and inside a hidden
    // reference that reading doesn't reach the text of a search or number field, unless the reference names the field.
    const presentational = !namedWhateverRole(element) && (role === "none" || role === "presentation")
    const unread = presentational && context.hiddenReference && element !== context.referent &&
      isHTML(element, "input") && (element.type === "search" || element.type === "number")
    const filled = typed(element) && element.type !== "password" && element.value !== "" && !unread
    if (element !== nameRoot && filled) {
      context.given.add(element)
      if (element.value.trim() !== "") context.contribution.fieldContent = true
      return element.value
    }
    /** 2E: the value of a control inside another element's name, when it has one. */
    const controlValue = (): string | null => {
      const value = embeddedValue(element, role, context)
      if (value === null) return null
      context.given.add(element)
      if (value.trim() !== "") context.contribution.fieldContent = true
      return value
    }
    // A combobox, list box, menu, or range with a value gives it ahead of its aria-labelledby, as in Chromium. A
    // `<symbol>`'s content where it's written is read as content instead
    const valueFirst = element !== nameRoot && !typed(element) && valueFirstRole(role)
    if (valueFirst && !undrawn) {
      const value = controlValue()
      if (value !== null) return value
    }
    // 2B: aria-labelledby, not followed twice
    if (!context.labelledBy) {
      const copied = context.copies[context.copies.length - 1]
      const targets = referencedElements(element, "aria-labelledby").filter((target) =>
        (copied === undefined || inCopy(target, copied, heldInCopy)) && (!undrawn || isTitleOrDesc(target))
      )
      const parts = targets.map((target) =>
        nameOfElement(target, {
          ...context,
          labelledBy: true,
          traversed: new Set(),
          rereads: context.embedded === "self" || (!context.includeHidden && hiddenFromAccessibility(target)),
          hiddenReference: hiddenFromAccessibility(target),
          embedded: "reference",
          referent: target
        })
      )
      const joined = parts.join(" ")
      if (joined.trim() !== "") {
        nameSource(context, element, "label")
        return joined
      }
    }
    // Its own text counts as given only from here, so an element whose aria-labelledby names itself still reaches its
    // aria-label
    context.given.add(element)
    if (undrawn && role !== "menu") {
      const content = contentOf(element, context)
      context.contribution.contentNamed = element
      return content
    }
    // 2E for a text box that isn't a native text field, after aria-labelledby. A date input is called a text box only
    // for want of a role of its own: it has no value to give ahead of its label, as in Chromium
    if (
      element !== nameRoot && !typed(element) && !dateInput(element) && (role === "textbox" || role === "searchbox")
    ) {
      const value = controlValue()
      if (value !== null) return value
    }
    // 2C: aria-label
    const label = dom.getAttribute(element, "aria-label") ?? ""
    if (label.trim() !== "") {
      nameSource(context, element, "label")
      return label
    }
    // 2D: the host language's label, `label` elements first
    const labelled = presentational ? null : labelElementsName(element, context)
    if (labelled !== null) {
      nameSource(context, element, "native")
      return labelled
    }
    // A text box that isn't a native field, such as a rich text editor, is named by its aria-placeholder, even one of
    // whitespace, after its `label` elements and before any other native name, its content and its title, as
    // Chromium names it. Only its own name: inside another element's name, it has given the text it renders. It
    // records no source, so the title stays the description.
    const hint = dom.getAttribute(element, "aria-placeholder") ?? ""
    if (hint !== "" && element === nameRoot && hintNamesFirst(element)) return hint
    const native = presentational ? null : nativeName(element, context)
    if (native !== null) {
      nameSource(context, element, "native")
      return native
    }
    // 2F: name from content. In the target's own content, only a descendant whose role allows it.
    // A table with a caption element, even an empty one, gives its cells to another element only when the innermost
    // traversal is an ARIA reference, not through that element's content or a native label, legend or caption, even
    // one reached through an ARIA reference, as Chromium gives it
    const captioned = context.embedded !== "reference" && element !== nameRoot && isHTML(element, "table") &&
      role !== "none" &&
      role !== "presentation" && elementsOf(dom.children(element)).some((child) => dom.localName(child) === "caption")
    // A native option is never named by what it renders
    // Elsewhere, a descendant in another element's content, a native label, legend, caption, or figcaption included,
    // gives its content only if its role allows it, and one marked as an image gives none
    // A ruby annotation gives its content only through a reference, or to its own name
    // In a label, what a `<symbol>` holds where it's written gives its text whatever its role, an image's included. A
    // `text` and a menu are the exceptions: they give only what their role does anywhere else
    const inSymbol = context.undrawn && context.embedded === "native" && isSVGElement(element) &&
      dom.localName(element) !== "text"
    // Inside another element's name, a native control that doesn't render its content as written gives none of it, even
    // through a reference. As in Chromium, a progress inside `display: none` does give it, and so does a disabled
    // `<select>` with a presentation role, unless the reference names that one itself.
    const closed = element !== nameRoot &&
      (typed(element) || isHTML(element, "meter") || (isHTML(element, "progress") && !undisplayed(element)) ||
        (isHTML(element, "select") && (!presentational || element === context.referent)))
    const fromContent = !captioned && !closed && !isHTML(element, "option") &&
      (context.embedded === "reference" || (inSymbol && role !== "menu") ||
        (rubyAnnotation(element, role) ? context.embedded === "self" : (
          !markedAsImage(element) && (
            (role !== null && NAME_FROM_CONTENT.has(role)) ||
            // A summary without a role is named by its content too, before its title, as Chromium names it
            (role === null && dom.localName(element) === "summary") ||
            // An `svg` with no role of its own is a container for what it draws, though its own role is `img`, as
            // Chromium has it
            ((context.embedded === "descendant" || context.embedded === "native") && (
              role === null || NAME_FROM_CONTENT_DESCENDANT.has(role) || svgContainer(element) ||
              countsDespiteRole(element, role)
            ))
          )
        )))
    // Through a reference, and on the element being named, every title counts
    const inside = context.embedded === "descendant" || context.embedded === "native"
    // Chromium also leaves out a suggestion's title there, unless it can take focus
    const untitled = presentational || (inside && role === "suggestion" && !focusable(element)) ||
      (inside && isSVGElement(element) && !svgTitleCounts(element) &&
        element !== context.copies[context.copies.length - 1])
    const title = untitled ? "" : dom.getAttribute(element, "title") ?? ""
    if (fromContent) {
      const child: NameContext = context.embedded === "self" ? { ...context, embedded: "descendant" } : context
      // A date input's content, where another element's name reads it, is its value
      const dated = element !== nameRoot && dateInput(element)
      const content = dated ? element.value : contentOf(element, child)
      // Blank content leaves the target's own name, a referenced element's, and that of an SVG element with a title
      // attribute to go on to the title. Elsewhere deeper down, whitespace separates its neighbours.
      const whole = context.embedded === "self" || element === context.referent ||
        (isSVGElement(element) && title.trim() !== "")
      // A date input's value is all it gives where its content is read: an empty one doesn't go on to the title
      if (dated || (whole ? content.trim() !== "" : content !== "")) {
        if (provenance && context.embedded === "self") namesFromContent.add(element)
        nameSource(context, element, "content")
        if (context.contribution.altNamed !== element) context.contribution.contentNamed = element
        // A date input's value is a field's, whatever its role
        if ((dated || inField(element)) && content.trim() !== "") context.contribution.fieldContent = true
        return content
      }
    }
    // 2I: the tooltip, except on a presentational element other than a native option or option group, then an image input's default, then a placeholder
    if (title.trim() !== "") {
      nameSource(context, element, "title")
      return title
    }
    // An image input with nothing else to name it submits, so it's named as a submit input is, never by a
    // placeholder. An empty value leaves it unnamed.
    if (isHTML(element, "input") && element.type === "image" && !dom.hasAttribute(element, "value")) {
      nameSource(context, element, "native")
      if (inField(element)) context.contribution.fieldContent = true
      return "Submit"
    }
    // Only a text field with no label takes a placeholder, as Chromium names it, even when the label is empty: a
    // non-empty placeholder attribute, even one of whitespace, without the line breaks HTML strips from it, then
    // aria-placeholder
    if (!typed(element) || labelsOf(element).some((label) => readable(label, context.includeHidden))) return ""
    const placeholder = (dom.getAttribute(element, "placeholder") ?? "").replace(/[\r\n]/g, "")
    if (placeholder !== "") return placeholder
    return hint.trim() !== "" ? hint : ""
  }

  /**
   * Whether an element is a text box other than a native field, named by its aria-placeholder before its content and
   * title: one whose explicit role is textbox or searchbox, or one made editable by its own `contenteditable`
   * attribute, whatever its role. An element that only inherits editability from an ancestor isn't one.
   */
  const hintNamesFirst = (element: Element, explicit = explicitRole(element)): boolean => {
    if (isHTML(element, "input") || isHTML(element, "textarea")) return false
    return explicit === "textbox" || explicit === "searchbox" || ownlyEditable(element)
  }

  const EDITABLE_VALUES = new Set(["", "true", "plaintext-only"])

  /** Whether an element is editable through a valid `contenteditable` attribute of its own. */
  const ownlyEditable = (element: Element): boolean => {
    const value = dom.getAttribute(element, "contenteditable")
    return value !== null && EDITABLE_VALUES.has(asciiLowercase(value)) && contentEditable(element)
  }

  /** The context for a native label, legend or caption, hidden if it or an enclosing traversal is. */
  const reference = (context: NameContext, element: Element): NameContext => ({
    ...context,
    hiddenReference: context.hiddenReference || hiddenFromAccessibility(element),
    embedded: "native",
    referencedContent: false,
    referent: element
  })

  /** The text of an element's `label` elements, else `null` where they give none. */
  const labelElementsName = (element: Element, context: NameContext): string | null => {
    const labels = labelsOf(element).filter((label) => readable(label, context.includeHidden))
    if (labels.length === 0) return null
    const name = labels.map((label) => nameOfElement(label, reference(context, label))).join(" ")
    return name.trim() === "" ? null : name
  }

  /** A native option or option group is named as any other element whatever its role, as Chromium names it. */
  const namedWhateverRole = (element: Element): boolean => isHTML(element, "option") || isHTML(element, "optgroup")

  /**
   * Whether an option group's `label` attribute says nothing: it holds only white space. Chromium reads a non-breaking
   * space, a narrow one, a paragraph separator, and a byte order mark as text.
   */
  const blankGroupLabel = (label: string): boolean => /^[^\S\u00a0\u2029\u202f\ufeff]*$/.test(label)

  /**
   * The host language's name from a source other than `label` elements, as Chromium computes it: the text of the
   * first one that gives it, else `null`, which leaves the computation to go on to content and the title. A
   * button-like or image input's value attribute, and an option's label attribute, ends it there when it isn't
   * empty, even when it's only whitespace.
   */
  const nativeName = (element: Element, context: NameContext): string | null => {
    const given = (text: string): string | null => text.trim() === "" ? null : text
    const image = isHTML(element, "input") && element.type === "image"
    if (image || buttonLikeInput(element)) {
      const alt = image ? given(dom.getAttribute(element, "alt") ?? "") : null
      // A value names the input unless it's empty, even when it's only whitespace; the defaults need the attribute
      // absent
      const value = alt ?? (dom.hasAttribute(element, "value") ?
        element.value === "" ? null : element.value :
        element.type === "submit" ?
        "Submit" :
        element.type === "reset" ?
        "Reset" :
        null)
      if (value !== null && value.trim() !== "" && inField(element)) context.contribution.fieldContent = true
      // An image input with none of these is named by its title in the tooltip step, then "Submit" without a value
      return value
    }
    if (isHTML(element, "img") || isHTML(element, "area")) {
      const alt = dom.getAttribute(element, "alt") ?? ""
      if (alt.trim() !== "" && inField(element)) context.contribution.fieldContent = true
      return given(alt)
    }
    if (isHTML(element, "option")) {
      const name = optionLabel(element)
      if (name === "") return null
      const byText = !dom.getAttribute(element, "label")
      // Its text can hold a field's, as an editor inside it does, even where the option is in none
      if (name.trim() !== "" && (byText ? textContainsField(element) : inField(element))) {
        context.contribution.fieldContent = true
      }
      // Its text is still its content to a snapshot, which says so of a field's
      if (provenance && context.embedded === "self" && byText) namesFromContent.add(element)
      return name
    }
    // A skipped legend, caption or title is as good as none, but for an option group's legend, read as written
    const first = (selector: string) => {
      const child = elementsOf(dom.children(element)).find((child) => dom.matches(child, selector))
      return child === undefined || (context.copies.length === 0 && !readable(child, context.includeHidden))
        ? undefined
        : child
    }
    if (isHTML(element, "optgroup")) {
      // Returned as written: the whole name is flattened at the end, which keeps the non-breaking spaces inside it
      const label = dom.getAttribute(element, "label") ?? ""
      if (!blankGroupLabel(label)) {
        if (inField(element)) context.contribution.fieldContent = true
        return label
      }
      // Without a label, Chromium takes the text of a `legend` child, as written, even when it's only white space
      const legend = elementsOf(dom.children(element)).find((child) => dom.matches(child, "legend"))
      if (legend === undefined) return null
      const name = textOfNode(legend)
      if (name === "") return null
      if (textContainsField(legend)) context.contribution.fieldContent = true
      return name
    }
    if (isHTML(element, "fieldset")) {
      const legend = first("legend")
      return legend === undefined ? null : given(nameOfElement(legend, reference(context, legend)))
    }
    if (isHTML(element, "table")) {
      const caption = first("caption")
      // The obsolete summary attribute names only a table without a caption, even an empty one
      return caption === undefined ?
        given(dom.getAttribute(element, "summary") ?? "") :
        given(nameOfElement(caption, reference(context, caption)))
    }
    if (dom.localName(element) === "figure") {
      const caption = first("figcaption")
      return caption === undefined ? null : given(nameOfElement(caption, reference(context, caption)))
    }
    if (isSVGElement(element)) {
      const title = first("title")
      if (title !== undefined) {
        if (textContainsField(title)) context.contribution.fieldContent = true
        // A title names the element unless it's empty, even one of whitespace, as Chromium has it
        const name = dom.textContent(title) ?? ""
        if (name !== "") return name
      }
      // An SVG link's xlink:title, after its title child
      return dom.localName(element) === "a" ? given(dom.getAttribute(element, "xlink:title") ?? "") : null
    }
    return null
  }

  let provenance = false
  const namesFromFields = new Set<Element>()
  const namesFromContent = new Set<Element>()
  const nameCache = new Map<Element, string>()
  const hiddenNameCache = new Map<Element, string>()
  const descriptionCache = new Map<Element, string>()
  const hiddenDescriptionCache = new Map<Element, string>()
  /**
   * Whether an element's role prohibits it a name of its own. Only an explicit `generic` does: the implicit one is
   * HTML-AAM's fallback for an element with no role, such as a bare `a`, a `div` or an unknown role token, whose
   * `aria-label`, `aria-labelledby` and `title` the browsers keep.
   */
  const prohibitsName = (element: Element, role: string | null): boolean =>
    role !== null && NAME_PROHIBITED.has(role) && (role !== "generic" || explicitRole(element) === "generic") &&
    // A presentational native option or option group keeps its name, as Chromium has it
    !(namedWhateverRole(element) && presentational(role))

  /** An element's accessible name, as a flat string. With `includeHidden`, hidden descendants count too. */
  const accessibleName = (element: Element, includeHidden: boolean): string => {
    const cache = includeHidden ? hiddenNameCache : nameCache
    const cached = cache.get(element)
    if (cached !== undefined) return cached
    const contribution = {
      fieldContent: false,
      contentNamed: null,
      altNamed: null,
      block: false,
      unseen: null,
      bare: null,
      renders: false,
      inTree: false
    }
    const role = roleOf(element)
    const outer = nameRoot
    nameRoot = element
    let name: string
    try {
      // This restriction is on the root, not on descendants or references contributing to another element's name. A
      // text box that isn't a native field and has a non-empty aria-placeholder is exempt, as Chromium names it: it
      // takes the ordinary order, which reaches the hint if nothing ahead of it names the element.
      const prohibited = prohibitsName(element, role) &&
        ((dom.getAttribute(element, "aria-placeholder") ?? "") === "" || !hintNamesFirst(element))
      name = prohibited ? "" : flatString(
        nameOfElement(element, {
          ...nameReads(),
          traversed: new Set(),
          rereads: true,
          charging: false,
          referencedContent: false,
          labelledBy: false,
          hiddenReference: false,
          embedded: "self",
          referent: null,
          includeHidden,
          copies: [],
          copied: { nested: 0, branches: new Map() },
          copyDepth: 0,
          undrawn: false,
          contribution
        })
      )
    } finally {
      nameRoot = outer
    }
    if (provenance && contribution.fieldContent) namesFromFields.add(element)
    cache.set(element, name)
    return name
  }

  const referenceContext = (target: Element, includeHidden: boolean, reads = nameReads()): NameContext => ({
    ...reads,
    traversed: new Set(),
    rereads: true,
    charging: false,
    referencedContent: false,
    labelledBy: true,
    hiddenReference: hiddenFromAccessibility(target),
    embedded: "reference",
    referent: target,
    includeHidden,
    copies: [],
    copied: { nested: 0, branches: new Map() },
    copyDepth: 0,
    undrawn: false,
    contribution: {
      fieldContent: false,
      contentNamed: null,
      altNamed: null,
      block: false,
      unseen: null,
      bare: null,
      renders: false,
      inTree: false
    }
  })

  /**
   * The text of an ID reference list's elements, each computed as a reference traversal, so a hidden element
   * named there counts with its hidden content, joined by a space; `null` when it resolves to no element that can be
   * read, by its ids or its element property, so the relation counts as absent.
   */
  const referencedText = (
    element: Element,
    attribute: "aria-describedby" | "aria-errormessage",
    includeHidden: boolean
  ): string | null => {
    const targets = referencedElements(element, attribute).filter((target) => readable(target, includeHidden))
    if (targets.length === 0) return null
    // A description reads a native label once across its references, as Chromium does
    const shared = attribute === "aria-describedby" ? nameReads() : undefined
    return targets.map((target) => nameOfElement(target, referenceContext(target, includeHidden, shared))).join(" ")
  }

  /**
   * An element's accessible description, as a flat string (HTML-AAM): empty when it's hidden; else the elements
   * `aria-describedby` names, when any exists, even if their text is empty; else `aria-description`, when
   * present; else, when it didn't give the name, a table's caption or a button, submit or reset input's value;
   * else a summary element's content, when `aria-label` or `aria-labelledby` gave the name; else the title, when
   * it isn't the name. A referenced element or a caption the browser skips counts as absent, so the next source applies,
   * while a readable one with no text gives an empty description. With `includeHidden`, a hidden element has its
   * description too, and hidden and skipped content counts.
   */
  const accessibleDescription = (element: Element, includeHidden: boolean): string => {
    const cache = includeHidden ? hiddenDescriptionCache : descriptionCache
    const cached = cache.get(element)
    if (cached !== undefined) return cached
    const compute = (): string => {
      if (!includeHidden && hiddenFromAccessibility(element)) return ""
      const referenced = referencedText(element, "aria-describedby", includeHidden)
      if (referenced !== null) return referenced
      const attribute = dom.getAttribute(element, "aria-description")
      if (attribute !== null) return attribute
      accessibleName(element, includeHidden)
      const source = (includeHidden ? hiddenNameSources : nameSources).get(element)
      // The host language's source, when the element has one and it didn't give the name, wins even when empty.
      if (source !== "native" && source !== "content") {
        if (isHTML(element, "table")) {
          const caption = elementsOf(dom.children(element)).find((child) => dom.localName(child) === "caption")
          if (caption !== undefined && readable(caption, includeHidden)) {
            return nameOfElement(caption, reference(referenceContext(caption, includeHidden), caption))
          }
        } else if (dom.localName(element) === "summary") {
          if (source === "label") {
            const context = referenceContext(element, includeHidden)
            // Its content is being read, so a reference inside it doesn't repeat it
            context.visited.add(element)
            context.traversed.add(element)
            context.given.add(element)
            return contentOf(element, context)
          }
        } else if (buttonLikeInput(element) && dom.hasAttribute(element, "value")) {
          return element.value
        }
      }
      return source === "title" ? "" : dom.getAttribute(element, "title") ?? ""
    }
    const description = flatString(compute())
    cache.set(element, description)
    return description
  }

  /** An ASCII-case-insensitive token: ASCII letters lowercased, nothing trimmed. */
  const asciiLowercase = (token: string): string => token.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

  /**
   * An element's accessible error message: its `aria-errormessage` references while it's invalid, through an
   * `aria-invalid` other than blank or exactly `false` in any ASCII case, or its own failed constraint validation;
   * else empty.
   */
  const accessibleErrorMessage = (element: Element, shown: FrameShown | undefined): string => {
    const invalid = dom.getAttribute(element, "aria-invalid")
    const ariaInvalid = invalid !== null && invalid.trim() !== "" && asciiLowercase(invalid) !== "false"
    const validity = "validity" in element ? (element as { readonly validity?: ValidityState }).validity : undefined
    if (!ariaInvalid && validity?.valid !== false) return ""
    // In an iframe with no box the reference is hidden, so its hidden content counts
    return flatString(referencedText(element, "aria-errormessage", shown === "boxless") ?? "")
  }

  /**
   * Whether a computed accessible text matches: a regular expression tests it as computed, and a string compares
   * whole after whitespace is collapsed and zero-width and soft hyphen characters are dropped on both sides.
   */
  const accessibleTextMatches = (text: string, matcher: TextMatcher, ignoreCase: boolean): boolean => {
    if (matcher._tag === "RegExp") return new RegExp(matcher.source, matcher.flags).test(text)
    const normalize = (value: string) => collapse(value.replace(/[\u200b\u00ad]/g, ""))
    return ignoreCase
      ? normalize(text).toLowerCase() === normalize(matcher.value).toLowerCase()
      : normalize(text) === normalize(matcher.value)
  }

  // Queries
  interface InvalidSelector {
    readonly invalidSelector: true
    readonly kind?: "role" | "xpath" | undefined
    readonly selector: string
    readonly message: string
  }
  const isInvalidSelector = (error: unknown): error is InvalidSelector =>
    typeof error === "object" && error !== null && "invalidSelector" in error
  /**
   * What a native call that refuses a CSS selector throws. Only those calls are caught for it, so a constructor the
   * page lacks, which the query needs too, is never reported as an invalid selector.
   */
  const invalidCss = (selector: string, error: unknown): InvalidSelector => ({
    invalidSelector: true,
    selector,
    message: error instanceof Error ? error.message : String(error)
  })

  interface StaleMarker {
    readonly staleRef: true
    readonly why: Stale
  }
  const isStale = (error: unknown): error is StaleMarker =>
    typeof error === "object" && error !== null && "staleRef" in error

  // Refs
  /** This engine's ref table: a ref names one node while the document lives, and this number names the table. */
  const generation = Math.floor(Math.random() * 2 ** 31)
  let refCount = 0
  const refs = new WeakMap<Element, string>()
  const nodesByRef = new Map<string, WeakRef<Element>>()

  const refFor = (element: Element): string => {
    let ref = refs.get(element)
    if (ref === undefined) {
      ref = `e${++refCount}`
      refs.set(element, ref)
      nodesByRef.set(ref, new WeakRef(element))
    }
    return ref
  }

  /** The node a ref names, or why it names none. */
  const byRef = (step: Extract<Step, { _tag: "Ref" }>): Element => {
    const stale = (why: Stale): never => {
      throw { staleRef: true, why } satisfies StaleMarker
    }
    // Another engine's table: this realm's engine was installed again
    if (step.generation !== generation) return stale("BindingLost")
    const held = nodesByRef.get(step.ref)
    if (held === undefined) return stale("OtherSnapshot")
    const element = held.deref()
    if (element === undefined || !dom.isConnected(element)) return stale("Detached")
    return element
  }

  const labelable = (element: Element): boolean =>
    (isHTML(element, "input") && element.type !== "hidden") || isHTML(element, "select") ||
    isHTML(element, "textarea") || isHTML(element, "button") ||
    isHTML(element, "meter") || isHTML(element, "output") ||
    isHTML(element, "progress")

  /** The texts that label an element, as written. */
  const labelTexts = (element: Element): Array<string> => {
    const texts: Array<string> = []
    for (const target of referencedElements(element, "aria-labelledby")) texts.push(textOfNode(target))
    const label = dom.getAttribute(element, "aria-label")
    if (label !== null) texts.push(label)
    for (const each of labelsOf(element)) texts.push(textOfNode(each))
    return texts
  }

  const attributeMatches = (element: Element, attribute: string, matcher: TextMatcher): boolean => {
    const value = dom.getAttribute(element, attribute)
    return value !== null && matches(matcher, value)
  }

  /**
   * The whole document's elements, open shadow roots included, walked once per readiness check: `checkAction`
   * opens a scope its queries and its dialog search share, and closes it when it returns, or before it runs page
   * code such as a focus handler, so no walk outlives the synchronous check or a change the page made. Outside a
   * scope each call walks the document again.
   */
  let treeScope: { elements?: Array<Element> } | null = null
  const documentElements = (): Array<Element> =>
    treeScope === null ? elementsUnder(document) : (treeScope.elements ??= elementsUnder(document))

  /**
   * An expression's element nodes from `context`, in document order: text, attribute and document nodes are
   * skipped. It throws an invalid selector when the expression doesn't parse, uses a namespace prefix or doesn't
   * give a node set.
   */
  const evaluateXPath = (context: Node, source: string, expression: string): Array<Element> => {
    let result: XPathResult
    try {
      result = dom.evaluate(document, source, context, null, ORDERED_NODE_SNAPSHOT_TYPE, null)
    } catch (error) {
      throw {
        invalidSelector: true,
        kind: "xpath",
        selector: expression,
        message: error instanceof Error ? error.message : String(error)
      } satisfies InvalidSelector
    }
    const found: Array<Element> = []
    for (let index = 0, length = dom.snapshotLength(result); index < length; index++) {
      const node = dom.snapshotItem(result, index)
      if (node !== null && dom.nodeType(node) === ELEMENT_NODE) found.push(node as Element)
    }
    return found
  }

  /**
   * A `/` that starts a chained expression's first step: Playwright's rule, so `/li` reads as `./li` and `//li` as
   * `.//li` from the element. Only the start is rewritten, so a union's later branch, as `//b` in `//a | //b`, keeps
   * its absolute path. A bare `/`, alone or before `|`, is the root of the element's tree and is left as written.
   */
  const LEADING_STEP = /^(\s*)(?=\/)(?!\/\s*(?:\||$))/

  /**
   * An XPath step's matches from `scope`: from the document as written, and from an element with its leading `/`
   * read from the element, so chaining searches inside as CSS does.
   */
  const xpathQuery = (scope: Document | Element, expression: string): Array<Element> =>
    evaluateXPath(scope, scope === document ? expression : expression.replace(LEADING_STEP, "$1."), expression)

  /**
   * The detached element XPath is checked from: an empty tree, so the check searches nothing (an element, since
   * Firefox refuses a text node as the context node).
   */
  let xpathProbe: Element | undefined

  /** A compound of a complex selector, with the combinator that joins it to the compound on its left. */
  interface CssPart {
    readonly combinator: " " | ">" | "+" | "~" | null
    readonly compound: string
  }

  /** A member of a selector list: its text, its compounds, and whether it names `:scope` anywhere, as itself or `&`. */
  interface CssMember {
    readonly text: string
    readonly parts: ReadonlyArray<CssPart>
    readonly scope: boolean
  }

  /**
   * CSS whitespace once the input is preprocessed, the only characters that separate compounds: a no-break space is
   * part of an identifier.
   */
  const CSS_SPACE = /^[ \t\n]$/
  /** What follows a backslash in an escape: up to six hex digits and the one whitespace that ends them. */
  const CSS_HEX_ESCAPE = /^([0-9a-fA-F]{1,6})[ \t\n]?/
  /** A character of an identifier, unescaped: ASCII letters, digits, `-`, `_`, and anything past ASCII. */
  const CSS_NAME = /^[\w\u0080-￿-]$/
  /** A character an identifier starts with, unescaped, unless it starts with a `-`. */
  const CSS_NAME_START = /^[A-Za-z_\u0080-￿]$/
  /** A number, from where the search starts: its sign, its digits and its exponent. */
  const CSS_NUMBER = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y
  /** What follows `url(` when it is a function, whose argument is a string, rather than a URL token. */
  const CSS_URL_STRING = /[ \t\n]*["']/y

  /**
   * A token of CSS Syntax, as far as a selector's structure needs: where it ends, and its value. An identifier's
   * value is its name, escapes decoded; that of a function, `(`, `[` or `{`, which opens a block, is what closes it;
   * a delimiter's is its character; and any other token, such as a string, a URL, a hash or a number, has none.
   */
  interface CssToken {
    readonly kind: "comment" | "space" | "identifier" | "open" | "delimiter" | "other"
    readonly value: string
    readonly end: number
  }

  /** The token of `selector`, preprocessed input, that starts at `index`. */
  const cssToken = (selector: string, index: number): CssToken => {
    const char = selector[index]!
    const at = (pattern: RegExp, position: number): RegExpExecArray | null => {
      pattern.lastIndex = position
      return pattern.exec(selector)
    }
    /** Whether an escape starts at `position`: a backslash before a newline escapes nothing. */
    const escapes = (position: number): boolean => selector[position] === "\\" && selector[position + 1] !== "\n"
    /** The escape at `position`: where it ends, and the character it stands for, U+FFFD at the end of the input. */
    const escape = (position: number): { readonly end: number; readonly char: string } => {
      const hex = CSS_HEX_ESCAPE.exec(selector.slice(position + 1, position + 8))
      if (hex === null) {
        return { end: Math.min(position + 2, selector.length), char: selector[position + 1] ?? "�" }
      }
      const code = parseInt(hex[1]!, 16)
      return {
        end: position + 1 + hex[0].length,
        char: code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "�"
          : String.fromCodePoint(code)
      }
    }
    /** Whether an identifier starts at `position`. */
    const named = (position: number): boolean => {
      const first = selector[position] ?? ""
      if (first !== "-") return CSS_NAME_START.test(first) || escapes(position)
      const second = selector[position + 1] ?? ""
      return second === "-" || CSS_NAME_START.test(second) || escapes(position + 1)
    }
    /** The name at `position`, which is empty when no character of one is there. */
    const name = (position: number): { readonly end: number; readonly value: string } => {
      let end = position
      let value = ""
      while (end < selector.length) {
        if (escapes(end)) {
          const escaped = escape(end)
          value += escaped.char
          end = escaped.end
        } else if (CSS_NAME.test(selector[end]!)) value += selector[end++]!
        else break
      }
      return { end, value }
    }

    if (char === "/" && selector[index + 1] === "*") {
      const close = selector.indexOf("*/", index + 2)
      return { kind: "comment", value: "", end: close < 0 ? selector.length : close + 2 }
    }
    if (CSS_SPACE.test(char)) return { kind: "space", value: "", end: index + 1 }
    if (char === "\"" || char === "'") {
      // A newline ends a bad string and isn't part of it; one after a backslash continues the string
      let end = index + 1
      while (end < selector.length && selector[end] !== char && selector[end] !== "\n") {
        end = selector[end] !== "\\" ? end + 1 : escapes(end) ? escape(end).end : end + 2
      }
      return { kind: "other", value: "", end: selector[end] === char ? end + 1 : end }
    }
    if (char === "#" || (char === "@" && named(index + 1))) {
      const { end } = name(index + 1)
      return { kind: end === index + 1 ? "delimiter" : "other", value: end === index + 1 ? char : "", end }
    }
    const number = at(CSS_NUMBER, index)
    if (number !== null) {
      const end = index + number[0].length
      return { kind: "other", value: "", end: named(end) ? name(end).end : end }
    }
    if (selector.startsWith("<!--", index)) return { kind: "other", value: "", end: index + 4 }
    if (selector.startsWith("-->", index)) return { kind: "other", value: "", end: index + 3 }
    if (named(index)) {
      const { end, value } = name(index)
      if (selector[end] !== "(") return { kind: "identifier", value, end }
      if (value.toLowerCase() !== "url" || at(CSS_URL_STRING, end + 1) !== null) {
        return { kind: "open", value: ")", end: end + 1 }
      }
      // A URL token, well formed or not, ends at its first `)` that isn't escaped
      let close = end + 1
      while (close < selector.length && selector[close] !== ")") close = escapes(close) ? escape(close).end : close + 1
      return { kind: "other", value: "", end: Math.min(close + 1, selector.length) }
    }
    if (char === "(") return { kind: "open", value: ")", end: index + 1 }
    if (char === "[") return { kind: "open", value: "]", end: index + 1 }
    if (char === "{") return { kind: "open", value: "}", end: index + 1 }
    return { kind: "delimiter", value: char, end: index + 1 }
  }

  /**
   * A selector list that parses, split at its top-level commas, each member into its compounds: `a > b c` is `a`,
   * `>` `b` and ` ` `c`. It is read as CSS Syntax reads it, by tokens: CR LF, CR and form feed are one newline, and
   * NUL is U+FFFD. A function, `(`, `[` or `{` opens a block that only its own closer ends, or the end of the input,
   * and what a block holds stays in its compound, as a combinator inside `:is()` or an attribute value does. A
   * comment joins nothing. A member names `:scope` where one colon, then that identifier, with nothing but comments
   * between them, stand outside `[]` and `{}`, which hold no selector, and where `&` does, which outside a style rule
   * is `:scope`.
   */
  const splitSelector = (source: string): Array<CssMember> => {
    const selector = source.replace(/\r\n?|\f/g, "\n").replace(/\0/g, "�")
    const list: Array<CssMember> = []
    /** What closes each block that is open, the innermost last. */
    const closers: Array<string> = []
    let parts: Array<CssPart> = []
    let compound = ""
    let combinator: CssPart["combinator"] = null
    let colons = 0
    let scope = false
    let start = 0
    const flush = () => {
      if (compound === "") return
      parts.push({ combinator: parts.length === 0 ? null : combinator ?? " ", compound })
      compound = ""
      combinator = null
    }
    const finish = (end: number) => {
      flush()
      list.push({ text: selector.slice(start, end), parts, scope })
      parts = []
      combinator = null
      scope = false
      start = end + 1
    }
    for (let index = 0; index < selector.length;) {
      const { end, kind, value } = cssToken(selector, index)
      const text = selector.slice(index, end)
      if (kind === "comment") {
        // A comment between compounds is dropped; one inside a compound stays there, where it separates nothing
        if (compound !== "") compound += text
        index = end
        continue
      }
      if (
        (kind === "identifier" && colons === 1 && value.toLowerCase() === "scope" ||
          kind === "delimiter" && value === "&") && closers.every((closer) => closer === ")")
      ) scope = true
      colons = kind === "delimiter" && value === ":" ? colons + 1 : 0
      if (kind === "open") {
        closers.push(value)
        compound += text
      } else if (closers.length > 0) {
        if (kind === "delimiter" && value === closers[closers.length - 1]) closers.pop()
        compound += text
      } else if (kind === "space") {
        flush()
        combinator ??= " "
      } else if (kind === "delimiter" && value === ",") {
        finish(index)
      } else if (kind === "delimiter" && (value === ">" || value === "+" || value === "~")) {
        flush()
        combinator = value
      } else {
        compound += text
      }
      index = end
    }
    finish(selector.length)
    return list
  }

  /**
   * The test of a complex selector's compounds over the composed tree, for one query: `>` and the descendant
   * combinator step from a shadow root's top-level element to its host, and `+` and `~` stay among the siblings
   * of one tree. Each compound is tested natively, so what it holds keeps its meaning within one tree. It keeps
   * each element's native match of each compound, and whether the compounds to the left of each one match from
   * each element, so one query tests an element against a compound at most once and visits each element from a
   * compound at most once, whatever the number of candidates. `selector` is the whole one, which an error names.
   */
  const composedMatcher = (parts: ReadonlyArray<CssPart>, selector: string): (element: Element) => boolean => {
    const matched = parts.map(() => new Map<Element, boolean>())
    const reached = parts.map(() => new Map<Element, boolean>())
    const matches = (element: Element, index: number): boolean => {
      const known = matched[index]!.get(element)
      if (known !== undefined) return known
      let result: boolean
      try {
        result = dom.matches(element, parts[index]!.compound)
      } catch (error) {
        throw invalidCss(selector, error)
      }
      matched[index]!.set(element, result)
      return result
    }
    /** Whether `other` matches compound `index` and the compounds to its left match from it. */
    const test = (other: Element, index: number): boolean => matches(other, index) && from(other, index)
    /** Whether the compounds to the left of `index` match from `current`, whether or not it matches `index`. */
    const from = (current: Element, index: number): boolean => {
      if (index === 0) return true
      const memo = reached[index]!
      const known = memo.get(current)
      if (known !== undefined) return known
      const combinator = parts[index]!.combinator
      const next = combinator === "+" || combinator === "~" ? dom.previousElementSibling : composedParent
      if (combinator === ">" || combinator === "+") {
        const other = next(current)
        const result = other !== null && test(other, index - 1)
        memo.set(current, result)
        return result
      }
      // The descendant and `~` combinators hold from an element when they hold from the next one up, or that one
      // matches: walked iteratively until an element whose answer is known, which all the walked ones share
      const walked: Array<Element> = []
      let result = false
      for (let other: Element | null = current; other !== null;) {
        const known = memo.get(other)
        if (known !== undefined) {
          result = known
          break
        }
        walked.push(other)
        other = next(other)
        if (other !== null && test(other, index - 1)) {
          result = true
          break
        }
      }
      for (const element of walked) memo.set(element, result)
      return result
    }
    return (element) => from(element, parts.length - 1)
  }

  /** The detached element a CSS selector is parsed against, so a malformed one fails before any root is searched. */
  let selectorProbe: Element | undefined

  /** The candidates of one query under `scope`, in tree order. */
  const query = (scope: Document | Element, step: Step, shown: FrameShown | undefined): Array<Element> => {
    if (step._tag === "XPath") {
      const found = xpathQuery(scope, step.expression)
      return overlayHost === null && maskHost === null ? found : found.filter((element) => !drawn(element))
    }
    const under = scope === document ? documentElements() : elementsUnder(scope)
    switch (step._tag) {
      case "Css": {
        const roots: Array<Document | Element | ShadowRoot> = [scope]
        const shadow = isElement(scope) ? dom.shadowRoot(scope) : null
        if (shadow !== null) roots.push(shadow)
        for (const element of under) {
          const shadow = dom.shadowRoot(element)
          if (shadow !== null) roots.push(shadow)
        }
        const native = (root: Document | Element | ShadowRoot, selector: string): Array<Element> => {
          let all: NodeListOf<Element>
          try {
            all = isDocument(root)
              ? dom.documentQuerySelectorAll(root, selector)
              : isElement(root)
              ? dom.querySelectorAll(root, selector)
              : root.querySelectorAll(selector)
          } catch (error) {
            throw invalidCss(step.selector, error)
          }
          return nodesOf(all)
        }
        // A member with no combinator matches natively in each root. So does one that names `:scope`, the element
        // a native query runs from, which a compound tested on its own can't say.
        const members = splitSelector(step.selector)
        const simple = members.filter((member) => member.parts.length === 1 || member.scope)
          .map((member) => member.text).join(",")
        const complex = members.filter((member) => member.parts.length > 1 && !member.scope)
        const found = new Set<Element>()
        if (simple !== "") {
          for (const root of roots) for (const element of native(root, simple)) found.add(element)
        }
        for (const member of complex) {
          const matches = composedMatcher(member.parts, step.selector)
          const last = member.parts[member.parts.length - 1]!.compound
          for (const root of roots) {
            for (const element of native(root, last)) if (!found.has(element) && matches(element)) found.add(element)
          }
        }
        return under.filter((element) => found.has(element))
      }
      case "Text": {
        // A slot is transparent here as in the flat tree: what it renders, its assigned nodes or its fallback
        // content, is its parent's text, so the slot itself is never the smallest element that says it. An
        // element scope is a candidate itself, ahead of its descendants: the text it says may be its own.
        const candidates = (isElement(scope) ? [scope, ...under] : under).filter((element) =>
          !(isHTML(element, "slot")) && !inHead(element) && !SKIPPED.has(dom.localName(element))
        )
        const says = (element: Element) => matches(step.matcher, textOfNode(element))
        return candidates.filter((element) => says(element) && !flatChildElements(element).some(says))
      }
      case "Role":
        // An iframe with no box exposes nothing, which the frame's own document may not say: WebKit, and Firefox
        // cross-site, lay it out as if it were shown
        return under.filter((element) =>
          roleOf(element) === step.role &&
          (step.includeHidden || (shown !== "boxless" && !hiddenFromAccessibility(element))) &&
          (step.name === null || matches(step.name, collapse(accessibleName(element, step.includeHidden)))) &&
          (step.description === null ||
            matches(step.description, collapse(accessibleDescription(element, step.includeHidden)))) &&
          (step.level === undefined || levelOf(element) === step.level) &&
          (step.checked === undefined || checkedState(element).state === step.checked) &&
          (step.pressed === undefined || pressedOf(element) === step.pressed) &&
          (step.expanded === undefined || expandedOf(element) === step.expanded) &&
          (step.selected === undefined || selectedOf(element) === step.selected) &&
          (step.disabled === undefined || disabledOf(element) === step.disabled)
        )
      case "Label":
        return under.filter((element) =>
          (labelable(element) || dom.hasAttribute(element, "aria-label") ||
            dom.hasAttribute(element, "aria-labelledby")) &&
          labelTexts(element).some((text) => matches(step.matcher, text))
        )
      case "Placeholder":
        return under.filter((element) =>
          (isHTML(element, "input") || isHTML(element, "textarea")) &&
          attributeMatches(element, "placeholder", step.matcher)
        )
      case "AltText":
        return under.filter((element) =>
          (isHTML(element, "img") || isHTML(element, "area") ||
            (isHTML(element, "input") && element.type === "image")) &&
          attributeMatches(element, "alt", step.matcher)
        )
      case "Title":
        return under.filter((element) => attributeMatches(element, "title", step.matcher))
      case "TestId":
        return under.filter((element) => {
          // The value as written: a test id isn't text, so its whitespace isn't collapsed.
          const value = dom.getAttribute(element, step.attribute)
          return value !== null && rawMatches(step.matcher, value)
        })
      default:
        return []
    }
  }

  const treeOrder = (elements: Iterable<Element>): Array<Element> => {
    const set = new Set(elements)
    return documentElements().filter((element) => set.has(element))
  }

  /** Validate the whole query before searching, including branches whose scope may be empty. */
  const validateSteps = (steps: ReadonlyArray<Step>): void => {
    for (const step of steps) {
      switch (step._tag) {
        case "Role": {
          const supported = {
            level: LEVEL_ROLES,
            checked: CHECKABLE_ROLES,
            pressed: PRESSED_ROLES,
            expanded: EXPANDED_ROLES,
            selected: SELECTED_ROLES
          }
          for (const key of ["level", "checked", "pressed", "expanded", "selected"] as const) {
            const roles = supported[key]
            if (step[key] !== undefined && !roles.has(step.role)) {
              throw {
                invalidSelector: true,
                kind: "role",
                selector: `getByRole(${JSON.stringify(step.role)}, { ${key}: ${step[key]} })`,
                message: `"${key}" is only supported for roles: ${Array.from(roles).sort().join(", ")}`
              } satisfies InvalidSelector
            }
          }
          break
        }
        case "Css":
          // Parsed as written on every resolve, against a detached element, so an empty scope still fails
          try {
            dom.matches(selectorProbe ??= dom.createElement(document, "div"), step.selector)
          } catch (error) {
            throw {
              invalidSelector: true,
              selector: step.selector,
              message: error instanceof Error ? error.message : String(error)
            } satisfies InvalidSelector
          }
          break
        case "XPath":
          // Checked as written on every resolve, from a detached element, so an empty scope still fails and no
          // document is searched to do it. A valid expression stays valid with its leading step read from an element.
          evaluateXPath(xpathProbe ??= dom.createElement(document, "div"), step.expression, step.expression)
          break
        case "Filter":
          if (step.has !== null) validateSteps(step.has)
          if (step.hasNot !== null) validateSteps(step.hasNot)
          break
        case "And":
        case "Or":
          validateSteps(step.other)
          break
        case "Chain":
          validateSteps(step.steps)
          break
      }
    }
  }

  /** The matches of a locator's steps, from the document, judging visibility by the request's `shown`. */
  const resolve = (
    steps: ReadonlyArray<Step>,
    shown: FrameShown | undefined,
    from: ReadonlyArray<Document | Element> = [document]
  ): Array<Element> => {
    validateSteps(steps)
    let current: ReadonlyArray<Document | Element> = from
    for (const step of steps) {
      switch (step._tag) {
        case "First":
        case "Last":
        case "Nth": {
          const index = step._tag === "First" ? 0 : step._tag === "Last" ? current.length - 1 : step.index
          current = index >= 0 && index < current.length ? [current[index]!] : []
          break
        }
        case "Filter": {
          current = current.filter((scope) => {
            if (!(isElement(scope))) return false
            if (step.hasText !== null && !matches(step.hasText, textOfNode(scope))) return false
            if (step.hasNotText !== null && matches(step.hasNotText, textOfNode(scope))) return false
            if (step.has !== null && resolve(step.has, shown, [scope]).length === 0) return false
            if (step.hasNot !== null && resolve(step.hasNot, shown, [scope]).length > 0) return false
            if (step.visible !== null && visible(scope, shown) !== step.visible) return false
            return true
          })
          break
        }
        // Both operands start where this chain started: the document, or the match a `Chain` runs from
        case "And": {
          const other = new Set(resolve(step.other, shown, from))
          current = current.filter((element) => isElement(element) && other.has(element))
          break
        }
        case "Or":
          current = treeOrder([
            ...current.filter((scope): scope is Element => isElement(scope)),
            ...resolve(step.other, shown, from)
          ])
          break
        case "Chain": {
          const found = new Set<Element>()
          for (const scope of current) for (const element of resolve(step.steps, shown, [scope])) found.add(element)
          current = current.length === 1 ? Array.from(found) : treeOrder(found)
          break
        }
        case "Ref":
          current = [byRef(step)]
          break
        default: {
          const found = new Set<Element>()
          for (const scope of current) for (const element of query(scope, step, shown)) found.add(element)
          current = current.length === 1 ? Array.from(found) : treeOrder(found)
        }
      }
    }
    return current.filter((scope): scope is Element => isElement(scope))
  }

  // Actionability
  /** An element's text for a description: as `textOf`, but with no field's content, which may be private. */
  const describedText = (node: Node): string =>
    dom.nodeType(node) === TEXT_NODE
      ? dom.nodeValue(node) ?? ""
      : !(isElement(node)) || SKIPPED.has(dom.localName(node)) || fieldOf(node)
      ? ""
      : buttonLikeInput(node)
      ? node.value
      : flatChildNodes(node).map(describedText).join("")

  /**
   * A short description of an element for errors: `button#buy.primary "Add to cart"`. Its text leaves out what a
   * field holds, such as a textarea's or an editable element's content, whatever the capture policy: a field, or
   * an element inside one, is described with no text.
   */
  const describe = (element: Element): string => {
    let out = dom.localName(element)
    if (dom.id(element) !== "") out += `#${dom.id(element)}`
    for (const name of tokensOf(dom.classList(element)).slice(0, 2)) out += `.${name}`
    const text = withinField(element) ? "" : collapse(describedText(element))
    if (text !== "") out += ` "${text.length > 40 ? `${text.slice(0, 40)}…` : text}"`
    return out
  }

  /**
   * The roles that support `aria-disabled` in ARIA 1.2: the widget roles, `application`, `group` and their
   * subclasses. On an element of any other role, such as a heading or plain text, `aria-disabled` has no effect.
   */
  const ARIA_DISABLED_ROLES = new Set([
    "application",
    "button",
    "checkbox",
    "columnheader",
    "combobox",
    "grid",
    "gridcell",
    "group",
    "link",
    "listbox",
    "menu",
    "menubar",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "radiogroup",
    "row",
    "rowheader",
    "scrollbar",
    "searchbox",
    "separator",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "tablist",
    "textbox",
    "toolbar",
    "tree",
    "treegrid",
    "treeitem"
  ])

  /**
   * `aria-disabled="true"` on an element whose role supports it, or on a flat-tree ancestor of one, so a slotted
   * element inherits its slot's. A nearer `aria-disabled="false"` doesn't re-enable a descendant of a disabled one.
   */
  const ariaDisabled = (element: Element): boolean => {
    if (!ARIA_DISABLED_ROLES.has(roleOf(element) ?? "")) return false
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      if (dom.getAttribute(current, "aria-disabled") === "true") return true
    }
    return false
  }

  const enabled = (element: Element): boolean => {
    if (dom.matches(element, ":disabled")) return false
    return !ariaDisabled(element)
  }

  const disabledOf = (element: Element): boolean => {
    if (ariaDisabled(element)) return true
    const native = isHTML(element, "button") || isHTML(element, "input") ||
      isHTML(element, "select") || isHTML(element, "textarea") ||
      isHTML(element, "option") || isHTML(element, "optgroup") ||
      isHTML(element, "fieldset")
    if (!native) return false
    if (dom.hasAttribute(element, "disabled")) return true
    if (isHTML(element, "option") && dom.closest(element, "optgroup[disabled]") !== null) return true
    // Role filters use explicit native rules: :disabled differs between browsers for options and optgroups.
    const fieldset = dom.closest(element, "fieldset[disabled]")
    if (fieldset === null) return false
    const legend = elementsOf(dom.children(fieldset)).find((child) => isHTML(child, "legend"))
    return legend === undefined || !dom.contains(legend, element)
  }

  /** Text inputs whose value is typed; the other input types have it set. */
  const TYPED_TYPES = ["text", "search", "email", "password", "tel", "url", "number"]
  const TYPED = new Set(TYPED_TYPES)

  const typed = (element: Element): element is HTMLInputElement | HTMLTextAreaElement =>
    isHTML(element, "textarea") ||
    (isHTML(element, "input") && TYPED.has(element.type))

  // Lists to spread and sets to look in: spreading a set as the engine loads fails on a page that removed `Set`
  const DATE_TYPES = ["date", "datetime-local", "month", "week", "time"]
  const DATES = new Set(DATE_TYPES)
  const dateInput = (element: Element): element is HTMLInputElement =>
    isHTML(element, "input") && DATES.has(element.type)

  const SET = new Set([...DATE_TYPES, "color", "range"])

  /** Input types the readonly attribute applies to; it doesn't stop a color or range input changing. */
  const READONLY_APPLIES = new Set([...TYPED_TYPES, ...DATE_TYPES])

  const settable = (element: Element): element is HTMLInputElement => isHTML(element, "input") && SET.has(element.type)

  const invalidNumberFill = (element: Element, value: string): boolean =>
    isHTML(element, "input") && element.type === "number" && value !== "" &&
    (!/^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value) ||
      !Number.isFinite(Number(value)))

  // Validate on a detached copy so refusal never writes the live input. Keep constraints and the
  // value attribute, which can supply a range's step base. Both sides of focus use this same rule.
  const fillCandidate = (element: HTMLInputElement, value: string): HTMLInputElement | undefined => {
    if (!settable(element)) return undefined
    const candidate = element.cloneNode(false) as HTMLInputElement
    candidate.value = value
    const accepted = element.type === "range"
      ? /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(value) &&
        Number.isFinite(Number(value)) && candidate.valueAsNumber === Number(value)
      : element.type === "color"
      ? candidate.value === value.toLowerCase()
      : candidate.value !== "" || value === ""
    return accepted ? candidate : undefined
  }

  const contentEditable = (element: Element): element is HTMLElement =>
    isHTMLElement(element) && dom.isContentEditable(element)

  /** Whether an element's kind takes input at all, whatever its state. */
  const editableKind = (element: Element): boolean => typed(element) || settable(element) || contentEditable(element)

  /** The Editable predicate: enabled, not read-only, and an editable kind (CONCEPTS.md §8). */
  const readOnly = (element: Element): boolean =>
    (isHTML(element, "textarea") && element.readOnly) ||
    (isHTML(element, "input") && READONLY_APPLIES.has(element.type) && element.readOnly) ||
    dom.getAttribute(element, "aria-readonly") === "true"

  const CHECKABLE_ROLES = new Set([
    "checkbox",
    "radio",
    "switch",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "treeitem"
  ])

  /** One read for queries and actions; actions retain their boolean view of mixed state. */
  const checkedState = (element: Element): {
    readonly state: boolean | "mixed" | null
    readonly checked: boolean | null
  } => {
    if (isHTML(element, "input") && (element.type === "checkbox" || element.type === "radio")) {
      return { state: element.indeterminate ? "mixed" : element.checked, checked: element.checked }
    }
    const role = roleOf(element)
    if (role === null || !CHECKABLE_ROLES.has(role)) return { state: null, checked: null }
    const attribute = dom.getAttribute(element, "aria-checked")
    const token = attribute === null ? undefined : asciiLowercase(attribute)
    if (token === "true") return { state: true, checked: true }
    if (token === "false") return { state: false, checked: false }
    if (token === "mixed") {
      return {
        state: role === "radio" || role === "menuitemradio" || role === "switch" ? false : "mixed",
        checked: false
      }
    }
    // An absent or unrecognized value is unchecked on every checkable role, so check clicks and then verifies
    return { state: false, checked: false }
  }

  const checkedOf = (element: Element): boolean | null => checkedState(element).checked

  const PRESSED_ROLES = new Set(["button"])
  const LEVEL_ROLES = new Set(["heading", "listitem", "row", "treeitem"])
  const SELECTED_ROLES = new Set(["gridcell", "option", "row", "tab", "rowheader", "columnheader", "treeitem"])
  const EXPANDED_ROLES = new Set([
    "application",
    "button",
    "checkbox",
    "combobox",
    "gridcell",
    "link",
    "listbox",
    "menuitem",
    "row",
    "rowheader",
    "tab",
    "treeitem",
    "columnheader",
    "menuitemcheckbox",
    "menuitemradio",
    "switch"
  ])

  const levelOf = (element: Element): number => {
    if (/^h[1-6]$/.test(dom.localName(element))) return Number(dom.localName(element).slice(1))
    if (!LEVEL_ROLES.has(roleOf(element) ?? "")) return 0
    const value = Number(dom.getAttribute(element, "aria-level"))
    return Number.isInteger(value) && value >= 1 ? value : 0
  }

  const pressedOf = (element: Element): boolean | "mixed" => {
    if (!PRESSED_ROLES.has(roleOf(element) ?? "")) return false
    const value = dom.getAttribute(element, "aria-pressed")?.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    return value === "mixed" ? "mixed" : value === "true"
  }

  const expandedOf = (element: Element): boolean | undefined => {
    if (isHTML(element, "details")) return element.open
    if (!EXPANDED_ROLES.has(roleOf(element) ?? "")) return undefined
    const value = dom.getAttribute(element, "aria-expanded")?.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    return value === undefined ? undefined : value === "true"
  }

  const selectedOf = (element: Element): boolean => {
    if (isHTML(element, "option")) return element.selected
    return SELECTED_ROLES.has(roleOf(element) ?? "") &&
      dom.getAttribute(element, "aria-selected")?.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) === "true"
  }

  const LABEL_WIDGET_ROLES = new Set([
    "button",
    "checkbox",
    "combobox",
    "grid",
    "gridcell",
    "link",
    "listbox",
    "menu",
    "menubar",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "radio",
    "radiogroup",
    "scrollbar",
    "searchbox",
    "separator",
    "slider",
    "spinbutton",
    "switch",
    "tab",
    "tablist",
    "textbox",
    "tree",
    "treegrid",
    "treeitem"
  ])

  const interactiveLabelDescendant = (element: Element): boolean => {
    const role = roleOf(element)
    return dom.matches(
      element,
      "button, input, select, textarea, details, summary, iframe, frame, embed, object, img[usemap], audio[controls], video[controls]"
    ) || linked(element) || contentEditable(element) || (role !== null && LABEL_WIDGET_ROLES.has(role))
  }

  const enclosingLabel = (element: Element): HTMLLabelElement | null => {
    let label: Element | null = element
    while (label !== null && !(isHTML(label, "label"))) label = dom.parentElement(label)
    return label
  }

  const CONTROL = "button, [role=button], [role=checkbox], [role=radio]"

  const standsForItself = (element: Element): boolean =>
    dom.matches(element, "input, textarea, select") || contentEditable(element)

  // Selection takes the text of the control an element is in, found among its DOM ancestors. Fields and editable
  // content stand for themselves.
  const enclosingControl = (element: Element): Element =>
    standsForItself(element) ? element : dom.closest(element, CONTROL) ?? element

  // The browser delivers no click to a disabled button's subtree on the flat tree, so Enabled climbs it: through
  // assigned slots and out of shadow roots. Fields and editable content stand for themselves.
  const flatEnclosingControl = (element: Element): Element => {
    if (standsForItself(element)) return element
    for (
      let current: Element | null = element;
      current !== null;
      current = dom.assignedSlot(current) ?? composedParent(current)
    ) {
      if (dom.matches(current, CONTROL)) return current
    }
    return element
  }

  // The element whose state a read and a form action use: a label stands for its control. Fields, links, buttons,
  // ARIA buttons, checkboxes and radios, and editable content stand for themselves; anything else in a label stands
  // for the label's control.
  const controlTarget = (element: Element): Element => {
    let target = enclosingControl(element)
    if (
      !dom.matches(
        target,
        "a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=radio]"
      ) &&
      !contentEditable(target)
    ) {
      target = enclosingLabel(target)?.control ?? target
    }
    return target
  }

  const enabledHere = (element: Element): boolean => enabled(element) && enabled(flatEnclosingControl(element))

  // Enabled as a user sees it: an element is enabled only when it, its enclosing control, and the control a label
  // stands for all are, so a span inside a disabled button is disabled, a label of a disabled input is disabled, and a
  // disabled option stays disabled whatever encloses its select
  const enabledControl = (element: Element): boolean => {
    const control = controlTarget(element)
    return enabledHere(element) && (control === element || enabledHere(control))
  }

  /** The Editable predicate on the control an element stands for: an editable kind, enabled and not read-only. */
  const editableControl = (element: Element): boolean => {
    const control = controlTarget(element)
    return editableKind(control) && enabled(control) && !readOnly(control)
  }

  // An ARIA checkable label keeps its own state; another label stands for its control
  const checkedTarget = (element: Element): Element => checkedOf(element) === null ? controlTarget(element) : element

  /** Association stays in the DOM; slots can add refusals without choosing another label. */
  const checkableForAction = (element: Element): Element | null => {
    const own = checkedOf(element)
    if (own !== null) return element
    const label = enclosingLabel(element)
    if (label === null || label.control === null) return null
    for (
      let ancestor: Element | null = element;
      ancestor !== null && ancestor !== label;
      ancestor = dom.parentElement(ancestor)
    ) {
      if (interactiveLabelDescendant(ancestor)) return null
    }
    for (
      let ancestor: Element | null = element;
      ancestor !== null && ancestor !== label;
      ancestor = flatParent(ancestor)
    ) {
      if (interactiveLabelDescendant(ancestor)) return null
    }
    return checkedOf(label.control) === null ? null : label.control
  }

  /** The element with focus, through open shadow roots. */
  const deepActive = (): Element | null => {
    let active: Element | null = dom.activeElement(document)
    for (let shadow = active === null ? null : dom.shadowRoot(active); shadow?.activeElement;) {
      active = shadow.activeElement
      shadow = dom.shadowRoot(active)
    }
    return active
  }
  /**
   * Who has the focus instead of the element, where input sent to the focused element would miss it, or `null` when
   * it would reach it: the element, an element inside it, or the editing host or design-mode document it edits in.
   */
  const focusMiss = (element: Element, shown: FrameShown | undefined): string | null => {
    // An invisible, inert, or disabled element loses the focus at the browser's next rendering update, which may come
    // before or after the input does. An element with no box, or a zero-size one, isn't among them: one with no box
    // can't take the focus, which the comparison below finds, and a zero-size one keeps it and takes input
    clearTreeCaches()
    const visibility = getComputedStyle(element).visibility
    if (
      visibility === "hidden" || visibility === "collapse" || inertReason(element, shown) !== null ||
      element.matches(":disabled")
    ) {
      return "no element, since an invisible, inert, or disabled element can't keep the focus"
    }
    return focusElsewhere(element)
  }
  /** Whether no element in particular has the document's focus, so its keys go to the body or the root element. */
  const nothingFocused = (): boolean => {
    const active = deepActive()
    return active === null || active === dom.body(document) || active === dom.documentElement(document)
  }
  /** `focusMiss` by where the focus is now alone, whatever the element's state. */
  const focusElsewhere = (element: Element): string | null => {
    const active = deepActive()
    if (active === null) return "nothing"
    if (flatContains(element, active)) return null
    if (flatContains(active, element) && isHTMLElement(active) && dom.isContentEditable(active)) return null
    if (
      dom.designMode(document) === "on" && (active === dom.body(document) || active === dom.documentElement(document))
    ) {
      return null
    }
    return describe(active)
  }
  const focusMissed = (element: Element, active: string): Response => ({
    _tag: "Final",
    final: {
      _tag: "WrongElement",
      expected: "the focus on the element",
      element: active,
      hint: `${describe(element)} didn't keep the focus, so input would reach ${active} instead; nothing was sent`
    }
  })

  const valueOf = (element: Element): string | null =>
    isHTML(element, "input") || isHTML(element, "textarea") ||
      isHTML(element, "select")
      ? element.value
      : null

  /**
   * The element that must receive the pointer for an action on `element`: its nearest enclosing button or link in
   * the flat tree, through shadow roots and slots, itself included, since the browser hands a click on a
   * pointer-events: none descendant to it. A form field or an editable element must receive the pointer itself.
   */
  const pointerRecipient = (element: Element): Element => {
    if (
      dom.matches(element, "input, textarea, select") ||
      (isHTMLElement(element) && dom.isContentEditable(element))
    ) return element
    for (let current: Element | null = element; current !== null; current = flatParent(current)) {
      if (dom.matches(current, "button, [role=button], a, [role=link]")) return current
    }
    return element
  }

  const missed = (element: Element, hit: Element | null): NotReady =>
    getComputedStyle(element).pointerEvents === "none"
      ? { _tag: "NoPointerEvents", element: describe(element) }
      : { _tag: "Covered", by: hit === null ? "nothing at that point" : describe(hit) }

  /**
   * Why the pointer check missed at a point. With the inViewport check off, the element wasn't scrolled to put the
   * point in view, though an iframe on the way may have been, and a hit test finds nothing outside the viewport, so
   * such a point is reported as outside it rather than covered.
   */
  const missedAt = (
    element: Element,
    hit: Element | null,
    point: { readonly x: number; readonly y: number },
    clip: Clip | undefined,
    checksViewport: boolean
  ): NotReady => {
    const reason = missed(element, hit)
    return reason._tag === "Covered" && !checksViewport && !insideBounds(point, viewportBounds(clip))
      ? { _tag: "OutsideViewport", unscrolled: true }
      : reason
  }

  const inertReason = (element: Element, shown: FrameShown | undefined): NotReady | null => {
    const by = inertAncestor(element)
    const modal = blockingModal(element)
    if (by !== null) {
      // The dialog to name: the topmost modal one, or a rendered `aria-modal` dialog outside the target that isn't
      // inert itself, in shadow roots too
      const dialog = modal ??
        documentElements().find((d) =>
          dom.matches(d, "[role=dialog][aria-modal=true],[role=alertdialog][aria-modal=true]") &&
          !flatContains(d, element) && inertAncestor(d) === null && visible(d, shown)
        )
      return { _tag: "Inert", by: describe(by), dialog: dialog && describe(dialog) }
    }
    return modal !== null ? { _tag: "BlockedByModal", dialog: describe(modal) } : null
  }

  /**
   * `inertReason` for an action's readiness. With an iframe on the way inert, the element is too, whatever its own
   * document says: the answer is an `Inert` that names nothing, which the caller replaces with the iframe's reason.
   */
  const actionInert = (
    element: Element,
    shown: FrameShown | undefined,
    frameInert: boolean | undefined
  ): NotReady | null => frameInert === true ? { _tag: "Inert", by: "" } : inertReason(element, shown)

  /** Geometric bounds only; the browser's hit test determines whether ancestors or overlays block a centre. */
  const viewportBounds = (inherited?: Clip): Clip => ({
    left: Math.max(0, inherited?.left ?? 0),
    top: Math.max(0, inherited?.top ?? 0),
    right: Math.min(innerWidth, inherited?.right ?? innerWidth),
    bottom: Math.min(innerHeight, inherited?.bottom ?? innerHeight)
  })

  /** Whether a point lies inside bounds, half-open: a point on the right or bottom edge is outside them. */
  const insideBounds = (point: { readonly x: number; readonly y: number }, bounds: Clip): boolean =>
    point.x >= bounds.left && point.x < bounds.right && point.y >= bounds.top && point.y < bounds.bottom

  /** Whether an element has no box of its own: with `display: contents`, its children take its place. */
  const boxless = (element: Element): boolean => getComputedStyle(element).display === "contents"

  /**
   * What a `display: contents` element renders in its place: its flat-tree children that have a box, and its text,
   * through the `display: contents` elements and slots among them.
   */
  const contentsOf = (element: Element, out: Array<Element | Text> = []): Array<Element | Text> => {
    for (const child of flatChildNodes(element)) {
      if (isElement(child)) {
        if (boxless(child)) contentsOf(child, out)
        else out.push(child)
      } else if (isText(child)) out.push(child)
    }
    return out
  }

  /** A text node's line boxes that take up space. */
  const textRects = (node: Text): Array<DOMRect> => {
    const range = dom.createRange(document)
    dom.rangeSelectNodeContents(range, node)
    return rectsOf(dom.rangeGetClientRects(range)).filter((rect) => rect.width > 0 && rect.height > 0)
  }

  /**
   * A piece's rects that take up space. A piece counts only with a positive area, so an empty child is never what
   * an element renders; the bounds read in `geometry.ts` follows the same rule.
   */
  const pieceRects = (piece: Element | Text): Array<DOMRect> =>
    isText(piece)
      ? textRects(piece)
      : rectsOf(dom.getClientRects(piece)).filter((rect) => rect.width > 0 && rect.height > 0)

  /** The nearest flat-tree ancestor with a box: the element whose box holds a `display: contents` element's text. */
  const holderOf = (element: Element): Element | null => {
    for (let ancestor = flatParent(element); ancestor !== null; ancestor = flatParent(ancestor)) {
      if (!boxless(ancestor)) return ancestor
    }
    return null
  }

  /**
   * The rects an element renders, in viewport coordinates. An element with `display: contents` has no box, so its
   * rects are those of what it renders: its children's boxes and its text's line boxes.
   */
  const clientRects = (element: Element): Array<DOMRect> =>
    boxless(element) ? contentsOf(element).flatMap(pieceRects) : rectsOf(dom.getClientRects(element))

  const union = (rects: ReadonlyArray<Clip>): Clip | null =>
    rects.length === 0 ? null : {
      left: Math.min(...rects.map((rect) => rect.left)),
      top: Math.min(...rects.map((rect) => rect.top)),
      right: Math.max(...rects.map((rect) => rect.right)),
      bottom: Math.max(...rects.map((rect) => rect.bottom))
    }

  /**
   * An element's bounding rect, as `getBoundingClientRect` gives it for an element with a box, and for one with
   * `display: contents` the union of what it renders, or an empty rect at the origin when it renders nothing.
   */
  const boundingRect = (element: Element): {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly left: number
    readonly top: number
    readonly right: number
    readonly bottom: number
  } => {
    const bounds = boxless(element) ? union(clientRects(element)) : null
    if (bounds === null) return dom.getBoundingClientRect(element)
    return {
      x: bounds.left,
      y: bounds.top,
      width: bounds.right - bounds.left,
      height: bounds.bottom - bounds.top,
      left: bounds.left,
      top: bounds.top,
      right: bounds.right,
      bottom: bounds.bottom
    }
  }

  /** An ancestor that clips its content and has content past its scrollport, so scrolling can reveal it. */
  const scrolls = (ancestor: Element): boolean => {
    const style = getComputedStyle(ancestor)
    return (/^(auto|scroll|hidden)$/.test(style.overflowX) && dom.scrollWidth(ancestor) > dom.clientWidth(ancestor)) ||
      (/^(auto|scroll|hidden)$/.test(style.overflowY) && dom.scrollHeight(ancestor) > dom.clientHeight(ancestor))
  }

  const intersect = (rect: Clip, bounds: Clip): Clip | null => {
    const left = Math.max(bounds.left, rect.left)
    const top = Math.max(bounds.top, rect.top)
    const right = Math.min(bounds.right, rect.right)
    const bottom = Math.min(bounds.bottom, rect.bottom)
    return right > left && bottom > top ? { left, top, right, bottom } : null
  }

  /**
   * How an element clips its own content: its padding box, on each axis whose `overflow` isn't `visible`, from its
   * bounding rect and the scale its transforms give it. This is the one clip of a `display: contents` element's text
   * that no intersection observer measures: an observer clips its target by its ancestors, never by itself.
   */
  const ownClip = (holder: Element): Clip | null => {
    const style = getComputedStyle(holder)
    const clipsX = style.overflowX !== "visible", clipsY = style.overflowY !== "visible"
    if (!clipsX && !clipsY) return null
    const box = dom.getBoundingClientRect(holder)
    const width = isHTMLElement(holder) ? dom.offsetWidth(holder) : 0
    const height = isHTMLElement(holder) ? dom.offsetHeight(holder) : 0
    const scaleX = width > 0 ? box.width / width : 1
    const scaleY = height > 0 ? box.height / height : 1
    const left = box.left + dom.clientLeft(holder) * scaleX
    const top = box.top + dom.clientTop(holder) * scaleY
    return {
      left: clipsX ? left : -Infinity,
      top: clipsY ? top : -Infinity,
      right: clipsX ? left + dom.clientWidth(holder) * scaleX : Infinity,
      bottom: clipsY ? top + dom.clientHeight(holder) * scaleY : Infinity
    }
  }

  /**
   * Observes what a `display: contents` element renders, which an intersection observer can't observe as one: each
   * child with a box is observed itself, and its text through the element that holds it, which is also observed.
   * Once every target has an entry, `report` gets the parts the browser shows and all the rects. A child's part is
   * its intersection. Text inside its holder's box keeps what the holder's intersection keeps of it, within the
   * holder's own clip (left out with `expandOwn` when the holder scrolls); text past that box, which its holder
   * doesn't clip, is kept within the viewport, and only while the holder intersects. Under a `clip-path` on the
   * holder, a part counts only where the hit test finds the holder at its centre, which a `pointer-events: none`
   * holder fails.
   */
  const observeContents = (
    element: Element,
    init: IntersectionObserverInit,
    expandOwn: boolean,
    report: (shown: Array<Clip>, whole: Array<Clip>) => void
  ): IntersectionObserver => {
    const pieces = contentsOf(element).filter((piece) => pieceRects(piece).length > 0)
    const holder = holderOf(element)
    const targets = new Set<Element>()
    for (const piece of pieces) {
      if (isElement(piece)) targets.add(piece)
      else if (holder !== null) targets.add(holder)
    }
    const entries = new Map<Element, IntersectionObserverEntry>()
    const measure = () => {
      const shown: Array<Clip> = []
      const whole: Array<Clip> = []
      for (const piece of pieces) {
        const rects = pieceRects(piece)
        whole.push(...rects)
        const entry = entries.get(isElement(piece) ? piece : holder!)
        if (entry === undefined || !entry.isIntersecting) continue
        if (isElement(piece)) {
          const part = entry.intersectionRect
          if (part.width > 0 && part.height > 0) shown.push(part)
          continue
        }
        const clip = expandOwn && scrolls(holder!) ? null : ownClip(holder!)
        // Firefox's and WebKit's observers don't clip a target by its own `clip-path`, which clips its content too;
        // the browser's hit test does, so a part counts only where it finds the holder
        const clipPath = getComputedStyle(holder!).clipPath !== "none"
        const root = dom.getRootNode(holder!) as Document | ShadowRoot
        const box = entry.boundingClientRect
        for (const rect of rects) {
          const part = clip === null ? rect : intersect(rect, clip)
          if (part === null) continue
          const inside = part.left >= box.left - 0.5 && part.right <= box.right + 0.5 &&
            part.top >= box.top - 0.5 && part.bottom <= box.bottom + 0.5
          const kept = intersect(part, inside ? entry.intersectionRect : viewportBounds())
          if (kept === null) continue
          if (clipPath) {
            const x = (kept.left + kept.right) / 2, y = (kept.top + kept.bottom) / 2
            const hits = isDocument(root)
              ? dom.elementsFromPoint(root, x, y)
              : dom.shadowElementsFromPoint(root, x, y)
            if (!hits.some((hit) => flatContains(holder!, hit))) continue
          }
          shown.push(kept)
        }
      }
      report(shown, whole)
    }
    const observer = intersections.create((list) => {
      for (const entry of list) entries.set(entry.target, entry)
      if (entries.size === targets.size) measure()
    }, init)
    for (const target of targets) intersections.observe(observer, target)
    if (targets.size === 0) Promise.resolve().then(measure)
    return observer
  }

  type Point = readonly [number, number]

  /** The part of a convex polygon where `side` isn't negative, for a `side` that is linear in the point. */
  const clipPolygon = (polygon: ReadonlyArray<Point>, side: (point: Point) => number): ReadonlyArray<Point> =>
    polygon.flatMap((from, index) => {
      const to = polygon[(index + 1) % polygon.length]!
      const a = side(from), b = side(to)
      const kept: Array<Point> = a >= 0 ? [from] : []
      if ((a >= 0) !== (b >= 0)) {
        const t = a / (a - b)
        kept.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t])
      }
      return kept
    })

  /** How far inside each edge of a convex polygon a point is, negative outside it, whichever way the polygon goes. */
  const insideEdges = (polygon: ReadonlyArray<Point>, [x, y]: Point): Array<number> => {
    const area = polygon.reduce((sum, [fromX, fromY], index) => {
      const [toX, toY] = polygon[(index + 1) % polygon.length]!
      return sum + fromX * toY - toX * fromY
    }, 0)
    const way = area < 0 ? -1 : 1
    return polygon.flatMap(([fromX, fromY], index) => {
      const [toX, toY] = polygon[(index + 1) % polygon.length]!
      const length = Math.hypot(toX - fromX, toY - fromY)
      return length < 1e-6 ? [] : [way * ((toX - fromX) * (y - fromY) - (toY - fromY) * (x - fromX)) / length]
    })
  }

  const mean = (points: ReadonlyArray<Point>): Point => {
    const [x, y] = points.reduce(([sumX, sumY], [px, py]) => [sumX + px, sumY + py] as const, [0, 0] as const)
    return [x / points.length, y / points.length]
  }

  type Alignment = "start" | "center" | "end"

  /** The distance to move along one axis so `[min, max]` sits at `alignment` within `[from, to]`. */
  const alignBy = (min: number, max: number, from: number, to: number, alignment: Alignment): number =>
    alignment === "start" ? min - from : alignment === "end" ? max - to : (min + max) / 2 - (from + to) / 2

  /** A 2D linear map `[a, b, c, d]`, which takes `(x, y)` to `(ax + cy, bx + dy)`. */
  type Linear = readonly [number, number, number, number]

  const compose = ([a, b, c, d]: Linear, [e, f, g, h]: Linear): Linear => [
    a * e + c * f,
    b * e + d * f,
    a * g + c * h,
    b * g + d * h
  ]

  /**
   * The 2D part of what an element's `rotate`, `scale` and `transform` do to what it draws: nothing with
   * `display: contents`, which has no box to transform, or on a plain inline box, which CSS doesn't transform, though
   * a browser can still report one for either. A plain inline box is an HTML element with `display: inline` and no
   * client size: Firefox also reports `inline` for a button and for SVG elements, whose transforms are drawn.
   */
  const linearOf = (element: Element): Linear => {
    const { display, rotate, scale, transform } = getComputedStyle(element)
    let map: Linear = [1, 0, 0, 1]
    if (display === "contents") return map
    if (
      display === "inline" && isHTMLElement(element) && dom.clientWidth(element) === 0 &&
      dom.clientHeight(element) === 0
    ) return map
    if (transform !== "none") {
      const values = transform.slice(transform.indexOf("(") + 1, -1).split(",").map(Number)
      const second = transform.startsWith("matrix3d") ? 4 : 2
      map = [values[0]!, values[1]!, values[second]!, values[second + 1]!]
    }
    if (scale !== "none") {
      const [x, y] = scale.split(" ").map(Number)
      map = compose([x!, 0, 0, y ?? x!], map)
    }
    if (rotate !== "none") {
      // An angle alone, or after the `z` axis or its vector; a turn about another axis is left out
      const parts = rotate.split(" ")
      if (parts.length === 1 || parts[0] === "z" || (parts.length === 4 && parts[0] === "0" && parts[1] === "0")) {
        const angle = parseFloat(parts[parts.length - 1]!) * Math.PI / 180 * (parts[2] === "-1" ? -1 : 1)
        map = compose([Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle)], map)
      }
    }
    return map
  }

  /**
   * The viewport pixels per pixel along the axis of a scroller that can't be measured, from the transforms on it and
   * around it, scaled to match the measured one. Where they don't agree with the measurement, as under a 3D
   * transform, or the two axes don't give the scroller's drawn bounding rect from its `width` and `height`, as where
   * a computed transform isn't drawn, it is taken a quarter turn from the measured axis. An error in the axis
   * misplaces content along the direction the scroller scrolls, so the rect may be off by no more than a share of its
   * drawn length that way: a share of each side of the rect would let a long, low box be wrong by more than its
   * height.
   */
  const otherAxis = (
    scroller: Element,
    measured: readonly [number, number],
    horizontal: boolean,
    rect: DOMRect,
    width: number,
    height: number
  ): readonly [number, number] => {
    let map: Linear = [1, 0, 0, 1]
    for (let node: Element | null = scroller; node !== null; node = flatParent(node)) {
      map = compose(linearOf(node), map)
    }
    const [x, y] = [[map[0], map[1]], [map[2], map[3]]]
    const [same, other] = horizontal ? [x!, y!] : [y!, x!]
    const scale = Math.hypot(...measured) / Math.hypot(same[0]!, same[1]!)
    if (Math.hypot(same[0]! * scale - measured[0], same[1]! * scale - measured[1]) < 0.02 * Math.hypot(...measured)) {
      const axis = [other[0]! * scale, other[1]! * scale] as const
      const [across, down] = horizontal ? [measured, axis] : [axis, measured]
      // An affine transform draws the box's bounding rect this wide and high
      const tolerance = Math.hypot(...measured) * Math.max(1, 0.02 * (horizontal ? width : height))
      const fits = (drawn: number, i: 0 | 1) =>
        Math.abs(Math.abs(across[i]) * width + Math.abs(down[i]) * height - drawn) <= tolerance
      if (fits(rect.width, 0) && fits(rect.height, 1)) return axis
    }
    return horizontal ? [-measured[1], measured[0]] : [measured[1], -measured[0]]
  }

  /**
   * A scroller's scrollport as drawn, measured from what `read` sees move: each axis it can scroll is scrolled a step,
   * and how far the reading moved gives that axis in viewport pixels, whatever rotates, skews, scales or mirrors the
   * scroller. `local` solves a viewport point's place from the scrollport's centre, in the scrollport's own
   * coordinates, and `viewport` the other way. With one axis to scroll, the other comes from the transforms
   * (`otherAxis`). An axis in `known` isn't stepped. Without `known` the scroller is left where the steps took it; with
   * it, each step is scrolled back. `null` when neither axis is known or moves.
   */
  const scrollportOf = (
    scroller: Element,
    read: () => readonly [number, number] | null,
    known?: { readonly x?: readonly [number, number]; readonly y?: readonly [number, number] }
  ) => {
    const scrolled = (horizontal: boolean) => horizontal ? dom.scrollLeft(scroller) : dom.scrollTop(scroller)
    // The viewport pixels the content moves per pixel of its own coordinates along one axis, measured by a step
    const axis = (horizontal: boolean): readonly [number, number] | null => {
      const range = horizontal
        ? dom.scrollWidth(scroller) - dom.clientWidth(scroller)
        : dom.scrollHeight(scroller) - dom.clientHeight(scroller)
      if (range < 1) return null
      const step = Math.min(100, range)
      const probe = (delta: number): readonly [number, number] | null => {
        const at = scrolled(horizontal)
        const before = read()
        if (before === null) return null
        dom.scrollBy(scroller, horizontal ? { left: delta, behavior: "instant" } : { top: delta, behavior: "instant" })
        const moved = scrolled(horizontal) - at
        const after = read()
        // Scrolling back by the distance moved, not to the offset read, which a browser can report rounded
        if (known !== undefined && moved !== 0) {
          dom.scrollBy(
            scroller,
            horizontal ? { left: -moved, behavior: "instant" } : { top: -moved, behavior: "instant" }
          )
        }
        if (Math.abs(moved) < 0.5 || after === null) return null
        // Scrolling moves the content back along its axis
        return [(before[0] - after[0]) / moved, (before[1] - after[1]) / moved]
      }
      return probe(step) ?? probe(-step)
    }
    const x = known?.x ?? axis(true), y = known?.y ?? axis(false)
    if (x === null && y === null) return null
    const width = dom.clientWidth(scroller), height = dom.clientHeight(scroller)
    // An affine transform keeps the box's centre at its bounding rect's; the scrollport's is off it by the borders
    // and scrollbars
    const box = dom.getBoundingClientRect(scroller)
    const outerWidth = isHTMLElement(scroller) ? dom.offsetWidth(scroller) : width
    const outerHeight = isHTMLElement(scroller) ? dom.offsetHeight(scroller) : height
    const across = x ?? otherAxis(scroller, y!, false, box, outerWidth, outerHeight)
    const down = y ?? otherAxis(scroller, x!, true, box, outerWidth, outerHeight)
    const dx = dom.clientLeft(scroller) + width / 2 - outerWidth / 2
    const dy = dom.clientTop(scroller) + height / 2 - outerHeight / 2
    const centre = [
      box.left + box.width / 2 + across[0] * dx + down[0] * dy,
      box.top + box.height / 2 + across[1] * dx + down[1] * dy
    ] as const
    const determinant = across[0] * down[1] - across[1] * down[0]
    const local = (px: number, py: number): readonly [number, number] => {
      const vx = px - centre[0], vy = py - centre[1]
      if (Math.abs(determinant) > 1e-9) {
        return [(vx * down[1] - vy * down[0]) / determinant, (across[0] * vy - across[1] * vx) / determinant]
      }
      const along = (v: readonly [number, number]) => (vx * v[0] + vy * v[1]) / (v[0] * v[0] + v[1] * v[1])
      return [along(across), along(down)]
    }
    const viewport = (u: number, v: number): readonly [number, number] => [
      centre[0] + u * across[0] + v * down[0],
      centre[1] + u * across[1] + v * down[1]
    ]
    return { x: x !== null, y: y !== null, width, height, local, viewport }
  }

  /**
   * Scrolls text into view: each scrolling ancestor, innermost first, then the window. A transform can rotate, skew,
   * scale or mirror how an ancestor's content moves, so the text's place in each scrollport, and the scroll that
   * aligns it, are solved from the ancestor's axes, measured by how far the text moves where the ancestor scrolls that
   * way, and inferred from the transforms where it doesn't.
   */
  const scrollTextIntoView = (element: Element, text: Text, block: Alignment, inline: Alignment): void => {
    const bounds = () => union(textRects(text))
    const corner = (): readonly [number, number] | null => {
      const rect = bounds()
      return rect === null ? null : [rect.left, rect.top]
    }
    const viewport = dom.scrollingElement(document)
    for (let ancestor = flatParent(element); ancestor !== null; ancestor = flatParent(ancestor)) {
      if (ancestor === viewport || !scrolls(ancestor)) continue
      const scrollport = scrollportOf(ancestor, corner)
      if (scrollport === null) continue
      const { height, local, width, x, y } = scrollport
      const corners = textRects(text).flatMap((rect) => [
        local(rect.left, rect.top),
        local(rect.right, rect.top),
        local(rect.right, rect.bottom),
        local(rect.left, rect.bottom)
      ])
      if (corners.length === 0) return
      const xs = corners.map(([cx]) => cx), ys = corners.map(([, cy]) => cy)
      const left = x ? alignBy(Math.min(...xs), Math.max(...xs), -width / 2, width / 2, inline) : 0
      const top = y ? alignBy(Math.min(...ys), Math.max(...ys), -height / 2, height / 2, block) : 0
      if (left !== 0 || top !== 0) dom.scrollBy(ancestor, { left, top, behavior: "instant" })
    }
    const rect = bounds()
    if (rect === null || viewport === null) return
    const view = viewportBounds()
    const left = alignBy(rect.left, rect.right, view.left, view.right, inline)
    const top = alignBy(rect.top, rect.bottom, view.top, view.bottom, block)
    if (left !== 0 || top !== 0) dom.scrollBy(viewport, { left, top, behavior: "instant" })
  }

  /**
   * `scrollIntoView` for any element. One with `display: contents` has no box, so `scrollIntoView` does nothing for
   * it: it scrolls the first thing it renders instead, a child with a box by that child's `scrollIntoView`, and text
   * by `scrollTextIntoView`. When no piece has positive area, it falls back to the first boxed child with client rects,
   * matching `hasBox`.
   */
  const scrollIntoView = (element: Element, block: Alignment, inline: Alignment): void => {
    if (!boxless(element)) return dom.scrollIntoView(element, { block, inline, behavior: "instant" })
    const pieces = contentsOf(element)
    const piece = pieces.find((piece) => pieceRects(piece).length > 0) ??
      pieces.find((piece) => isElement(piece) && dom.getClientRects(piece).length > 0)
    if (piece === undefined) return
    if (isElement(piece)) return dom.scrollIntoView(piece, { block, inline, behavior: "instant" })
    scrollTextIntoView(element, piece, block, inline)
  }

  const fragments = (element: Element, inherited?: Clip): Array<Clip> => {
    const bounds = viewportBounds(inherited)
    const result: Array<Clip> = []
    for (const rect of clientRects(element)) {
      const left = Math.max(bounds.left, rect.left)
      const top = Math.max(bounds.top, rect.top)
      const right = Math.min(bounds.right, rect.right)
      const bottom = Math.min(bounds.bottom, rect.bottom)
      if (right > left && bottom > top) result.push({ left, top, right, bottom })
    }
    return result
  }

  const visibleFragment = (element: Element, inherited?: Clip): Clip | null => fragments(element, inherited)[0] ?? null

  const inViewport = (element: Element): boolean => visibleFragment(element) !== null

  /**
   * Whether the browser paints the element at the centre of one of its fragments, as clipped by the viewport, the
   * parent frames and its scrollers' scrollports, or failing that at the centre of the fragment itself. Paint-stack
   * membership ignores overlays without mistaking their coverage for clipping. The scrollports only choose where to
   * probe: an element larger than its scroller has its fragment's centre outside the scrollport, where it isn't
   * painted, and the centre of the part inside is. The hit test still decides, so a scrollport a transform moves
   * off its box finds no paint there.
   */
  const exposedFragment = (element: Element, clip: Clip | undefined, scrollports: ReadonlyArray<Clip>): boolean => {
    for (const rect of fragments(element, clip)) {
      let inside: Clip | null = rect
      for (const scrollport of scrollports) {
        if (inside === null) break
        inside = intersect(inside, scrollport)
      }
      for (const probe of inside === null || inside === rect ? [rect] : [inside, rect]) {
        const x = fragmentCenter(probe.left, probe.right), y = fragmentCenter(probe.top, probe.bottom)
        if (paintedAt(element, x, y)) return true
      }
    }
    return false
  }

  /** Whether the browser's paint stack at a point, through open shadow roots, holds the element or a descendant. */
  const paintedAt = (element: Element, x: number, y: number): boolean => {
    const roots: Array<Document | ShadowRoot> = [document]
    const seen = new Set<Document | ShadowRoot>()
    while (roots.length > 0) {
      const root = roots.pop()!
      if (seen.has(root)) continue
      seen.add(root)
      for (
        const hit of isDocument(root)
          ? dom.elementsFromPoint(root, x, y)
          : dom.shadowElementsFromPoint(root, x, y)
      ) {
        if (flatContains(element, hit)) return true
        const shadow = dom.shadowRoot(hit)
        if (shadow !== null) roots.push(shadow)
      }
    }
    return false
  }

  /** Compare native intersections with only scrollport clipping expanded; other clipping stays in force. */
  /** `onCancel` receives a function that disconnects the observers and clears the timer at once, answering no evidence. */
  const clippedByScroller = (
    element: Element,
    timeout: number,
    clip?: Clip,
    onCancel?: (cancel: () => void) => void
  ): Promise<boolean | null> | null => {
    let margin = 0
    const scrollports: Array<Clip> = []
    for (let ancestor = flatParent(element); ancestor !== null; ancestor = flatParent(ancestor)) {
      if (scrolls(ancestor)) {
        const rect = dom.getBoundingClientRect(ancestor)
        margin += dom.scrollWidth(ancestor) + dom.scrollHeight(ancestor) + Math.abs(rect.left) + Math.abs(rect.top) +
          rect.width + rect.height
        const scrollport = ownClip(ancestor)
        if (scrollport !== null) scrollports.push(scrollport)
      }
    }
    if (margin === 0 || exposedFragment(element, clip, scrollports)) return null
    return new Promise((resume) => {
      const observers: Array<IntersectionObserver> = []
      const values: Array<boolean | undefined> = []
      const finish = (value: boolean | null) => {
        clearTimer(timer)
        for (const each of observers) intersections.disconnect(each)
        resume(value)
      }
      const timer = setTimer(() => finish(null), Math.max(0, timeout))
      onCancel?.(() => finish(null))
      for (const expanded of [false, true]) {
        const decide = (present: boolean) => {
          values[expanded ? 1 : 0] = present
          if (values[0] === true || values[1] === false) finish(false)
          else if (values[0] === false && values[1] === true) finish(true)
        }
        const init = { scrollMargin: expanded ? `${margin}px` : "0px" }
        if (boxless(element)) {
          observers.push(observeContents(element, init, expanded, (shown) => decide(shown.length > 0)))
          continue
        }
        const viewport = intersections.create(([entry]) => {
          if (entry === undefined) return
          decide(entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0)
        }, init)
        observers.push(viewport)
        intersections.observe(viewport, element)
      }
    })
  }

  /** Oversized unions can have their centre in a gap between fragments; align an edge in that case. */
  const scrollToFragments = (element: Element, inherited?: Clip) => {
    const rect = boundingRect(element)
    const bounds = viewportBounds(inherited)
    scrollIntoView(
      element,
      rect.height > bounds.bottom - bounds.top ? "start" : "center",
      rect.width > bounds.right - bounds.left ? "start" : "center"
    )
  }

  /**
   * A covered target in view is scrolled with the next of these alignments, both axes, and checked again on the next
   * rendering update. `nearest` is left out: it doesn't move an element already in view.
   */
  const coverAlignments = ["end", "center", "start"] as const
  // It leaves `scrolled`, which says the target was scrolled into view, and allows that scroll once a round.
  // With an explicit position, the point is aligned rather than the element. An action's first covered check tries
  // every alignment at once, with no rendering update between them, and stays at the first where the pointer would hit
  // the target, or at the first of the cycle when none would. A later one takes the next alignment without looking, so
  // a cover a page's script moves after a scroll has its updates to move at every alignment.
  const scrollAside = (
    element: Element,
    position: { readonly x: number; readonly y: number } | null,
    inherited: Clip | undefined,
    frameOrigin: { readonly x: number; readonly y: number } | undefined,
    state: { alignment: number | undefined }
  ) => {
    const scrollTo = (index: number) => {
      const alignment = coverAlignments[index]!
      if (position === null) scrollIntoView(element, alignment, alignment)
      else scrollToPoint(element, position, inherited, frameOrigin, alignment)
      state.alignment = (index + 1) % coverAlignments.length
    }
    if (state.alignment !== undefined) return scrollTo(state.alignment)
    for (let index = 0; index < coverAlignments.length; index++) {
      scrollTo(index)
      const point = actionPoints(element, position, inherited, true)[0]
      const hit = point === undefined ? null : hitTarget(point.x, point.y)
      if (hit !== null && flatContains(pointerRecipient(element), hit)) return
    }
    scrollTo(0)
  }

  /**
   * An explicit position's point: the element's padding-box origin plus the offset, or for `display: contents` the
   * top left of what it renders plus the offset.
   */
  const positionPoint = (element: Element, position: { readonly x: number; readonly y: number }) => {
    const rect = boundingRect(element)
    // An element with `display: contents` has no border: a position is from the corner of what it renders
    const style = boxless(element) ? null : getComputedStyle(element)
    return {
      x: rect.left + (style === null ? 0 : parseFloat(style.borderLeftWidth)) + position.x,
      y: rect.top + (style === null ? 0 : parseFloat(style.borderTopWidth)) + position.y
    }
  }

  /**
   * Scrolls an explicit position's point into view: in each ancestor whose overflow lets it scroll, innermost first, then
   * in the viewport. Aligning the element can't reach a point far inside an element larger than the scrollport.
   * Which ancestors scroll the point, which way, and by how much, is measured, on each axis first, not read from their
   * styles: an ancestor counts only when its scroll offset moves the point, and the move gives its scale, negative in
   * a mirrored scroller. An ancestor that can't bring the point closer is put back. The point is placed in the part of
   * each scroller the viewport and the parent frames leave in view, or in all of it when none is, decided on each
   * axis alone, since a transform can mirror one axis and not the other. Without an
   * alignment, only a scroller the point lies outside is scrolled, to put it at the centre; with one, every scroller
   * puts it at that edge or the centre. Each target inside `[low, high)` is snapped to a whole pixel on the top-level
   * page viewport grid (`local + origin`) whose frame-local coordinate stays inside `[low, high)` whenever one fits, so
   * browsers with sub-pixel scroll offsets and whole-pixel pointer delivery don't round a half-pixel scroll target onto
   * an adjacent CSS pixel, including inside fractionally positioned frames. Without an alignment, a point the browser
   * already paints the element at is left where it is, and no ancestor is tried. An ancestor scrolls on an axis
   * whose computed `overflow` isn't `visible` or `clip`, since its rounded scroll and client sizes can hide a range
   * under a pixel. Whole scroll offsets, snapping, a scale that moves the point less than a pixel a scroll step, or
   * positions reported in coarse steps can leave the point outside the interval after the estimate and its
   * correction. The point's position moves one way only as the offset grows, so the scroller is then scrolled past
   * its end each way, which the browser clamps to: a way whose end leaves the point short of the interval is skipped,
   * so a scroller that doesn't move the point costs two end probes per searched axis, whatever its range. Towards an
   * end that reaches or crosses the interval, whole offsets are walked with doubling steps until the point does, and
   * the whole offsets between the last two are bisected for one that puts it inside, up to the last one before a
   * fractional end: about log₂ of the scroll range in scrolls. A scroller's landing is kept when it puts the point
   * inside the interval and moved it, which a landing that brings the point into the interval from outside it does
   * however little it moved, or nearer it by at least a hundredth of a pixel, and put back otherwise.
   * Where an offset's scroll also moved the point along the other page axis, as in a turned or skewed scroller or one
   * inside such a box, or an offset could not move in one, the page axes aren't independent. A point the scrolls left
   * in view with the element painted there, or with an alignment hit by the pointer there, keeps them. Otherwise the
   * scroller's own axes are measured in viewport pixels and both offsets solved together, towards a whole pixel in the
   * part of the drawn scrollport in view: its middle, or with `end` its bottommost point and then its rightmost, and
   * with `start` its topmost and then its leftmost, stopping at one the pointer hits. The result is kept by the same
   * rule. Answers whether a scroller brought the point closer.
   */
  const scrollToPoint = (
    element: Element,
    position: { readonly x: number; readonly y: number },
    inherited?: Clip,
    frameOrigin?: { readonly x: number; readonly y: number },
    alignment?: typeof coverAlignments[number]
  ): boolean => {
    type Interval = { readonly low: number; readonly high: number }
    let scrolled = false
    const originX = frameOrigin?.x ?? 0
    const originY = frameOrigin?.y ?? 0
    const bounds = viewportBounds(inherited)
    const across: Interval = { low: bounds.left, high: bounds.right }
    const down: Interval = { low: bounds.top, high: bounds.bottom }
    // A point already exposed, inside the viewport and the parent frames' clip with the element in the paint stack
    // there, needs no scroll: nothing is tried, so no ancestor sees a scroll event
    if (alignment === undefined) {
      const point = positionPoint(element, position)
      if (insideBounds(point, bounds) && paintedAt(element, point.x, point.y)) return false
    }
    // The frame-local coordinates of the whole pixels of the top-level page grid (`local + origin`) around a goal,
    // nearest first
    const pixels = (goal: number, origin: number): Array<number> => {
      const page = goal + origin
      const rounded = Math.round(page)
      return [rounded, Math.floor(page), Math.ceil(page), rounded + 1, rounded - 1].map((each) => each - origin)
    }
    const offset = (point: number, low: number, high: number, origin: number): number => {
      if (point >= low && point < high && alignment === undefined) return 0
      // Clamp `end` to `low` so sub-pixel intervals keep the goal inside `[low, high)`.
      const goal = alignment === "start" ? low : alignment === "end" ? Math.max(low, high - 1) : (low + high) / 2
      // Place the scrolled point at a whole pixel on the top-level page grid whose frame-local coordinate lies inside
      // `[low, high)` whenever one fits, so sub-pixel scroll offsets paired with whole-pixel pointer delivery don't
      // shift the click off the requested offset (including in fractionally positioned frames).
      return point - (pixels(goal, origin).find((local) => local >= low && local < high) ?? goal)
    }
    // Moves the point into a scroller's interval along one axis, with the scale first estimated from its box. An axis
    // that is mirrored draws the scroller's borders and scrollbar on its other side, so it has an interval of its own;
    // the viewport, which no transform mirrors, has none.
    const shift = (
      scroller: Element,
      axis: "x" | "y",
      scale: number,
      upright: Interval,
      mirrored: Interval | null,
      measured?: { x?: Point; y?: Point }
    ): "across" | "stuck" | undefined => {
      const read = () => positionPoint(element, position)[axis]
      const other = axis === "x" ? "y" : "x"
      const origin = positionPoint(element, position)
      const before = origin[axis]
      const scrollOffset = () => axis === "x" ? dom.scrollLeft(scroller) : dom.scrollTop(scroller)
      const scrollBy = (by: number) =>
        dom.scrollBy(scroller, { left: axis === "x" ? by : 0, top: axis === "y" ? by : 0, behavior: "instant" })
      const distance = (interval: Interval) =>
        offset(before, interval.low, interval.high, axis === "x" ? originX : originY)
      const start = scrollOffset()
      const estimate = distance(upright) || (mirrored === null ? 0 : distance(mirrored))
      if (estimate === 0) return
      // The scroll range, which the DOM rounds to whole pixels, so the end it gives is off by up to a pixel. A scroll
      // that leaves the offset where it was isn't an end either: it may only have snapped back to it, or moved less
      // than a scroll step
      const range = axis === "x"
        ? dom.scrollWidth(scroller) - dom.clientWidth(scroller)
        : dom.scrollHeight(scroller) - dom.clientHeight(scroller)
      const scrollTo = (to: number) =>
        dom.scrollTo(scroller, { [axis === "x" ? "left" : "top"]: to, behavior: "instant" })
      // The interval the point is placed in: a mirrored axis's when the point moved against the scroll
      const intervalOf = (moved: number, by: number) =>
        mirrored !== null && by !== 0 && moved / by < 0 ? mirrored : upright
      // How far a coordinate is from an interval, 0 inside it; its high end is outside it
      const gap = (at: number, interval: Interval) =>
        at < interval.low ? interval.low - at : at >= interval.high ? at - interval.high + 0.01 : 0
      // A scroller at an end of its range has room only the other way, and a mirrored one moves the point the other
      // way. Its offsets run from 0 to the range, or from minus the range to 0 where it scrolls from the right or the
      // bottom, so one within a pixel of 0 or of the range's size, which is rounded, may be at an end. One that isn't
      // only costs a retry, which the search below follows
      const atEnd = Math.abs(start) <= 1 || Math.abs(start) >= range - 1
      scrollBy(estimate / scale)
      if (mirrored !== null && atEnd && scrollOffset() === start) scrollBy(-estimate / scale)
      const by = scrollOffset() - start
      let interval = intervalOf(before - read(), by)
      const landing = positionPoint(element, position)
      const moved = before - landing[axis]
      // The viewport pixels the content moves per pixel of this offset, for a scroller that needs both axes solved
      if (measured !== undefined && Math.abs(by) >= 0.5) {
        measured[axis] = [(origin.x - landing.x) / by, (origin.y - landing.y) / by]
      }
      // A turned or skewed scroller's scroll moves the point along the other axis too
      const across = Math.abs(origin[other] - landing[other]) >= 0.5
      // Less than a hundredth of a pixel is the rounding of a transform, not a move
      if (by !== 0 && Math.abs(moved) >= 0.01) {
        // The measured scale and direction correct what the estimate left
        const rest = (distance(interval) - moved) * by / moved
        if (Math.abs(rest) >= 1) scrollBy(rest)
      }
      // Whole scroll offsets, snapping, a scale that moves the point less than a pixel a step, or positions a browser
      // reports in coarse steps can leave the point outside the interval. Its position moves one way only as the
      // offset grows, in steps where the scroller snaps, so a reading at the scroller's end one way that neither
      // reaches nor crosses the interval rules out every offset that way. Where the end's reading does, whole offsets
      // from the landing are walked towards that end with doubling steps until the reading reaches or crosses it, and
      // the last two offsets are then bisected for one inside
      const sideOf = (at: number, of: Interval) => at < of.low ? -1 : at >= of.high ? 1 : 0
      const probe = (to: number) => {
        scrollTo(to)
        const at = read()
        const of = intervalOf(before - at, scrollOffset() - start)
        return { offset: scrollOffset(), at, interval: of, side: sideOf(at, of) }
      }
      const landedAt = read()
      const from = sideOf(landedAt, interval)
      if (from !== 0) {
        const landed = scrollOffset()
        const base = Math.round(landed)
        // Upright, a larger offset moves the point towards lower coordinates; a measured move says which way it goes
        const first = by !== 0 && Math.abs(moved) >= 0.01 && moved / by < 0 ? -from : from
        let found: ReturnType<typeof probe> | null = null
        search: for (const direction of [first, -first]) {
          // An offset the rounded range and two pixels more away is past the end this way, which the browser clamps
          // it to: where it lands is the end
          const end = probe(base + direction * (range + 2))
          if (end.side === 0) {
            found = end
            break
          }
          if (end.side === from) continue
          // A browser can report the end's offset rounded, so the whole offset next to it may lie before the real
          // end: the search runs up to the whole offset past the reported one, which the end's reading stands for
          let far = direction > 0 ? Math.floor(end.offset) + 1 : Math.ceil(end.offset) - 1
          const bound = Math.abs(far - base)
          let near = base
          for (let step = 1; step < bound; step *= 2) {
            const tried = probe(base + direction * step)
            if (tried.side === 0) {
              found = tried
              break search
            }
            if (tried.side !== from) {
              far = base + direction * step
              break
            }
            near = base + direction * step
          }
          // Crossed between `near` and `far`: bisect the whole offsets strictly between them, so the last whole
          // offset before a fractional end is tried too
          while (Math.floor(Math.min(near, far)) + 1 < Math.max(near, far)) {
            const low = Math.floor(Math.min(near, far)) + 1
            const high = Math.ceil(Math.max(near, far)) - 1
            const middle = Math.min(high, Math.max(low, Math.round((near + far) / 2)))
            const at = probe(middle)
            if (at.side === 0) {
              found = at
              break search
            }
            if (at.side === from) near = middle
            else far = middle
          }
          break
        }
        // A found offset was the search's last probe, so the scroller is already there: the offset the browser reports
        // for it can be rounded, and scrolling to that would leave it
        if (found === null) scrollTo(landed)
        else interval = found.interval
      }
      // A landing is kept when it puts the point inside the interval and moved it, or nearer it than the point was by
      // a hundredth of a pixel, more than a transform's rounding. A browser can report two offsets rounded to the same
      // one, so a landing moved when its offset reads differently, when its point reads a hundredth of a pixel apart,
      // or when it brought the point into the interval from outside it, however little it moved: the point crossed
      // the interval's edge
      const after = read()
      const kept = gap(after, interval) === 0
        ? scrollOffset() !== start || Math.abs(before - after) >= 0.01 || gap(before, interval) > 0
        : Math.abs(before - after) >= 0.01 && gap(after, interval) <= gap(before, interval) - 0.01
      if (kept) scrolled = true
      else scrollTo(start)
      // Stuck: the estimate could not move the offset, and no offset the search tried put the point inside
      return across ? "across" : by === 0 && gap(after, interval) > 0 ? "stuck" : undefined
    }
    // Whether a transform on an element or around it turns or skews what it draws
    const turned = (from: Element): boolean => {
      for (let node: Element | null = from; node !== null; node = flatParent(node)) {
        const [, b, c] = linearOf(node)
        if (b !== 0 || c !== 0) return true
      }
      return false
    }
    // Whether the point is in view with the element there: painted, or with an alignment, which is for a covered
    // point, what the pointer would hit
    const reached = () => {
      const point = positionPoint(element, position)
      if (!insideBounds(point, bounds)) return false
      if (alignment === undefined) return paintedAt(element, point.x, point.y)
      const hit = hitTarget(point.x, point.y)
      return hit !== null && flatContains(pointerRecipient(element), hit)
    }
    // Solves both offsets of a turned or skewed scroller together, from its axes as drawn. Only an axis the shifts
    // didn't measure is stepped, and scrolled back
    const solve = (scroller: Element, measured: { readonly x?: Point; readonly y?: Point }) => {
      const read = (): Point => {
        const point = positionPoint(element, position)
        return [point.x, point.y]
      }
      const scrollport = scrollportOf(scroller, read, measured)
      if (scrollport === null) return
      const { height, local, viewport, width } = scrollport
      const whole: ReadonlyArray<Point> = [
        [-width / 2, -height / 2],
        [width / 2, -height / 2],
        [width / 2, height / 2],
        [-width / 2, height / 2]
      ]
      // The part of the scrollport the viewport and the parent frames leave in view, or all of it when none is
      const seen = [
        ([u, v]: Point) => viewport(u, v)[0] - across.low,
        ([u, v]: Point) => across.high - viewport(u, v)[0],
        ([u, v]: Point) => viewport(u, v)[1] - down.low,
        ([u, v]: Point) => down.high - viewport(u, v)[1]
      ].reduce(clipPolygon, whole)
      const region = insideEdges(seen, [0, 0]).length > 2 ? seen : whole
      // How far a place is outside that part, 0 inside it; a place on an edge is outside it
      const gap = (point: Point) => Math.max(0, ...insideEdges(region, point).map((inside) => 0.001 - inside))
      const at = local(...read())
      // With one offset to scroll, the goals are on the line it moves the point along, where that crosses the part
      const line = !scrollport.x
        ? clipPolygon(clipPolygon(region, ([u]) => u - at[0] + 0.5), ([u]) => at[0] + 0.5 - u)
        : !scrollport.y
        ? clipPolygon(clipPolygon(region, ([, v]) => v - at[1] + 0.5), ([, v]) => at[1] + 0.5 - v)
        : region
      const onPage = (polygon: ReadonlyArray<Point>) => polygon.map(([u, v]) => viewport(u, v))
      const part = onPage(line.length > 2 ? line : region)
      const drawn = onPage(region)
      const middle = mean(part)
      // The part's furthest point one way along a page axis, or the middle of its furthest edge, drawn towards the
      // middle until it is a pixel inside every edge, or as far inside as the middle is
      const furthest = (axis: 0 | 1, way: 1 | -1): Point => {
        const best = Math.max(...part.map((corner) => way * corner[axis]))
        const corner = mean(part.filter((each) => way * each[axis] > best - 0.5))
        const centred = insideEdges(part, middle)
        const reach = Math.min(
          1,
          ...insideEdges(part, corner).map((inside, edge) => {
            const margin = Math.min(1, centred[edge]!)
            return inside >= margin ? 1 : (centred[edge]! - margin) / (centred[edge]! - inside)
          })
        )
        return [middle[0] + (corner[0] - middle[0]) * reach, middle[1] + (corner[1] - middle[1]) * reach]
      }
      // The whole page pixel nearest a goal that lies inside the part, or the goal where none does
      const snap = ([x, y]: Point): Point => {
        for (const px of pixels(x, originX)) {
          for (const py of pixels(y, originY)) {
            if (insideEdges(drawn, [px, py]).every((inside) => inside > 0)) return [px, py]
          }
        }
        return [x, y]
      }
      const goals = alignment === "end"
        ? [furthest(1, 1), furthest(0, 1)]
        : alignment === "start"
        ? [furthest(1, -1), furthest(0, -1)]
        : [middle]
      const left = dom.scrollLeft(scroller), top = dom.scrollTop(scroller)
      // Scrolling moves the content back along its axes. The offsets are set, not moved by a distance: where the
      // scroller snaps, a relative scroll picks the snap point by the way it travels, and can stop one area from it
      const scrollTowards = ([x, y]: Point, [toX, toY]: Point) =>
        dom.scrollTo(scroller, {
          left: dom.scrollLeft(scroller) + x - toX,
          top: dom.scrollTop(scroller) + y - toY,
          behavior: "instant"
        })
      for (const goal of goals) {
        const target = local(...snap(goal))
        scrollTowards(local(...read()), target)
        // Whole scroll offsets and coarse positions can leave a pixel or more, corrected once
        const landed = local(...read())
        if (Math.abs(landed[0] - target[0]) >= 1 || Math.abs(landed[1] - target[1]) >= 1) scrollTowards(landed, target)
        if (alignment !== undefined && reached()) {
          scrolled = true
          return
        }
      }
      const now = local(...read())
      // Kept by the rule a single axis's landing is
      const moved = Math.abs(at[0] - now[0]) >= 0.01 || Math.abs(at[1] - now[1]) >= 0.01
      if (gap(now) === 0 ? moved || gap(at) > 0 : moved && gap(now) <= gap(at) - 0.01) scrolled = true
      else dom.scrollTo(scroller, { left, top, behavior: "instant" })
    }
    const viewport = dom.scrollingElement(document)
    // The root's overflow goes to the viewport, so it never scrolls itself. A body whose overflow went there too is
    // tried like any other ancestor: scrolling it moves nothing, so the search skips it at the cost of its end probes
    const root = dom.documentElement(document)
    // An axis scrolls when its overflow isn't `visible` or `clip`, decided from the style: the scroll and client
    // sizes are rounded to whole pixels, so equal ones can hide a scroll range under a pixel
    const scrollsOn = (overflow: string) => overflow !== "visible" && overflow !== "clip"
    for (let ancestor = flatParent(element); ancestor !== null; ancestor = flatParent(ancestor)) {
      if (ancestor === viewport || ancestor === root) continue
      const style = getComputedStyle(ancestor)
      const scrollsX = scrollsOn(style.overflowX)
      const scrollsY = scrollsOn(style.overflowY)
      if (!scrollsX && !scrollsY) continue
      // The client box in viewport pixels, scaled as the browser draws the border box
      const rect = dom.getBoundingClientRect(ancestor)
      const width = isHTMLElement(ancestor) ? dom.offsetWidth(ancestor) : 0
      const height = isHTMLElement(ancestor) ? dom.offsetHeight(ancestor) : 0
      const scaleX = width > 0 && rect.width > 0 ? rect.width / width : 1
      const scaleY = height > 0 && rect.height > 0 ? rect.height / height : 1
      // The part of an axis's client interval in view, or all of it when none is
      const shown = (low: number, size: number, view: Interval): Interval => {
        const high = low + size
        const visible = { low: Math.max(low, view.low), high: Math.min(high, view.high) }
        return visible.high > visible.low ? visible : { low, high }
      }
      const startX = dom.clientLeft(ancestor) * scaleX
      const startY = dom.clientTop(ancestor) * scaleY
      const sizeX = dom.clientWidth(ancestor) * scaleX
      const sizeY = dom.clientHeight(ancestor) * scaleY
      let effectX: ReturnType<typeof shift>, effectY: ReturnType<typeof shift>
      const measured: { x?: Point; y?: Point } = {}
      if (scrollsX) {
        effectX = shift(
          ancestor,
          "x",
          scaleX,
          shown(rect.left + startX, sizeX, across),
          shown(rect.right - startX - sizeX, sizeX, across),
          measured
        )
      }
      if (scrollsY) {
        effectY = shift(
          ancestor,
          "y",
          scaleY,
          shown(rect.top + startY, sizeY, down),
          shown(rect.bottom - startY - sizeY, sizeY, down),
          measured
        )
      }
      // An offset that could not move in a turned scroller may be one it doesn't need, with the other never tried
      const stuck = effectX === "stuck" || effectY === "stuck"
      // A point the shifts exposed keeps their offsets
      if ((effectX === "across" || effectY === "across" || (stuck && turned(ancestor))) && !reached()) {
        solve(ancestor, measured)
      }
    }
    if (viewport !== null) {
      shift(viewport, "x", 1, across, null)
      shift(viewport, "y", 1, down, null)
    }
    return scrolled
  }

  /** Keep integer-coordinate backends inside the fragment whenever it contains an integer point. */
  const fragmentCenter = (min: number, max: number): number => {
    const center = (min + max) / 2
    const rounded = Math.round(center)
    if (rounded >= max && Math.floor(center) >= min) return Math.floor(center)
    return center
  }

  /**
   * Probe centres only when requested; retain the first geometric point for a `Covered` or `NoPointerEvents` result
   * if none reaches.
   */
  const actionPoints = (
    element: Element,
    position: { readonly x: number; readonly y: number } | null,
    clip: Clip | undefined,
    receivesPointer: boolean
  ) => {
    if (position === null) {
      let first: { x: number; y: number } | null = null
      const points: Array<{ x: number; y: number }> = []
      for (const rect of fragments(element, clip)) {
        const point = { x: fragmentCenter(rect.left, rect.right), y: fragmentCenter(rect.top, rect.bottom) }
        first ??= point
        if (!receivesPointer) return [point]
        const hit = hitTarget(point.x, point.y)
        if (hit !== null && flatContains(pointerRecipient(element), hit)) {
          if (clip === undefined) return [point]
          points.push(point)
        }
      }
      return points.length > 0 ? points : first === null ? [] : [first]
    }
    return [positionPoint(element, position)]
  }

  /**
   * What the pointer would hit at a point, through open shadow roots. Each root's answer counts only when it belongs
   * to that root. A root can answer with its own host or an enclosing one, for slotted text, whose DOM parent is a
   * host (Chromium does), or for the host's own box or pseudo-element covering its contents. The topmost element of
   * the root's paint stack then decides: the hit descends to it when it belongs to the root, and otherwise stops at
   * the host, which covers. Each step descends into a deeper root, so the walk ends.
   */
  const hitTarget = (x: number, y: number): Element | null => {
    let hit = dom.elementFromPoint(document, x, y)
    let shadow: ShadowRoot | null
    while (hit !== null && (shadow = dom.shadowRoot(hit)) !== null) {
      const root = shadow
      const answer = dom.shadowElementFromPoint(root, x, y)
      const inner = answer !== null && dom.getRootNode(answer) === root
        ? answer
        : dom.shadowElementsFromPoint(root, x, y)[0]
      if (inner === undefined || dom.getRootNode(inner) !== root) break
      hit = inner
    }
    return hit
  }

  /** A box as it was read: a `DOMRect`, or one a measure's samples carried. */
  type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

  const sameRect = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height

  /**
   * How long a measure waits for a rendered frame before it samples the element's box on a timer instead, and that
   * timer's interval, in milliseconds.
   */
  const measureInterval = 100

  const nextFrame = (timeout: number): Promise<boolean> =>
    new Promise((resume) => {
      const timer = setTimer(() => resume(false), Math.max(0, timeout))
      onFrame(() => {
        clearTimer(timer)
        resume(true)
      })
    })

  const fire = (element: Element, type: "input" | "change") =>
    dom.dispatchEvent(element, new Event(type, { bubbles: true, composed: type === "input" }))

  /**
   * The editing host of an element, among those declared by `contenteditable`: the outermost element declared editable,
   * from the element itself up through its tree, short of any declared not editable. `null` when there is none, and in a
   * design-mode document also when nothing declared not editable and no shadow tree lies above the element, since the
   * document is then the host. Chromium says all content of a design-mode document `isContentEditable`, so this reads
   * what each element declares.
   */
  const designHost = (element: Element): Element | null => {
    let host: Element | null = null
    for (let node: Element | null = element; node !== null; node = dom.parentElement(node)) {
      const declared = isHTMLElement(node) ? dom.contentEditable(node) : "inherit"
      if (declared === "false") return host
      if (declared !== "inherit") host = node
    }
    return dom.designMode(document) !== "on" || isShadowRoot(dom.getRootNode(element)) ? host : null
  }

  /** Focuses an element and selects its contents, so text inserted next replaces them. */
  const selectContents = (element: HTMLElement) => {
    if (isHTML(element, "input") || isHTML(element, "textarea")) {
      element.focus()
      element.select()
      return
    }
    if (dom.designMode(document) === "on") {
      window.focus()
    } else {
      let host = element
      for (
        let parent = dom.parentElement(host);
        isHTMLElement(parent) && dom.isContentEditable(parent);
        parent = dom.parentElement(host)
      ) host = parent
      focus(host)
    }
    const selection = getSelection()
    if (selection === null) return
    const range = dom.createRange(document)
    dom.rangeSelectNodeContents(range, element)
    selection.removeAllRanges()
    selection.addRange(range)
  }

  const optionMatches = (option: HTMLOptionElement, index: number, choice: Choice) =>
    choice.value !== undefined ? option.value === choice.value : choice.label !== undefined
      ? option.label === choice.label || collapse(dom.textContent(option) ?? "") === choice.label
      : index === choice.index

  const describeChoice = (choice: Choice) =>
    choice.value !== undefined ? `value ${JSON.stringify(choice.value)}` : choice.label !== undefined
      ? `label ${JSON.stringify(choice.label)}`
      : `index ${choice.index}`

  // The guard on the first trusted event
  /** The gesture's events a guard watches, on the window, capturing. */
  const GUARDED = [
    "pointerdown",
    "mousedown",
    "pointerup",
    "mouseup",
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
    "touchstart",
    "touchend"
  ]

  let guard: {
    readonly id: string
    readonly remove: () => void
    blocked: string | null
    decided: boolean
  } | null = null

  const disarm = (id: string): { readonly blocked: string | null; readonly decided: boolean } => {
    if (guard === null || guard.id !== id) return { blocked: null, decided: false }
    guard.remove()
    const result = { blocked: guard.blocked, decided: guard.decided }
    guard = null
    return result
  }

  /**
   * Arms a guard on `element`, the pointer's recipient: the gesture's first trusted event must land in it, or the
   * gesture is stopped. Also tracks whether this guard decided (`decided`), so the host can tell an accepted gesture
   * apart from one the guard never saw: it decides at the first start of a press or click in the element, or at an
   * event outside it, and a release in the element alone decides nothing. So a gesture whose press starts and click a
   * page's earlier listener hides, which looks the same, is sent again when another document stops a press. The guard
   * survives `document.open()`. One that saw nothing doesn't fail the action: the browser's own media controls and a
   * page's earlier listeners can hide the events. With `verdict`, the guard also sends its verdict as it decides,
   * through the function the adapter installed in this world, which reaches the host while a reply into the frame is
   * held. `report` hears the verdict at the document's `pagehide`, where the removal would no longer find it: a message
   * sent as the guard decides, just before the input's answer, was observed to hold that answer back on Firefox.
   */
  const arm = (
    element: Element,
    id: string,
    verdict?: { readonly binding: string; readonly token: string },
    report?: (blocked: string | null) => void
  ) => {
    guard?.remove()
    guard = null
    const send = verdict === undefined ? undefined : (globalThis as any)[verdict.binding]
    const handler = (event: Event) => {
      if (!event.isTrusted || current === null) return
      const target = event.composedPath()[0]
      const inside = isElement(target) && flatContains(element, target)
      // A press's start shows that one landed in the element, and so does a click, which a browser sends to the nearest
      // element holding both the press and the release. A release alone can arrive where the press didn't
      const landed = event.type === "pointerdown" || event.type === "mousedown" || event.type === "touchstart" ||
        event.type === "click" || event.type === "auxclick"
      if (!current.decided && (landed || !inside)) {
        current.decided = true
        if (!inside) current.blocked = isElement(target) ? describe(target) : "nothing at that point"
        if (typeof send === "function") {
          try {
            send(JSON.stringify({ token: verdict!.token, blocked: current.blocked }))
          } catch {
            // The reply that removes the guard still carries the verdict
          }
        }
      }
      if (current.blocked !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    // Says what the guard decided as its document goes, when a removal could no longer ask
    const hidden = (event: Event) => {
      if (!event.isTrusted || current === null || !current.decided) return
      try {
        report?.(current.blocked)
      } catch {
        // The removal carries the verdict where it still reaches the document
      }
    }
    const listenAll = () => {
      for (const type of GUARDED) listen(type, handler, true)
      if (report !== undefined) listen("pagehide", hidden, true)
    }
    // `document.open()` removes the window's listeners. It replaces the document's children too, so this runs before
    // the browser can deliver another event; adding a listener that is still there does nothing
    const replaced = new MutationObserver(listenAll)
    const current: {
      readonly id: string
      readonly remove: () => void
      blocked: string | null
      decided: boolean
    } = {
      id,
      remove: () => {
        replaced.disconnect()
        for (const type of GUARDED) unlisten(type, handler, true)
        unlisten("pagehide", hidden, true)
      },
      blocked: null,
      decided: false
    }
    listenAll()
    replaced.observe(document, { childList: true })
    guard = current
  }

  // The kept window takes one observer, and a guarded fill's guard and watch each need the events it hands over
  const windowObservers = new Set<(beforeInput: boolean, event: Event) => void>()
  const observeWindow = (observer: (beforeInput: boolean, event: Event) => void): () => void => {
    windowObservers.add(observer)
    keptWindow?.observe((beforeInput, event) => {
      for (const each of windowObservers) each(beforeInput, event)
    })
    return () => {
      windowObservers.delete(observer)
      if (windowObservers.size === 0) keptWindow?.observe(null)
    }
  }

  // Native insertion is a separate protocol command. In a design-mode document a timer can refocus a
  // form control after selection, so validate at the cancellable native event, before its default mutation, or,
  // where the engine inserts the text itself, at the insertion, before it dispatches anything (`insert`).
  let fillGuard: {
    readonly id: string | undefined
    remove: () => void
    blocked: string | null
    unsafe: boolean
    accepted: boolean
    inserting: boolean
    taken: boolean
    /** The element guarded, which `insert` watches. */
    readonly element: Element | null
    /** The watch on it for the browser's own input, where `fillGuard` armed one. */
    seen: ReturnType<typeof watchInsertion> | undefined
    begin: () => void
    check: () => string | null
    noteBefore: (event: Event) => void
    noteInput: (event: Event) => void
  } | null = null
  type FillReport = Extract<Response, { _tag: "FillGuard" }>
  let fillWatch: ((report: FillReport) => void) | null = null
  const fillReport = (): FillReport => ({
    _tag: "FillGuard",
    blocked: fillGuard?.blocked ?? null,
    unsafe: fillGuard?.unsafe ?? false,
    accepted: fillGuard?.accepted ?? false,
    taken: fillGuard?.taken ?? false,
    closing: pageClosing()
  })
  /** Answers the wait on the guard, if there is one, with what it has seen. */
  const settleFill = () => {
    const settle = fillWatch
    fillWatch = null
    settle?.(fillReport())
  }
  const watchFill = (): Promise<FillReport> => {
    settleFill()
    return new Promise((resolve) => {
      fillWatch = resolve
    })
  }
  const dropFill = () => {
    fillGuard?.remove()
    fillGuard = null
  }
  const fillDisarm = (guard?: string): FillReport => {
    if (guard !== undefined && fillGuard?.id !== guard) return fillReport()
    settleFill()
    // Asked only here: the answer to the input's own event is too early to tell, and asking can wait on a navigation
    const report: FillReport = fillGuard?.seen?.nothing() === true
      ? { ...fillReport(), nothing: true }
      : fillReport()
    dropFill()
    return report
  }
  const armFill = (
    steps: ReadonlyArray<Step>,
    ancestor: boolean,
    identity: string | undefined,
    id: string | undefined,
    shown: FrameShown | undefined,
    text: string | undefined
  ) => {
    dropFill()
    const matches = resolve(steps, shown)
    const element = matches.length === 1 ? matches[0]! : null
    const types = ["keydown", "keypress", "keyup", "beforeinput"]
    const current = {
      id,
      element,
      seen: undefined as ReturnType<typeof watchInsertion> | undefined,
      remove: () => {
        current.seen?.remove()
        unobserve?.()
        for (const type of types) unlisten(type, handler, true)
        unlisten("input", noteInput, true)
        changes?.disconnect()
      },
      blocked: null as string | null,
      unsafe: false,
      accepted: false,
      inserting: false,
      taken: false,
      // Right before an in-page editing command runs, from when the selection may move inside the target
      begin: () => {
        current.accepted = true
        current.inserting = true
      },
      // At an insertion the engine makes itself: an ancestor's focus must still be on the guarded frame, as the
      // trusted events a native insertion sends would show it
      check: (): string | null => {
        if (!ancestor) return blocker()
        const active = deepActive()
        return active === element ? null : active === null ? "another document" : describe(active)
      },
      noteBefore: (event: Event) => {
        if (!beforeInputs.includes(event)) beforeInputs.push(event)
      },
      noteInput: (event: Event) => {
        if (!beforeCanceled()) took(event)
      }
    }
    const blocker = (): string | null => {
      // Ancestors should receive no insertion event: correct input reaches the target document instead.
      if (ancestor) return null
      const active = deepActive()
      if (isHTML(active, "input") || isHTML(active, "textarea")) return describe(active)
      const selection = getSelection()
      if (element === null || !dom.isConnected(element) || selection?.rangeCount !== 1) {
        return "the selection left the target"
      }
      const selected = selection.getRangeAt(0)
      if (
        current.inserting && dom.contains(element, selected.startContainer) &&
        dom.contains(element, selected.endContainer)
      ) {
        return null
      }
      // WebKit canonicalizes element-edge ranges to text-node edges. Ascend equivalent edges rather
      // than treating those native representations as different selections.
      const atEdge = (node: Node, offset: number, end: boolean): boolean => {
        while (node !== element) {
          const length = isCharacterData(node) ? node.length : dom.childNodes(node).length
          const parent = dom.parentNode(node)
          if (offset !== (end ? length : 0) || parent === null) return false
          offset = Array.prototype.indexOf.call(dom.childNodes(parent), node) + (end ? 1 : 0)
          node = parent
        }
        return offset === (end ? dom.childNodes(element).length : 0)
      }
      return atEdge(selected.startContainer, selected.startOffset, false) &&
          atEdge(selected.endContainer, selected.endOffset, true)
        ? null :
        "the selection left the target"
    }
    const beforeInputs: Array<Event> = []
    const beforeCanceled = (): boolean => beforeInputs.some((event) => defaultPrevented(event))
    // Where each event is due, noted as the guard is set: a `window` listener the page added before the fill may have
    // moved the target or these by the time the guard sees one. A key goes to what has the focus, and the `beforeinput`
    // that follows it to the target's editing host
    const active = deepActive()
    const focused = active !== null && element !== null && flatContains(active, element) ? active : null
    const host = element === null ? null : designHost(element)
    let pressed = false
    let changes: MutationObserver | undefined
    let unobserve: (() => void) | undefined
    const took = (event: Event) => {
      if (!event.isTrusted || current.blocked !== null) return
      current.taken = true
      settleFill()
    }
    const noteInput = (event: Event) => current.noteInput(event)
    // Whether an event was aimed at the target. Its path is fixed as it's dispatched, so it still holds the target
    // where a listener has since removed the child that got the event. A field is never the target, even one inside it.
    // Any `body` or root is the document's, as the page may replace them. A `beforeinput` that isn't canceled is judged
    // by the selection too (`blocker`), so only a canceled one needs its host
    const aimedAtTarget = (event: Event, recipient: Element, target: Element): boolean => {
      if (isHTML(recipient, "input") || isHTML(recipient, "textarea")) return false
      if (event.composedPath().includes(target)) return true
      const top = isHTML(recipient, "body") || isHTML(recipient, "html")
      if (pressed && event.type === "beforeinput" && defaultPrevented(event)) {
        const dueTo = (due: Element | null) => due === null ? top : due === recipient
        return dueTo(host) || (dom.isConnected(target) && dueTo(designHost(target)))
      }
      return top || recipient === focused || flatContains(recipient, target)
    }
    const handler = (event: Event) => {
      if (!event.isTrusted) return
      if (event.type === "keyup" && current.blocked === null) {
        // A key that changed nothing fires no `input`: its release says the browser is done with it
        if (!beforeCanceled()) took(event)
        return
      }
      const recipient = event.composedPath()[0]
      const elsewhere = ancestor ?
        (isElement(recipient) ? describe(recipient) : "another document")
        : isElement(recipient) && element !== null && !aimedAtTarget(event, recipient, element)
        ? describe(recipient) :
        null
      // The page may have canceled this event and moved the focus or selection before the guard ran. A canceled event
      // edits nothing, so where they are now says nothing of it
      const blocked = current.blocked ?? elsewhere ?? (defaultPrevented(event) ? null : blocker())
      if (blocked === null) {
        current.accepted = true
        if (event.type === "keydown") pressed = true
        if (event.type === "beforeinput") {
          current.inserting = true
          current.noteBefore(event)
        }
        return
      }
      // Cancellation must be confirmed locally; the host also combines accepted input across documents.
      if (current.blocked === null && !event.cancelable) current.unsafe = true
      event.preventDefault()
      event.stopImmediatePropagation()
      if (defaultPrevented(event)) current.blocked = blocked
      settleFill()
    }
    if (ancestor) {
      if (!(isHTML(element, "iframe") || isHTML(element, "frame"))) {
        current.blocked = "the frame no longer matches"
      } else {
        const active = deepActive()
        if (active !== element) {
          current.blocked = active === null ? "another document" : describe(active)
          focus(element)
        }
      }
    }
    current.blocked ??= blocker()
    // A preparation blocker sends no native input. Recheck through the ordinary action loop after focusing the frame,
    // whose handlers may replace the target or change readiness, before installing an insertion guard.
    if (current.blocked === null) {
      if (!ancestor && element !== null) {
        unobserve = observeWindow((beforeInput, event) => {
          if (beforeInput) current.noteBefore(event)
          else current.noteInput(event)
        })
        // Where no early capture listener ran before the page's scripts (isolated worlds, or a popup's first document),
        // observe mutations solely to detect `input` while it is the window's current event
        if (keptWindow?.early !== true) {
          changes = new MutationObserver(() => {
            const event = currentEvent()
            if (event instanceof Event && readEventType(event) === "input") current.noteInput(event)
          })
          changes.observe(dom.getRootNode(element), {
            subtree: true,
            childList: true,
            characterData: true
          })
        }
      }
      for (const type of types) listen(type, handler, true)
      listen("input", noteInput, true)
      // After the guard's own listeners, so an event it stops is marked as canceled before the watch sees it
      if (!ancestor && element !== null && text !== undefined) {
        const wanted = wellFormed(text)
        if (fieldContents(element) !== wanted) {
          current.seen = watchInsertion(element, wanted, text === "" ? "deletion" : "browser")
        }
      }
    }
    fillGuard = current
    return {
      _tag: "FillGuard" as const,
      blocked: current.blocked,
      unsafe: false,
      accepted: false,
      ...(identity === undefined ? {} : { held: element !== null && frameIdentity(element) === identity })
    }
  }

  const fieldContents = (element: Element): string =>
    isHTML(element, "input") || isHTML(element, "textarea")
      ? element.value
      : dom.textContent(element) ?? ""

  // The listeners a script of the adapter's added as the document was created, where it has one (`cdpAdapter/input.ts`)
  const earlyInsertion = (globalThis as any)[Symbol.for("@usestrider/browser/insertion")] as
    | ((observer: ((event: Event) => void) | null) => void)
    | undefined

  /**
   * Whether the focus is somewhere that takes the input meant for `target`. The editing command answers for the
   * selection, which Chromium and Firefox leave in an editor when the focus moves to a button, a frame or nowhere,
   * while keys go by the focus. So the focus is also on a text field, on the target or what edits it, or on another
   * editor. Inside the target, only editable content takes it, not a button the page keeps out of the editing. An edit
   * in another document, as in a field in a frame, can't be seen. A frame's document that lost the focus to another
   * has it on its body, as design mode does that kept it, so there `hasFocus` tells them apart. It isn't asked of the
   * top document, where it's false whenever the window lacks the system's focus.
   */
  const takesInput = (target: Element): boolean => {
    if (!dom.queryCommandEnabled(document, "insertText")) return false
    if (window !== window.top && nothingFocused() && !dom.hasFocus(document)) return false
    const active = deepActive()
    if (active === null) return false
    if (isHTML(active, "textarea") || (isHTML(active, "input") && TYPED_TYPES.includes(active.type))) return true
    if (active !== target && flatContains(target, active)) {
      return isHTMLElement(active) && dom.isContentEditable(active)
    }
    // Design mode makes a button editable too, so another editor is one the page made so itself
    return focusElsewhere(target) === null ||
      (isHTMLElement(active) && dom.isContentEditable(active) && active.contentEditable !== "inherit")
  }

  /**
   * Watches what an insertion of `text` into `target` does, stopping no event. `by` says what inserts: the browser's
   * own insertion, between whose events the page's edits can fall, or the editing command, which `command` sees
   * dispatch `beforeinput` itself and `dispatched` follows the one the engine dispatched. The browser's insertion is
   * known by its `beforeinput`, the trusted one with that `inputType` and data, on whatever element it arrives. Its
   * `text` is the text as the browser delivers it, which is what was sent with each lone surrogate as U+FFFD. An
   * `input` counts once that was seen, on the same node and with the same `inputType`: an edit the page's handler makes
   * with an editing command sends no `beforeinput`, and its `input` arrives after that event's dispatch, with its own
   * type unless it is the same kind of edit. The one exception: Chromium takes text that is exactly a line break as
   * pressing Enter, so its `input` says `insertLineBreak` or `insertParagraph`. Two fields in one closed shadow root
   * look like one node from the window, so such an edit to the other can still pass a lost fill.
   * The command runs synchronously, so every event is its own.
   *
   * `deletion` watches the Delete key an empty fill presses, with no text. Its `beforeinput` deletes forward, or
   * backward in stock WebKit, whose `input` also fires where nothing was deleted: there it counts when the content
   * changed or the selection no longer holds it, as where a listener put the content back. A page that cancels the
   * key's `keydown` on the field, or on the element that had the focus when the watch was armed, handled it, and is
   * reported from a task, as a canceled `beforeinput` is. A field that was replaced gets no key, and a cancellation
   * elsewhere says nothing of it. In a closed shadow root the window sees only the host, so those two elements are
   * listened on too.
   *
   * `nothing` says that none of the text went in, or that nothing was deleted: the content is as it was and isn't the
   * text already, the focus is nowhere that takes it (`takesInput`), and the page didn't cancel the input. It says
   * nothing of another document, whose edits the watch can't see. An `input` that counts calls `onTaken`. For
   * `command`, which WebKit follows with `input` even when nothing went in, only one that finds the content changed
   * counts. WebKit also always dispatches `beforeinput` first, so a command whose `beforeinput` never got here may
   * have been canceled, unless its `input`, of type `insertText`, did: WebKit sends none for a canceled one. The
   * command's `input` arrives on `target` or an editable element around it, as the `body` in design mode: one
   * elsewhere is the page's own edit of another field. A canceled insertion has no `input`: for the browser's, a task
   * after its `beforeinput`, when every listener has run, calls `onTaken` unless nothing went in.
   */
  const watchInsertion = (
    target: Element,
    text: string,
    by: "browser" | "deletion" | "command" | "dispatched",
    onTaken?: () => void
  ) => {
    // The browser's own input, which is known by its `beforeinput`
    const native = by === "browser" || by === "deletion"
    const holder = by === "deletion" ? deepActive() : null
    const keys: Array<Event> = []
    const before = fieldContents(target)
    const beforeInputs: Array<Event> = []
    // The insertion's own, among them, and the node it arrived on
    const own: Array<Event> = []
    let ownTarget: EventTarget | undefined
    let taken = false
    // The command's own `input` arrived, on the target or around it, so its `beforeinput` wasn't canceled, whether or
    // not that one got here
    let commanded = false
    let removed = false
    const canceled = (): boolean =>
      keys.some((event) => defaultPrevented(event)) ||
      (native ? own : beforeInputs).some((event) => defaultPrevented(event))
    // Whether the field's contents, selected before the key was pressed, are selected no longer
    const unselected = (): boolean => {
      if ((isHTML(target, "input") || isHTML(target, "textarea")) && target.selectionStart !== null) {
        return target.selectionStart === target.selectionEnd
      }
      return String(getSelection() ?? "") === ""
    }
    // Whether an `input` of the watched run may have left the field as it was: the editing command's, and stock
    // WebKit's Delete, the one that deletes backward
    const inert = (): boolean => {
      if (by === "command") return fieldContents(target) === before
      return by === "deletion" && (own[0] as InputEvent).inputType === "deleteContentBackward" &&
        fieldContents(target) === before && !unselected()
    }
    const nothing = (): boolean =>
      !taken && !canceled() && (by !== "command" || beforeInputs.length > 0 || commanded) && before !== text &&
      fieldContents(target) === before && !takesInput(target)
    const note = (event: Event) => {
      if (!event.isTrusted) return
      const type = readEventType(event)
      if (type === "keydown") {
        // Both listeners hand over the same event
        if (keys.includes(event) || (event as KeyboardEvent).key !== "Delete") return
        keys.push(event)
        setTimer(() => {
          if (!removed && defaultPrevented(event)) onTaken?.()
        }, 0)
        return
      }
      if (type === "beforeinput") {
        // Several listeners hand over the same event, and another edit may come between two of them
        if (beforeInputs.includes(event)) return
        beforeInputs.push(event)
        const { data, inputType } = event as InputEvent
        if (
          by === "browser"
            ? inputType !== "insertText" || data !== text
            : by !== "deletion" || (inputType !== "deleteContentForward" && inputType !== "deleteContentBackward")
        ) return
        own.push(event)
        ownTarget = event.composedPath()[0]
        // The engine's own timer, which a page's clock can't hold
        setTimer(() => {
          if (!removed && !nothing()) onTaken?.()
        }, 0)
        return
      }
      // The page's own edits send `input` too, as formatting does; the browser's has its `beforeinput`'s `inputType`.
      // Not its `data`, which Chromium splits at line breaks
      if (native) {
        if (ownTarget === undefined || event.composedPath()[0] !== ownTarget) return
        const { inputType } = event as InputEvent
        // Chromium takes text that is one line break as Enter, whose `input` has Enter's type
        const enter = by === "browser" && text === "\n" &&
          (inputType === "insertLineBreak" || inputType === "insertParagraph")
        if (!enter && inputType !== (own[0] as InputEvent).inputType) return
      }
      if (by === "command" && (event as InputEvent).inputType === "insertText") {
        const on = event.composedPath()[0]
        if (isElement(on) && flatContains(on, target)) commanded = true
      }
      if (canceled() || inert()) return
      taken = true
      onTaken?.()
    }
    listen("beforeinput", note, true)
    listen("input", note, true)
    // The key counts only on the field, or on what held the focus for it
    const keyed = (event: Event) => {
      const on = event.composedPath()[0]
      if (on === target || on === holder) note(event)
    }
    const held = by === "deletion" ? [target, holder ?? target] : []
    if (by === "deletion") listen("keydown", keyed, true)
    for (const element of held) dom.addEventListener(element, "keydown", note, true)
    const unobserve = observeWindow((_, event) => note(event))
    earlyInsertion?.((event) => (readEventType(event) === "keydown" ? keyed : note)(event))
    return {
      taken: () => taken,
      nothing,
      remove: () => {
        removed = true
        unobserve()
        earlyInsertion?.(null)
        unlisten("beforeinput", note, true)
        unlisten("input", note, true)
        if (by === "deletion") unlisten("keydown", keyed, true)
        for (const element of held) dom.removeEventListener(element, "keydown", note, true)
      }
    }
  }

  // Chromium replaces each lone surrogate before the page sees the text. ES2024, which `lib` leaves out
  const wellFormed = (text: string): string => (text as string & { toWellFormed(): string }).toWellFormed()

  // The watch on the field a native insertion or an empty fill's key is editing, armed by the round that selects its
  // contents, before the page reacts to the focus
  let insertionWatch: { readonly token: string; readonly seen: ReturnType<typeof watchInsertion> } | null = null
  // The last tokens removed, one of which a round still on its way here must not arm
  const endedInsertions: Array<string> = []
  const endInsertion = () => {
    insertionWatch?.seen.remove()
    insertionWatch = null
  }
  const startInsertion = (
    { binding, token }: { readonly token: string; readonly binding?: string | undefined },
    target: Element,
    text: string
  ) => {
    if (endedInsertions.includes(token)) return false
    endInsertion()
    // What the browser's insertion is sent
    const wanted = text === "\n" && isHTML(target, "input") ? "\r\n" : wellFormed(text)
    // A field that already holds it can't be found to have taken nothing, and asking can wait on a navigation
    if (fieldContents(target) === wanted) return false
    const send = binding === undefined ? undefined : (globalThis as any)[binding]
    insertionWatch = {
      token,
      seen: watchInsertion(
        target,
        wanted,
        text === "" ? "deletion" : "browser",
        () => {
          if (typeof send !== "function") return
          try {
            send(JSON.stringify({ token, blocked: null }))
          } catch {
            // Kept, for `insertionRead` to answer
            return
          }
          endInsertion()
        }
      )
    }
    return true
  }
  const insertionRead = (token: string): Response => {
    const nothing = insertionWatch?.token === token && insertionWatch.seen.nothing()
    if (insertionWatch?.token === token) endInsertion()
    if (endedInsertions.push(token) > 100) endedInsertions.shift()
    return { _tag: "Insertion", nothing }
  }

  /** The elements a page can give a shadow root, besides custom elements. */
  const SHADOW_HOSTS = [
    "article",
    "aside",
    "blockquote",
    "body",
    "div",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "main",
    "nav",
    "p",
    "section",
    "span"
  ]

  /**
   * Whether the focus may be further in than `active`, where a script can't look. An element that holds the focus in
   * its own closed shadow root matches `:focus`, but not one whose root holds a frame that has it.
   */
  const mayHideFocus = (active: Element): active is HTMLElement => {
    if (!isHTMLElement(active) || dom.shadowRoot(active) !== null) return false
    const name = dom.localName(active)
    return (SHADOW_HOSTS.includes(name) || name.includes("-")) && !dom.matches(active, ":focus")
  }

  // The active element the last insertion answered `FocusHidden` for, held weakly, since no other insertion may follow
  let hiddenAt: WeakRef<Element> | null = null

  /**
   * Inserts text where the focus is, with the document's editing command, which sends no key events: the
   * engine's own `execCommand`, taken from `Document.prototype` at install, so a page's replacement isn't called.
   * Where the browser's command dispatches no `beforeinput` (Firefox), `beforeInput` dispatches it first, as the
   * other browsers do, and a page that cancels it gets nothing inserted, though the text reached it. An armed fill
   * guard checks the target here, before anything is dispatched.
   */
  const insert = (
    text: string,
    beforeInput: boolean,
    fill: boolean,
    { claimed, frames, here }: { readonly claimed: boolean; readonly frames: boolean; readonly here: boolean }
  ): Response => {
    const active = deepActive()
    // `here` holds only for the element the focus was asked about. One gap stays: where the focus moves into a frame
    // without changing the active element, as under a body that hosts the closed root itself, a script can't see it
    const askFocus = frames && !(here && active !== null && active === hiddenAt?.deref())
    hiddenAt = null
    const guard = fillGuard
    // An armed guard, in an ancestor document too, decides before anything goes further or is dispatched
    const blocked = (): boolean => {
      if (guard === null) return false
      guard.blocked ??= guard.check()
      return guard.blocked !== null
    }
    if (blocked()) return { _tag: "Inserted", inserted: false, declined: true }
    // Checked before anything is dispatched, so going back for the focus can't insert twice
    if (claimed && !dom.hasFocus(document)) return { _tag: "FocusLeft" }
    // An `object` or `embed` can show a document too, which takes the text as an iframe's does
    const selector = "iframe, frame, object, embed"
    if (isHTML(active, "iframe") || isHTML(active, "frame") || isHTML(active, "object") || isHTML(active, "embed")) {
      return { _tag: "InFrame", selector, index: resolve([{ _tag: "Css", selector }], undefined).indexOf(active) }
    }
    // An armed guard has already found where the focus is
    if (askFocus && guard === null && active !== null && mayHideFocus(active)) {
      hiddenAt = new WeakRef(active)
      return { _tag: "FocusHidden", kept: dom.isContentEditable(active) || active === dom.body(document) }
    }
    if (beforeInput && active !== null) {
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data: text,
        bubbles: true,
        cancelable: true,
        composed: true
      })
      // The page's answer to the text, wherever its handlers then left the focus
      if (!dom.dispatchEvent(active, event)) return { _tag: "Inserted", inserted: true, declined: false }
      // Its handlers may have moved the focus or the selection
      if (blocked()) return { _tag: "Inserted", inserted: false, declined: true }
    }
    if (guard !== null) guard.begin()
    // In design mode the focus is on the body, whatever was filled, so a guarded fill watches the element guarded
    const target = guard === null ? active : guard.element
    const seen = fill && target !== null
      ? watchInsertion(target, text, beforeInput ? "dispatched" : "command")
      : undefined
    const inserted = dom.execCommand(document, "insertText", false, text)
    // The command also answers true where the page's `beforeinput` handler left the text nowhere to go
    const nothing = inserted && seen !== undefined && seen.nothing()
    seen?.remove()
    // WebKit's command dispatches `beforeinput` itself, where the guard may stop the text, and answers true all the same
    const stopped = guard !== null && guard.blocked !== null
    return { _tag: "Inserted", inserted: inserted && !stopped && !nothing, declined: stopped }
  }

  // Actions
  let stabilitySequence = 0
  let stability: {
    readonly token: string
    readonly element: Element
    readonly rect: Box
    readonly frames: number
  } | null = null

  /** State shared by ordinary and opted-in rounds; no continuation exists on the ordinary path. */
  const createAction = (request: Extract<Request, { op: "act" }>) => {
    const previous = stability !== null && request.stability === stability.token ? stability : null
    stability = null
    const state = {
      previous,
      end: now() + request.cap,
      history: [] as Array<NotReady>,
      seen: new Set<string>(),
      last: { _tag: "NoMatch" } as NotReady,
      scrolled: false,
      alignment: request.alignment,
      frames: 0,
      sampled: false,
      /** Set once a measure's document rendered no frame for `measureInterval`: later samples wait on the timer. */
      timed: false,
      tracked: null as Element | null,
      /** The tracked element's box at the last sample. */
      box: null as Box | null,
      /** How many samples in a row, the last included, had that box. */
      still: 0,
      /** How many samples of it the stability check has, at most the number it needs. */
      taken: 0,
      /** When this action's last sample was taken, by `now()`. */
      sampledAt: 0,
      /** Set once the owner stops the action; a pending clipping observation then never continues. */
      stopped: false,
      cancelObservation: undefined as (() => void) | undefined
    }
    // A blocked frame's round takes no rendering update, so it has no new sample to add to the carried ones
    if (request.samples !== undefined && request.diagnoseBlockedFrame !== true) {
      resumeSamples(request, state, request.samples)
    }
    return state
  }
  type ActionState = ReturnType<typeof createAction>
  /** Starts the stability check's samples over. */
  const dropSamples = (state: ActionState) => {
    state.box = null
    state.still = 0
    state.taken = 0
  }
  const noteAction = (state: ActionState, reason: NotReady) => {
    const key = JSON.stringify(reason)
    if (!state.seen.has(key)) {
      state.seen.add(key)
      state.history.push(reason)
    }
    state.last = reason
  }
  const actionTimeout = (request: Extract<Request, { op: "act" }>, state: ActionState): Response => {
    const { box, tracked } = state
    return {
      _tag: "NotReady",
      reason: state.last,
      history: state.history,
      scrolled: state.scrolled,
      ...(state.alignment === undefined ? {} : { alignment: state.alignment }),
      // Sampling a stability baseline is progress, not failure evidence. Only noteAction records evidence.
      checked: state.history.length > 0,
      ...(request.checks.stable === 0 || tracked === null || box === null ? {} : {
        samples: {
          element: sampledId(tracked),
          box: { x: box.x, y: box.y, width: box.width, height: box.height },
          still: state.still,
          taken: state.taken,
          timed: state.timed,
          sampledAt: state.sampledAt
        }
      })
    }
  }

  const actionFrameTimeout = (request: Extract<Request, { op: "act" }>, state: ActionState): Response => {
    if (request.checks.rendered && state.frames === 0 && request.cap >= 100) {
      noteAction(state, { _tag: "NoRenderingOpportunity" })
    }
    return actionTimeout(request, state)
  }

  /** Resolves fresh DOM and runs exactly one readiness/application check. */
  const checkAction = (
    request: Extract<Request, { op: "act" }>,
    state: ActionState
  ): Response | undefined | Promise<Response | undefined> => {
    treeScope = {}
    try {
      return checkActionIn(request, state)
    } finally {
      treeScope = null
    }
  }

  const checkActionIn = (
    request: Extract<Request, { op: "act" }>,
    state: ActionState
  ): Response | undefined | Promise<Response | undefined> => {
    const action = request.action
    // The request's own reading, which the clipping observation's continuation judges by too
    const shown = shownOf(request)
    clearTreeCaches()
    const found = resolve(request.steps, shown)
    if (found.length > 1) return strict(found, shown)
    const element = found[0]
    if (element !== state.tracked) {
      state.tracked = element ?? null
      dropSamples(state)
    }
    // Observation is asynchronous only when a clipping check is needed: a synchronous caller sees no extra turn.
    const observation = request.diagnoseBlockedFrame !== true && element !== undefined && shown !== "boxless" &&
        request.checks.inViewport &&
        visibleFragment(element, request.clip) !== null
      ? clippedByScroller(element, state.end - now(), request.clip, (cancel) => {
        state.cancelObservation = cancel
      })
      : null
    const proceed = (clipped: boolean): Response | undefined => {
      // What no waiting mends fails at once
      if (element !== undefined) {
        const control = controlTarget(element)
        if (request.checks.editable && !editableKind(control)) {
          return { _tag: "Final", final: { _tag: "NotEditable", element: describe(element) } }
        }
        if (
          (action._tag === "Checked" && checkedOf(checkedTarget(element)) === null) ||
          (action._tag === "Point" && action.checked === true && checkableForAction(element) === null)
        ) {
          return {
            _tag: "Final",
            final: {
              _tag: "WrongElement",
              expected: "a checkbox, a radio, or an ARIA checkable",
              element: describe(element)
            }
          }
        }
        if (action._tag === "Select" && !(isHTML(control, "select"))) {
          return { _tag: "Final", final: { _tag: "WrongElement", expected: "a <select>", element: describe(element) } }
        }
        if (action._tag === "FileInput" && !(isHTML(control, "input") && control.type === "file")) {
          return {
            _tag: "Final",
            final: { _tag: "WrongElement", expected: "a file input", element: describe(element) }
          }
        }
      }
      const checks = request.checks
      const evidence = state.previous
      state.previous = null
      let reason: NotReady | null = null
      // Computed once: its dialog search may walk the whole document
      let inert: NotReady | null = null
      const position = action._tag === "Point" ? action.position : null
      if (element === undefined) reason = { _tag: "NoMatch" }
      else if (checks.visible && !rendered(element, false, shown)) reason = { _tag: "NotVisible" }
      // A measure captures the element's own box, so one whose box is empty, as a display:contents element whose
      // content shows, waits until it has an area
      else if (action._tag === "Measure" && checks.visible && !ownArea(element)) reason = { _tag: "NotVisible" }
      else if (
        checks.enabled && (
          !enabledControl(element) || (action._tag === "Point" && action.checked === true &&
            !enabledControl(checkableForAction(element) ?? element))
        )
      ) reason = { _tag: "Disabled" }
      else if (checks.editable && readOnly(controlTarget(element))) reason = { _tag: "ReadOnly" }
      else if (checks.notInert && (inert = actionInert(element, shown, (request as Embedded).frameInert)) !== null) {
        reason = inert
      } else if (
        (action._tag === "Scroll" || action._tag === "Point" || checks.inViewport || checks.receivesPointer) &&
        (shown === "boxless" || !hasBox(element))
      ) reason = { _tag: "NotVisible" }
      else if (checks.inViewport && (visibleFragment(element, request.clip) === null || clipped)) {
        reason = { _tag: "OutsideViewport" }
        if (request.diagnoseBlockedFrame !== true && !state.scrolled) {
          if (position === null) scrollToFragments(element, request.clip)
          else scrollToPoint(element, position, request.clip, request.frameOrigin)
          state.scrolled = true
        }
      } else if (
        // An explicit position's point is scrolled before stability is sampled, since the scroll moves the box and
        // would start a stability pass sampled before it over
        request.diagnoseBlockedFrame !== true && position !== null && checks.inViewport &&
        scrollToPoint(element, position, request.clip, request.frameOrigin)
      ) {
        reason = { _tag: "OutsideViewport" }
        state.scrolled = true
      } else if (
        // An explicit position's point must itself be in view: part of the element being in view doesn't put it
        // there, and a point no scroller can move stays outside
        position !== null && checks.inViewport &&
        !insideBounds(positionPoint(element, position), viewportBounds(request.clip))
      ) reason = { _tag: "OutsideViewport" }
      else if (checks.stable > 0) {
        const rect = action._tag === "Measure" ? dom.getBoundingClientRect(element) : boundingRect(element)
        state.still = state.box !== null && sameRect(state.box, rect) ? state.still + 1 : 1
        state.taken = Math.min(state.taken + 1, checks.stable + 1)
        state.box = rect
        const unchanged = evidence !== null && evidence.element === element && evidence.frames === checks.stable &&
          sameRect(evidence.rect, rect)
        if (!unchanged && state.still < checks.stable + 1) {
          reason = action._tag === "Measure" && action.frame === true
            ? { _tag: "NotStable", frame: describe(element) }
            : { _tag: "NotStable" }
        }
      }
      const points = reason === null && element !== undefined && (action._tag === "Point" || checks.receivesPointer)
        ? actionPoints(element, position, request.clip, checks.receivesPointer)
        : []
      const point = points[0] ?? null
      if (reason === null && element !== undefined && (action._tag === "Point" || checks.receivesPointer)) {
        if (point === null) {
          reason = checks.inViewport ? { _tag: "OutsideViewport" } : { _tag: "OutsideViewport", unscrolled: true }
        } else if (checks.receivesPointer) {
          const hit = hitTarget(point.x, point.y)
          if (hit === null || !flatContains(pointerRecipient(element), hit)) {
            reason = missedAt(element, hit, point, request.clip, checks.inViewport)
            if (request.diagnoseBlockedFrame !== true && reason._tag === "Covered" && checks.inViewport) {
              scrollAside(element, position, request.clip, request.frameOrigin, state)
            }
          }
        }
      }
      if (reason === null && element !== undefined && action._tag === "Select") {
        const select = controlTarget(element)
        const options = isHTML(select, "select") ? elementsOf(dom.options(select)) : []
        const missing = action.choices.find((choice) =>
          !options.some((option, index) => optionMatches(option, index, choice))
        )
        if (missing !== undefined) reason = { _tag: "NoSuchOption", option: describeChoice(missing) }
        else if (checks.enabled) {
          // The native rule, as the role filters use it: :disabled differs between browsers for options.
          const off = action.choices.find((choice) =>
            options.some((option, index) =>
              optionMatches(option, index, choice) &&
              (option.disabled || dom.closest(option, "optgroup[disabled]") !== null)
            )
          )
          if (off !== undefined) reason = { _tag: "DisabledOption", option: describeChoice(off) }
        }
      }
      if (reason === null && element !== undefined) {
        if (request.diagnoseBlockedFrame === true) return
        if (
          request.apply && action._tag === "Fill" && dom.designMode(document) === "on" &&
          !(isHTML(controlTarget(element), "input") || isHTML(controlTarget(element), "textarea"))
        ) {
          const active = deepActive()
          if (
            active !== controlTarget(element) &&
            (isHTML(active, "input") || isHTML(active, "textarea"))
          ) {
            noteAction(state, { _tag: "PreparingFocus", from: describe(active) })
            active.blur()
            // Blur handlers can replace the target or change any effective check. Resolve and check again
            // through the ordinary wait loop before selecting a range or allowing native insertion.
            dropSamples(state)
            return
          }
        }
        // `ready` runs page code, such as focus handlers, which can change the tree: what follows walks it afresh
        treeScope = null
        let response = ready(
          element,
          action,
          request.apply,
          state.scrolled,
          point,
          checks,
          shown,
          (request as Embedded).frameInert
        )
        if (response._tag === "Retry") {
          reason = response.reason
        } else {
          if (
            response._tag === "Ready" && action._tag === "Point" && action.position === null &&
            checks.receivesPointer && request.clip !== undefined && points.length > 1
          ) {
            response = { ...response, candidates: points }
          }
          // Only a round that goes on to send input is followed by the lookup
          if (
            response._tag === "Ready" && request.apply && action._tag === "Point" && action.guard && point !== null
          ) {
            const recipient = pointerRecipient(element)
            if ((response.candidates ?? [point]).some((each) => shownAt(recipient, each) !== null)) {
              shownRecipient = new WeakRef(recipient)
              response = { ...response, shows: true }
            }
          }
          if (request.stability === "capture" && checks.stable > 0 && !request.apply && response._tag === "Ready") {
            const captured = {
              token: `${generation}:${++stabilitySequence}`,
              element,
              rect: state.box!,
              frames: checks.stable
            }
            stability = captured
            const token = captured.token
            onFrame(() => {
              if (stability?.token === token) stability = null
            })
            return { ...response, stability: captured.token }
          }
          return response
        }
      }
      if (reason!._tag !== "NotStable") dropSamples(state)
      // A rect still settling within its first frames is the check working, not a reason to report
      if (reason!._tag !== "NotStable" || state.taken === checks.stable + 1) noteAction(state, reason!)
      else if (state.history.length === 0) state.last = reason!
    }
    if (observation === null) return proceed(false)
    return observation.then((result) => {
      state.cancelObservation = undefined
      state.previous = null
      // A stopped action must not scroll or apply anything after its owner has gone.
      if (state.stopped || result === null || now() >= state.end) return
      clearTreeCaches()
      const current = resolve(request.steps, shown)
      // An observation belongs to one node; a replacement must start its own complete check.
      if (current.length !== 1 || current[0] !== element) return
      // The continuation runs after `checkAction` closed its tree scope, so it opens its own
      treeScope = {}
      try {
        return proceed(result)
      } finally {
        treeScope = null
      }
    })
  }

  /** Stops an action's pending clipping observation: both observers disconnect and its continuation ends. */
  const stopAction = (state: ActionState) => {
    state.stopped = true
    state.cancelObservation?.()
  }

  /**
   * The id a round's samples name each element by. It carries the engine's `generation`, so another document's
   * engine doesn't know it, and it isn't one of the `refs` a snapshot hands out.
   */
  const sampledIds = new WeakMap<Element, string>()
  let sampledCount = 0
  const sampledId = (element: Element): string => {
    let id = sampledIds.get(element)
    if (id === undefined) {
      id = `${generation}:${++sampledCount}`
      sampledIds.set(element, id)
    }
    return id
  }

  /** Goes on from an earlier round's samples, if the one match is still the element they are of. */
  const resumeSamples = (
    request: Extract<Request, { op: "act" }>,
    state: ActionState,
    samples: StabilitySamples
  ) => {
    treeScope = {}
    let found: ReadonlyArray<Element>
    try {
      clearTreeCaches()
      found = resolve(request.steps, shownOf(request))
    } finally {
      treeScope = null
    }
    const element = found[0]
    if (found.length !== 1 || element === undefined || sampledIds.get(element) !== samples.element) return
    state.tracked = element
    state.box = samples.box
    state.still = samples.still
    state.taken = samples.taken
    state.timed = samples.timed
    state.sampledAt = samples.sampledAt
    // The carried samples are the baseline: this round's first sample waits, as any later one does
    state.sampled = true
  }

  const act = (request: Extract<Request, { op: "act" }>): Promise<Response> => actRounds(request, createAction(request))

  /**
   * Whether a call applying an action in a frame ends at the blocker it found, so the action is routed again: how the
   * iframes on the way are shown, and whether one is inert, is what the call was sent, and nothing in the frame reads
   * it again. Every blocker is found before anything is written. The actions are those `appliesInRound` names.
   */
  const routesAgain = (request: Extract<Request, { op: "act" }>, state: ActionState) => {
    const tag = request.action._tag
    return request.apply && state.history.length > 0 && shownOf(request) !== undefined &&
      (tag === "Focus" || tag === "Scroll" || tag === "Fill" || tag === "Select" || tag === "SelectText" ||
        tag === "Blur")
  }

  const actRounds = async (request: Extract<Request, { op: "act" }>, state: ActionState): Promise<Response> => {
    if (request.diagnoseBlockedFrame === true) {
      return (await checkAction(request, state)) ?? actionTimeout(request, state)
    }
    while (true) {
      const left = state.end - now()
      if (left <= 0) return actionTimeout(request, state)
      // The baseline is immediate; later samples and the independent rendered check wait for a frame.
      if (state.sampled || (request.checks.rendered && !(request.checks.stable > 0))) {
        const measure = request.action._tag === "Measure"
        if (measure && state.timed) {
          // Each timer sample is a full interval after the last. One due after the round's end waits for the next
          // round, which carries the time of the last sample. A sample a throttled timer takes after the round's
          // end still counts, carried to the next round.
          const due = state.sampledAt + measureInterval - now()
          if (due > 0) await new Promise<void>((resume) => setTimer(() => resume(), Math.min(left, due)))
          // A timer can fire a little before the time it was set for: wait out the rest, or end at the round's end
          if (now() < state.sampledAt + measureInterval) continue
        } else {
          // A document that renders no frame, as an iframe out of view or a page in the background, still runs its
          // timers, which can move the element: a measure waits `measureInterval` for a frame at most, then samples
          // on the timer, since a capture never scrolls to make it render
          const wait = measure ? Math.min(left, measureInterval) : left
          if (!(await nextFrame(wait))) {
            if (!measure) return actionFrameTimeout(request, state)
            if (left <= measureInterval) return actionTimeout(request, state)
            state.timed = true
          }
        }
        state.frames++
      }
      const first = !state.sampled
      state.sampled = true
      state.sampledAt = now()
      const checked = checkAction(request, state)
      const response = checked instanceof Promise ? await checked : checked
      if (response !== undefined) return response
      // The first round returns early only when its first sample observed a blocker; after a stability
      // baseline it keeps waiting like any round, through later samples too.
      if (request.sample === true && first && state.history.length > 0) return actionTimeout(request, state)
      if (routesAgain(request, state)) return actionTimeout(request, state)
    }
  }

  /** Does what the action asks of the element, now that its checks pass. */
  const ready = (
    element: Element,
    action: Action,
    apply: boolean,
    scrolled: boolean,
    point: { x: number; y: number } | null,
    checks: Checks,
    shown: FrameShown | undefined,
    frameInert: boolean | undefined
  ): Response | { readonly _tag: "Retry"; readonly reason: NotReady } => {
    const answer = {
      _tag: "Ready" as const,
      element: describe(element),
      scrolled,
      point: null as { x: number; y: number } | null,
      draggable: false,
      checked: null as boolean | null,
      fill: null as "type" | "set" | "guarded" | null,
      selected: null as ReadonlyArray<string> | null
    }
    switch (action._tag) {
      case "Point": {
        let draggable = false
        for (let current: Element | null = element; current !== null; current = composedParent(current)) {
          if (dom.getAttribute(current, "draggable") === "true") draggable = true
        }
        if (apply && action.guard) {
          arm(pointerRecipient(element), action.guardId ?? "", action.verdict, guardReporters.get(action))
        }
        return { ...answer, point, draggable }
      }
      case "Checked":
        return { ...answer, checked: checkedOf(checkedTarget(element)) }
      case "Measure": {
        const box = dom.getBoundingClientRect(element)
        return {
          ...answer,
          box: {
            rect: { x: box.x, y: box.y, width: box.width, height: box.height },
            scroll: { x: scrollX, y: scrollY }
          }
        }
      }
      case "Blur":
        const blur = blurOf(element)
        if (blur === undefined) {
          return {
            _tag: "Final",
            final: { _tag: "WrongElement", expected: "an element with a blur method", element: describe(element) }
          }
        }
        if (apply) blur()
        return answer
      default:
        break
    }
    if (!apply) return answer
    switch (action._tag) {
      case "SelectText": {
        const target = controlTarget(element)
        if (isHTML(target, "input") || isHTML(target, "textarea")) {
          target.select()
          target.focus()
        } else {
          if (isHTMLElement(target) || isSVGElement(target)) focus(target)
          const range = dom.createRange(document)
          dom.rangeSelectNodeContents(range, target)
          const selection = getSelection()
          if (selection !== null) {
            selection.removeAllRanges()
            selection.addRange(range)
          }
        }
        return answer
      }
      case "Focus": {
        const focusable = isHTMLElement(element) || isSVGElement(element)
        // Whether the page's focus is already on it, read without `document.hasFocus()`, which is false whenever a
        // page's window lacks system focus (for example, when another window took focus under a window manager, or
        // without focus emulation): the caret would otherwise go back to the start on every key
        const wasFocused = focusable && deepActiveElement() === element
        if (focusable) focus(element)
        // Keys need no focused element: with none, they reach the body, as a shortcut's listener expects
        const miss = action.recipient === true && !nothingFocused() ? focusElsewhere(element) : null
        if (miss !== null) return focusMissed(element, miss)
        // Keys typed into an input that wasn't focused go at the start of its value, not over a selection it kept
        // from before or the whole value, which stock WebKit selects when an input gains focus
        if (
          action.forTyping === true && !wasFocused && isHTML(element, "input") &&
          deepActiveElement() === element
        ) {
          try {
            dom.setSelectionRange(element, 0, 0)
          } catch {
            // Types without the selection API throw. Of those, the ones in `textFieldsWithoutSelectionApi` still edit
            // text, and stock WebKit selects their whole value on focus: moving the page's selection to the start of
            // the editable value collapses it there without key, input, or select events. Firefox keeps an input's
            // selection apart from the page's, so there it doesn't reach the input. The others, such as checkbox or
            // range, edit no text, and the page's selection belongs to other text, which this would collapse.
            const selection = getSelection()
            if (selection !== null && textFieldsWithoutSelectionApi.has(element.type)) {
              dom.modifySelection(selection, "move", "backward", "documentboundary")
            }
          }
        }
        return answer
      }
      case "Scroll":
        scrollIntoView(element, "center", "center")
        return answer
      case "Fill": {
        // The field a label stands for takes the value; the label keeps the visibility check
        const field = controlTarget(element)
        if (invalidNumberFill(field, action.value)) {
          return { _tag: "Final", final: { _tag: "Refused", element: describe(element), value: action.value } }
        }
        const recheckFill = (): Response | { readonly _tag: "Retry"; readonly reason: NotReady } | undefined => {
          // Focus handlers may have changed the tree: read it afresh
          clearTreeCaches()
          let reason: NotReady | null = null
          // The same predicates as the readiness pass, on the same elements: a focus handler can disable the label
          if (checks.visible && !rendered(element, false, shown)) reason = { _tag: "NotVisible" }
          else if (checks.enabled && !enabledControl(element)) reason = { _tag: "Disabled" }
          else if (checks.editable && readOnly(field)) reason = { _tag: "ReadOnly" }
          else if (checks.notInert) reason = actionInert(element, shown, frameInert)
          return reason === null ? undefined : { _tag: "Retry", reason }
        }
        if (settable(field)) {
          if (fillCandidate(field, action.value) === undefined) {
            return { _tag: "Final", final: { _tag: "Refused", element: describe(element), value: action.value } }
          }
          field.focus()
          const focused = recheckFill()
          if (focused !== undefined) return focused
          // Focus handlers can change the type or its constraints. Use the current state before writing.
          if (TYPED.has(field.type)) {
            if (invalidNumberFill(field, action.value)) {
              return { _tag: "Final", final: { _tag: "Refused", element: describe(element), value: action.value } }
            }
            selectContents(field)
            const selected = recheckFill()
            if (selected !== undefined) return selected
            const miss = focusMiss(field, shown)
            if (miss !== null) return focusMissed(field, miss)
            const watched = action.watch !== undefined && startInsertion(action.watch, field, action.value)
            return { ...answer, fill: "type", watched, crlf: action.value === "\n" && isHTML(field, "input") }
          }
          const candidate = fillCandidate(field, action.value)
          if (candidate === undefined) {
            return { _tag: "Final", final: { _tag: "Refused", element: describe(element), value: action.value } }
          }
          field.value = candidate.value
          fire(field, "input")
          fire(field, "change")
          return { ...answer, fill: "set" }
        }
        selectContents(field as HTMLElement)
        // Focus and selection handlers can remove readiness before insertion.
        if (checks.editable && !editableKind(field)) {
          return { _tag: "Final", final: { _tag: "NotEditable", element: describe(element) } }
        }
        const selected = recheckFill()
        if (selected !== undefined) return selected
        const miss = focusMiss(field, shown)
        if (miss !== null) return focusMissed(field, miss)
        const fill = dom.designMode(document) === "on" &&
            !(isHTML(field, "input") || isHTML(field, "textarea"))
          ? "guarded"
          : "type"
        const watched = fill === "type" && action.watch !== undefined &&
          startInsertion(action.watch, field, action.value)
        return { ...answer, fill, watched, crlf: action.value === "\n" && isHTML(field, "input") }
      }
      case "Select": {
        const select = controlTarget(element) as HTMLSelectElement
        const chosen = new Set<HTMLOptionElement>()
        const options = elementsOf(dom.options(select))
        const matching = (option: HTMLOptionElement, index: number) =>
          action.choices.some((choice) => optionMatches(option, index, choice))
        if (select.multiple) {
          for (const [index, option] of options.entries()) {
            const matches = matching(option, index)
            option.selected = matches
            if (matches) chosen.add(option)
          }
        } else {
          // A select without multiple holds one option: the first match in document order. Setting each option's
          // `selected` would leave the last match, and deselecting them all makes a drop-down reset to its first
          // option, so the selection is set once, and -1 clears it.
          const index = options.findIndex(matching)
          select.selectedIndex = index
          if (index >= 0) chosen.add(options[index]!)
        }
        fire(select, "input")
        fire(select, "change")
        // The chosen options still selected after the events, by their current value: handlers may have changed
        // the values and labels the choices matched, or the selection itself
        const selected = elementsOf(dom.options(select)).flatMap((option) =>
          chosen.has(option) && option.selected ? [option.value] : []
        )
        return { ...answer, selected }
      }
      default:
        return answer
    }
  }

  // Reads
  const read = (request: Extract<Request, { op: "read" }>): Response => {
    const found = resolve(request.steps, shownOf(request))
    if (found.length > 1) return strict(found, shownOf(request))
    const element = found[0]
    if (element === undefined) return { _tag: "NoMatch" }
    const wrong = (expected: string): Response => ({
      _tag: "Final",
      final: { _tag: "WrongElement", expected, element: describe(element) }
    })
    switch (request.read._tag) {
      case "Text":
        return { _tag: "Read", value: textOf(element) }
      case "InnerText":
        // The HTML elements are those in the HTML namespace, in any realm; the page's `HTMLElement` global can be
        // replaced, and an adopted element's constructor belongs to another realm.
        return dom.namespaceURI(element) === "http://www.w3.org/1999/xhtml"
          ? { _tag: "Read", value: dom.innerText(element as HTMLElement) }
          : wrong("an HTML element")
      case "Value": {
        const value = valueOf(controlTarget(element))
        return value === null ? wrong("an input, a textarea, or a select") : { _tag: "Read", value }
      }
      case "Html":
        return { _tag: "Read", value: dom.outerHTML(element) }
      case "Attribute":
        return { _tag: "Read", value: dom.getAttribute(element, request.read.name) }
      case "Editable":
        return { _tag: "Read", value: editableControl(element) }
      case "Enabled":
        return { _tag: "Read", value: enabledControl(element) }
      case "Checked": {
        const control = request.read.followLabel ? checkableForAction(element) : checkedTarget(element)
        const checked = control === null ? null : checkedOf(control)
        if (
          request.read.uncheck && checked === true && isHTML(control, "input") && control.type === "radio"
        ) {
          return {
            _tag: "Final",
            final: {
              _tag: "WrongElement",
              expected: "a checkbox or a page-managed ARIA checkable to uncheck",
              element: describe(control),
              hint: "Check another radio in the group instead"
            }
          }
        }
        return checked === null ? wrong("a checkbox, a radio, or an ARIA checkable") : { _tag: "Read", value: checked }
      }
    }
  }

  // Expectations, waiting in the page
  /** Two strings as an expectation compares them: whole, or contained, and without case when it asks. */
  const compare = (text: string, value: string, whole: boolean, ignoreCase: boolean | undefined): boolean => {
    const actual = ignoreCase === true ? text.toLowerCase() : text
    const wanted = ignoreCase === true ? value.toLowerCase() : value
    return whole ? actual === wanted : actual.includes(wanted)
  }

  /** Whether a text, as written, is a string entry with whitespace collapsed, or matches a regular expression one. */
  const expected = (matcher: TextMatcher, text: string): boolean =>
    matcher._tag === "RegExp"
      ? new RegExp(matcher.source, matcher.flags).test(text)
      : compare(collapse(text), collapse(matcher.value), true, matcher.ignoreCase)

  /**
   * Whether a text, as written, contains a string entry with whitespace collapsed, or matches a regular expression
   * one.
   */
  const contains = (matcher: TextMatcher, text: string): boolean =>
    matcher._tag === "RegExp"
      ? new RegExp(matcher.source, matcher.flags).test(text)
      : compare(collapse(text), collapse(matcher.value), false, matcher.ignoreCase)

  /** A value as written, such as a class or an attribute, matched without collapsing its whitespace. */
  const rawMatches = (matcher: TextMatcher, value: string): boolean =>
    matcher._tag === "RegExp"
      ? new RegExp(matcher.source, matcher.flags).test(value)
      : compare(value, matcher.value, true, matcher.ignoreCase)

  /** An element's text for `toHaveText` and `toContainText`, as written: its rendered text when asked. */
  const expectedTextOf = (element: Element, useInnerText: boolean): string =>
    useInnerText && isHTMLElement(element) ? dom.innerText(element) : textOfNode(element)

  /**
   * What a text expectation reports it saw: the text as written when an entry is a regular expression, which tests
   * it so, and otherwise collapsed, as its strings compare it.
   */
  const observedTexts = (texts: ReadonlyArray<string>, entries: ReadonlyArray<TextMatcher>): Array<string> =>
    entries.some((entry) => entry._tag === "RegExp") ? [...texts] : texts.map(collapse)

  /** Checks an expectation once: whether it holds, and what was seen. */
  const evaluate = (
    steps: ReadonlyArray<Step>,
    expectation: Expectation,
    shown: FrameShown | undefined
  ): { passed: boolean; observed: unknown } => {
    clearTreeCaches()
    if (expectation._tag === "Title") {
      const title = collapse(dom.title(document))
      return { passed: expected(expectation.expected, title), observed: title }
    }
    if (expectation._tag === "Aria" && expectation.document) {
      const root = documentNode(walkOf(false, null, shown))
      const matches = matchPattern(expectation.pattern, root)
      return { passed: expectation.not ? !matches : matches, observed: render(root) }
    }
    const found = resolve(steps, shown)
    switch (expectation._tag) {
      case "Attached":
        return { passed: found.length === 1, observed: { matches: found.length } }
      case "Detached":
        return { passed: found.length === 0, observed: { matches: found.length } }
      case "Visible": {
        const visibleCount = found.filter((element) => visible(element, shown)).length
        return {
          passed: found.length === 1 && visibleCount === 1,
          observed: { matches: found.length, visible: visibleCount }
        }
      }
      case "Hidden": {
        const visibleCount = found.filter((element) => visible(element, shown)).length
        return { passed: visibleCount === 0, observed: { matches: found.length, visible: visibleCount } }
      }
      case "Count":
        return { passed: found.length === expectation.count, observed: found.length }
      case "Text": {
        const texts = found.map((element) => expectedTextOf(element, expectation.useInnerText))
        const observed = observedTexts(texts, expectation.expected)
        if (expectation.list) {
          return {
            passed: texts.length === expectation.expected.length &&
              texts.every((text, index) => expected(expectation.expected[index]!, text)),
            observed
          }
        }
        if (found.length !== 1) return { passed: false, observed: { matches: found.length } }
        return { passed: expected(expectation.expected[0]!, texts[0]!), observed: observed[0] }
      }
      case "ContainsText": {
        const texts = found.map((element) => expectedTextOf(element, expectation.useInnerText))
        const observed = observedTexts(texts, expectation.expected)
        if (expectation.list) {
          if (expectation.expected.length === 0) return { passed: texts.length === 0, observed }
          // Each entry is contained in a later match than the entry before it
          let next = 0
          for (const entry of expectation.expected) {
            while (next < texts.length && !contains(entry, texts[next]!)) next++
            if (next === texts.length) return { passed: false, observed }
            next++
          }
          return { passed: true, observed }
        }
        if (found.length !== 1) return { passed: false, observed: { matches: found.length } }
        return { passed: contains(expectation.expected[0]!, texts[0]!), observed: observed[0] }
      }
      case "Class": {
        const texts = found.map((element) => dom.classList(element).toString())
        if (expectation.list) {
          return {
            passed: texts.length === expectation.expected.length &&
              texts.every((text, index) => rawMatches(expectation.expected[index]!, text)),
            observed: texts
          }
        }
        if (found.length !== 1) return { passed: false, observed: { matches: found.length } }
        return { passed: rawMatches(expectation.expected[0]!, texts[0]!), observed: texts[0] }
      }
      case "ContainsClass": {
        const texts = found.map((element) => dom.classList(element).toString())
        const lists = found.map((element) => tokensOf(dom.classList(element)))
        const holds = (names: ReadonlyArray<string>, list: ReadonlyArray<string>) =>
          names.every((name) => list.includes(name))
        if (expectation.list) {
          return {
            passed: lists.length === expectation.expected.length &&
              lists.every((list, index) => holds(expectation.expected[index]!, list)),
            observed: texts
          }
        }
        if (found.length !== 1) return { passed: false, observed: { matches: found.length } }
        return { passed: holds(expectation.expected[0]!, lists[0]!), observed: texts[0] }
      }
      default:
        break
    }
    if (found.length !== 1) return { passed: false, observed: { matches: found.length } }
    const element = found[0]!
    switch (expectation._tag) {
      case "Enabled":
        return { passed: enabledControl(element), observed: enabledControl(element) ? "enabled" : "disabled" }
      case "Disabled":
        return { passed: !enabledControl(element), observed: enabledControl(element) ? "enabled" : "disabled" }
      case "Checked": {
        // Checked and unchecked read what isChecked reads; a mixed state is observed as indeterminate either way
        const { checked, state } = checkedState(checkedTarget(element))
        return {
          passed: expectation.expected === "indeterminate"
            ? state === "mixed"
            : checked === (expectation.expected === "checked"),
          observed: checked === null
            ? "not checkable"
            : state === "mixed"
            ? "indeterminate"
            : checked
            ? "checked"
            : "unchecked"
        }
      }
      case "Focused": {
        // Focused when it is the active element of its own document or shadow root, which the browser retargets to
        // each host whose tree holds focus, open or closed, whether or not the window has system focus; the
        // observation names the deepest active element reachable through open shadow roots
        const root = dom.getRootNode(element)
        const own = isShadowRoot(root)
          ? root.activeElement
          : isDocument(root)
          ? dom.activeElement(root)
          : null
        const active = deepActive()
        return { passed: own === element, observed: active === null ? "nothing focused" : describe(active) }
      }
      case "Empty": {
        const empty = dom.nodeName(element) === "INPUT" || dom.nodeName(element) === "TEXTAREA"
          ? !(element as HTMLInputElement | HTMLTextAreaElement).value
          : !dom.textContent(element)?.trim()
        return { passed: empty, observed: empty ? "empty" : "not empty" }
      }
      case "Editable": {
        const editable = editableControl(element)
        return { passed: editable, observed: editable ? "editable" : "not editable" }
      }
      case "Role": {
        const role = roleOf(element) ?? ""
        return { passed: role === expectation.expected, observed: role }
      }
      case "AccessibleName": {
        const name = shown === "boxless" ? "" : accessibleName(element, false)
        return { passed: accessibleTextMatches(name, expectation.expected, expectation.ignoreCase), observed: name }
      }
      case "AccessibleDescription":
      case "AccessibleErrorMessage": {
        const text = expectation._tag === "AccessibleDescription"
          ? shown === "boxless" ? "" : accessibleDescription(element, false)
          : accessibleErrorMessage(element, shown)
        const matches = accessibleTextMatches(text, expectation.expected, expectation.ignoreCase)
        return { passed: expectation.not ? !matches : matches, observed: text }
      }
      case "Values": {
        const control = controlTarget(element)
        if (!(isHTML(control, "select")) || !control.multiple) {
          return { passed: false, observed: "not a select element with a multiple attribute" }
        }
        const values = elementsOf(dom.selectedOptions(control)).map((option) => option.value)
        return {
          passed: values.length === expectation.expected.length &&
            values.every((value, index) => rawMatches(expectation.expected[index]!, value)),
          observed: values
        }
      }
      case "Value": {
        const value = valueOf(controlTarget(element))
        const matcher = expectation.expected
        return {
          passed: value !== null &&
            (matcher._tag === "RegExp"
              ? new RegExp(matcher.source, matcher.flags).test(value)
              : value === matcher.value),
          observed: value === null ? "not a form control" : value
        }
      }
      case "CSS": {
        const value = getComputedStyle(element, expectation.pseudo === null ? undefined : `::${expectation.pseudo}`)
          .getPropertyValue(expectation.name)
        const matcher = expectation.expected
        const matches = matcher._tag === "RegExp"
          ? new RegExp(matcher.source, matcher.flags).test(value)
          : value === matcher.value
        return { passed: expectation.not ? !matches : matches, observed: value }
      }
      case "Aria": {
        const root = rootNode(element, walkOf(false, null, shown))
        const matches = matchPattern(expectation.pattern, root)
        return { passed: expectation.not ? !matches : matches, observed: render(root) }
      }
      case "Attribute": {
        const value = dom.getAttribute(element, expectation.name)
        const matcher = expectation.expected
        return { passed: value !== null && (matcher === null || rawMatches(matcher, value)), observed: value }
      }
      default:
        return { passed: false, observed: null }
    }
  }

  // Only rounds with a host-owned token need an entry for explicit cancellation.
  let roundStops: Map<string, () => void> | undefined
  const registerRound = (token: string | undefined, stop: () => void) => {
    if (token !== undefined) (roundStops ??= new Map()).set(token, stop)
  }
  const unregisterRound = (token: string | undefined) => {
    if (token !== undefined) {
      roundStops?.delete(token)
      if (roundStops?.size === 0) roundStops = undefined
    }
  }

  // One native sample; its caller owns retries, cancellation and provisional evidence.
  const sampleViewport = (
    steps: ReadonlyArray<Step>,
    expectation: Extract<Expectation, { _tag: "Viewport" }>,
    shown: FrameShown | undefined,
    publish: (result: { passed: boolean; observed: unknown }, provisional?: boolean) => void,
    complete: (error?: unknown) => void,
    requireUnchangedRendering = false
  ): () => void => {
    let active = true
    let viewport: IntersectionObserver | undefined
    let frame: number | undefined
    const cancel = () => {
      active = false
      if (viewport !== undefined) intersections.disconnect(viewport)
      if (frame !== undefined) {
        cancelFrame(frame)
      }
    }
    const finish = (error?: unknown) => {
      if (!active) return
      cancel()
      complete(error)
    }
    clearTreeCaches()
    try {
      const found = resolve(steps, shown)
      if (found.length !== 1) {
        publish({ passed: found.length === 0 && !expectation.inViewport, observed: { matches: found.length } })
        finish()
      } else {
        publish({ passed: false, observed: { matches: 1 } }, true)
        const element = found[0]!
        const rendered = requireUnchangedRendering ? clientRects(element).length > 0 : undefined
        const answer = (ratio: () => number) => {
          if (!active) return
          clearTreeCaches()
          try {
            const current = resolve(steps, shown)
            // A new box needs a host check; moving an existing box needs no stability gate.
            if (
              current.length === 1 && current[0] === element &&
              (rendered === undefined || rendered === (clientRects(element).length > 0))
            ) {
              const observed = ratio()
              const intersects = observed > 0 && observed > expectation.ratio - 1e-9
              publish({ passed: intersects === expectation.inViewport, observed: { matches: 1, ratio: observed } })
            }
            finish()
          } catch (error) {
            finish(error)
          }
        }
        if (boxless(element)) {
          // Its ratio is that of the bounds of what the browser shows of what it renders to the bounds of all of it,
          // as an observer takes a box's
          const area = (rect: Clip | null) => rect === null ? 0 : (rect.right - rect.left) * (rect.bottom - rect.top)
          viewport = observeContents(element, {}, false, (shown, whole) =>
            answer(() => {
              const all = area(union(whole))
              return all > 0 ? area(union(shown)) / all : 0
            }))
        } else {
          viewport = intersections.create((entries) => answer(() => entries[0]!.intersectionRatio))
          intersections.observe(viewport, element)
        }
        // Firefox needs a rendering opportunity to deliver intersection observations.
        frame = onFrame(() => {})
      }
    } catch (error) {
      finish(error)
    }
    return cancel
  }

  const expectViewport = (request: Extract<Request, { op: "expect" }>): Promise<Response> =>
    new Promise((resume, reject) => {
      const expectation = request.expectation
      if (expectation._tag !== "Viewport") return
      let done = false
      let cancelObservation: (() => void) | undefined
      let frame: number | undefined
      let timer: number | undefined
      let last: { passed: boolean; observed: unknown } = { passed: false, observed: null }
      let provisional = false
      let changed = false
      let samples = 0
      // Each frame ends the round once its cap has passed: frames come on time where the cap timer may fire late
      const end = now() + Math.max(0, request.cap)
      const release = () => {
        done = true
        cancelObservation?.()
        if (frame !== undefined) cancelFrame(frame)
        if (timer !== undefined) clearTimer(timer)
        unregisterRound(request.token)
      }
      const finish = (error?: unknown) => {
        if (done) return
        release()
        if (error !== undefined) reject(error)
        else resume({ _tag: "Expected", ...last, changed, ...(provisional ? { provisional } : {}) })
      }
      const sample = () => {
        if (done) return
        if (samples > 0 && now() >= end) return finish()
        changed = samples++ > 0
        cancelObservation = sampleViewport(request.steps, expectation, shownOf(request), (result, pending) => {
          // Keep the previous complete observation while a new native observation is pending.
          if (!pending || last.observed === null) {
            last = result
            provisional = pending === true
          }
        }, (error) => {
          if (error !== undefined) finish(error)
          // The host holds only a provisional observation: the first complete one goes to it at once
          else if (last.passed || request.provisional === true && !provisional) finish()
          else {
            if (last.observed !== null && typeof last.observed === "object" && "ratio" in last.observed) changed = true
            frame = onFrame(sample)
          }
        })
      }
      setUp(() => {
        registerRound(request.token, finish)
        timer = setTimer(finish, Math.max(0, request.cap))
        sample()
      }, release)
    })

  /**
   * One round of an expectation: a check now, then again on each change the page makes (a mutation, an `input`,
   * `change` or focus event, an animation frame) until it holds or the round's cap runs out. An ordinary
   * expectation its first check settles is answered without a promise, so it needs no `Promise` of the page's; a
   * viewport expectation always makes one.
   */
  const expect = (request: Extract<Request, { op: "expect" }>): Response | Promise<Response> => {
    if (request.expectation._tag === "Viewport") {
      resolve(request.steps, shownOf(request))
      return expectViewport(request)
    }
    const first = evaluate(request.steps, request.expectation, shownOf(request))
    if (first.passed || request.cap <= 0) {
      return { _tag: "Expected", passed: first.passed, observed: first.observed, changed: false }
    }
    return new Promise((resume, reject) => {
      let done = false
      let last = first
      let observer: MutationObserver | undefined
      let frame: number | undefined
      let timer: number | undefined
      // Each frame ends the round once its cap has passed: frames come on time where the cap timer may fire late
      const end = now() + request.cap
      const stop = () => {
        done = true
        unregisterRound(request.token)
        observer?.disconnect()
        if (frame !== undefined) cancelFrame(frame)
        if (timer !== undefined) clearTimer(timer)
        for (const type of EVENTS) unlisten(type, recheck, true)
      }
      const finish = (changed: boolean) => {
        if (done) return
        stop()
        resume({ _tag: "Expected", passed: last.passed, observed: last.observed, changed })
      }
      const recheck = () => {
        if (done) return
        try {
          last = evaluate(request.steps, request.expectation, shownOf(request))
        } catch (error) {
          // A stale ref or an invalid selector found mid-round leaves the last observation, and the next round's
          // first check reports it. Anything else, such as a constructor the page has none of, ends the round: what
          // it observed before says nothing of the page now
          if (isStale(error) || isInvalidSelector(error)) return
          stop()
          return reject(error)
        }
        if (last.passed) finish(true)
      }
      const EVENTS = ["input", "change", "focusin", "focusout"]
      const tick = () => {
        if (done) return
        recheck()
        if (done) return
        if (now() >= end) finish(true)
        else frame = onFrame(tick)
      }
      setUp(() => {
        registerRound(request.token, () => finish(false))
        observer = new MutationObserver(recheck)
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
        for (const type of EVENTS) listen(type, recheck, true)
        frame = onFrame(tick)
        timer = setTimer(() => finish(true), request.cap)
      }, stop)
    })
  }

  /**
   * Watches armed for `change`: each one stops at its first change signal, which it keeps until a wait reads it, and
   * is forgotten a minute after it is armed, so one no wait reads holds nothing for long.
   */
  interface Watch {
    changed: boolean
    /** Settles the wait on this watch: with whether it changed, and whether to arm the next. */
    waiter: ((changed: boolean, arm: boolean) => void) | undefined
    stop: () => void
  }
  const watches = new Map<string, Watch>()
  const watchLifetime = 60_000
  /** Tokens released before their watch was armed, as when a wait was still pending: they are never armed. */
  const released = new Set<string>()
  const armWatch = (signals: ChangeSignals, token: string): string => {
    if (released.delete(token)) return token
    // A request sent again, as after a reroute, arms its watch once
    const earlier = watches.get(token)
    if (earlier !== undefined) {
      watches.delete(token)
      earlier.stop()
    }
    const EVENTS = signals === "all" ? ["input", "change", "focusin", "focusout"] : []
    let observer: MutationObserver | undefined
    let frame: number | undefined
    let expiry: number | undefined
    const release = () => {
      observer?.disconnect()
      if (frame !== undefined) cancelFrame(frame)
      for (const type of EVENTS) unlisten(type, noticed, true)
    }
    const watch: Watch = {
      changed: false,
      waiter: undefined,
      stop: () => {
        release()
        if (expiry !== undefined) clearTimer(expiry)
      }
    }
    // The signal is kept until a wait reads it or the watch is forgotten
    const noticed = () => {
      release()
      watch.changed = true
      watch.waiter?.(true, true)
    }
    setUp(() => {
      observer = new MutationObserver(noticed)
      if (signals !== "frames") {
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
      }
      for (const type of EVENTS) listen(type, noticed, true)
      if (signals !== "mutations") frame = onFrame(noticed)
      // A watch forgotten counts as changed: what happened since is unknown
      expiry = setTimer(() => {
        release()
        watches.delete(token)
        watch.waiter?.(true, true)
      }, watchLifetime)
    }, watch.stop)
    watches.set(token, watch)
    return token
  }
  /** The first change since a token was armed, at once if it came already, or the cap: whether it changed. */
  const change = (request: Extract<Request, { op: "change" }>): Promise<Response> =>
    new Promise((resume) => {
      const answer = (changed: boolean, arm = true) =>
        resume({ _tag: "Watching", changed, token: arm ? armWatch(request.signals ?? "all", request.next) : "" })
      if (request.token === null) return answer(false)
      const watch = watches.get(request.token)
      // Armed in another document, or forgotten: what changed since is unknown, so it counts as a change
      if (watch === undefined) return answer(true)
      if (watch.changed || request.cap <= 0) {
        watches.delete(request.token)
        watch.stop()
        return answer(watch.changed)
      }
      let settled = false
      const timer = setTimer(() => finish(false, true), request.cap)
      const finish = (changed: boolean, arm: boolean) => {
        if (settled) return
        settled = true
        watches.delete(request.token!)
        clearTimer(timer)
        watch.stop()
        answer(changed, arm)
      }
      watch.waiter = finish
    })

  /** Releases a watch, and ends a wait on it without arming another: its owner has gone. */
  const unwatch = (token: string): Response => {
    const watch = watches.get(token)
    if (watch !== undefined) {
      watches.delete(token)
      watch.stop()
      watch.waiter?.(false, false)
    } else if (!released.has(token)) {
      // A token never armed here may still be, by a wait that hasn't answered: it is remembered as long as a watch
      // would live, then forgotten
      released.add(token)
      setTimer(() => released.delete(token), watchLifetime)
    }
    return { _tag: "Watching", changed: false, token: "" }
  }

  // Snapshots

  const isFrameElement = (element: Element): boolean => isHTML(element, "iframe") || isHTML(element, "frame")

  interface Walk {
    readonly interactivity: boolean
    readonly depth: number | null
    /** Whether an iframe with no box embeds the document, so its nodes hold and are named by nothing. */
    readonly boxless: boolean
    /** The elements each owner owns through `aria-owns`, in its order; an owned element appears only under its owner. */
    readonly owns: Map<Element, Array<Element>>
    readonly owned: Set<Element>
    /** The elements the walk reached, so no element appears twice. */
    readonly visited: Set<Element>
    /** Whether each plain element read so far is a node of the interactivity snapshot. */
    readonly kept: Map<Element, boolean>
    /** Whether each element read so far adds text to its parent's when shown. */
    readonly texts: Map<Element, boolean>
  }

  /**
   * A snapshot's walk, with ownership decided for the whole document even for a scoped or depth-limited snapshot.
   * The first reachable, shown owner in tree order wins. An element can't own itself or any element above it,
   * by its flat-tree parents, its owners, or any mix of the two.
   */
  const walkOf = (interactivity: boolean, depth: number | null, shown: FrameShown | undefined): Walk => {
    const owns = new Map<Element, Array<Element>>()
    const owners = new Map<Element, Element>()
    // Above along either edge: an element's flat-tree parent and its owner both contain it
    const above = (element: Element, target: Element): boolean => {
      const seen = new Set<Element>()
      const pending: Array<Element> = [element]
      for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
        if (current === target) return true
        if (seen.has(current)) continue
        seen.add(current)
        const parent = flatParent(current)
        if (parent !== null) pending.push(parent)
        const owner = owners.get(current)
        if (owner !== undefined) pending.push(owner)
      }
      return false
    }
    // Read candidates in document order, including open shadow roots, which have no document-wide selector.
    const claims = new Map<Element, ReadonlyArray<Element>>()
    for (const element of documentElements()) {
      // A frame node exposes its own document, so it has nowhere to put owned children.
      if (isFrameElement(element)) continue
      const targets = referencedElements(element, "aria-owns")
      if (targets.length > 0) claims.set(element, targets)
    }
    const eligible = snapshotOwners(claims)
    for (const [owner, targets] of claims) {
      if (!eligible.has(owner)) continue
      for (const target of targets) {
        if (owners.has(target) || above(owner, target) || !canMoveOwned(target)) continue
        owners.set(target, owner)
        const list = owns.get(owner)
        if (list === undefined) owns.set(owner, [target])
        else list.push(target)
      }
    }
    return {
      interactivity,
      boxless: shown === "boxless",
      depth,
      owns,
      owned: new Set(owners.keys()),
      visited: new Set(),
      kept: new Map(),
      texts: new Map()
    }
  }

  const statesOf = (element: Element): Array<string> => {
    const states: Array<string> = []
    const checked = checkedState(element).state
    if (checked === "mixed") states.push("checked=mixed")
    else if (checked === true) states.push("checked")
    if (expandedOf(element) === true) states.push("expanded")
    if (selectedOf(element) === true) states.push("selected")
    if (!enabled(element)) states.push("disabled")
    if (deepActive() === element) states.push("focused")
    const pressed = pressedOf(element)
    if (pressed === "mixed") states.push("pressed=mixed")
    else if (pressed === true) states.push("pressed")
    if (validationMessageOf(element) !== null) states.push("invalid")
    return states
  }

  const validationMessageOf = (element: Element): string | null => {
    if (
      (isHTML(element, "input") || isHTML(element, "select") ||
        isHTML(element, "textarea") || isHTML(element, "button") ||
        isHTML(element, "fieldset") || isHTML(element, "output")) &&
      element.willValidate && !element.validity.valid
    ) return element.validationMessage
    return null
  }

  /** What makes an element with no role look interactive. */
  const evidenceOf = (element: Element): Array<string> => {
    const evidence: Array<string> = []
    if (isHTML(element, "input") && element.type === "password") evidence.push("password")
    const parent = composedParent(element)
    // `cursor` is inherited, in the flat tree: only the element that sets it counts
    const inheritsFrom = flatParent(element)
    if (
      getComputedStyle(element).cursor === "pointer" &&
      (inheritsFrom === null || getComputedStyle(inheritsFrom).cursor !== "pointer")
    ) evidence.push("cursorPointer")
    if (dom.hasAttribute(element, "tabindex") && isHTMLElement(element) && dom.tabIndex(element) >= 0) {
      evidence.push("tabindex")
    }
    if (
      isHTMLElement(element) && dom.isContentEditable(element) &&
      !(isHTMLElement(parent) && dom.isContentEditable(parent))
    ) evidence.push("contentEditable")
    if (dom.hasAttribute(element, "onclick")) evidence.push("onclickAttribute")
    return evidence
  }

  const clip = (text: string) => text.length > 80 ? `${text.slice(0, 80)}…` : text

  const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "listbox", "slider", "spinbutton", "editable"])
  const fieldKinds = new Map<Element, boolean>()
  const fieldOf = (element: Element): boolean => {
    const cached = fieldKinds.get(element)
    if (cached !== undefined) return cached
    const field = FIELD_ROLES.has(roleOf(element) ?? "") || isHTML(element, "select") ||
      typed(element) || settable(element) || contentEditable(element)
    fieldKinds.set(element, field)
    return field
  }

  // The flat-tree parent of any node, text included, as `flatParent` is an element's: field ancestry follows it.
  const fieldParent = (node: Node): Node | null => {
    const slot = isElement(node) ? dom.assignedSlot(node) : isText(node) ? node.assignedSlot : null
    if (slot !== null) return slot
    const parent = dom.parentNode(node)
    return isShadowRoot(parent) ? parent.host : parent
  }

  const fieldAncestry = new Map<Node, boolean>()
  /** Whether `node` is a field or inside one: through its ancestors, assigned slots and shadow hosts. */
  const withinField = (node: Node): boolean => {
    const cached = fieldAncestry.get(node)
    if (cached !== undefined) return cached
    const path: Array<Node> = []
    let field = false
    for (let current: Node | null = node; current !== null; current = fieldParent(current)) {
      const known = fieldAncestry.get(current)
      if (known !== undefined) {
        field = known
        break
      }
      path.push(current)
      if (isElement(current) && fieldOf(current)) {
        field = true
        break
      }
    }
    // Cache negative paths too: nested clickables must not repeat a full ancestor walk per contributor.
    for (const ancestor of path) fieldAncestry.set(ancestor, field)
    return field
  }

  const inField = (node: Node): boolean => provenance && withinField(node)

  const fieldText = new Map<Element, boolean>()
  // Follow textOf's actual flat-tree contributors. Each subtree is classified at most once per walk.
  const textContainsField = (element: Element): boolean => {
    if (!provenance) return false
    const cached = fieldText.get(element)
    if (cached !== undefined) return cached
    const field = textOfNode(element).trim() !== "" && (inField(element) ||
      flatChildNodes(element).some((child) =>
        isElement(child)
          ? textContainsField(child)
          : dom.nodeType(child) === TEXT_NODE && (dom.nodeValue(child) ?? "").trim() !== "" && inField(child)
      ))
    fieldText.set(element, field)
    return field
  }

  const clearTreeCaches = (): void => {
    rawText.clear()
    shownText.clear()
    shownTextOf.clear()
    objectFallback.clear()
    roleCache.clear()
    nameCache.clear()
    hiddenNameCache.clear()
    nameSources.clear()
    hiddenNameSources.clear()
    descriptionCache.clear()
    hiddenDescriptionCache.clear()
    inertness = undefined
    inertAncestors.clear()
    selectsAbove.clear()
    ancestries.clear()
    insideModal.clear()
    escaped = undefined
    namesFromContent.clear()
    namesFromFields.clear()
    provenance = false
    documentLang = undefined
    quoteDepths.clear()
    firstLetters.clear()
    passedFirstLetter.clear()
    madeNoBox.clear()
    fieldKinds.clear()
    fieldAncestry.clear()
    fieldText.clear()
  }

  /** An inferred node's name: its accessible name, or where one can be read from. */
  const inferredName = (element: Element): SnapNode["name"] => {
    // A snapshot is text to read, so its names show a non-breaking space as a space
    const accessible = collapse(accessibleName(element, false))
    if (accessible !== "") {
      return {
        _tag: "Accessible",
        value: accessible,
        ...(namesFromFields.has(element) ? { fieldContent: true } : {})
      }
    }
    const own = renderedTextOf(element, false)
    if (own.text !== "") {
      return {
        _tag: "Inferred",
        value: clip(own.text),
        from: "text",
        ...(own.field ? { fieldContent: true } : {})
      }
    }
    const title = collapse(dom.getAttribute(element, "title") ?? "")
    if (title !== "") return { _tag: "Inferred", value: title, from: "title" }
    const placeholder = collapse(
      dom.getAttribute(element, "placeholder") ?? dom.getAttribute(element, "aria-placeholder") ??
        dom.getAttribute(element, "data-placeholder") ?? ""
    )
    if (placeholder !== "") return { _tag: "Inferred", value: placeholder, from: "placeholder" }
    const image = dom.querySelector(element, "img[alt]")
    const alt = collapse((image === null ? null : dom.getAttribute(image, "alt")) ?? "")
    if (alt !== "") {
      return {
        _tag: "Inferred",
        value: alt,
        from: "alt",
        ...(image !== null && inField(image) ? { fieldContent: true } : {})
      }
    }
    const previous = dom.previousElementSibling(element)
    const nearby = previous === null ? null : renderedTextOf(previous, true)
    if (nearby !== null && nearby.text !== "" && nearby.text.length <= 40) {
      return {
        _tag: "Inferred",
        value: nearby.text,
        from: "nearbyLabel",
        ...(nearby.field ? { fieldContent: true } : {})
      }
    }
    return { _tag: "None" }
  }

  const textNode = (value: string): SnapNode => ({
    ref: null,
    role: { _tag: "Aria", role: "text" },
    name: { _tag: "Accessible", value },
    states: [],
    validationMessage: null,
    children: [],
    frame: false
  })

  /** What a rendered-text walk does with what it reads. */
  interface TextReader {
    /** Adds text the walk reads: a text node's, or `node`'s pseudo-element content. */
    readonly text?: (value: string, node: Node) => void
    /** Whether the walk enters an element, `owned` when an owner reaches it through `aria-owns`. */
    readonly enters: (element: Element, owned: boolean) => boolean
    /** Reads a shown element as a node of its own, returning `true` when it does, so its content isn't text here. */
    readonly node: (element: Element) => boolean
    /** The elements an element owns through `aria-owns`, read after its children. */
    readonly owns: (element: Element) => Iterable<Element>
  }

  /**
   * Walks what a page renders as text, as a snapshot reads it: elements outside the accessibility tree add nothing,
   * only rendered children are read, `::before` and `::after` content counts, and an element that doesn't run inline
   * is separated from its neighbours by spaces. `visit` reads a node itself; `contents` reads a node's content.
   */
  const renderedTextWalk = (reader: TextReader) => {
    const visit = (node: Node, textShown: boolean, owned = false): void => {
      if (dom.nodeType(node) === 3) {
        if (textShown) reader.text?.(dom.textContent(node) ?? "", node)
        return
      }
      if (!(isElement(node)) || SKIPPED.has(dom.localName(node)) || drawn(node)) return
      if (!reader.enters(node, owned)) return
      const present = presence(node)
      if (present === "absent") return
      if (present === "inert") {
        // An inert ancestor of the topmost modal dialog adds nothing of its own, but the dialog escapes it
        if (modalAncestors().has(node)) {
          for (const child of flatChildNodes(node)) visit(child, false)
        }
        return
      }
      const shown = present === "shown"
      if (shown && reader.node(node)) return
      // As in a name, only an inline element's text runs into its neighbours'
      const separator = reader.text === undefined || runsInline(node) ? "" : " "
      reader.text?.(separator, node)
      contents(node, shown)
      reader.text?.(separator, node)
    }
    // `named` says the parent's `label` attribute names its node, so the label isn't text within it
    const contents = (parent: Node, shown = true, named = false): void => {
      if (!(isElement(parent))) {
        for (const child of renderedChildNodes(parent)) visit(child, shown)
        return
      }
      if (!skipsContent(parent)) {
        if (shown) {
          const before = cssContent(parent, "::before") ?? ""
          // Firefox draws an option group's label as its `::before`, after a zero-width space. An author's own says
          // something else.
          const drawnLabel = named && optionLabelIsBefore &&
            flatString(before) === flatString(dom.getAttribute(parent, "label") ?? "")
          reader.text?.(drawnLabel ? "" : before, parent)
          reader.text?.(generatedObjectChildren(parent), parent)
        }
        // A native option with a label shows that in place of its child nodes, and an option group shows its label
        // before them, in stock WebKit only inside a `select`. Where the browser draws the label as the element's
        // own `::before`, it has been read, or an author's `::before` shows instead of it.
        const option = isHTML(parent, "option")
        const label = (option || isHTML(parent, "optgroup")) && (!webkit || selectOf(parent) !== null)
          ? dom.getAttribute(parent, "label") ?? ""
          : ""
        // An option group's label isn't listed where it names the group's node, or where Chromium doesn't draw it:
        // beside a `legend` child
        const unlisted = !option && (named ||
          (!webkit && elementsOf(dom.children(parent)).some((child) => isHTML(child, "legend"))))
        if (label !== "" && shown && !optionLabelIsBefore && !unlisted) {
          reader.text?.(option ? label : ` ${label} `, parent)
        }
        if (label === "" || !option) { for (const child of renderedChildNodes(parent)) visit(child, shown) }
        if (shown) reader.text?.(cssContent(parent, "::after") ?? "", parent)
      }
      // Owned elements follow the parent's contents and are judged where they render.
      for (const owned of reader.owns(parent)) visit(owned, true, true)
    }
    return { visit, contents }
  }

  /** Find the shown candidates a document snapshot can reach before moving any owned nodes. */
  const snapshotOwners = (claims: ReadonlyMap<Element, ReadonlyArray<Element>>): Set<Element> => {
    const eligible = new Set<Element>()
    if (claims.size === 0) return eligible
    const root = dom.documentElement(document)
    if (root === null) return eligible
    if (claims.has(root) && presence(root) === "shown") eligible.add(root)
    renderedTextWalk({
      enters: () => eligible.size < claims.size,
      node: (element) => {
        if (claims.has(element)) eligible.add(element)
        return isFrameElement(element)
      },
      owns: () => []
    }).contents(root)
    return eligible
  }

  const shownText = new Map<Element, { readonly text: string; readonly field: boolean }>()
  const shownTextOf = new Map<Element, { readonly text: string; readonly field: boolean }>()
  /**
   * The text a snapshot reads in an element, whitespace collapsed, for a name it infers: its content, or with
   * `itself` the element as a whole, which gives nothing when it isn't rendered. `field` says whether text a field
   * holds contributes to it.
   */
  const renderedTextOf = (element: Element, itself: boolean): { readonly text: string; readonly field: boolean } => {
    const cache = itself ? shownTextOf : shownText
    const cached = cache.get(element)
    if (cached !== undefined) return cached
    let text = ""
    let field = false
    const walk = renderedTextWalk({
      text: (value, node) => {
        text += value
        if (!field && value.trim() !== "" && inField(node)) field = true
      },
      enters: () => true,
      node: () => false,
      owns: () => []
    })
    if (itself) walk.visit(element, true)
    else walk.contents(element)
    const read = { text: collapse(text.replace(/[\u200b\u00ad]/g, "")), field }
    cache.set(element, read)
    return read
  }

  /** The nodes under `parent`: text runs merged, elements without a role giving theirs to the parent. */
  const childrenOf = (parent: Node, level: number, walk: Walk, named = false): Array<SnapNode> => {
    const out: Array<SnapNode> = []
    let pending = ""
    const flush = () => {
      const text = collapse(pending.replace(/[\u200b\u00ad]/g, ""))
      pending = ""
      if (text !== "") out.push(textNode(text))
    }
    renderedTextWalk({
      text: (value) => {
        pending += value
      },
      // An owned element appears under its owner instead of where it is
      enters: (element, owned) => {
        if ((!owned && walk.owned.has(element)) || walk.visited.has(element)) return false
        walk.visited.add(element)
        return true
      },
      node: (element) => {
        const made = elementNode(element, level, walk)
        if (made === null) return false
        flush()
        out.push(made)
        return true
      },
      owns: (owner) => walk.owns.get(owner) ?? []
    }).contents(parent, true, named)
    flush()
    return out
  }

  /**
   * How the walk reads an element: `absent` when it and its subtree add nothing (including inside a select when the
   * select is hidden from accessibility, the element or an ancestor below the select is `display: none`, or an
   * ancestor up to and including the select doesn't render its child or skips its content),
   * `inert` when it is inert, and otherwise whether it is shown or only holds what may be (`visibility: hidden`, a
   * `display: contents` element).
   */
  const presence = (element: Element, generatedIn?: HTMLObjectElement): "absent" | "inert" | "hidden" | "shown" => {
    if (ariaHidden(element)) return "absent"
    if (inert(element)) return "inert"
    const display = getComputedStyle(element).display
    if (display === "none") return "absent"
    // Nothing inside a closed select has a box, so selectPresence decides it from the select's hiddenness, display:
    // none on the element or an ancestor below the select, child rendering and skipped content up to and including
    // the select, and the element's own visibility, as hiddenFromAccessibility does.
    const select = selectOf(element)
    if (select !== null) return selectPresence(element, select)
    if (display !== "contents" && !dom.checkVisibility(element)) return "absent"
    const shown = display === "contents"
      ? contentsShown(element, undefined, generatedIn)
      : dom.checkVisibility(element, { visibilityProperty: true })
    return shown ? "shown" : "hidden"
  }

  /**
   * An ownership edge can move a visible target or a visibility-hidden wrapper whose descendants can still show.
   * Check the wrapper's original ancestry before moving it, so ownership cannot bypass a pruned subtree.
   */
  const canMoveOwned = (element: Element): boolean => {
    if (!hiddenFromAccessibility(element)) return true
    if (getComputedStyle(element).visibility === "visible" || presence(element) !== "hidden") return false
    let child = element
    for (let parent = flatParent(child); parent !== null; child = parent, parent = flatParent(parent)) {
      const style = getComputedStyle(parent)
      if (
        ariaHidden(parent) || style.display === "none" ||
        skipsContent(parent, style) || !rendersChild(parent, child)
      ) return false
    }
    return true
  }

  const showsText = (text: string | null | undefined): boolean =>
    collapse((text ?? "").replace(/[\u200b\u00ad]/g, "")) !== ""

  /** Whether an element's text, its pseudo-elements' and that of what gives its children to it, shows in its children. */
  const holdsText = (element: Element, walk: Walk): boolean => {
    const known = walk.texts.get(element)
    if (known !== undefined) return known
    // An aria-owns cycle reads as no text
    walk.texts.set(element, false)
    const holds = (!skipsContent(element) &&
      (showsText(cssContent(element, "::before")) || showsText(cssContent(element, "::after")) ||
        showsText(generatedObjectChildren(element)) ||
        renderedChildNodes(element).some((child) => textIn(child, true, walk, false)))) ||
      (walk.owns.get(element) ?? []).some((owned) => textIn(owned, true, walk, true))
    walk.texts.set(element, holds)
    return holds
  }

  /** Whether a node adds text to its parent's in the snapshot: only rendered children count, as in `childrenOf`. */
  const textIn = (node: Node, textShown: boolean, walk: Walk, owned: boolean): boolean => {
    if (dom.nodeType(node) === 3) return textShown && showsText(dom.textContent(node))
    if (!(isElement(node)) || SKIPPED.has(dom.localName(node)) || drawn(node)) return false
    if (!owned && walk.owned.has(node)) return false
    const present = presence(node)
    if (present === "absent" || present === "inert") return false
    if (present === "hidden") {
      return (!skipsContent(node) &&
        renderedChildNodes(node).some((child) => textIn(child, false, walk, false))) ||
        (walk.owns.get(node) ?? []).some((child) => textIn(child, true, walk, true))
    }
    return !isNode(node, walk) && holdsText(node, walk)
  }

  /** Whether an element shown in the interactivity snapshot is a node of its own. */
  const isNode = (element: Element, walk: Walk): boolean => {
    if (isFrameElement(element)) return true
    const role = roleOf(element)
    if (role !== null && role !== "generic" && role !== "none" && role !== "presentation") return true
    if (evidenceOf(element).length > 0) return true
    return role !== "none" && role !== "presentation" && keptGeneric(element, walk)
  }

  /**
   * Whether a plain element, with no role or `generic`, is a `generic` node of the interactivity snapshot: when it has
   * a name, or text of its own shows among its children, except an inline element whose only child is text, which
   * stays part of its parent's text even when it has a name. Any other plain element gives its children to its parent,
   * so wrappers collapse. The document's `html` and `body` are the document node's.
   */
  const keptGeneric = (element: Element, walk: Walk): boolean => {
    const known = walk.kept.get(element)
    if (known !== undefined) return known
    const local = dom.localName(element)
    const children = flatChildNodes(element)
    const inlineText = getComputedStyle(element).display === "inline" && children.length === 1 &&
      dom.nodeType(children[0]!) === 3
    const kept = local !== "html" && local !== "body" && !inlineText &&
      (collapse(accessibleName(element, false)) !== "" || holdsText(element, walk))
    walk.kept.set(element, kept)
    return kept
  }

  /**
   * The nodes under a node at `level`. At the depth limit they are dropped, unless they are a single text run, which
   * reads as the node's own text; past it they aren't walked.
   */
  const childrenWithin = (parent: Node, level: number, walk: Walk, named = false): Array<SnapNode> => {
    if (walk.boxless || (walk.depth !== null && level > walk.depth)) return []
    const children = childrenOf(parent, level + 1, walk, named)
    if (walk.depth === null || level < walk.depth) return children
    return children.length === 1 && children[0]!.role._tag === "Aria" && children[0]!.role.role === "text"
      ? children
      : []
  }

  /** An element's own node, or `null` when it gives its children to its parent. */
  const elementNode = (element: Element, level: number, walk: Walk): SnapNode | null => {
    const frame = isFrameElement(element)
    const role = frame ? "iframe" : roleOf(element)
    const plain = role === null || role === "generic" || role === "none" || role === "presentation"
    let inferred: Extract<SnapNode["role"], { _tag: "Inferred" }> | null = null
    if (plain && walk.interactivity) {
      const evidence = evidenceOf(element)
      if (evidence.length > 0) {
        inferred = {
          _tag: "Inferred",
          role: evidence.includes("password") || evidence.includes("contentEditable")
            ? "editable"
            : evidence.includes("cursorPointer") || evidence.includes("onclickAttribute")
            ? "clickable"
            : "focusable",
          evidence
        }
      }
    }
    if (plain && inferred === null) {
      if (!walk.interactivity || role === "none" || role === "presentation" || !keptGeneric(element, walk)) return null
      return made(element, { _tag: "Aria", role: "generic" }, level, walk, false)
    }
    return made(element, inferred ?? { _tag: "Aria", role: role! }, level, walk, frame)
  }

  const made = (
    element: Element,
    role: SnapNode["role"],
    level: number,
    walk: Walk,
    frame: boolean
  ): SnapNode => {
    // A snapshot is text to read, so its names show a non-breaking space as a space
    const accessible = walk.boxless ? "" : collapse(accessibleName(element, false))
    const field = provenance && fieldOf(element)
    const name: SnapNode["name"] = !walk.boxless && role._tag === "Inferred" && !role.evidence.includes("password")
      ? inferredName(element)
      : accessible === ""
      ? { _tag: "None" }
      : {
        _tag: "Accessible",
        value: accessible,
        ...(field && namesFromContent.has(element) ? { from: "text" as const } : {}),
        ...(namesFromFields.has(element) ? { fieldContent: true } : {})
      }
    // Only a role that takes a level has one, so an h2 with role="tab" has none
    const level_ = role._tag === "Aria" && LEVEL_ROLES.has(role.role) ? levelOf(element) : 0
    const source = nameSources.get(element)
    const labelNamed = source === "native" && isHTML(element, "optgroup") &&
      !blankGroupLabel(dom.getAttribute(element, "label") ?? "")
    let children = frame ? [] : childrenWithin(element, level, walk, labelNamed)
    // Text that only repeats the node's name isn't a node of its own. A name from content, or from an option's
    // text, spaces its parts differently from text, so white space doesn't count between those two. A `label`
    // attribute is taken as written, so its white space does.
    const unspaced = (text: string): string => text.replace(/\s+/g, "")
    const compared =
      source === "content" || (source === "native" && isHTML(element, "option") && !dom.getAttribute(element, "label"))
        ? unspaced
        : (text: string): string => text
    if (
      name._tag !== "None" && children.length === 1 && children[0]!.role._tag === "Aria" &&
      children[0]!.role.role === "text" && children[0]!.name._tag !== "None" &&
      compared(children[0]!.name.value) === compared(collapse(name.value))
    ) children = []
    return {
      ref: refFor(element),
      role,
      name,
      states: statesOf(element),
      ...(level_ > 0 ? { level: level_ } : {}),
      ...(field ? { editable: true } : {}),
      validationMessage: validationMessageOf(element),
      children,
      // An iframe with no box holds nothing to stitch in
      frame: frame && !walk.boxless && hasBox(element)
    }
  }

  /** A subtree's root: the element's node, or a generic one when it has no role of its own. */
  const rootNode = (element: Element, walk: Walk): SnapNode =>
    elementNode(element, 0, walk) ?? made(element, { _tag: "Aria", role: "generic" }, 0, walk, false)

  /** The document's root. */
  const documentNode = (walk: Walk): SnapNode => {
    const title = collapse(dom.title(document))
    const root = dom.documentElement(document)
    return {
      ref: null,
      role: { _tag: "Aria", role: "document" },
      name: title === "" ? { _tag: "None" } : { _tag: "Accessible", value: title },
      states: [],
      validationMessage: null,
      children: root === null ? [] : childrenWithin(root, 0, walk),
      frame: false
    }
  }

  const snapshot = (request: Extract<Request, { op: "snapshot" }>): Response => {
    provenance = request.provenance === true
    const walk = walkOf(request.interactivity, request.depth, shownOf(request))
    if (request.steps === null) return { _tag: "Snapshot", root: documentNode(walk), generation }
    const found = resolve(request.steps, shownOf(request))
    if (found.length > 1) return strict(found, shownOf(request))
    if (found.length === 0) return { _tag: "NoMatch" }
    return { _tag: "Snapshot", root: rootNode(found[0]!, walk), generation }
  }

  const nameMatches = (matcher: TextMatcher, name: SnapNode["name"]): boolean => {
    const value = name._tag === "None" ? "" : name.value
    return matcher._tag === "RegExp"
      ? new RegExp(matcher.source, matcher.flags).test(value)
      : collapse(value) === collapse(matcher.value)
  }

  /** Whether a node matches a pattern: its role and name, and its children as the pattern states. */
  const matchPattern = (pattern: Pattern, node: SnapNode): boolean => {
    if (pattern._tag === "Text") {
      return node.role._tag === "Aria" && node.role.role === "text" && nameMatches(pattern.value, node.name)
    }
    if (pattern._tag === "Anywhere") return matchAnywhere(pattern.children, node)
    if (node.role._tag !== "Aria" || node.role.role !== pattern.role || !nameMatches(pattern.name, node.name)) {
      return false
    }
    return statesMatch(pattern.states, node) && matchChildren(pattern.children, node)
  }

  /** Whether a node has the level and states a pattern states. */
  const statesMatch = (states: PatternStates, node: SnapNode): boolean => {
    if (states.level !== undefined && node.level !== states.level) return false
    const has = (state: string) => node.states.includes(state)
    const checked = has("checked") ? true : has("checked=mixed") ? "mixed" : false
    const pressed = has("pressed") ? true : has("pressed=mixed") ? "mixed" : false
    if (states.checked !== undefined && states.checked !== checked) return false
    if (states.pressed !== undefined && states.pressed !== pressed) return false
    for (const state of ["expanded", "selected", "disabled", "invalid", "focused"] as const) {
      const expected = states[state]
      if (expected !== undefined && has(state) !== expected) return false
    }
    return true
  }

  /** Whether the node, or any node beneath it, has children that match. */
  const matchAnywhere = (children: PatternChildren, node: SnapNode): boolean =>
    matchChildren(children, node) || node.children.some((child) => matchAnywhere(children, child))

  /** Whether a node's children match as a pattern states. */
  const matchChildren = (children: PatternChildren, node: SnapNode): boolean => {
    switch (children._tag) {
      case "Unchecked":
        return true
      case "Exactly":
        return children.patterns.length === node.children.length &&
          children.patterns.every((each, index) => matchPattern(each, node.children[index]!))
      case "Including": {
        let at = 0
        for (const each of children.patterns) {
          while (at < node.children.length && !matchPattern(each, node.children[at]!)) at++
          if (at === node.children.length) return false
          at++
        }
        return true
      }
    }
  }

  /** Edits between two short strings (Levenshtein). */
  const distance = (a: string, b: string): number => {
    if (Math.abs(a.length - b.length) > 2) return 3
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
    for (let i = 1; i <= a.length; i++) {
      const row = [i]
      for (let j = 1; j <= b.length; j++) {
        row.push(Math.min(row[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)))
      }
      previous = row
    }
    return previous[b.length]!
  }

  const explain = (steps: ReadonlyArray<Step>, shown: FrameShown | undefined): Response => {
    if (resolve(steps, shown).length > 0) {
      return { _tag: "Explained", matched: true, nearest: null, suggestions: [], prefix: steps.length }
    }
    let prefix = steps.length - 1
    let anchor: Element | null = null
    for (; prefix > 0; prefix--) {
      const found = resolve(steps.slice(0, prefix), shown)
      if (found.length > 0) {
        anchor = found[0]!
        break
      }
    }
    const nearest = anchor === null ? null : render(rootNode(anchor, walkOf(false, 2, shown)))
    const suggestions: Array<{ role: string; name: string }> = []
    const last = steps.at(-1)
    if (last !== undefined && last._tag === "Role" && last.name !== null && last.name._tag === "String") {
      const wanted = collapse(last.name.value).toLowerCase()
      for (const element of elementsUnder(anchor ?? document)) {
        if (roleOf(element) !== last.role || shown === "boxless" || hiddenFromAccessibility(element)) continue
        const name = accessibleName(element, false)
        const lower = collapse(name).toLowerCase()
        if (name === "" || suggestions.some((each) => each.name === name)) continue
        if (lower.includes(wanted) || wanted.includes(lower) || distance(lower, wanted) <= 2) {
          suggestions.push({ role: last.role, name })
        }
        if (suggestions.length === 5) break
      }
    }
    return { _tag: "Explained", matched: false, nearest, suggestions, prefix }
  }

  const rect = (steps: ReadonlyArray<Step>, shown: FrameShown | undefined): Response => {
    const found = resolve(steps, shown)
    if (found.length > 1) return strict(found, shown)
    if (found.length === 0) return { _tag: "NoMatch" }
    const box = dom.getBoundingClientRect(found[0]!)
    return {
      _tag: "Rect",
      rect: { x: box.x, y: box.y, width: box.width, height: box.height },
      scroll: { x: scrollX, y: scrollY }
    }
  }

  const viewport = (): Response => {
    const visual = globalThis.visualViewport
    return {
      _tag: "Viewport",
      rect: visual
        ? { x: visual.pageLeft, y: visual.pageTop, width: visual.width, height: visual.height }
        : {
          x: scrollX,
          y: scrollY,
          width: document.documentElement.clientWidth,
          height: document.documentElement.clientHeight
        }
    }
  }

  /**
   * The document's child nodes serialized in order: the doctype, and any comment or processing instruction before
   * or after the document element, as they are, and the document element through `rootHtml`.
   */
  const html = (includeShadow: boolean): Response => {
    let value = ""
    for (let node = dom.firstChild(document); node !== null; node = dom.nextSibling(node)) {
      value += dom.nodeType(node) === ELEMENT_NODE
        ? rootHtml(node as Element, includeShadow)
        : dom.serializeToString(xmlSerializer ??= new XMLSerializer(), node)
    }
    return { _tag: "Read", value }
  }

  /** The document element's HTML, with its open shadow roots when `includeShadow`, and without the library's hosts. */
  const rootHtml = (root: Element, includeShadow: boolean): string => {
    if (includeShadow) return withShadow(root)
    const hosts = [overlayHost, maskHost].filter((host): host is Element => host !== null && dom.contains(root, host))
    if (hosts.length === 0) return dom.outerHTML(root)
    // The library's hosts leave the page's HTML by node, wherever the page moved them: the document element is
    // copied into a document with no browsing context, where nothing upgrades, loads or observes, and each host's
    // copy, found by its path of child indices, is removed before serializing. The page's tree is never touched
    const paths = hosts.map((host) => {
      const path: Array<number> = []
      for (let node: Node = host; node !== root;) {
        const parent = dom.parentNode(node)!
        const siblings = dom.childNodes(parent)
        let index = 0
        while (siblings[index] !== node) index++
        path.unshift(index)
        node = parent
      }
      return path
    })
    const inert = dom.createHTMLDocument(dom.implementation(document), "")
    const copy = dom.importNode(inert, root, true) as Element
    // Every copy is found before any is removed, so one's removal doesn't move another's path
    const twins = paths.map((path) => {
      let twin: Node = copy
      for (const index of path) twin = dom.childNodes(twin)[index]!
      return twin
    })
    for (const twin of twins) remove(twin)
    return dom.outerHTML(copy)
  }

  /** Removes a node of a copy from its parent, if it has one. */
  const remove = (node: Node): void => {
    const parent = dom.parentNode(node)
    if (parent !== null) dom.removeChild(parent, node)
  }

  /**
   * `root`'s HTML with each open shadow root inside its host as declarative shadow DOM. The tree is copied into a
   * document with no browsing context, as `html` copies it, and a copy keeps only the clonable shadow roots: walking
   * the page's tree and the copy side by side, a template's contents included, each open root the copy lacks is
   * attached again to its host's copy, with its mode and flags, and filled with copies of its children. The
   * library's hosts are left out of the copy wherever they are, a shadow root included, and the page's tree is never
   * touched.
   */
  const withShadow = (root: Element): string => {
    const inert = dom.createHTMLDocument(dom.implementation(document), "")
    const copy = dom.importNode(inert, root, true) as Element
    const roots: Array<ShadowRoot> = []
    const drawnTwins: Array<Node> = []
    const walk = (node: Node, twin: Node): void => {
      if (drawn(node)) {
        drawnTwins.push(twin)
        return
      }
      if (dom.nodeType(node) === ELEMENT_NODE) {
        const open = dom.shadowRoot(node as Element)
        if (open !== null) {
          // A clonable root was copied with its host; any other is attached to the copy and filled here
          let twinRoot = dom.shadowRoot(twin as Element)
          if (twinRoot === null) {
            twinRoot = dom.attachShadow(twin as Element, {
              mode: "open",
              delegatesFocus: open.delegatesFocus,
              slotAssignment: open.slotAssignment,
              clonable: open.clonable,
              serializable: open.serializable
            })
            for (let child = dom.firstChild(open); child !== null; child = dom.nextSibling(child)) {
              dom.appendChild(twinRoot, dom.importNode(inert, child, true))
            }
          }
          roots.push(twinRoot)
          walk(open, twinRoot)
        }
        // A template's contents are a fragment of their own, not its children
        if (
          dom.localName(node as Element) === "template" &&
          dom.namespaceURI(node as Element) === "http://www.w3.org/1999/xhtml"
        ) {
          walk(dom.templateContent(node as HTMLTemplateElement), dom.templateContent(twin as HTMLTemplateElement))
        }
      }
      for (
        let child = dom.firstChild(node), childTwin = dom.firstChild(twin);
        child !== null;
        child = dom.nextSibling(child), childTwin = dom.nextSibling(childTwin!)
      ) walk(child, childTwin!)
    }
    walk(root, copy)
    // Every copy is found before any is removed, so one's removal doesn't misalign the walk
    for (const twin of drawnTwins) remove(twin)
    // `getHTML` serializes an element's children, so the copy is serialized from a parent of its own
    const parent = dom.createElement(inert, "div")
    dom.appendChild(parent, copy)
    return dom.getHTML(parent, { shadowRoots: roots })
  }

  /** The queries a person would write for `target`, in order of preference, the first that finds only it. */
  const normalize = (request: Extract<Request, { op: "normalize" }>): Response => {
    const shown = shownOf(request)
    const found = resolve(request.steps, shown)
    if (found.length > 1) return strict(found, shown)
    const target = found[0]
    if (target === undefined) return { _tag: "NoMatch" }
    const exact = (value: string) => ({ _tag: "String", value, exact: true }) as const
    const only = (steps: ReadonlyArray<Step>) => {
      const matched = resolve(steps, shown)
      return matched.length === 1 && matched[0] === target
    }
    const tag = dom.localName(target)
    const attribute = (name: string) => {
      const value = dom.getAttribute(target, name)
      return value === null || collapse(value) === "" ? null : value
    }
    const candidates = function*(): Generator<ReadonlyArray<NormalizedStep>> {
      const testId = dom.getAttribute(target, request.testIdAttribute)
      if (testId !== null && testId !== "") {
        yield [{ _tag: "TestId", matcher: exact(testId), attribute: request.testIdAttribute }]
      }
      const role = roleOf(target)
      if (role !== null && role !== "generic" && role !== "none" && role !== "presentation") {
        const name = collapse(accessibleName(target, false))
        yield [{
          _tag: "Role",
          role,
          name: name === "" ? null : exact(name),
          description: null,
          includeHidden: false
        }]
      }
      const label = labelTexts(target).map(collapse).find((text) => text !== "")
      if (label !== undefined) yield [{ _tag: "Label", matcher: exact(label) }]
      for (const [name, _tag] of [["placeholder", "Placeholder"], ["alt", "AltText"], ["title", "Title"]] as const) {
        const value = attribute(name)
        if (value !== null) yield [{ _tag, matcher: exact(collapse(value)) }]
      }
      const text = textOf(target)
      if (text !== "" && text.length <= 80) yield [{ _tag: "Text", matcher: exact(text) }]
      const id = dom.id(target)
      if (id !== "") {
        yield [{ _tag: "Css", selector: /^[A-Za-z_][\w-]*$/.test(id) ? `#${id}` : `[id=${JSON.stringify(id)}]` }]
      }
      const name = attribute("name")
      if (name !== null) yield [{ _tag: "Css", selector: `${tag}[name=${JSON.stringify(name)}]` }]
      const index = resolve([{ _tag: "Css", selector: tag }], shown).indexOf(target)
      if (index >= 0) yield [{ _tag: "Css", selector: tag }, { _tag: "Nth", index }]
    }
    for (const steps of candidates()) if (only(steps)) return { _tag: "Normalized", steps }
    return {
      _tag: "Final",
      final: { _tag: "WrongElement", expected: "an element a query can find", element: describe(target) }
    }
  }

  // Every match's count and how many are visible, and the first ten described
  const strict = (found: ReadonlyArray<Element>, shown: FrameShown | undefined): Response => ({
    _tag: "Strict",
    count: found.length,
    visible: found.filter((element) => visible(element, shown)).length,
    candidates: found.slice(0, 10).map((element) => ({
      description: describe(element),
      visible: visible(element, shown)
    }))
  })

  // Each iframe's identity with the frame it holds: one id per iframe and window, shared by every lookup and kept
  // as long as the iframe holds that window, which a navigation keeps and a reinsertion replaces. A new window, or
  // an engine installed again, gives a new id, so an id names one iframe holding one frame.
  const iframeWindow = getter(HTMLIFrameElement.prototype, "contentWindow")
  const frameWindow = getter(HTMLFrameElement.prototype, "contentWindow")
  const windowOf = (element: Element): WindowProxy | null =>
    isHTML(element, "iframe")
      ? iframeWindow(element)
      : isHTML(element, "frame")
      ? frameWindow(element)
      : null
  const identities = new WeakMap<Element, { readonly window: WindowProxy; readonly id: string }>()
  const identityEpoch = Math.random().toString(36).slice(2)
  let identityCount = 0
  /** The iframe's identity with the window it holds now, or `null` when it holds none. */
  const frameIdentity = (element: Element): string | null => {
    const held = windowOf(element)
    if (held === null) return null
    const known = identities.get(element)
    if (known !== undefined && known.window === held) return known.id
    const id = `${identityEpoch}:${++identityCount}`
    identities.set(element, { window: held, id })
    return id
  }

  /**
   * The one match itself, for an evaluation that returns it by value with its node binding: what
   * `setInputFiles`, `Locator.evaluate` and a frame's iframe need. Otherwise a `Response` as JSON text: no match,
   * several, an invalid selector, or, for an iframe, an element that isn't one.
   */
  const element = (text: string): ReturnType<typeof elementOf> => {
    const request = JSON.parse(text) as ElementRequest
    return elementOf(request)
  }
  /**
   * Whether an element may show a document of its own, which input over it goes to. Firefox answers no window for an
   * `object` showing another origin's document, so an `object` or `embed` is taken to show one.
   */
  const showsDocument = (element: Element): boolean =>
    isHTML(element, "iframe") || isHTML(element, "frame") || isHTML(element, "object") || isHTML(element, "embed")

  /** The element showing a document that `recipient` has under a point, if the pointer would hit one there. */
  const shownAt = (recipient: Element, point: { readonly x: number; readonly y: number }): Element | null => {
    const hit = hitTarget(point.x, point.y)
    return hit !== null && showsDocument(hit) && flatContains(recipient, hit) ? hit : null
  }

  /** What the last guarded action whose point was over a document receives its pointer events on. */
  let shownRecipient: WeakRef<Element> | null = null

  const elementOf = (
    request: ElementRequest
  ):
    | Element
    | Array<Element>
    | readonly [Element, string | null, FrameShown]
    | readonly [Element, string | null, FrameShown, string | null]
    | string =>
  {
    clearTreeCaches()
    if (request.at !== undefined) {
      const recipient = shownRecipient?.deref()
      shownRecipient = null
      const held = recipient === undefined ? null : shownAt(recipient, request.at)
      return held === null
        ? JSON.stringify({ _tag: "NoMatch" } satisfies Response)
        : [held, held.localName, frameShown(held)]
    }
    let found: Array<Element>
    try {
      if (request.validationSteps !== undefined) validateSteps(request.validationSteps)
      found = resolve(request.steps, request.frameShown)
    } catch (error) {
      if (isInvalidSelector(error)) {
        return JSON.stringify(
          {
            _tag: "InvalidSelector",
            selector: error.selector,
            message: error.message,
            ...(error.kind === undefined ? {} : { kind: error.kind })
          } satisfies Response
        )
      }
      if (isStale(error)) return JSON.stringify({ _tag: "StaleRef", why: error.why } satisfies Response)
      throw error
    }
    if (request.all === true) return found
    if (found.length === 0) return JSON.stringify({ _tag: "NoMatch" } satisfies Response)
    if (found.length > 1) return JSON.stringify(strict(found, request.frameShown))
    const one = found[0]!
    if (request.frame === true && !(isHTML(one, "iframe") || isHTML(one, "frame"))) {
      return JSON.stringify(
        {
          _tag: "Final",
          final: { _tag: "WrongElement", expected: "an iframe", element: describe(one) }
        } satisfies Response
      )
    }
    const inertness = request.inert === true ? inertReason(one, request.frameShown) : null
    if (
      request.scroll === true && request.frameShown !== "boxless" && request.frameInert !== true &&
      inertness === null &&
      !inViewport(one) && hasBox(one)
    ) {
      scrollIntoView(one, "center", "center")
    }
    if (request.control === true) return controlTarget(one)
    if (request.identify !== true) return one
    return request.inert === true
      ? [one, frameIdentity(one), frameShown(one), inertness === null ? null : JSON.stringify(inertness)]
      : [one, frameIdentity(one), frameShown(one)]
  }

  /** A watch on an iframe's box, as far as it has got. */
  interface FrameWatch {
    readonly iframe: Element
    readonly box: Box
    moved: boolean
    /** The rendering updates it was to sample, and those it has yet to. */
    readonly frames: number
    left: number
    /** The frame callback it waits on. */
    pending: number
    /** Settles once it has moved or has none left, which it never does in a document that renders none. */
    readonly done: Promise<void>
  }

  /** The iframes being watched, by the token of the reading that started each. */
  const frameWatches = new Map<string, FrameWatch>()
  /** How long a watch is kept for a later reading to collect. */
  const frameWatchLifetime = 10_000

  const dropWatch = (token: string) => {
    const watch = frameWatches.get(token)
    if (watch !== undefined) cancelFrame(watch.pending)
    frameWatches.delete(token)
  }

  /**
   * Samples an iframe's box at each of `frames` rendering updates after a reading of it. It never samples on a timer:
   * two timer samples may have no rendering update between them, and would call a moving iframe still.
   */
  const watchFrame = (token: string, iframe: Element, box: Box, frames: number) => {
    let settle!: () => void
    const watch: FrameWatch = {
      iframe,
      box,
      moved: false,
      frames,
      left: frames,
      pending: 0,
      done: new Promise<void>((resolve) => settle = resolve)
    }
    const sample = () => {
      // A replaced or dropped watch ends
      if (frameWatches.get(token) !== watch) return
      watch.left--
      watch.moved = !sameRect(box, dom.getBoundingClientRect(iframe))
      if (watch.moved || watch.left <= 0) settle()
      else watch.pending = onFrame(sample)
    }
    dropWatch(token)
    frameWatches.set(token, watch)
    watch.pending = onFrame(sample)
    setTimer(() => {
      if (frameWatches.get(token) === watch) dropWatch(token)
    }, frameWatchLifetime)
  }

  /** Waits for a watch to finish, `cap` at most. */
  const collectFrame = (watch: FrameWatch, cap: number): Promise<void> =>
    new Promise((resume) => {
      const timer = setTimer(() => resume(), cap)
      void watch.done.then(() => {
        clearTimer(timer)
        resume()
      })
    })

  /** Where an iframe places its frame, scrolled into view when asked, and what the pointer would hit at a point. */
  const frame = async (request: Extract<Request, { op: "frame" }>): Promise<Response> => {
    // The request's own reading, which the re-resolve after the clipping observation judges by too
    const shown = shownOf(request)
    const watched = request.collect === undefined ? undefined : frameWatches.get(request.collect)
    if (watched !== undefined && !watched.moved && watched.left > 0) {
      await collectFrame(watched, request.cap ?? 1000)
      clearTreeCaches()
    }
    const found = resolve(request.steps, shown)
    if (found.length > 1) return strict(found, shown)
    const iframe = found[0]
    if (iframe === undefined) return { _tag: "NoMatch" }
    let ownShown = frameShown(iframe)
    const canUseGeometry = () =>
      ownShown !== "boxless" && shown !== "boxless" &&
      !(request.visible === true && (ownShown === "hidden" || shown === "hidden"))
    let scrolled = false
    const inertness = request.inert === true ? inertReason(iframe, shown) : null
    if (request.scroll && inertness === null && canUseGeometry()) {
      let outside = visibleFragment(iframe, request.clip) === null
      if (!outside) {
        const observation = clippedByScroller(iframe, request.cap ?? 1000, request.clip)
        if (observation !== null) {
          // The observation is answered only as the document renders: this says whether it did meanwhile
          let updated = false
          const pending = onFrame(() => {
            updated = true
          })
          const result = await observation
          cancelFrame(pending)
          clearTreeCaches()
          const current = resolve(request.steps, shown)
          if (current.length > 1) return strict(current, shown)
          if (current[0] === undefined) return { _tag: "NoMatch" }
          ownShown = frameShown(current[0])
          // No answer says nothing of where the iframe is, and another iframe's was not asked
          if (current[0] !== iframe || result === null) {
            return {
              _tag: "Frame",
              matrix: null,
              viewport: { left: 0, top: 0, right: 0, bottom: 0 },
              covered: null,
              scrolled: false,
              scroll: { x: scrollX, y: scrollY },
              shown: ownShown,
              ...(current[0] !== iframe
                ? { held: false }
                : {
                  unrendered: true,
                  ...(updated ? {} : { blank: true }),
                  ...(request.identity === undefined ? {} : { held: frameIdentity(iframe) === request.identity })
                })
            }
          }
          outside = result
        }
      }
      if (outside && canUseGeometry()) {
        scrollToFragments(iframe, request.clip)
        scrolled = true
      }
    }
    const rect = dom.getBoundingClientRect(iframe)
    if (request.watch !== undefined && !scrolled) {
      watchFrame(request.watch.token, iframe, rect, request.watch.frames)
    }
    const unmoved = (request.seen === undefined || sameRect(request.seen, rect)) &&
      (request.collect === undefined ||
        (watched !== undefined && !watched.moved && watched.iframe === iframe && sameRect(watched.box, rect)))
    // Too few rendering updates to say it held still, which is not to say it moved
    const unrendered = unmoved && watched !== undefined && watched.left > 0
    const style = getComputedStyle(iframe)
    const origin = {
      x: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      y: rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)
    }
    const plane = request.plane
    const answer = {
      scrolled,
      scroll: { x: scrollX, y: scrollY },
      shown: ownShown,
      ...(inertness === null ? {} : { inert: inertness }),
      ...(unmoved ? {} : { moved: describe(iframe) }),
      ...(unrendered ? { unrendered } : {}),
      ...(unrendered && watched.left === watched.frames ? { blank: true } : {}),
      ...(request.collect === undefined
        ? {}
        : { box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }),
      ...(request.identity === undefined ? {} : { held: frameIdentity(iframe) === request.identity })
    }
    if (plane === undefined ? !translatedOnly(iframe, rect) : !onPlane(plane, rect)) {
      return {
        _tag: "Frame",
        matrix: null,
        viewport: { left: 0, top: 0, right: 0, bottom: 0 },
        covered: null,
        ...answer
      }
    }
    const matrix = plane?.matrix ?? [1, 0, origin.x, 0, 1, origin.y, 0, 0, 1] as const
    let covered: NotReady | null = null
    if (request.point !== null && inertness === null && canUseGeometry()) {
      const point = plane === undefined
        ? { x: origin.x + request.point.x, y: origin.y + request.point.y }
        : mapped(plane.matrix, request.point.x, request.point.y)
      const hit = hitTarget(point.x, point.y)
      // `scroll` is the inViewport check
      if (hit !== iframe) covered = missedAt(iframe, hit, point, request.clip, request.scroll)
    }
    const bounds = viewportBounds(request.clip)
    const viewport = plane !== undefined ? visibleOnPlane(plane, style, bounds) : {
      left: Math.max(bounds.left, origin.x) - origin.x,
      top: Math.max(bounds.top, origin.y) - origin.y,
      right: Math.min(bounds.right, rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight)) -
        origin.x,
      bottom:
        Math.min(bounds.bottom, rect.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom)) -
        origin.y
    }
    return { _tag: "Frame", matrix, viewport, covered, ...answer }
  }

  const mapped = (m: FramePlane["matrix"], x: number, y: number): { x: number; y: number } => {
    const w = m[6] * x + m[7] * y + m[8]
    return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w }
  }

  /**
   * Whether nothing in the flat tree scales, turns, or zooms the iframe, so its content box's origin alone places its
   * frame. A closed shadow root's slot can't be walked into, so the rect's size is compared with the layout's too.
   */
  const translatedOnly = (iframe: Element, rect: DOMRect): boolean => {
    const box = iframe as HTMLElement & { currentCSSZoom?: number }
    if (
      Math.abs(rect.width - dom.offsetWidth(box)) > 1 || Math.abs(rect.height - dom.offsetHeight(box)) > 1
    ) return false
    if (box.currentCSSZoom !== undefined && box.currentCSSZoom !== 1) return false
    for (let element: Element | null = iframe; element !== null; element = flatParent(element)) {
      const style = getComputedStyle(element)
      if (
        (style.transform !== "none" && !style.transform.startsWith("matrix(1, 0, 0, 1, ")) ||
        style.rotate !== "none" || style.scale !== "none" || style.translate.split(" ").length > 2 ||
        (style.offsetPath !== undefined && style.offsetPath !== "none") ||
        (box.currentCSSZoom === undefined && style.zoom !== undefined && style.zoom !== "1")
      ) return false
    }
    return true
  }

  /** Whether the iframe's rect is still the one the plane's border box has: an iframe that moved since isn't on it. */
  const onPlane = (plane: FramePlane, rect: DOMRect): boolean => {
    const { contentX, contentY, height, matrix, width } = plane
    const corners = [[0, 0], [width, 0], [width, height], [0, height]].map(([x, y]) =>
      mapped(matrix, x! - contentX, y! - contentY)
    )
    const xs = corners.map((corner) => corner.x)
    const ys = corners.map((corner) => corner.y)
    return [
      Math.min(...xs) - rect.left,
      Math.min(...ys) - rect.top,
      Math.max(...xs) - rect.right,
      Math.max(...ys) - rect.bottom
    ].every((off) => Math.abs(off) < 1)
  }

  /**
   * The box, in the frame's viewport, of the part of its content box inside `bounds`: the content box's quad in this
   * document is cut to `bounds` edge by edge, and what is left is mapped back.
   */
  const visibleOnPlane = (plane: FramePlane, style: CSSStyleDeclaration, bounds: Clip): Clip => {
    const { contentX, contentY, height, matrix, width } = plane
    const across = width - contentX - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight)
    const down = height - contentY - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom)
    let part = [[0, 0], [across, 0], [across, down], [0, down]].map(([x, y]) => mapped(matrix, x!, y!))
    const edges: Array<readonly ["x" | "y", number, 1 | -1]> = [
      ["x", bounds.left, 1],
      ["x", bounds.right, -1],
      ["y", bounds.top, 1],
      ["y", bounds.bottom, -1]
    ]
    for (const [axis, at, side] of edges) {
      part = part.flatMap((point, index) => {
        const next = part[(index + 1) % part.length]!
        const inside = (point[axis] - at) * side >= 0
        const crosses = inside !== (next[axis] - at) * side >= 0
        const t = crosses ? (at - point[axis]) / (next[axis] - point[axis]) : 0
        return [
          ...(inside ? [point] : []),
          ...(crosses ? [{ x: point.x + t * (next.x - point.x), y: point.y + t * (next.y - point.y) }] : [])
        ]
      })
    }
    if (part.length === 0) return { left: 0, top: 0, right: 0, bottom: 0 }
    // The adjugate maps back: a projective map is the same at any scale
    const [a, b, c, d, e, f, g, h, i] = matrix
    const back = [
      e * i - f * h,
      c * h - b * i,
      b * f - c * e,
      f * g - d * i,
      a * i - c * g,
      c * d - a * f,
      d * h - e * g,
      b * g - a * h,
      a * e - b * d
    ] as const
    const local = part.map((point) => mapped(back, point.x, point.y))
    const xs = local.map((point) => point.x)
    const ys = local.map((point) => point.y)
    return {
      left: Math.max(0, Math.min(...xs)),
      top: Math.max(0, Math.min(...ys)),
      right: Math.min(across, Math.max(...xs)),
      bottom: Math.min(down, Math.max(...ys))
    }
  }

  const frameFocus = (request: Extract<Request, { op: "frameFocus" }>): Response => {
    const found = resolve(request.steps, shownOf(request))
    const iframe = found.length === 1 ? found[0]! : null
    const held = iframe !== null && frameIdentity(iframe) === request.identity
    const active = deepActive()
    return {
      _tag: "FrameFocus",
      held,
      active: (held && active === iframe) || (request.orNothing && nothingFocused())
        ? null
        : active === null
        ? "nothing"
        : describe(active)
    }
  }

  /**
   * Waits in an ancestor document until an iframe's visibility, inertness, identity, or match changes from what the
   * request says, or `cap` milliseconds pass. Uses the same mutation, event, animation-frame, and cap-timer loop as `expect`.
   */
  const frameVisibility = (
    request: Extract<Request, { op: "frameVisibility" }>
  ): Response | Promise<Response> => {
    const shown = shownOf(request)
    const changedNow = (): boolean => {
      clearTreeCaches()
      try {
        const found = resolve(request.steps, shown)
        if (found.length !== 1) return true
        const iframe = found[0]!
        return frameIdentity(iframe) !== request.identity || frameShown(iframe) !== request.current ||
          (request.inert !== undefined && inert(iframe) !== request.inert)
      } catch {
        return true
      }
    }
    const initial = changedNow()
    if (initial || request.cap <= 0) {
      return { _tag: "FrameVisibility", changed: initial }
    }
    return new Promise((resume) => {
      let done = false
      let observer: MutationObserver | undefined
      let frame: number | undefined
      let timer: number | undefined
      const end = now() + request.cap
      const stop = () => {
        done = true
        unregisterRound(request.token)
        observer?.disconnect()
        if (frame !== undefined) cancelFrame(frame)
        if (timer !== undefined) clearTimer(timer)
        for (const type of EVENTS) unlisten(type, recheck, true)
      }
      const finish = (changed: boolean) => {
        if (done) return
        stop()
        resume({ _tag: "FrameVisibility", changed })
      }
      const recheck = () => {
        if (done) return
        if (changedNow()) finish(true)
      }
      const EVENTS = ["input", "change", "focusin", "focusout"]
      const tick = () => {
        if (done) return
        recheck()
        if (done) return
        if (now() >= end) finish(false)
        else frame = onFrame(tick)
      }
      setUp(() => {
        registerRound(request.token, () => finish(false))
        observer = new MutationObserver(recheck)
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
        for (const type of EVENTS) listen(type, recheck, true)
        frame = onFrame(tick)
        timer = setTimer(() => finish(changedNow()), request.cap)
      }, stop)
    })
  }

  // Invalid events do not bubble or cross shadow boundaries. Listen on each existing open root,
  // without probing validity or changing page behavior. Each call owns its listeners and deduplication.
  const validationObservers = new Map<string, () => Array<string>>()
  /**
   * The document's stopped animations, shared by every capture that stopped them: the captures' tokens, the
   * animations finished or cancelled, the infinite ones cancelled, and the roots listened to for animations that
   * start. The cancelled play again, and the listeners go, when the last token resumes.
   */
  let animationsStopped:
    | {
      readonly tokens: Set<string>
      readonly cancelled: Set<Animation>
      readonly roots: Map<Document | ShadowRoot, () => void>
    }
    | undefined
  /** Finishes or cancels the root's animations: whether it stopped any that was playing. */
  const stopRootAnimations = (root: Document | ShadowRoot, cancelled: Set<Animation>): boolean => {
    let stopped = false
    for (const animation of root.getAnimations()) {
      const playing = animation.playState !== "finished" && animation.playState !== "idle"
      try {
        // An animation with no effect or at a playback rate of 0 has no end to reach, and `finish` refuses one
        // at rate 0, which stays as it is
        if (
          animation.effect === null || animation.playbackRate === 0 ||
          animation.effect.getComputedTiming().endTime !== Infinity
        ) {
          animation.finish()
        } else if (animation.playState !== "idle") {
          animation.cancel()
          cancelled.add(animation)
        }
        if (playing) stopped = true
      } catch {
        // An animation the browser won't finish is left as it is
      }
    }
    return stopped
  }
  /**
   * Stops the animations of the document and of every open shadow root now in it, listening to roots new to it:
   * whether there was a new root or an animation playing.
   */
  const stopAllAnimations = (): boolean => {
    const stopped = animationsStopped
    if (stopped === undefined) return false
    let found = false
    const visit = (root: Document | ShadowRoot) => {
      if (!stopped.roots.has(root)) {
        found = true
        const listener = () => stopAllAnimations()
        dom.addEventListener(root, "transitionrun", listener)
        dom.addEventListener(root, "animationstart", listener)
        stopped.roots.set(root, () => {
          dom.removeEventListener(root, "transitionrun", listener)
          dom.removeEventListener(root, "animationstart", listener)
        })
      }
      if (stopRootAnimations(root, stopped.cancelled)) found = true
      const walker = document.createTreeWalker(root, SHOW_ELEMENT)
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const shadow = (node as Element).shadowRoot
        if (shadow !== null) visit(shadow)
      }
    }
    visit(document)
    return found
  }
  /** Whether the root, or an open shadow root under it, has animations. */
  const rootAnimated = (root: Document | ShadowRoot): boolean => {
    if (root.getAnimations().length > 0) return true
    const walker = (root.ownerDocument ?? root as Document).createTreeWalker(root, SHOW_ELEMENT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const shadow = (node as Element).shadowRoot
      if (shadow !== null && rootAnimated(shadow)) return true
    }
    return false
  }
  /**
   * Whether a frame's document has animations to stop: a document the frame can't read, as a cross-origin one,
   * which has committed; or one it can read with animations, in it or in a frame under it. A frame still loading
   * shows its initial `about:blank`, which it can read and which has none, so it isn't waited for.
   */
  const frameToStop = (frame: Window): boolean => {
    let child: Document
    try {
      child = frame.document
    } catch {
      return true
    }
    if (rootAnimated(child)) return true
    for (let index = 0; index < frame.length; index++) {
      if (frameToStop(frame[index]!)) return true
    }
    return false
  }
  /** The document's child frames whose documents have animations to stop. */
  const framesToStop = (): number => {
    let count = 0
    for (let index = 0; index < window.length; index++) {
      if (frameToStop(window[index]!)) count++
    }
    return count
  }
  const stopAnimations = async (token: string): Promise<Response> => {
    animationsStopped ??= { tokens: new Set(), cancelled: new Set(), roots: new Map() }
    animationsStopped.tokens.add(token)
    stopAllAnimations()
    // The end events are dispatched as the next frame's animations update, before its animation frame callbacks.
    // What their handlers started or played again is stopped too, a frame at a time until a walk finds nothing
    // playing and no new shadow root: a root attached since has no listener yet, and its animations' start events
    // stop at it, and a Web Animation a handler starts or plays again dispatches no start event at all. A handler
    // that plays one again each time it finishes keeps it walking until the operation's deadline
    do await new Promise((resolve) => requestAnimationFrame(resolve))
    while (stopAllAnimations())
    return { _tag: "Animations", frames: framesToStop() }
  }
  const resumeAnimations = (token: string): Response => {
    const stopped = animationsStopped
    if (stopped === undefined || !stopped.tokens.delete(token) || stopped.tokens.size > 0) {
      return { _tag: "Animations", frames: window.length }
    }
    animationsStopped = undefined
    for (const remove of stopped.roots.values()) remove()
    for (const animation of stopped.cancelled) {
      try {
        animation.play()
      } catch {
        // An animation removed from the document has nothing to play
      }
    }
    return { _tag: "Animations", frames: window.length }
  }
  const observeValidation = (token: string, full: boolean) => {
    validationObservers.get(token)?.()
    const roots: Array<Document | ShadowRoot> = [document]
    for (const element of elementsUnder(document)) {
      const shadow = dom.shadowRoot(element)
      if (shadow !== null) roots.push(shadow)
    }
    const found = new Map<Element, string>()
    const listener = (event: Event) => {
      const element = event.target
      if (!(isElement(element)) || found.has(element)) return
      const message = validationMessageOf(element)
      if (message === null) return
      rawText.clear()
      shownText.clear()
      shownTextOf.clear()
      roleCache.clear()
      nameCache.clear()
      hiddenNameCache.clear()
      nameSources.clear()
      hiddenNameSources.clear()
      descriptionCache.clear()
      hiddenDescriptionCache.clear()
      inertness = undefined
      inertAncestors.clear()
      selectsAbove.clear()
      ancestries.clear()
      insideModal.clear()
      escaped = undefined
      const name = full ? accessibleName(element, hiddenFromAccessibility(element)) : ""
      found.set(
        element,
        `${roleOf(element)}${name === "" ? "" : ` ${JSON.stringify(name)}`} validationMessage=${
          JSON.stringify(full ? message : "•••")
        }`
      )
    }
    for (const root of roots) dom.addEventListener(root, "invalid", listener, true)
    validationObservers.set(token, () => {
      for (const root of roots) dom.removeEventListener(root, "invalid", listener, true)
      validationObservers.delete(token)
      return Array.from(found.values())
    })
  }

  /** How the guard an action's round arms reports what it decided, for a call that was given a channel. */
  const guardReporters = new WeakMap<Action, (blocked: string | null) => void>()

  const run = async (text: string, channel?: (report: string) => void): Promise<string> => {
    const request = JSON.parse(text) as Request
    if (typeof channel === "function" && request.op === "act" && request.action._tag === "Point") {
      const token = request.action.reportAs
      // `=` for a verdict, then the element that stopped the press, if one did
      if (token !== undefined) {
        guardReporters.set(request.action, (blocked) => channel(`${token} =${blocked ?? ""}`))
      }
    }
    clearTreeCaches()
    return dispatch(request)
  }
  /** Answers a request; each check judges visibility by the request's own reading, in every continuation. */
  const dispatch = async (request: Request): Promise<string> => {
    const shown = shownOf(request)
    try {
      switch (request.op) {
        case "validationStart":
          observeValidation(request.token, request.full)
          return JSON.stringify({ _tag: "Validation", lines: [] } satisfies Response)
        case "validationStop":
          return JSON.stringify(
            {
              _tag: "Validation",
              lines: validationObservers.get(request.token)?.() ?? []
            } satisfies Response
          )
        case "count":
          return JSON.stringify({ _tag: "Count", count: resolve(request.steps, shown).length } satisfies Response)
        case "candidates":
          return JSON.stringify(strict(resolve(request.steps, shown), shown))
        case "visible": {
          const found = resolve(request.steps, shown)
          if (found.length > 1) return JSON.stringify(strict(found, shown))
          return JSON.stringify(
            {
              _tag: "Visible",
              count: found.length,
              visible: found.length === 1 && visible(found[0]!, shown)
            } satisfies Response
          )
        }
        case "act":
          return JSON.stringify(await act(request))
        case "fillGuard":
          return JSON.stringify(
            armFill(
              request.steps,
              request.ancestor,
              request.identity,
              request.guard,
              shownOf(request),
              request.text
            ) satisfies Response
          )
        case "fillDisarm":
          return JSON.stringify(fillDisarm(request.guard) satisfies Response)
        case "fillWatch":
          return JSON.stringify(await watchFill() satisfies Response)
        case "insert":
          return JSON.stringify(
            insert(
              request.text,
              request.beforeInput,
              request.fill === true,
              { claimed: request.claimed === true, frames: request.frames === true, here: request.here === true }
            ) satisfies Response
          )
        case "insertionRead":
          return JSON.stringify(insertionRead(request.watch) satisfies Response)
        case "hasFocus":
          return JSON.stringify({ _tag: "HasFocus", focused: dom.hasFocus(document) } satisfies Response)
        case "disarm": {
          const guarded = disarm(request.guard)
          return JSON.stringify(
            {
              _tag: "Guarded",
              blocked: guarded.blocked,
              decided: guarded.decided
            } satisfies Response
          )
        }
        case "read":
          return JSON.stringify(read(request))
        case "normalize":
          return JSON.stringify(normalize(request))
        case "expectStop":
          roundStops?.get(request.token)?.()
          return JSON.stringify({ _tag: "Expected", passed: false, observed: null, changed: false } satisfies Response)
        case "expect":
          return JSON.stringify(await expect(request))
        case "change":
          return JSON.stringify(await change(request))
        case "unwatch":
          return JSON.stringify(unwatch(request.token))
        case "title":
          return JSON.stringify({ _tag: "Title", title: dom.title(document) } satisfies Response)
        case "frame":
          return JSON.stringify(await frame(request))
        case "frameFocus":
          return JSON.stringify(frameFocus(request))
        case "frameVisibility":
          return JSON.stringify(await frameVisibility(request))
        case "snapshot":
          return JSON.stringify(snapshot(request))
        case "explain":
          return JSON.stringify(explain(request.steps, shown))
        case "rect":
          return JSON.stringify(rect(request.steps, shown))
        case "animationsStop":
          return JSON.stringify(await stopAnimations(request.token))
        case "animationsResume":
          return JSON.stringify(resumeAnimations(request.token))
        case "html":
          return JSON.stringify(html(request.includeShadow === true))
        case "viewport":
          return JSON.stringify(viewport())
        case "overlay":
          return JSON.stringify((drawOverlays ??= makeOverlays())(request))
        case "mask":
          return JSON.stringify(mask(request))
        case "unmask":
          return JSON.stringify(unmask(request.token))
        case "style":
          return JSON.stringify(style(request))
        case "unstyle":
          return JSON.stringify(unstyle(request.token))
        case "role":
          return JSON.stringify(
            {
              _tag: "Roles",
              roles: resolve(request.steps, shown).map((element) => ({
                role: roleOf(element),
                // A hidden element's name counts its hidden content; a shown one's, what a reader gets
                name: accessibleName(element, shown === "boxless" || hiddenFromAccessibility(element))
              }))
            } satisfies Response
          )
      }
    } catch (error) {
      return JSON.stringify(failureResponse(error))
    }
  }
  const failureResponse = (error: unknown): Response => {
    if (isInvalidSelector(error)) {
      return {
        _tag: "InvalidSelector",
        selector: error.selector,
        message: error.message,
        ...(error.kind === undefined ? {} : { kind: error.kind })
      } satisfies Response
    }
    if (isStale(error)) return { _tag: "StaleRef", why: error.why } satisfies Response
    throw error
  }

  const cooperativeHelpers = () => ({
    createAction,
    checkAction,
    stopAction,
    actionTimeout,
    actionFrameTimeout,
    evaluate,
    sampleViewport,
    matchesValue: rawMatches,
    /** The document's readiness, from its prototype: a named element such as `<form name="readyState">` can't hide it. */
    readyState: () => dom.readyState(document),
    clearTreeCaches,
    failureResponse,
    now,
    setTimer,
    clearTimer,
    onFrame,
    cancelFrame,
    listen,
    unlisten,
    setUp,
    Map,
    MutationObserver,
    Promise
  })
  return { run, element, cooperativeHelpers }
}

/** The key the engine is installed under in a realm's global: a symbol, out of the way of anything else. */
export const installKey = "@usestrider/browser/engine/1"

/** Drops the indentation of function source, which no line of it depends on, to stay within inspector packet limits. */
const compact = (source: string): string => source.replace(/^[ \t]+/gm, "")

/** Arguments for installing the engine with the rendering behavior known from the browser connection. */
export const installArguments = (info: Browser.Info): ReadonlyArray<Adapter.LocalValue> => {
  const webkit = info.protocol === "webkit"
  const product = info.product.toLowerCase()
  const chromium = info.protocol === "cdp" || (info.protocol === "bidi" &&
    ["chrome", "chromium", "msedge", "microsoftedge"].includes(product))
  // Computed styles and geometry can be identical for shown and skipped pseudo-elements. Use the connection's
  // browser identity once per install so reading names and snapshots requires no extra layout or DOM reads.
  const renderedTableBox: RenderedTableBox = chromium
    ? "table-caption"
    : webkit || product === "firefox"
    ? "table-cell"
    : null
  // Firefox draws an option's label as the option's `::before`
  const optionLabelIsBefore = !webkit && product === "firefox"
  return [
    { _tag: "Value", value: { type: "boolean", value: webkit } },
    {
      _tag: "Value",
      value: renderedTableBox === null ? { type: "null" } : { type: "string", value: renderedTableBox }
    },
    { _tag: "Value", value: { type: "boolean", value: optionLabelIsBefore } }
  ]
}

/**
 * Installs the engine once. Its declaration takes the stock WebKit flag, the table box that renders its contents, and
 * whether an option's label is its `::before`. The roles the engine knows, `AriaRole.all`, are written into it.
 */
export const install = `function(webkit, renderedTableBox, optionLabelIsBefore) {
  const key = Symbol.for(${JSON.stringify(installKey)});
  if (globalThis[key] === undefined) {
    Object.defineProperty(globalThis, key, { value: (${compact(engine.toString())})(${
      compact(renderText.toString())
    }, ${compact(upperGreek.toString())}, webkit, renderedTableBox, optionLabelIsBefore, ${
      JSON.stringify([...AriaRole.all])
    }), enumerable: false });
  }
  return "installed";
}`

/** Runs one request: a function declaration for `evaluate`, taking the request as JSON text. */
export const run = `function(request, report) {
  const engine = globalThis[Symbol.for(${JSON.stringify(installKey)})];
  return engine === undefined ? "\\u0000missing" : engine.run(request, report);
}`

/**
 * Returns the one match itself, by value, so the adapter gives its node binding: a function declaration for
 * `evaluate`, taking the steps as JSON text. A string says why there is no one match.
 */
export const element = `function(request) {
  const engine = globalThis[Symbol.for(${JSON.stringify(installKey)})];
  return engine === undefined ? "\\u0000missing" : engine.element(request);
}`

/** What `run` answers when the realm has no engine yet. */
export const missing = "\u0000missing"

/** A check that may be driven by the opted-in host handshake. */
export type CooperativeURLRequest = Omit<Extract<Request, { readonly op: "expect" }>, "expectation"> & {
  readonly expectation: {
    readonly _tag: "URL"
    readonly expected: TextMatcher
    /** The readiness the document must have reached too; the URL alone when left out. */
    readonly readiness?: "interactive" | "complete"
  }
}
export type CooperativeRequest = Extract<Request, { readonly op: "act" | "expect" }> | CooperativeURLRequest

/** All commands name both the actual document and the triggering operation. */
export type CooperativeCommand =
  & {
    readonly document: string
    readonly operation: string
    readonly session: string
  }
  & (
    | {
      readonly command: "start"
      readonly request: CooperativeRequest
      readonly budget: number
      readonly final?: boolean
    }
    | {
      readonly command: "resume"
      readonly token: string
      readonly left: number
      readonly decision: "continue" | "invalidate" | "restart"
      readonly clip?: Clip
      readonly frameOrigin?: { readonly x: number; readonly y: number }
      readonly frameShown?: FrameShown
      readonly frameInert?: boolean
    }
    | { readonly command: "cancel" }
    | { readonly command: "finish" }
  )

/** The ordinary response is nested so cooperative control messages cannot reach ordinary callers. */
export const CooperativeResponse = Schema.Union([
  Schema.TaggedStruct("Check", { token: Schema.String, final: Schema.Boolean }),
  Schema.TaggedStruct("Done", { response: Response, retained: Schema.optional(Schema.Boolean) }),
  Schema.TaggedStruct("Restart", {}),
  Schema.TaggedStruct("Departed", {}),
  Schema.TaggedStruct("Disposed", {})
])
export type CooperativeResponse = typeof CooperativeResponse.Type
export const decodeCooperativeResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(CooperativeResponse))

/**
 * Installed separately on first use. This source is deliberately absent from the ordinary engine installation.
 * Each session owns its timers, frame callbacks, observer and references to action state.
 */
function cooperativeEngine(helpers: ReturnType<ReturnType<typeof engine>["cooperativeHelpers"]>) {
  const { now, setTimer, clearTimer, onFrame, cancelFrame, listen, unlisten, setUp, Map, MutationObserver, Promise } =
    helpers
  type ActionState = ReturnType<typeof helpers.createAction>
  interface Session {
    readonly document: string
    readonly operation: string
    readonly session: string
    request: CooperativeRequest & Embedded
    readonly final: boolean
    end: number
    token: string | undefined
    state: ActionState | undefined
    observed: unknown
    /** Whether `observed` is a viewport expectation's provisional observation. */
    provisional: boolean
    terminal: Response | undefined
    changed: boolean
    disposed: boolean
    departed: boolean
    timer: number
    stopWaiting: (() => void) | undefined
    expireEvidence: (() => void) | undefined
  }
  interface Terminal {
    readonly document: string
    readonly operation: string
    readonly token: string | undefined
    readonly text: string
    readonly expires: number
    readonly bytes: number
  }
  const sessions = new Map<string, Session>()
  // Only serialized data survives expiry. Count, UTF-16 storage and age are independently bounded.
  const terminals = new Map<string, Terminal>()
  const terminalLimit = 64
  const terminalByteLimit = 1024 * 1024
  const terminalRetention = 30_000
  let terminalBytes = 0
  let terminalTimer: number | undefined
  let listening = false
  let sequence = 0
  const epoch = Math.random().toString(36).slice(2)
  const disposed = { _tag: "Disposed" } as const
  const lifecycle = () => {
    const needed = sessions.size > 0 || terminals.size > 0
    if (needed && !listening) listen("pagehide", navigated)
    else if (!needed && listening) unlisten("pagehide", navigated)
    listening = needed
  }
  const forgetTerminal = (key: string) => {
    const terminal = terminals.get(key)
    if (terminal === undefined) return
    terminalBytes -= terminal.bytes
    terminals.delete(key)
  }
  const sweepTerminals = () => {
    if (terminalTimer !== undefined) clearTimer(terminalTimer)
    terminalTimer = undefined
    let next = Infinity
    const time = now()
    for (const [key, terminal] of terminals) {
      if (terminal.expires <= time) forgetTerminal(key)
      else next = Math.min(next, terminal.expires)
    }
    if (next !== Infinity) terminalTimer = setTimer(sweepTerminals, Math.max(0, next - now()))
    lifecycle()
  }
  const retainTerminal = (session: Session, response: Response, token: string | undefined) => {
    const text = JSON.stringify(response)
    const bytes = 2 * (text.length + session.session.length + session.document.length +
      session.operation.length + (token?.length ?? 0))
    if (bytes > terminalByteLimit) return
    while (terminals.size > 0) {
      if (terminals.size < terminalLimit && terminalBytes + bytes <= terminalByteLimit) break
      forgetTerminal(terminals.keys().next().value!)
    }
    terminals.set(session.session, {
      document: session.document,
      operation: session.operation,
      token,
      text,
      expires: now() + terminalRetention,
      bytes
    })
    terminalBytes += bytes
    sweepTerminals()
  }
  const remove = (session: Session) => {
    if (session.disposed) return
    session.disposed = true
    session.token = undefined
    sessions.delete(session.session)
    clearTimer(session.timer)
    session.stopWaiting?.()
    session.expireEvidence?.()
    session.state = undefined
    lifecycle()
  }
  const navigated = () => {
    for (const session of sessions.values()) {
      session.departed = true
      remove(session)
    }
    terminals.clear()
    terminalBytes = 0
    sweepTerminals()
  }
  const check = (session: Session): CooperativeResponse => {
    if (session.disposed) return disposed
    session.token = `${epoch}:${++sequence}`
    return { _tag: "Check", token: session.token, final: session.final }
  }
  const finished = (session: Session, response: Response): CooperativeResponse => {
    remove(session)
    return { _tag: "Done", response }
  }
  const timeoutResponse = (session: Session): Response =>
    session.request.op === "act"
      ? helpers.actionTimeout(session.request, session.state!)
      : {
        _tag: "Expected",
        passed: false,
        observed: session.observed,
        changed: session.changed,
        ...(session.provisional ? { provisional: true } : {})
      }
  const expired = (session: Session): CooperativeResponse => finished(session, timeoutResponse(session))
  // What a round sampled before a locator handler ran says nothing of the page after it
  const withoutSamples = (response: Response): Response => {
    if (response._tag !== "NotReady") return response
    const { samples: _samples, ...rest } = response
    return rest
  }
  const expire = (session: Session) => {
    if (session.disposed) return
    session.terminal = session.request.op === "act" && session.stopWaiting !== undefined
      ? helpers.actionFrameTimeout(session.request, session.state!)
      : timeoutResponse(session)
    const token = session.token
    remove(session)
    retainTerminal(session, session.terminal, token)
  }
  const stopped = (session: Session): CooperativeResponse =>
    session.terminal === undefined
      ? session.departed ? { _tag: "Departed" } : disposed
      : { _tag: "Done", response: session.terminal, retained: terminals.has(session.session) }
  // A cooperative wait only announces that another check is due. It never evaluates/asserts/applies DOM.
  const armWait = (session: Session, mutations: boolean): Promise<boolean> =>
    new Promise((resume) => {
      let done = false
      let frame: number | undefined
      let observer: MutationObserver | undefined
      const events = ["input", "change", "focusin", "focusout", "hashchange", "popstate", "readystatechange"]
      const release = () => {
        done = true
        session.stopWaiting = undefined
        if (frame !== undefined) cancelFrame(frame)
        observer?.disconnect()
        if (mutations) { for (const type of events) unlisten(type, changed, true) }
      }
      const finish = (ready: boolean) => {
        if (done) return
        release()
        resume(ready)
      }
      const changed = () => finish(true)
      session.stopWaiting = () => finish(false)
      setUp(() => {
        frame = onFrame(() => {
          if (session.state !== undefined) session.state.frames++
          finish(true)
        })
        if (mutations) {
          observer = new MutationObserver(changed)
          observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
          for (const type of events) listen(type, changed, true)
        }
      }, () => {
        release()
        remove(session)
      })
    })
  /** Waits, or releases the session where the wait can't be made, as on a page that has no Promise. */
  const wait = (session: Session, mutations: boolean): Promise<boolean> => {
    try {
      return armWait(session, mutations)
    } catch (error) {
      remove(session)
      throw error
    }
  }
  // An expectation's cap-0 round samples once; an action's first round ends early only on recorded evidence.
  const singleSample = (request: CooperativeRequest): boolean => request.op !== "act" && request.cap <= 0
  const run = async (command: CooperativeCommand): Promise<CooperativeResponse> => {
    sweepTerminals()
    if (command.command === "start") {
      if (sessions.has(command.session) || terminals.has(command.session)) return disposed
      if (!Number.isFinite(command.budget) || command.budget <= 0 || !Number.isFinite(command.request.cap)) {
        return disposed
      }
      const session: Session = {
        document: command.document,
        operation: command.operation,
        session: command.session,
        request: command.request,
        final: command.final === true || command.request.op === "act" && command.request.apply,
        end: now() +
          Math.max(0, singleSample(command.request) ? command.budget : Math.min(command.budget, command.request.cap)),
        token: undefined,
        state: command.request.op === "act" ? helpers.createAction(command.request) : undefined,
        observed: null,
        provisional: false,
        terminal: undefined,
        changed: false,
        disposed: false,
        departed: false,
        timer: 0,
        stopWaiting: undefined,
        expireEvidence: undefined
      }
      sessions.set(session.session, session)
      lifecycle()
      session.timer = setTimer(() => expire(session), Math.max(0, session.end - now()))
      // Captured final-check evidence expires at the next rendering update, even while the host probes.
      if (session.state?.previous !== null && session.state !== undefined) {
        const frame = onFrame(() => {
          if (session.state !== undefined) session.state.previous = null
        })
        session.expireEvidence = () => cancelFrame(frame)
      }
      // A round that goes on from carried samples takes its first one after a rendering update
      if (
        command.request.op === "act" &&
        (command.request.checks.rendered && command.request.checks.stable === 0 ||
          command.request.samples !== undefined)
      ) {
        if (!(await wait(session, false))) return stopped(session)
      }
      return check(session)
    }
    const terminal = terminals.get(command.session)
    if (terminal !== undefined) {
      if (terminal.document !== command.document || terminal.operation !== command.operation) return disposed
      if (command.command === "cancel") {
        forgetTerminal(command.session)
        sweepTerminals()
        return disposed
      }
      if (
        command.command === "resume" &&
        (terminal.token === undefined || typeof command.token !== "string" || command.token !== terminal.token)
      ) return disposed
      forgetTerminal(command.session)
      sweepTerminals()
      if (command.command === "resume" && !Number.isFinite(command.left)) return disposed
      const kept = JSON.parse(terminal.text) as Response
      return {
        _tag: "Done",
        response: command.command === "resume" && command.decision === "invalidate" ? withoutSamples(kept) : kept
      }
    }
    const session = sessions.get(command.session)
    if (session === undefined || session.document !== command.document || session.operation !== command.operation) {
      return disposed
    }
    if (command.command === "cancel") {
      remove(session)
      return disposed
    }
    // Finishing only returns timeout evidence; it never authorizes a check or application.
    if (command.command === "finish") return expired(session)
    if (session.token === undefined || session.token !== command.token) return disposed
    // Consume before any await. Concurrent/replayed resumes cannot evaluate the same check twice.
    session.token = undefined
    if (!Number.isFinite(command.left)) {
      remove(session)
      return disposed
    }
    session.end = Math.min(session.end, now() + Math.max(0, command.left))
    clearTimer(session.timer)
    session.timer = setTimer(() => expire(session), Math.max(0, session.end - now()))
    if (command.decision === "restart") {
      remove(session)
      return { _tag: "Restart" }
    }
    if (session.end <= now()) {
      return command.decision === "invalidate"
        ? finished(session, withoutSamples(timeoutResponse(session)))
        : expired(session)
    }
    if (command.frameShown !== undefined) {
      session.request = { ...session.request, frameShown: command.frameShown }
    }
    if (command.frameInert !== undefined) session.request = { ...session.request, frameInert: command.frameInert }
    if (command.decision === "invalidate" && session.request.op === "act") {
      // Do not consume a stale shared capture token when a callback has changed DOM/focus/scroll.
      const { clip: _clip, frameOrigin: _frameOrigin, samples: _samples, stability: _capture, ...fresh } =
        session.request
      session.request = {
        ...fresh,
        ...(command.clip === undefined ? {} : { clip: command.clip }),
        ...(command.frameOrigin === undefined ? {} : { frameOrigin: command.frameOrigin })
      }
      // The cycle's place is kept: starting it over would look ahead again, past positions still to be waited at
      const alignment = session.state!.alignment
      session.state = helpers.createAction(session.request)
      session.state.alignment = alignment
      if (session.request.checks.rendered && session.request.checks.stable === 0) {
        if (!(await wait(session, false))) return stopped(session)
        return check(session)
      }
    }
    try {
      if (session.request.op === "act") {
        const first = !session.state!.sampled
        session.state!.sampled = true
        // Only a clipping observation is asynchronous; otherwise the wait starts in the same turn.
        const state = session.state!
        const checked = helpers.checkAction(session.request, state)
        let response: Response | undefined
        if (checked instanceof Promise) {
          // The session owns the observation: cancellation or departure stops it before it can scroll or apply.
          session.stopWaiting = () => helpers.stopAction(state)
          response = await checked
          session.stopWaiting = undefined
          if (session.disposed) return stopped(session)
        } else response = checked
        if (response !== undefined) return finished(session, response)
        if (session.request.sample === true && first && session.state!.history.length > 0) return expired(session)
        if (!(await wait(session, false))) return stopped(session)
      } else {
        helpers.clearTreeCaches()
        const expectation = session.request.expectation
        if (expectation._tag === "Viewport") {
          let passed = false
          const ready = await new Promise<boolean>((resume, reject) => {
            let cancelObservation: (() => void) | undefined
            let done = false
            const finish = (ready: boolean, error?: unknown) => {
              if (done) return
              done = true
              cancelObservation?.()
              session.stopWaiting = undefined
              if (error !== undefined) reject(error)
              else resume(ready)
            }
            session.stopWaiting = () => finish(false)
            cancelObservation = helpers.sampleViewport(
              session.request.steps,
              expectation,
              (session.request as Embedded).frameShown,
              (result, provisional) => {
                if (!provisional || session.observed === null) {
                  session.observed = result.observed
                  session.provisional = provisional === true
                }
                passed = result.passed
              },
              (error) => finish(true, error),
              true
            )
          })
          if (!ready || session.disposed) return stopped(session)
          // A complete observation after the host's provisional one goes to it at once
          if (
            passed || singleSample(session.request) || session.request.provisional === true && !session.provisional
          ) {
            return finished(session, {
              _tag: "Expected",
              passed,
              observed: session.observed,
              changed: session.changed,
              ...(session.provisional ? { provisional: true } : {})
            })
          }
          if (!(await wait(session, false))) return stopped(session)
          session.changed = true
          return check(session)
        }
        const result = expectation._tag === "URL"
          ? expectation.readiness === undefined
            ? { passed: helpers.matchesValue(expectation.expected, location.href), observed: location.href }
            : (() => {
              // One sample of the URL and the readiness decides and is reported
              const url = location.href
              const readiness = helpers.readyState()
              return {
                passed: helpers.matchesValue(expectation.expected, url) &&
                  (expectation.readiness === "interactive" ? readiness !== "loading" : readiness === "complete"),
                observed: { url, readiness }
              }
            })()
          : helpers.evaluate(session.request.steps, expectation, (session.request as Embedded).frameShown)
        session.observed = result.observed
        if (result.passed || singleSample(session.request)) {
          return finished(session, {
            _tag: "Expected",
            passed: result.passed,
            observed: result.observed,
            changed: session.changed
          })
        }
        if (!(await wait(session, true))) return stopped(session)
        session.changed = true
      }
      return check(session)
    } catch (error) {
      remove(session)
      return { _tag: "Done", response: helpers.failureResponse(error) }
    }
  }
  return async (text: string): Promise<string> => JSON.stringify(await run(JSON.parse(text) as CooperativeCommand))
}

/** Runs the separate cooperative protocol; ordinary engine requests never call or install this function. */
export const cooperate = `function(command) {
  const key = Symbol.for("@usestrider/browser/engine/cooperative/1");
  const engine = globalThis[Symbol.for(${JSON.stringify(installKey)})];
  if (engine === undefined) return "\\u0000missing";
  if (globalThis[key] === undefined) {
    Object.defineProperty(globalThis, key, { value: (${cooperativeEngine.toString()})(engine.cooperativeHelpers()), enumerable: false });
  }
  return globalThis[key](command);
}`
