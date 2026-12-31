/**
 * Locators: how to find elements on a page, and the actions and reads that use them.
 *
 * A locator describes how to find elements and is resolved again on every attempt, so it never goes stale. A query on a
 * locator searches inside its matches, and `getByText` the matches themselves too. Reads happen once and never retry;
 * the expectations that retry are `Expect`. A ref from a snapshot is the exception: it's pinned to one node, and fails
 * with `StaleRef` rather than finding another.
 *
 * Before acting, a locator checks that its element is ready: visible, stable, enabled, and the rest of the action's
 * checks, tested in the page together on each attempt. The checks are named, can be turned off per call with
 * `checks`, and are reported in errors. An action needs exactly one match, so an ambiguous locator fails at once,
 * listing what it matched. An action dispatches at most once.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import type * as Equal from "effect/Equal"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as AriaRole from "./AriaRole.ts"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FileInput from "./FileInput.ts"
import type * as Frame from "./Frame.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Steps from "./internal/steps.ts"
import type * as JSHandle from "./JSHandle.ts"
import type * as Keyboard from "./Keyboard.ts"
import type * as Mouse from "./Mouse.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as ScriptTag from "./ScriptTag.ts"
import type * as Snapshot from "./Snapshot.ts"
import type * as StyleTag from "./StyleTag.ts"
import type * as Target from "./Target.ts"

const TypeId = "~@usestrider/browser/Locator"

/**
 * Schema for an element's border box in main-frame viewport CSS pixels.
 *
 * **Details**
 *
 * Scrolling can make `x` and `y` negative. Width and height can be zero.
 *
 * **Example** (Decoding a box)
 *
 * ```ts import.meta.vitest
 * import { Locator } from "@usestrider/browser"
 * import { Schema } from "effect"
 *
 * const box = Schema.decodeUnknownSync(Locator.BoundingBox)({
 *   x: -10,
 *   y: 20,
 *   width: 100,
 *   height: 30
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const BoundingBox = Schema.Struct({
  x: Schema.Number.check(Schema.isFinite()),
  y: Schema.Number.check(Schema.isFinite()),
  width: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  height: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
})

/**
 * An element's border box in main-frame viewport CSS pixels.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type BoundingBox = typeof BoundingBox.Type

/**
 * Settings for `getByRole`.
 *
 * **Details**
 *
 * State filters must be supported by the requested role. Unsupported combinations fail when the
 * locator is used, including when its scope matches nothing or a frame is missing; construction does not throw.
 * Locator operations fail with `LocatorError` whose reason is `InvalidInput` for `"selector"`.
 * Expectations fail with `ExpectationFailed`, as they do for invalid CSS selectors.
 * `disabled` is supported for every role.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface RoleOptions {
  /**
   * Match a native heading level (1–6), or a positive integer from aria-level on heading, listitem, row,
   * or treeitem. Native headings take precedence over aria-level.
   *
   * **Example** (Filter by level)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("heading", { level: 2 })
   * ```
   *
   * @default any level
   */
  readonly level?: number | undefined
  /**
   * Match native checked state or aria-checked on checkbox, radio, switch, menuitemcheckbox,
   * menuitemradio, option, or treeitem. ARIA keywords are ASCII case-insensitive without trimming.
   * Mixed matches false on radio, menuitemradio, and switch; on the other four roles it matches
   * neither boolean. Native indeterminate inputs match neither boolean. Absent, empty, undefined,
   * and unrecognized values match false on every role.
   *
   * **Example** (Filter by checked)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("checkbox", { checked: true })
   * ```
   *
   * @default any checked state
   */
  readonly checked?: boolean | undefined
  /**
   * Match aria-pressed on buttons. Mixed matches neither boolean; absent or invalid values match false.
   * Keywords are ASCII case-insensitive without trimming, shared with snapshot pressed markers.
   *
   * **Example** (Filter by pressed)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("button", { pressed: true })
   * ```
   *
   * @default any pressed state
   */
  readonly pressed?: boolean | undefined
  /**
   * Match aria-expanded on roles that support expansion, or the open state of details with a supported role.
   * Absent ARIA values match neither boolean; present values other than ASCII case-insensitive "true" match false,
   * without trimming. Native details.open takes precedence over aria-expanded.
   * Snapshots share this reader and also mark ordinary open details as expanded, but its group role
   * does not support expanded filters. No expansion state is inferred for summary.
   *
   * **Example** (Filter by expanded)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("button", { expanded: false })
   * ```
   *
   * @default any expanded state
   */
  readonly expanded?: boolean | undefined
  /**
   * Match a native option’s selected property or aria-selected on gridcell, option, row, tab, rowheader,
   * columnheader, or treeitem. Absent or invalid ARIA values match false.
   * Keywords are ASCII case-insensitive without trimming. Native option selection takes precedence over
   * aria-selected in filters and snapshots, even when browser accessibility state follows ARIA instead.
   *
   * **Example** (Filter by selected)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("tab", { selected: true })
   * ```
   *
   * @default any selected state
   */
  readonly selected?: boolean | undefined
  /**
   * Match native disabled controls (including disabled fieldsets and optgroups) or inherited
   * aria-disabled. An option inherits native disabled state from its optgroup or fieldset, but not its select.
   * These explicit native rules give the same filter matches across browsers; enabled reads, expectations,
   * and action checks still use the browser's `:disabled` result and can differ for options and optgroups.
   * aria-disabled counts only on a role that supports it, such as a button, checkbox, textbox, or group, set on
   * the element or an ancestor. Unlike Playwright, the disabled `<fieldset>` element itself also matches;
   * aria-disabled is case-sensitive, and false on a descendant does not cancel a disabled ancestor.
   *
   * **Example** (Filter by disabled)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("button", { disabled: false })
   * ```
   *
   * @default any disabled state
   */
  readonly disabled?: boolean | undefined

  /**
   * The accessible name. A string matches as a case-insensitive substring unless `exact` is set; a `RegExp`
   * is used as given. Both sides have their whitespace collapsed first, so a non-breaking space in a name matches
   * a space.
   *
   * @default any name
   */
  readonly name?: string | RegExp | undefined
  /**
   * The accessible description, from the first of these that applies: the elements `aria-describedby` names;
   * `aria-description`; a table's caption or a button, submit, or reset input's `value`, when that didn't give the
   * name; a `summary` element's content, when `aria-label` or `aria-labelledby` gave the name; and the `title`, when
   * it isn't the name. A referenced element or a caption the browser skips counts as absent, while a readable one
   * with no text still gives an empty description. It's the description `Expect.toHaveAccessibleDescription` reads.
   * A string matches as a case-insensitive substring unless `exact` is set; a `RegExp` is used as given. Both sides
   * have their whitespace collapsed first. With `includeHidden`, a hidden element's description is computed too,
   * hidden and skipped content included.
   *
   * **Example** (Filter by description)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   *
   * declare const page: Page.Page
   *
   * const target = page.getByRole("button", {
   *   name: "Delete",
   *   description: "Removes the draft"
   * })
   * ```
   *
   * @default any description
   */
  readonly description?: string | RegExp | undefined
  /**
   * Match `name` and `description`, when each is a string, exactly and case-sensitively. Whitespace is still
   * collapsed on both sides, so a non-breaking space matches a space.
   *
   * @default false
   */
  readonly exact?: boolean | undefined
  /**
   * Match elements hidden from the accessibility tree too, inert ones, those outside an open modal dialog, and
   * those in a frame whose iframe has no layout box included.
   *
   * @default false
   */
  readonly includeHidden?: boolean | undefined
}

/**
 * Settings for the text queries: `getByText`, `getByLabel`, `getByPlaceholder`, `getByAltText`, and
 * `getByTitle`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface TextOptions {
  /**
   * Match a string exactly and case-sensitively, instead of as a case-insensitive substring.
   *
   * **Details**
   *
   * A string compares with whitespace collapsed on both sides; a `RegExp` is tested against the text, label, or
   * attribute as written, line breaks and repeated spaces included.
   *
   * @default false
   */
  readonly exact?: boolean | undefined
}

/**
 * The queries every locator, frame, and page offers, returning `L`.
 *
 * **Details**
 *
 * `L` carries access: a `ReadonlyPage`'s queries return `ReadonlyLocator`s, which can read but not act.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Queries<L> {
  /**
   * Elements with this ARIA role, and optionally this accessible name and description.
   *
   * **Details**
   *
   * An element's role is the first token of its `role` attribute that Strider knows, in any ASCII case, so
   * `role="Button"` is a button, or else its implicit role under HTML-AAM, and its name is computed under
   * accname 1.2. Beyond HTML-AAM, an `svg` is an `img`, a `file` input is a `button`, and `date`, `time`,
   * `datetime-local`, `month`, and `week` inputs are a `textbox`. A reference such as `aria-labelledby` or
   * `aria-describedby` names the elements its ids name, or, when it names no ids, those set through its element
   * property, such as `ariaLabelledByElements`. Elements outside the accessibility tree (`aria-hidden`,
   * `display: none`, `visibility: hidden`, the `hidden` attribute, and inert elements) aren't matched unless
   * `includeHidden` is set. In a frame, this is judged in the frame's own document: `aria-hidden`, `inert`, or
   * `visibility: hidden` on an iframe or around it doesn't hide the content from the query, but an iframe with no
   * layout box, as under `display: none`, exposes nothing without `includeHidden`. What a closed `<select>` holds,
   * its options and their content, is in the tree while the select is, unless its own styles hide it or the select
   * or an ancestor hides or skips its content.
   * Where `content-visibility: hidden` applies, the element stays eligible for a role match and its skipped
   * contents, including text and pseudo-elements, are omitted from its name. Table cells and captions contribute
   * the contents the browser renders. When an `object`'s layout cannot establish that its fallback children render,
   * only eligible `::before` and `::after` text contributes to the name. Fallback elements with `display: contents`
   * can paint generated text while being excluded from role matches and contributing none of their labels.
   * A pseudo-element with both `perspective-origin` and `transform-origin` set in pixels can contribute text even while
   * the object displays an image or document. Names computed with `includeHidden` can use hidden descendants and
   * skipped contents. A referenced element or label that is hidden gives its hidden text too, but one the browser
   * skips, in a closed `<details>` or under `content-visibility: hidden`, counts as absent without `includeHidden`. A
   * closed `<details>` or `content-visibility: hidden` that is itself inside `display: none` skips nothing. An element
   * is inert when it or an ancestor has the `inert` attribute, or, while a modal dialog opened with `showModal()` is
   * open, when it is outside the topmost one. The topmost modal dialog isn't inert because of its ancestors, so it and
   * its content stay matched inside an inert subtree. The topmost is the open modal dialog that comes last in document
   * order, open shadow roots included, which isn't always the one opened last.
   *
   * A name from content takes only the descendants whose role gives their text, as Chromium and Firefox do: text,
   * generic and structural elements such as lists and paragraphs, and roles named from content. A nested tree item's
   * group, or an `alert` inside a heading, adds nothing. A control adds its value: a combobox or listbox its selected
   * options, and a slider, spinbutton, or progress bar its number or value text. A combobox with nothing selected that
   * can take focus, or is a button, adds the text it shows. A native text field, an `<input role="combobox">` included,
   * adds the text in it. A control gives its value ahead of its own `aria-labelledby` and `aria-label`. One with no
   * value, such as a menu, a progress bar without a number, or an empty text field, adds what the first of its
   * `aria-labelledby`, `aria-label`, label, `title`, or placeholder gives. A password field has no value. A date or time
   * input, though its role is `textbox`, adds its label or `title`, and nothing when it has neither; an
   * `aria-labelledby` that reaches one with no label reads its value, such as `2026-01-02`. Soft hyphens and zero-width
   * spaces are dropped from a name, and non-breaking spaces are kept. An `aria-labelledby` inside content or a native
   * label doesn't repeat text the name already has, but reads a hidden element it names each time, as for icons that
   * share a hidden label, unless `includeHidden` is set, when hidden text counts as shown.
   *
   * Roles that prohibit naming, such as paragraph, code, and an explicit `role="generic"`, have an empty name even
   * with an author label, except an element made editable by its own `contenteditable` attribute that has a
   * non-empty `aria-placeholder`, which is named by its `aria-labelledby`, `aria-label`, or `<label>`, or else by
   * the hint. Their descendants and referenced labels can still contribute to another element's name; an explicit
   * nameable role overrides the implicit role. A plain element whose `generic` role is implicit, such as a `div`,
   * a `span`, or an `a` that isn't a link, takes its `aria-label`, `aria-labelledby`, or `title`.
   *
   * **Example** (Clicking Save, not Save draft)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const save = Effect.fn("save")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Save", exact: true }).click()
   * })
   * ```
   */
  getByRole(role: AriaRole.AriaRole, options?: RoleOptions | undefined): L
  /**
   * The smallest elements whose text matches.
   *
   * **Details**
   *
   * An element matches when its text does and no child element's does, so `<p>1 <b>item</b></p>` is found by
   * `"1 item"`. A `<slot>` is never a match: the text it shows, assigned to it or its fallback, is the text of the
   * element around it, so `"Checkout"` slotted into a shadow `<button><slot></slot></button>` finds the button.
   * An element's text is its text content through open shadow roots, without `script`, `style`,
   * `noscript`, and `template`, with a button-like `input`'s value, and with whitespace collapsed and trimmed; it
   * isn't `innerText`, which depends on layout and differs between browsers. A string matches as a case-insensitive
   * substring, or with `exact` as the whole text, case-sensitively, with whitespace collapsed on both sides; a
   * `RegExp` is tested against the text before it is collapsed, so it can match a line break. The document's
   * `head` isn't searched.
   *
   * Chained from a locator, it searches the locator's own element as well as the elements inside it, so
   * `page.locator(".badge").getByText("Resolved")` finds the badge that says "Resolved". The other `getBy*` queries
   * search only inside the locator's element. The same holds for `getByText` in a filter's `has` and `hasNot`:
   * the element being tested counts.
   *
   * **Example** (Reading an order number)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const confirmation = Effect.fn("confirmation")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByText(/^Order #\d+ confirmed$/).readText
   * })
   * ```
   */
  getByText(text: string | RegExp, options?: TextOptions | undefined): L
  /**
   * Form controls whose label matches.
   *
   * **Example** (Filling a field by its label)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const enterEmail = Effect.fn("enterEmail")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Email").fill("me@example.com")
   * })
   * ```
   */
  getByLabel(text: string | RegExp, options?: TextOptions | undefined): L
  /**
   * Inputs whose placeholder matches.
   *
   * **Example** (Searching from a field with no label)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const search = Effect.fn("search")(function*(page: Page.Page) {
   *   yield* page.getByPlaceholder("Search products").fill("headphones")
   * })
   * ```
   */
  getByPlaceholder(text: string | RegExp, options?: TextOptions | undefined): L
  /**
   * Images and areas whose alt text matches.
   *
   * **Example** (Opening a product from its photo)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openProduct = Effect.fn("openProduct")(function*(page: Page.Page) {
   *   yield* page.getByAltText("Wireless headphones").click()
   * })
   * ```
   */
  getByAltText(text: string | RegExp, options?: TextOptions | undefined): L
  /**
   * Elements whose `title` attribute matches.
   *
   * **Example** (Clicking an icon button by its tooltip)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const removeItem = Effect.fn("removeItem")(function*(page: Page.Page) {
   *   yield* page.getByTitle("Remove from cart").click()
   * })
   * ```
   */
  getByTitle(text: string | RegExp, options?: TextOptions | undefined): L
  /**
   * Elements whose test-id attribute is `id`, or matches it when `id` is a RegExp. The attribute is `data-testid`,
   * unless the context sets another with `UserContext.Options.testIdAttribute`.
   *
   * **Details**
   *
   * A string matches the attribute exactly, case and whitespace included. A RegExp is tested against the attribute
   * as written, with its own flags; its `g` flag is ignored. An element without the attribute never matches.
   *
   * The attribute is the context's when the locator is made. A relative locator takes the attribute of the locator
   * whose `filter` it's placed in.
   *
   * **Example** (Reading the cart badge)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cartCount = Effect.fn("cartCount")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByTestId("cart-count").readText
   * })
   * ```
   *
   * **Example** (Counting the rows of a table)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const rowCount = Effect.fn("rowCount")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByTestId(/^row-/).count
   * })
   * ```
   */
  getByTestId(id: string | RegExp): L
  /**
   * Elements matching a CSS selector, or an XPath expression built with `Locator.xpath`. A malformed selector
   * fails with `InvalidInput` as soon as the locator is used, without waiting.
   *
   * **Details**
   *
   * A string is always CSS, which searches open shadow roots too, and whose combinators cross into them: a shadow
   * root's top-level elements are its host's children, so `my-host > .child` and `section .child` find `.child`
   * in the shadow tree of a `my-host` inside a `section`. `+` and `~` stay among the siblings of one tree, and a
   * combinator inside `:is()`, `:not()`, `:has()`, or `:where()` matches within one tree. A selector in the list
   * that names `:scope`, or `&`, which means the same here, matches only within each tree, as the browser's
   * `querySelectorAll` does. An XPath expression is evaluated from the document, from a page or after `frame`, or
   * from each element matched so far when chained. Chained, a `/` that begins the expression's first step, after
   * optional whitespace, is read from the element, so `//li` reads as `.//li` and searches inside it; a bare `/`,
   * alone or before `|`, is left as written. Only that very start is rewritten: in `//a | //b` the second branch
   * searches the whole document (`.//a | .//b` keeps both inside), and `(//a)[1]` stays document-relative. Other
   * axes, such as `..` or `following-sibling::`, reach wherever they lead. See `Locator.xpath` for the rest of its
   * rules.
   *
   * **Example** (Submitting a form found by CSS)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const placeOrder = Effect.fn("placeOrder")(function*(page: Page.Page) {
   *   yield* page.locator("form#checkout button[type=submit]").click()
   * })
   * ```
   *
   * **Example** (Reading the row of a list item found by XPath)
   *
   * ```ts import.meta.vitest
   * import { Locator, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const secondItem = Effect.fn("secondItem")(function*(page: Page.ReadonlyPage) {
   *   const list = page.locator("ul#basket")
   *   return yield* list.locator(Locator.xpath("//li[normalize-space()='Two']")).readText
   * })
   * ```
   */
  locator(selector: string | XPath): L
}

/**
 * Settings for narrowing a locator with `filter`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FilterOptions {
  /**
   * Keep elements that contain a match for this relative locator.
   */
  readonly has?: RelativeLocator | undefined
  /**
   * Keep elements that contain no match for this relative locator.
   */
  readonly hasNot?: RelativeLocator | undefined
  /**
   * Keep elements whose text contains this, case-insensitively, with whitespace collapsed; a `RegExp` is tested
   * against the text as written.
   */
  readonly hasText?: string | RegExp | undefined
  /**
   * Keep elements whose text doesn't contain this, case-insensitively, with whitespace collapsed; a `RegExp` is
   * tested against the text as written.
   */
  readonly hasNotText?: string | RegExp | undefined
  /**
   * Keep only visible elements, or only hidden ones.
   *
   * **Details**
   *
   * An element with `opacity: 0` on itself or any ancestor counts as hidden: `visible: true` excludes it,
   * and `visible: false` includes it.
   * Inside a frame, expectations using this filter recheck when an embedding iframe changes visibility,
   * including across origins.
   */
  readonly visible?: boolean | undefined
}

/**
 * A locator that can read but not act, as handed out by a page you may only inspect.
 *
 * **Details**
 *
 * Equal by value: two locators built the same way from the same page are equal.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReadonlyLocator
  extends Queries<ReadonlyLocator>, Pipeable.Pipeable, Equal.Equal, Inspectable.Inspectable
{
  locator(selector: string | XPath): ReadonlyLocator
  /**
   * The elements `other` finds inside each of this locator's matches, each once, in document order. `other`'s
   * `nth`, `first` and `last` count within each match.
   *
   * **Details**
   *
   * `other` may be built from the page or from the same frame as this locator: the frames it shares with this
   * locator are left out, so its query runs from each match.
   *
   * **Gotchas**
   *
   * A locator from another page or frame, or a snapshot's ref, is a mistake in the program, so it throws at once
   * instead of failing as an effect.
   *
   * **Example** (Reading the price in each product card)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const pricedCards = Effect.fn("pricedCards")(function*(page: Page.ReadonlyPage) {
   *   const price = page.getByTestId("price")
   *   return yield* page.getByRole("article").locator(price).count
   * })
   * ```
   */
  locator(other: ReadonlyLocator): ReadonlyLocator
  /**
   * This locator's query, run inside each of `other`'s matches: `other.locator(this)`. Its `nth`, `first` and
   * `last` count within each of `other`'s matches.
   *
   * **Gotchas**
   *
   * A locator from another page or frame is a mistake in the program, so it throws at once instead of failing as an
   * effect.
   *
   * **Example** (Reading the second cell of every row)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const firstTotal = Effect.fn("firstTotal")(function*(page: Page.ReadonlyPage) {
   *   const rows = page.getByRole("row")
   *   return yield* page.getByRole("cell").nth(1).within(rows).first.readText
   * })
   * ```
   */
  within(other: ReadonlyLocator): ReadonlyLocator
  /**
   * The page this locator was built from: the same object, at the access it was built with, so a locator from a
   * read-only page gives that read-only page. A snapshot's ref gives the page the snapshot was taken on.
   *
   * **Example** (Reading the URL of the page a locator belongs to)
   *
   * ```ts import.meta.vitest
   * import { Locator } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const whereShown = Effect.fn("whereShown")(function*(banner: Locator.ReadonlyLocator) {
   *   return yield* banner.page.url
   * })
   * ```
   */
  readonly page: Page.ReadonlyPage
  /**
   * An ordinary locator for the one element this locator matches now, built from the queries a person would
   * write, so a snapshot's ref, or a long chain, becomes a locator that can find the element again after the page
   * renders it anew, unless it had to fall back to a position.
   *
   * **Details**
   *
   * The locator is generated in the element's document and checked there to match that element alone. It uses
   * the first of these that does: `getByTestId`, `getByRole` with the accessible name, `getByLabel`,
   * `getByPlaceholder`, `getByAltText`, `getByTitle`, `getByText` for text of up to 80 characters, each matching
   * exactly, then CSS from the element's id or `name` attribute, then its tag and `nth`. An element in a frame gets
   * each iframe's locator, in the document that holds it, joined by `frame`, so cross-origin frames work the same.
   * An element none of these finds alone, as one CSS can't select, fails with `WrongElement`.
   *
   * **Gotchas**
   *
   * It resolves the element now and never waits for a match (waiting only for an already-pending cross-document
   * navigation in its frame or an ancestor to end): no match fails with `NoMatch`, several with `StrictViolation`,
   * and a ref the page no longer holds with `StaleRef`. The locator names the element as the page is now; one
   * that falls back to a position finds whatever element is in that place later.
   *
   * **Example** (Turning a snapshot's ref into a locator)
   *
   * ```ts import.meta.vitest
   * import { Page, Snapshot } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const lasting = Effect.fn("lasting")(
   *   function*(page: Page.ReadonlyPage, ref: Snapshot.RefId) {
   *     const snapshot = yield* page.snapshot()
   *     return yield* snapshot.ref(ref).normalize
   *   }
   * )
   * ```
   */
  readonly normalize: Effect.Effect<ReadonlyLocator, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Enters an iframe inside this locator's matches, found by `iframe`'s query.
   *
   * **Gotchas**
   *
   * An `iframe` from another page or frame is a mistake in the program, so it throws at once instead of failing as an
   * effect.
   *
   * **Example** (Filling a card field in a checkout's iframe)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const enterCard = Effect.fn("enterCard")(function*(page: Page.Page) {
   *   const checkout = page.getByRole("region", { name: "Checkout" })
   *   const card = checkout.frame(checkout.locator("iframe"))
   *   yield* card.getByLabel("Card number").fill("4242 4242 4242 4242")
   * })
   * ```
   */
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator
  /**
   * Narrows the matches.
   *
   * **Example** (Removing one item from the cart)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const removeHeadphones = Effect.fn("removeHeadphones")(function*(page: Page.Page) {
   *   yield* page.getByRole("listitem")
   *     .filter({ hasText: "Headphones" })
   *     .getByRole("button", { name: "Remove" })
   *     .click()
   * })
   * ```
   */
  filter(options: FilterOptions): ReadonlyLocator
  /**
   * Elements that match both locators.
   *
   * **Gotchas**
   *
   * A locator from another page or frame is a mistake in the program, so it throws at once instead of failing as an
   * effect.
   *
   * **Example** (Clicking a button that also has a tooltip)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const subscribe = Effect.fn("subscribe")(function*(page: Page.Page) {
   *   yield* page.getByRole("button").and(page.getByTitle("Subscribe to the newsletter"))
   *     .click()
   * })
   * ```
   */
  and(other: ReadonlyLocator): ReadonlyLocator
  /**
   * Elements that match either locator.
   *
   * **Gotchas**
   *
   * A locator from another page or frame is a mistake in the program, so it throws at once instead of failing as an
   * effect.
   *
   * **Example** (Waiting for whichever appears first)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const signedInOrAsked = Effect.fn("signedInOrAsked")(
   *   function*(page: Page.ReadonlyPage) {
   *     const account = page.getByRole("button", { name: "Account" })
   *     const signIn = page.getByRole("button", { name: "Sign in" })
   *     yield* account.or(signIn).first.pipe(Expect.toBeVisible)
   *   }
   * )
   * ```
   */
  or(other: ReadonlyLocator): ReadonlyLocator
  /**
   * The match at `index`, counting from 0. Negative indexes and indexes past the end match nothing.
   * Errors and traces keep `nth(index)`, including `nth(0)` and `nth(-1)`.
   *
   * **Example** (Reading the third result)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const thirdResult = Effect.fn("thirdResult")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("listitem").nth(2).readText
   * })
   * ```
   */
  nth(index: number): ReadonlyLocator
  /**
   * The first match. An empty list matches nothing. Errors and traces name it as `first`.
   *
   * **Example** (Opening the first search result)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openFirst = Effect.fn("openFirst")(function*(page: Page.Page) {
   *   yield* page.getByRole("listitem").first.getByRole("link").click()
   * })
   * ```
   */
  readonly first: ReadonlyLocator
  /**
   * The last match. An empty list matches nothing. Errors and traces name it as `last`.
   *
   * **Example** (Reading the newest message)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const newestMessage = Effect.fn("newestMessage")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("log").getByRole("listitem").last.readText
   * })
   * ```
   */
  readonly last: ReadonlyLocator
  /**
   * Gives the locator a label, which errors and traces show instead of the query.
   *
   * **Example** (Naming a locator built from CSS)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const checkout = Effect.fn("checkout")(function*(page: Page.Page) {
   *   const button = page.locator("#cart > div:nth-child(3) button").describe(
   *     "the checkout button"
   *   )
   *   yield* button.click()
   * })
   * ```
   */
  describe(label: string): ReadonlyLocator
  /**
   * The label `describe` gave this locator, or `None` when it has none.
   *
   * **Details**
   *
   * Only the locator `describe` returned carries the label: a locator built from it, such as with `nth`, `filter`
   * or `getByRole`, has none of its own. Calling `describe` again replaces the label.
   *
   * **Example** (Reading a locator's label back)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Option } from "effect"
   *
   * const checkoutLabel = Effect.fn("checkoutLabel")(function*(page: Page.ReadonlyPage) {
   *   const button = page.getByRole("button", { name: "Checkout" }).describe(
   *     "the checkout button"
   *   )
   *   return Option.getOrElse(button.description, () => "an unnamed locator")
   * })
   * ```
   */
  readonly description: Option.Option<string>
  /**
   * How many elements match now.
   *
   * **Example** (Counting search results)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const resultCount = Effect.fn("resultCount")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("listitem").count
   * })
   * ```
   */
  readonly count: Effect.Effect<number, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * The text of the one match, as `getByText` sees it: its text content with whitespace collapsed, not
   * `innerText`, which `readInnerText` reads.
   *
   * **Example** (Reading the order total)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const orderTotal = Effect.fn("orderTotal")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByTestId("order-total").readText
   * })
   * ```
   */
  readonly readText: Effect.Effect<string, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * The one matching element's border box in main-frame viewport CSS pixels, or `None` when it has no layout box.
   *
   * **Details**
   *
   * An element with `display: contents` has no box of its own: its box is the bounds of what it renders, its
   * children's boxes and its text's lines, and `None` when it renders nothing.
   *
   * Reads immediately without scrolling, focusing, or waiting for visibility. Hidden and transparent elements
   * retain their boxes, including zero-size boxes. The browser's own axis-aligned rect is composed through
   * child frames, including borders and padding; scrolling can make coordinates negative. Target transforms,
   * motion paths, and camera clipping follow `getBoundingClientRect`, rather than an original-corner hull.
   * Missing and multiple matches fail with `NoMatch` and `StrictViolation`. Chromium and WebKit use native
   * frame point conversion. Firefox composes the 2D transforms and CSS zoom on a frame and its ancestors;
   * perspective or preserved 3D depth that takes a frame out of its plane, and motion paths with an automatic angle over a shape
   * other than `path()`, at a corner of one, or at a distance other than a length, a percentage, or `calc()` of one of
   * each, fail with
   * descriptive typed `Unsupported`. Browser defaults stay unchanged; no launch profile or preference is required.
   *
   * **Example** (Reading an element's position)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const position = Effect.fn("position")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("button", { name: "Save" }).boundingBox
   * })
   * ```
   */
  readonly boundingBox: Effect.Effect<Option.Option<BoundingBox>, LocatorError | Target.TargetGone | Deadline.Timeout>

  /**
   * The rendered text of the one match (`innerText`), as the browser lays it out.
   *
   * **When to use**
   *
   * Use when the text has to read as the page shows it: a `<br>` or a block's edge gives a line break, and a
   * descendant a style hides, such as with `display: none`, is left out. `readText` reads the text content
   * instead, which every element has, with its whitespace collapsed.
   *
   * **Details**
   *
   * Reads immediately, without waiting, and returns the browser's `innerText` without trimming or collapsing it.
   * Missing and multiple matches fail with `NoMatch` and `StrictViolation`.
   *
   * **Gotchas**
   *
   * - The result depends on layout and styles, and line breaks and spacing can differ between browsers.
   * - An element that isn't rendered itself, such as one with `display: none` or inside a hidden ancestor, reads
   *   its text content instead, as the browser's `innerText` does.
   * - Only HTML elements have `innerText`: an SVG or MathML element fails with `WrongElement`.
   *
   * **Example** (Reading an address as its lines)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const addressLines = Effect.fn("addressLines")(function*(page: Page.ReadonlyPage) {
   *   const text = yield* page.locator("address").readInnerText
   *   return text.split("\n")
   * })
   * ```
   */
  readonly readInnerText: Effect.Effect<string, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * The value of the one matching form control.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control, whose value this reads.
   *
   * **Example** (Reading a quantity field)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const quantity = Effect.fn("quantity")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByLabel("Quantity").readValue
   * })
   * ```
   */
  readonly readValue: Effect.Effect<string, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * The HTML of the one match (`outerHTML`).
   *
   * **Example** (Reading an article's markup)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const articleHtml = Effect.fn("articleHtml")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("article").readHtml
   * })
   * ```
   */
  readonly readHtml: Effect.Effect<string, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * An attribute of the one match, or `None` when it is absent.
   *
   * **Example** (Reading a link's address)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const invoiceHref = Effect.fn("invoiceHref")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("link", { name: "Download invoice" }).readAttribute(
   *     "href"
   *   )
   * })
   * ```
   */
  readAttribute(name: string): Effect.Effect<Option.Option<string>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Whether the one match is visible now; `false` when nothing matches, the element has `opacity: 0` on
   * itself or any ancestor, or it is inside a frame whose iframe, or one of the iframes around it, is hidden or
   * transparent.
   *
   * **Example** (Dismissing a banner only when it shows)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const dismissCookies = Effect.fn("dismissCookies")(function*(page: Page.Page) {
   *   const accept = page.getByRole("button", { name: "Accept cookies" })
   *   if (yield* accept.isVisible) yield* accept.click()
   * })
   * ```
   */
  readonly isVisible: Effect.Effect<boolean, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Whether the one match is editable now, using the same rules as fill and toBeEditable.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control, whose state this reads.
   *
   * Text inputs, settable inputs (date, datetime-local, month, week, time, color, and range),
   * textareas, and inherited contenteditable elements qualify when enabled and not read-only.
   * Native disabled state, including disabled fieldsets, and aria-disabled="true" on the element
   * or an ancestor disable editing, aria-disabled only where the element's role supports it, as a text input's
   * or a textarea's `textbox` role does. Editable controls with no such role, such as a password input or a
   * contenteditable element without a role like `textbox`, stay editable under aria-disabled. The readonly
   * attribute on a textarea, or on a text, number, date, or time input, and aria-readonly="true" on the element,
   * prevent editing; readonly doesn't apply to a color or range input, which stays editable. ARIA tokens are
   * case-sensitive. Visibility and inertness are not checked.
   * Other kinds, including selects, checkboxes, and ARIA-only textboxes, return false.
   *
   * **Gotchas**
   *
   * Fails with NoMatch or StrictViolation unless exactly one element matches; never waits for a match (waiting only
   * for an already-pending cross-document navigation in its frame or an ancestor to end).
   * Unlike Playwright, unsupported kinds return false, and only kinds supported by Strider's
   * editing actions qualify. Strider also honors aria-readonly on native inputs and contenteditable
   * elements. Use toBeEditable when the state
   * needs time to change.
   *
   * **Example** (Reading whether a name can be changed)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const canRename = Effect.fn("canRename")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("textbox", { name: "Name" }).isEditable
   * })
   * ```
   */
  readonly isEditable: Effect.Effect<boolean, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Whether the one match is enabled now.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control, whose state this reads.
   *
   * An element inside a button, or inside an element with the role `button`, `checkbox`, or `radio`, is enabled only
   * when it and the nearest such control both are. The control is found through shadow roots and the slots the
   * element is assigned to: a span inside a disabled button is disabled. Inputs, textareas, selects, and editable
   * content are read on themselves alone. Native `disabled`, a disabled `fieldset`, and `aria-disabled` all count.
   * `aria-disabled` counts only on an element whose role supports it, such as a button, checkbox, or textbox, set on
   * it or an ancestor: a heading inside a wrapper with `aria-disabled` stays enabled.
   *
   * **Example** (Reading whether checkout is available)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const canCheckout = Effect.fn("canCheckout")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("button", { name: "Checkout" }).isEnabled
   * })
   * ```
   */
  readonly isEnabled: Effect.Effect<boolean, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Whether the one match is checked now.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control, whose state this reads;
   * a label that is itself an ARIA checkable keeps its own state.
   *
   * Native checkbox and radio inputs use their checked property, including when indeterminate.
   * ARIA roles checkbox, radio, switch, menuitemcheckbox, menuitemradio, option, and treeitem use
   * aria-checked keywords ASCII case-insensitively, without trimming. True reads true; false and
   * mixed read false, as do absent, empty, undefined, and unrecognized values.
   * Selection through aria-selected is independent. Other elements fail with WrongElement.
   *
   * **Example** (Reading a preference)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const wantsOffers = Effect.fn("wantsOffers")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("checkbox", { name: "Email me offers" }).isChecked
   * })
   * ```
   */
  readonly isChecked: Effect.Effect<boolean, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * One locator per current match, each pinned to its position with `nth`.
   *
   * **Example** (Reading every product name)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const productNames = Effect.fn("productNames")(function*(page: Page.ReadonlyPage) {
   *   const products = yield* page.getByRole("listitem").all
   *   return yield* Effect.forEach(products, (product) => product.readText)
   * })
   * ```
   */
  readonly all: Effect.Effect<ReadonlyArray<ReadonlyLocator>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * A snapshot of the one match's subtree.
   *
   * **Gotchas**
   *
   * The subtree follows `aria-owns`: it includes the elements the match and its descendants own, anywhere in the
   * owner's own document or shadow root, where `aria-owns` ids resolve, and leaves out an element inside it that an
   * element outside it owns.
   *
   * In a frame whose iframe has no layout box, as under `display: none`, the snapshot holds nothing under the
   * match, and the match has no name. A snapshot of such an iframe element holds nothing of its frame.
   *
   * **Example** (Describing the cart to an agent)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cartOutline = Effect.fn("cartOutline")(function*(page: Page.ReadonlyPage) {
   *   const snapshot = yield* page.getByRole("region", { name: "Cart" }).snapshot({
   *     sources: "aria"
   *   })
   *   return snapshot.text
   * })
   * ```
   */
  snapshot(
    options?: Snapshot.Options | undefined
  ): Effect.Effect<Snapshot.Snapshot<ReadonlyLocator>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the isolated world with the one match as its first argument, and returns the result by
   * value.
   *
   * **Gotchas**
   *
   * Fails with `Unsupported` on WebKit, which has no isolated worlds (`isolatedWorlds`). A locator has no
   * main-world counterpart; `Page.evaluateInMainWorld` can find the element itself.
   *
   * **Example** (Reading an image's natural width)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const photoWidth = Effect.fn("photoWidth")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByAltText("Product photo").evaluate((image) =>
   *     (image as HTMLImageElement).naturalWidth
   *   )
   * })
   * ```
   */
  evaluate<Args extends ReadonlyArray<unknown>, B>(
    fn: (element: Element, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<B>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the isolated world with an array of all current matches, and returns its result by value.
   *
   * **Details**
   *
   * Resolves once without waiting or requiring a unique match; no matches passes an empty array. Array membership
   * is a snapshot taken before the callback is dispatched. The DOM may change between resolution and invocation;
   * the elements remain live and may be detached. Synchronous callback code runs in one JavaScript turn, but an
   * async callback can observe changes across awaits. Its promise is awaited within the operation's deadline.
   * A timeout after dispatch does not stop code already running in the page.
   *
   * Arguments and results use the same serialization as `evaluate`; DOM nodes cannot return by value. Functions
   * must be self-contained. No array handle is retained. Requires inspect access and isolated-world support;
   * backends without isolated worlds, such as WebKit, fail with `Unsupported`. A locator has no main-world
   * counterpart; `Page.evaluateInMainWorld` can find the elements itself.
   *
   * **Example** (Reading all product names together)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const productNames = Effect.fn("productNames")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.getByRole("listitem").evaluateAll((items) =>
   *     items.map((item) => item.textContent)
   *   )
   * })
   * ```
   */
  evaluateAll<Args extends ReadonlyArray<unknown>, B>(
    fn: (elements: Array<Element>, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<B>, LocatorError | Target.TargetGone | Deadline.Timeout>
}

/**
 * The checks an action runs on its element before it dispatches.
 *
 * **Details**
 *
 * With `inViewport` enabled, an action scrolls when no viewport fragment remains or an ancestor scroller
 * wholly clips the target, including scrollers in parent documents. Non-scrollable clipping alone does not scroll.
 * A pointer action whose target is in view but covered, as by a fixed header, scrolls it instantly and checks
 * again: the first time to the first of the alignments `end`, `center`, and `start` where the pointer would hit it, or
 * to `end` if all three positions are covered, and after that to the next of the three in turn. A cover no alignment escapes fails
 * with `Covered` at the deadline, and a parent document's element over an iframe scrolls nothing. With an explicit `position`, the scrolls
 * move the point rather than the element: a point outside the visible part of the viewport or of an ancestor whose
 * scrolling moves it is scrolled to the centre of that part, even when the element is partly in view, and a covered
 * point is aligned at the edges and centre in turn. Disabling `receivesPointer` preserves the scrolling for clipping;
 * disabling `inViewport` prevents both. An iframe entered with `frame(...)` that is out of view is still scrolled
 * into view, so its content renders; one found through `anyFrame` isn't. Explicit positions remain padding-box
 * offsets, or for an element with `display: contents`, offsets from the top left of the bounds of what it renders.
 *
 * Each action documents which checks it runs. An override is recorded in the action's span. `stable` waits for
 * the element's box to stay the same for 2 animation frames, or as many as `{ frames }` says, and a timeout says
 * how many. Each iframe around the element must hold still that long too, and a timeout names one that didn't.
 * `rendered` defaults on for pointer actions and off for the rest. With it off, checks run against current layout
 * immediately, including the check just before input; retry waits and stability samples still follow rendering
 * frames. Stability starts from the current rectangle and supplies its own rendering updates; enabling `rendered`
 * adds no frame to that observation window. Actions with `rendered` disabled do not report the no-frame timeout hint.
 * A drawn frame does not guarantee hydration: wait for application readiness before filling a server-rendered input
 * that hydration could reset, or enable `rendered` for that call when a frame is sufficient.
 *
 * An action needs its element reachable; visible means a person can see it. Actions accept `opacity: 0` on
 * the element or any ancestor. For that element, `isVisible` returns false, `Expect.toBeVisible` waits,
 * `filter({ visible: true })` excludes it, and `filter({ visible: false })` includes it. Opacity alone does
 * not make an action wait for a fade-in.
 *
 * Inside a frame, an element is visible only when every iframe on the way to it is visible in its own document,
 * cross-origin ones too, since the frame's content inherits none of its iframe's styles: content in an iframe with
 * `visibility: hidden`, `display: none`, or an empty box is hidden. An action waits with `NotVisible` when its
 * `visible` check is on. Inside an iframe with `opacity: 0`, visibility observations see hidden content, and actions
 * can reach it when their checks pass. A wait blocked by an iframe checks again promptly when its visibility changes.
 *
 * The action's `visible` check requires CSS visibility, content visibility, and a nonempty box. An element with
 * `display: contents` has no box, so it needs a visible child element or visible text instead, and its action
 * point, its scrolling, and its viewport checks use what it renders. Pointer actions also check that the point receives input. Non-pointer actions do not hit-test: `fill` and `clear` check enabled,
 * editable, and not inert; `focus`, `press`, and `pressSequentially` check not inert; `blur` has no checks by default; `selectOption` checks enabled;
 * `selectText` checks only visibility; `scrollIntoView` checks stability. `setInputFiles` runs no readiness checks.
 *
 * An element is inert when it or an ancestor has the `inert` attribute, or it is outside the topmost open modal
 * dialog. That dialog and its content aren't inert even when an ancestor has `inert`. In a frame, an element is also
 * inert when an iframe on the way to it is, cross-origin ones too.
 *
 * Pointer actions, `scrollIntoView`, and the `inViewport` and `receivesPointer` checks require a layout box on
 * the target and on each ancestor iframe. They wait with `NotVisible` while a box is missing, even with
 * `checks: { visible: false }`. A `display: contents` target can use the boxes of its rendered content.
 * With `inViewport` on, a zero-size box still reports `OutsideViewport` when no nonempty fragment is in view, and
 * an explicit `position` or `targetPosition` must itself lie in the viewport and every parent frame: a point no
 * scroll brings there waits with `OutsideViewport`, even with `receivesPointer` off.
 *
 * **Gotchas**
 *
 * Text directly in a `display: contents` element may not be scrolled into reach inside a container that scrolls on
 * one axis only and is both skewed and turned in 3D under perspective, or, on WebKit, skewed by an SVG `transform`
 * attribute, so an action on such an element can wait until its deadline.
 *
 * On Chromium, pointer input into a cross-site frame goes to that frame without the browser hit-testing the pages
 * around it, so `receivesPointer` is what stops it at an element of a parent page drawn over the frame. With
 * `receivesPointer` disabled, a click there reaches the frame's element even where the parent covers it.
 *
 * **Example** (Clicking a button that keeps pulsing)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const claimOffer = Effect.fn("claimOffer")(function*(page: Page.Page) {
 *   yield* page.getByRole("button", { name: "Claim offer" }).click({
 *     checks: { stable: false }
 *   })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Checks {
  /**
   * Wait for a drawn frame before checking the target, independently of stability sampling.
   *
   * @default true for pointer actions; false for other actions
   */
  readonly rendered?: boolean | undefined
  readonly visible?: boolean | undefined
  readonly enabled?: boolean | undefined
  readonly editable?: boolean | undefined
  readonly notInert?: boolean | undefined
  readonly inViewport?: boolean | undefined
  readonly receivesPointer?: boolean | undefined
  readonly stable?: boolean | { readonly frames: number } | undefined
}

/**
 * Settings for actions with configurable readiness checks.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ActionOptions {
  /**
   * Overrides for the action's checks.
   *
   * @default every check the action documents
   */
  readonly checks?: Checks | undefined
  /**
   * Run every check and dispatch nothing.
   *
   * @default false
   */
  readonly trial?: boolean | undefined
}

/**
 * Settings for constructing and dispatching a DOM event.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface DispatchEventOptions {
  /**
   * Resolve the single target without constructing or dispatching an event.
   *
   * @default false
   */
  readonly trial?: boolean | undefined
  /**
   * The native constructor in the target document. No constructor is emulated:
   * stock WebKit (WebKitGTK, built without device orientation) has no
   * `DeviceOrientationEvent` or `DeviceMotionEvent`, so selecting either there
   * fails with `Unsupported`.
   *
   * @default "Event"
   */
  readonly eventClass?:
    | "Event"
    | "CustomEvent"
    | "MouseEvent"
    | "KeyboardEvent"
    | "PointerEvent"
    | "FocusEvent"
    | "WheelEvent"
    | "InputEvent"
    | "DragEvent"
    | "TouchEvent"
    | "DeviceOrientationEvent"
    | "DeviceMotionEvent"
    | undefined
  /**
   * Constructor initialization, serialized by value as evaluation arguments are.
   *
   * @default { bubbles: true, cancelable: true, composed: true }
   */
  readonly init?: Readonly<Record<string, unknown>> | undefined
}

/**
 * Settings for actions that use the pointer.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface PointerOptions extends ActionOptions {
  /**
   * Where to point, from the top left of the element's padding box, or for an element with `display: contents`,
   * which has no box, from the top left of the bounds of what it renders.
   * With `inViewport` enabled, the point itself is scrolled into view, in the page and in each scrolling ancestor,
   * so a point far inside an element larger than the viewport is reached. A point already in view, with the element
   * painted there, scrolls nothing. Otherwise each ancestor with more content than fits is tried by scrolling it,
   * and put back when that brings the point no closer, so its `scroll` listeners can run even when it ends where it
   * started. When scrolling places the point, it aims at a whole pixel on the top-level page grid whose local
   * coordinate lies inside the visible interval whenever one fits, so browsers with sub-pixel scroll offsets and
   * whole-pixel pointer delivery avoid half-pixel landing drift when that pixel is reachable.
   * With no position, client rectangles are clipped by the viewport and all parent frames.
   * With `receivesPointer` enabled, the first centre hitting the target or a descendant and its iframe in every parent is selected
   * (for a target inside a `button`, `a`, or `role=button` or `role=link` element other than a form field or editable element,
   * the nearest such element, found through shadow roots and slots, counts as the target, so a `pointer-events: none` label inside a button is clicked through the button),
   * allowing a later line when an earlier one is covered. Only centres are probed; if none hits, the check reports `Covered`.
   * Candidates are produced anew under the input permit.
   * Disabling `receivesPointer` uses the first geometric centre without coverage probes.
   * Explicit positions are never replaced by another fragment. The point stays inside its rectangle after integer rounding
   * when that rectangle contains an integer point. A target with no visible rectangle has no default point,
   * even when actionability checks are disabled. The chosen point is sent to the browser exactly, fractions
   * included, for mouse and touch input. Chromium delivers it exactly. Firefox and WebKit deliver pointer events
   * at whole pixels: Firefox rounds a fractional point, landing up to half a pixel away, and WebKit truncates it,
   * landing less than a pixel above and to the left. The capability `input.fractionalPointer` says which
   * browsers deliver the exact point.
   *
   * @default the first reachable fragment centre, or the first geometric centre when receivesPointer is disabled
   */
  readonly position?: Mouse.Point | undefined
  /**
   * The modifiers the action's gesture has: exactly these, replacing the ones held, which are released before it and pressed
   * again after. Leave it out to carry the modifiers held; `[]` has none, even while Shift is held.
   *
   * @default the modifiers held
   */
  readonly modifiers?: ReadonlyArray<Keyboard.Modifier> | undefined
}

/**
 * Settings for `dblclick`.
 *
 * **Example** (Opening a file with a double click after a gradual move)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const openFile = Effect.fn("openFile")(function*(page: Page.Page) {
 *   yield* page.getByRole("gridcell", { name: "report.pdf" }).dblclick({
 *     button: "left",
 *     steps: 10
 *   })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface DblclickOptions extends PointerOptions {
  /**
   * The button to click.
   *
   * @default "left"
   */
  readonly button?: Mouse.Button | undefined
  /**
   * How many move events to send on the way from the pointer's position, the last of them at the point, before the
   * first press.
   *
   * @default 1
   */
  readonly steps?: number | undefined
}

/**
 * Settings for `click`.
 *
 * **Example** (Selecting a line of a code block with a triple click)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const selectLine = Effect.fn("selectLine")(function*(page: Page.Page) {
 *   yield* page.locator("pre code").first.click({
 *     clickCount: 3,
 *     position: { x: 8, y: 30 }
 *   })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ClickOptions extends DblclickOptions {
  /**
   * Clicks in a row at the same point, the n-th press counting n: 2 is a double click, and 3 a triple click, which
   * selects a paragraph.
   *
   * @default 1
   */
  readonly clickCount?: number | undefined
}

/**
 * Settings for `dragTo`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface DragOptions extends PointerOptions {
  /**
   * Where to drop, from the top left of the target's padding box, or for a target with `display: contents`, from
   * the top left of the bounds of what it renders.
   * The target is checked without `receivesPointer`: its default is the first geometric fragment centre,
   * even when covered, and always with `inViewport`. It follows the same viewport/frame clipping and rounding rules
   * as `position`: a point no scroll brings into view waits with `OutsideViewport`.
   *
   * @default the centre of the target's first nonempty client rectangle after viewport and parent-frame clipping
   */
  readonly targetPosition?: Mouse.Point | undefined
  /**
   * Intermediate pointer moves between source and target.
   *
   * @default 1
   */
  readonly steps?: number | undefined
  /**
   * How an HTML drag (the element or an ancestor is `draggable`) is made. With `"native"`, the browser makes it
   * from input, which needs `input.dragAndDrop` (Chromium). With `"synthetic"`, the page dispatches the events
   * itself, `dragstart` to `dragend`, sharing one `DataTransfer`, and the events are untrusted. An element that
   * isn't draggable is dragged with pointer events either way.
   *
   * @default "native"
   */
  readonly html?: "native" | "synthetic" | undefined
}

/**
 * What `drop` drops onto an element: files, data entries by MIME type, or both, in one `DataTransfer`.
 *
 * **Example** (Dropping a file with a link)
 *
 * ```ts import.meta.vitest
 * import { FileInput, Locator } from "@usestrider/browser"
 *
 * const payload: Locator.DropPayload = {
 *   files: FileInput.bytes(
 *     "notes.txt",
 *     "text/plain",
 *     new TextEncoder().encode("Ship on Friday")
 *   ),
 *   data: { "text/uri-list": "https://example.com/notes" }
 * }
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface DropPayload {
  /**
   * The files dropped, in order: `FileInput.bytes` as given, and `FileInput.local` read on this machine.
   *
   * @default no files
   */
  readonly files?: FileInput.FileInput | ReadonlyArray<FileInput.FileInput> | undefined
  /**
   * Data entries by MIME type, such as `"text/plain"` or `"text/uri-list"`, which the page reads with `getData`.
   *
   * @default no data
   */
  readonly data?: Readonly<Record<string, string>> | undefined
}

/**
 * Settings for `drop`.
 *
 * **Example** (Dropping onto a corner of an editor)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const dropQuote = Effect.fn("dropQuote")(function*(page: Page.Page) {
 *   const options: Locator.DropOptions = { position: { x: 10, y: 10 } }
 *   yield* page.getByRole("textbox").drop({ data: { "text/plain": "A quote" } }, options)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface DropOptions extends ActionOptions {
  /**
   * Where to drop, from the top left of the element's padding box, or for an element with `display: contents`,
   * from the top left of the bounds of what it renders. The drop's events go to the element at that
   * point when it is inside the target, and to the target otherwise.
   *
   * @default the centre of the element's bounding box
   */
  readonly position?: Mouse.Point | undefined
}

/**
 * Settings for `press`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface PressOptions extends ActionOptions, Keyboard.PressOptions {}

/**
 * Settings for `pressSequentially`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface TypeOptions extends ActionOptions, Keyboard.TypeOptions {}

/**
 * Which option of a `<select>` to choose, by its value, its label, or its index; the object names exactly one.
 *
 * **Example** (Choosing by value, label, and index)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const byValue: Locator.SelectOption = { value: "pt" }
 * const byLabel: Locator.SelectOption = { label: "Portugal" }
 * const byIndex: Locator.SelectOption = { index: 2 }
 *
 * const chooseEach = Effect.fn("chooseEach")(function*(page: Page.Page) {
 *   const country = page.getByLabel("Country")
 *   yield* country.selectOption(byValue)
 *   yield* country.selectOption(byLabel)
 *   yield* country.selectOption(byIndex)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type SelectOption =
  | { readonly value: string; readonly label?: never; readonly index?: never }
  | { readonly label: string; readonly value?: never; readonly index?: never }
  | { readonly index: number; readonly value?: never; readonly label?: never }

type ActionEffect = Effect.Effect<void, LocatorError | Target.TargetGone | Deadline.Timeout>

/**
 * A locator that can act, as handed out by a page you control.
 *
 * **Details**
 *
 * Each action checks that its element is ready, then dispatches at most once. Every action takes a trailing
 * `options`, whose `checks` override the documented checks.
 *
 * An action whose page closes before the browser takes its input fails with `TargetGone`. Once its input is sent,
 * the page closing is what that input did: a click on a button that calls `window.close()` when released
 * completes, and the page reports its close. This holds for `click`, `dblclick`, `tap`, `hover`, `dragTo`,
 * `check`, `uncheck`, `fill`, `clear`, `press`, and `pressSequentially`, subject to the browser limits noted on
 * individual actions. `selectOption`, which returns the values it selected, fails with `TargetGone` when its page
 * closes.
 *
 * **Example** (Filling and submitting a form)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Config, Effect } from "effect"
 *
 * const signIn = Effect.fn("signIn")(function*(page: Page.Page) {
 *   yield* page.getByLabel("Email").fill("me@example.com")
 *   yield* page.getByLabel("Password").fill(yield* Config.Redacted("PASSWORD"))
 *   yield* page.getByRole("button", { name: "Sign in" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Locator extends ReadonlyLocator {
  /**
   * Dispatches one untrusted DOM event on the single match, polling for attachment every 50 milliseconds
   * without readiness checks.
   *
   * **Details**
   *
   * The constructor is explicit: `Event` by default, regardless of the event name. Choose `MouseEvent` for
   * mouse fields, or `CustomEvent` for `detail`. Bubbles, cancelable, and composed default to true; `init`
   * can override them. Initialization crosses by value using the evaluation serialization rules, except that a
   * handle from the realm the event is constructed in, a handle to a DOM node included, crosses as itself
   * anywhere in `init`; a DOM node itself can't cross. The target document constructs the event in an isolated
   * world where supported, otherwise in its main world.
   *
   * A missing constructor fails with `Unsupported`; rejected initialization fails with `InvalidInput`.
   * No trusted input, focus, or scrolling is sent. Cancellation by a listener still succeeds. Dispatch is
   * retried only if the resolved node detached before dispatch; once sent it is never retried. A timeout
   * can report that the event may have been dispatched. `trial` resolves
   * and checks the target without constructing or dispatching an event.
   *
   * **Example** (Sending application data)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const notify = Effect.fn("notify")(function*(page: Page.Page) {
   *   yield* page.locator("#editor").dispatchEvent("updated", {
   *     eventClass: "CustomEvent",
   *     init: { detail: { saved: true } }
   *   })
   * })
   * ```
   */
  dispatchEvent(type: string, options?: DispatchEventOptions | undefined): ActionEffect

  getByRole(role: AriaRole.AriaRole, options?: RoleOptions | undefined): Locator
  getByText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByLabel(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByPlaceholder(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByAltText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTitle(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTestId(id: string | RegExp): Locator
  locator(selector: string | XPath): Locator
  locator(other: ReadonlyLocator): Locator
  within(other: ReadonlyLocator): Locator
  readonly page: Page.Page
  readonly normalize: Effect.Effect<Locator, LocatorError | Target.TargetGone | Deadline.Timeout>
  frame(iframe: ReadonlyLocator): FrameLocator
  filter(options: FilterOptions): Locator
  and(other: ReadonlyLocator): Locator
  or(other: ReadonlyLocator): Locator
  nth(index: number): Locator
  readonly first: Locator
  readonly last: Locator
  describe(label: string): Locator
  readonly all: Effect.Effect<ReadonlyArray<Locator>, LocatorError | Target.TargetGone | Deadline.Timeout>
  snapshot(
    options?: Snapshot.Options | undefined
  ): Effect.Effect<Snapshot.Snapshot<Locator>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the isolated world with the one match as its first argument, and returns its result as a
   * handle in the caller's scope, for values that can't come back by value.
   *
   * **Details**
   *
   * The match is resolved now, as `evaluate` resolves it, and never waited for (waiting only for an already-pending
   * cross-document navigation in its frame or an ancestor to end): no match fails with `NoMatch`,
   * and several with `StrictViolation`. Arguments cross as they do for `evaluate`.
   *
   * **Gotchas**
   *
   * Fails with `Unsupported` on WebKit, which has no isolated worlds (`isolatedWorlds`). A locator has no
   * main-world counterpart; `Page.evaluateInMainWorld` can find the element itself.
   *
   * **Example** (Holding a canvas's drawing context)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const chartPixel = Effect.fn("chartPixel")(function*(page: Page.Page) {
   *   const context = yield* page.locator("canvas#chart").evaluateHandle((canvas) =>
   *     (canvas as HTMLCanvasElement).getContext("2d")!
   *   )
   *   return yield* context.evaluate((
   *     drawing
   *   ) => [...drawing.getImageData(0, 0, 1, 1).data])
   * })
   * ```
   */
  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(
    fn: (element: Element, ...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.JSHandle<Awaited<B>>, LocatorError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  /**
   * Clicks the one match. Checks: visible, stable, enabled, notInert, inViewport (scrolling it into view),
   * receivesPointer.
   *
   * **Details**
   *
   * - The click is a move to the action point, then a press and a release, carrying the keys and buttons the page
   *   holds. With `steps`, the move is that many moves from the pointer's position; with `clickCount`, it is that
   *   many presses and releases, the n-th counting n, so 3 is a triple click.
   * - The `"back"` and `"forward"` buttons reach the page as `MouseEvent.button` 3 and 4. Chromium then goes back or
   *   forward in the page's history, as with a real mouse, unless a `mouseup` listener cancels the event. On a
   *   backend without `input.sideButtons`, a click with either fails with `Unsupported` before anything is sent.
   * - The gesture is guarded: the first of its pointer, mouse, touch, and click events must land in the element that
   *   receives the pointer for it: its nearest enclosing `button`, `[role=button]`, `a`, or `[role=link]`, found
   *   through shadow roots and slots, or else the element itself, which an `input`, `textarea`, `select`, or
   *   editable element always is. On pages with frames, other live, non-navigating documents on the page also carry
   *   a lightweight stray-document guard so a gesture diverted into a sibling, parent, or child document when the page
   *   shifts or covers an iframe after the last check is stopped before that document's handlers see it, and the
   *   action checks again. The frames the target itself shows where the click starts, such as the one an `iframe`
   *   target holds, carry no guard, since the click is meant for them. If the page covered the element in its own
   *   document between the checks and the input, the gesture is stopped there too, and the action checks again. With
   *   `receivesPointer` disabled the gesture isn't guarded, and lands on whatever covers the element.
   * - After the input, the click waits for the target guard and any non-navigating stray-document guards to report
   *   whether they stopped the gesture (on Chromium, the target guard's utility-world verdict event takes precedence
   *   once resolved over an inconclusive detached removal reply; stray removals still in flight on interruption hold
   *   page input until they settle or their documents end). It doesn't wait for a navigation it starts to finish, so
   *   a click on a link whose server is slow to answer returns once the gesture is accepted. If a cross-document
   *   navigation is already pending in the target frame (or an ancestor) when an action runs, the action waits for
   *   that navigation to end on every browser and acts on the resulting document, naming the pending navigation on
   *   `Timeout`.
   * - `modifiers` are exactly the gesture's: held modifier keys it leaves out are released before the gesture and
   *   pressed again after, and the ones it lists are pressed before and released after. Without `modifiers`, the
   *   gesture carries the modifiers held. On a backend without `input.pointerModifiers`, an action whose gesture
   *   has any modifier fails with `Unsupported` before anything is sent.
   *
   * **Gotchas**
   *
   * On stock WebKit, a `mousedown` handler that opens a dialog causes the browser to lose the `mouseup` and
   * `click` events, even though this operation can succeed.
   *
   * A click whose release closes the page completes, and the page reports its close. A click whose press closes the
   * page fails with `TargetGone` on Firefox and stock WebKit, which close the page
   * before the release reaches it. Chromium closes a window that a press closes only after the release, so the
   * click completes there.
   *
   * A click that fails, or is cut short, after it may have pressed a button leaves that button's release to the next
   * gesture: when the browser didn't confirm the release, it is sent again before that gesture, which can deliver
   * one extra `mouseup` to a page that already got the first. On Chromium, a button pressed in a cross-site frame
   * isn't released again once that frame is gone or has loaded another document. Where Firefox refuses a
   * click after a navigation started in its page or iframe, or one above, the button is released at once. Where that
   * release succeeds, or the iframe that held the button is gone, none is left to the next gesture.
   *
   * **Example** (Adding to the cart)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const addToCart = Effect.fn("addToCart")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Add to cart" }).click()
   * })
   * ```
   *
   * **Example** (Selecting a paragraph with a triple click)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const selectIntro = Effect.fn("selectIntro")(function*(page: Page.Page) {
   *   yield* page.locator("article p").first.click({ clickCount: 3 })
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  click(options?: ClickOptions | undefined): ActionEffect
  /**
   * Double-clicks the one match, with the same checks and guard as `click`: two clicks, the second with a click
   * count of 2, so the page sees `dblclick`.
   *
   * **Example** (Opening a file from a list)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openInvoice = Effect.fn("openInvoice")(function*(page: Page.Page) {
   *   yield* page.getByRole("row", { name: "invoice-1042.pdf" }).dblclick()
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  dblclick(options?: DblclickOptions | undefined): ActionEffect
  /**
   * Taps the one match: a touch start and end at the action point, with the same checks and guard as `click`.
   *
   * **Gotchas**
   *
   * No backend needs touch emulation for it. On WebKit, which has no touch input, it fails with `Unsupported`
   * before anything is sent. Firefox on the desktop dispatches touch events to listeners but has no `ontouchstart`
   * attribute.
   *
   * A tap whose `touchstart` handler closes the page completes, and the page reports its close. It fails with
   * `TargetGone` when the page closes before the browser takes the touch.
   *
   * **Example** (Opening the menu on a phone layout)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openMenu = Effect.fn("openMenu")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Menu" }).tap()
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  tap(options?: PointerOptions | undefined): ActionEffect
  /**
   * Moves the pointer over the one match. Checks: visible, stable, notInert, inViewport, receivesPointer.
   *
   * **Details**
   *
   * It doesn't wait for the element to be enabled, since a move activates nothing: a disabled button, or text inside
   * one, is hovered at once, as to show its tooltip. `checks: { enabled: true }` waits for it.
   *
   * Unlike `click`, it isn't guarded: if the page covers the element after the checks, whatever covers it gets the
   * move.
   *
   * **Gotchas**
   *
   * On Chromium, moving the pointer from the page into a cross-site frame fires no `mouseout` or `mouseleave` in the
   * page, and the page's `:hover` stays where it was: a menu in the page that closes on `mouseleave` stays open while
   * the pointer is in the frame. The frame itself sees the pointer leave when it moves out. Firefox and WebKit fire
   * every event in each document the pointer crosses, frames nested in frames included.
   *
   * **Example** (Signing out from a menu that opens on hover)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const signOut = Effect.fn("signOut")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Account" }).hover()
   *   yield* page.getByRole("menuitem", { name: "Sign out" }).click()
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  hover(options?: PointerOptions | undefined): ActionEffect
  /**
   * Checks a checkbox, a radio, or an ARIA checkable, and confirms it became checked. Checks: the same as `click`.
   *
   * **Details**
   *
   * Checked state follows `isChecked`, including its supported ARIA roles. If
   * it's already checked, nothing is sent. Otherwise it clicks and reads the state again; a click that
   * didn't check it fails with `StateUnchanged{expected: "checked"}`. The selected element's own checked
   * state takes precedence. Otherwise a selected label, or an ordinary descendant's nearest DOM label,
   * supplies its associated control. The selected element remains the click target and position origin.
   * When input is needed, the enabled check applies to both the selected element and that control,
   * using native disabled, fieldset and ARIA-disabled state. If that control stays disabled, the action
   * fails with `Timeout`, its history showing `Disabled`, and no input is sent.
   * Set `checks: { enabled: false }` to skip this check.
   * Trial actions check readiness without input; already-correct state still succeeds immediately.
   *
   * Association follows DOM parents without crossing a shadow root and uses only the label's control,
   * never the ancestor label's ARIA state. Descendant fallback checks the selected node, its DOM
   * ancestors, and ancestors added by slots in open shadow roots, stopping before the associated DOM
   * label. Interactive ancestors above that label are outside this guard.
   *
   * Fallback refuses buttons, inputs, selects, textareas, details, summaries, frames, embeds, objects,
   * links with href (including SVG links with namespaced xlink:href), images with usemap, audio/video
   * with controls, editable content, and ARIA widget roles: button, checkbox, combobox, grid, gridcell,
   * link, listbox, menu, menubar, menuitem, menuitemcheckbox, menuitemradio, option, radio, radiogroup,
   * scrollbar, searchbox, separator, slider, spinbutton, switch, tab, tablist, textbox, tree, treegrid,
   * and treeitem. Refusal is `WrongElement` before input, even when the associated control already
   * matches. Missing or non-checkable associations also fail with `WrongElement`.
   *
   * Slot-added controls can be inspected only in open shadow roots. A control inside a closed shadow
   * root can receive input before the action fails with `StateUnchanged`. Public `isChecked` and checked
   * expectations still read only the selected element's own state.
   *
   * **Example** (Accepting the terms)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const acceptTerms = Effect.fn("acceptTerms")(function*(page: Page.Page) {
   *   yield* page.getByRole("checkbox", { name: "I accept the terms" }).check()
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  check(options?: PointerOptions | undefined): ActionEffect
  /**
   * Unchecks a checkbox or an ARIA checkable, and confirms it became unchecked. Checks: the same as
   * `click`.
   *
   * **Details**
   *
   * It follows `check`, using the checked state described by `isChecked`. The
   * selected element's own checked state takes precedence. Otherwise a selected label, or an ordinary
   * descendant's nearest DOM label, supplies its associated control. The selected element remains the
   * click target and position origin. If already unchecked, nothing is sent. A checked native radio
   * fails with `WrongElement` before input, including with `trial: true`; check another radio in its
   * group instead. Page-managed ARIA radios can be unchecked. Otherwise it clicks and reads the state
   * again, failing with `StateUnchanged{expected: "unchecked"}` if the state stays checked. When input is
   * needed, the enabled check applies to both the selected element and its associated control, including
   * native, fieldset and ARIA-disabled state. If that control stays disabled, the action fails with
   * `Timeout`, its history showing `Disabled`, and no input is sent.
   * `checks: { enabled: false }` skips this check; trial checks the same readiness without input.
   *
   * Association follows DOM parents without crossing a shadow root and uses only the label's control,
   * never the ancestor label's ARIA state. Descendant fallback checks the selected node, its DOM
   * ancestors, and ancestors added by slots in open shadow roots, stopping before the associated DOM
   * label. Interactive ancestors above that label are outside this guard.
   *
   * Fallback refuses buttons, inputs, selects, textareas, details, summaries, frames, embeds, objects,
   * links with href (including SVG links with namespaced xlink:href), images with usemap, audio/video
   * with controls, editable content, and ARIA widget roles: button, checkbox, combobox, grid, gridcell,
   * link, listbox, menu, menubar, menuitem, menuitemcheckbox, menuitemradio, option, radio, radiogroup,
   * scrollbar, searchbox, separator, slider, spinbutton, switch, tab, tablist, textbox, tree, treegrid,
   * and treeitem. Refusal is `WrongElement` before input, even when the associated control already
   * matches. Missing or non-checkable associations also fail with `WrongElement`.
   *
   * Slot-added controls can be inspected only in open shadow roots. A control inside a closed shadow
   * root can receive input before the action fails with `StateUnchanged`. Public `isChecked` and checked
   * expectations still read only the selected element's own state.
   *
   * **Example** (Opting out of offers)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const optOut = Effect.fn("optOut")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Email me offers").uncheck()
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  uncheck(options?: PointerOptions | undefined): ActionEffect
  /**
   * Focuses the one match, from an isolated world of Strider's. Checks: notInert.
   *
   * **Details**
   *
   * An element with no size, such as an empty `tabindex` element, is focused too; pass `checks: { visible: true }`
   * to wait until it can be seen.
   *
   * The step that focuses it runs as a user gesture, since a browser may refuse focus from a script without one, as
   * stock WebKit does in a cross-origin frame; the page sees user activation from that step, which may outlast it.
   *
   * **Example** (Focusing the search field)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const focusSearch = Effect.fn("focusSearch")(function*(page: Page.Page) {
   *   yield* page.getByRole("searchbox").focus()
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  focus(options?: ActionOptions | undefined): ActionEffect
  /**
   * Removes focus from the one match through its native blur method.
   *
   * **Details**
   *
   * Waits for exactly one match without visibility, enabled, or inert checks by default. An unfocused element
   * is unchanged. Calls the element's native blur method through Strider's engine without sending keyboard
   * or pointer input. Uses an isolated world where the backend provides one; stock WebKit shares the page world.
   * Events follow the browser's native behavior. In stock WebKitGTK's MiniBrowser, a page you create starts
   * with focus, but when it has lost it (`document.hasFocus()` is false), as to a later window where a window
   * manager runs, the element gets `focusout` but no `blur` event.
   * Missing matches wait until the deadline; several matches fail with `StrictViolation`.
   *
   * **Example** (Leaving an email field)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const leaveEmail = Effect.fn("leaveEmail")(function*(page: Page.Page) {
   *   const email = page.getByLabel("Email")
   *   yield* email.fill("ada@example.com")
   *   yield* email.blur()
   * })
   * ```
   */
  blur(options?: ActionOptions | undefined): ActionEffect

  /**
   * Clears an input or editable element. Checks: visible, enabled, editable, notInert.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control: the action acts on that control, and checks visibility on the match itself.
   *
   * It's `fill("")`: the contents are selected and deleted with a key, or a value that isn't typed is set to empty.
   * Its focusing step runs as a user gesture, and it fails as `fill` does when the element doesn't keep the focus.
   * It also fails with `BackendFailure` (`method: "input"`) when nothing was deleted because the element stopped
   * taking text first, as when the page replaces it or makes it read-only as it takes focus or in its `beforeinput`
   * handler, or turns design mode off there, or when the page moves the focus off it to something that takes no text,
   * as to a button on the key's `keydown`. Where the focus moves to another field, the key goes to that field and
   * `clear` succeeds, except that a field in a frame's document can't be seen: `clear` can fail although that field
   * changed. Clearing a field that's already empty succeeds, as does a page canceling the key's `keydown` on the field
   * or its `beforeinput`.
   *
   * **Gotchas**
   *
   * The failure goes unseen on a `contenteditable` element whose content has no text, such as only an image. A
   * canceled `keydown` or `beforeinput` that an earlier listener of the page's stops can go unseen, and if the element
   * also stops taking text, or loses the focus to something that takes no text, `clear` fails: on Chromium only where
   * Strider couldn't listen first, as `fill` describes.
   * `clear` also fails when an earlier window listener of the page's stops the deletion's `beforeinput` or `input`
   * while the page puts the contents back and locks the field: on Firefox in any document, and on Chromium and stock
   * WebKit only where Strider couldn't listen first.
   *
   * In a field cleared by pressing Delete, the deletion fires `input` while the key is still down. When an `input`
   * handler closes the page, `clear` completes on Chromium, and fails with `TargetGone` on Firefox and stock WebKit,
   * where the page goes before the key's release, though the contents were deleted. A field whose value is set to empty
   * directly, such as a date input, presses no key, and `clear` completes on all three.
   *
   * **Example** (Removing a coupon code)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const removeCoupon = Effect.fn("removeCoupon")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Coupon code").clear()
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  clear(options?: ActionOptions | undefined): ActionEffect
  /**
   * Scrolls the one match into view, from an isolated world of Strider's. Checks: stable.
   *
   * **Details**
   *
   * By default this scrolls even to an element with `visibility: hidden` or no height. If the target or an ancestor
   * iframe has no layout box, as under `display: none`, the action waits with `NotVisible` for a box to appear,
   * even with `checks: { visible: false }`. A `display: contents` target scrolls to the boxes of the content it renders.
   *
   * **Gotchas**
   *
   * Text directly in a `display: contents` element may not be scrolled into reach inside a container that scrolls on
   * one axis only and is both skewed and turned in 3D under perspective, or, on WebKit, skewed by an SVG `transform`
   * attribute.
   *
   * **Example** (Scrolling to the footer)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const toFooter = Effect.fn("toFooter")(function*(page: Page.Page) {
   *   yield* page.getByRole("contentinfo").scrollIntoView()
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  scrollIntoView(options?: ActionOptions | undefined): ActionEffect
  /**
   * Replaces the value of an input or editable element. Checks: visible, enabled, editable, notInert.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control: the action acts on that control, and checks visibility on the match itself.
   *
   * - A text input, a textarea, or a `contenteditable` element is focused and its contents selected from an
   *   isolated world of Strider's, then the value is inserted as text, as an input method would: with no key
   *   events, a cancelable `beforeinput` and then `input`. An empty value is the exception: the selected contents
   *   are deleted by pressing Delete, and failures, as when the page closes, are as `clear` describes. A page that
   *   cancels the `beforeinput` of inserted text has been given it, whether or not it writes any itself, so the fill
   *   succeeds, even when the page then closes. On Firefox, the `beforeinput` for inserted text, though not
   *   an empty value's deletion, is dispatched by Strider, untrusted (`isTrusted` is `false`), since Firefox's
   *   editing command fires none; see `Keyboard.insertText`.
   * - An input holds no line break, so `"\n"` leaves it empty. On Chromium the input's `beforeinput` then carries
   *   `"\r\n"`, since Chromium takes inserted text that is exactly `"\n"` as pressing Enter.
   * - The step that focuses the element runs as a user gesture, as `focus`, `press`, `pressSequentially`, and
   *   `selectText` do, since a browser may refuse focus from a script without one, as stock WebKit does in a
   *   cross-origin frame. The page sees user activation from that step, which may outlast it.
   * - Before any text is sent, the focus must be on the element, inside it, or on the editing host or design-mode
   *   document it edits in, and, for an element in a frame, each document above it must have the focus on the
   *   frame that leads to it. When it isn't, as for an element with `visibility: hidden`, an inert one, or a disabled
   *   one whose check was turned off, or one whose focus handler moved the focus elsewhere, even out of its frame, the
   *   fill fails with `WrongElement` and sends nothing, so no other field gets the text. A zero-size element keeps
   *   the focus, so with the `visible` check off it is filled.
   * - A fill with text fails with `BackendFailure` (`method: "insertText"`) when none of it went in because the
   *   element stopped taking text first, as when the page replaces it or makes it read-only as it takes focus, turns
   *   design mode off in its `beforeinput` handler, or moves the focus to something that takes no text, such as a
   *   button or a frame: the element is unchanged, the focus is nowhere that takes text, and the page didn't cancel
   *   `beforeinput`. A field that keeps the focus and refuses the text, as with
   *   `maxlength="0"`, isn't a failure. Where the page moves the focus to another field before the text is inserted,
   *   the text goes into that field and the fill succeeds, except that a field in a frame's document can't be seen:
   *   the fill can fail although that field changed. On Firefox and stock WebKit, whose text the page's editing
   *   command inserts, a fill also fails when that command reports that it inserted nothing.
   * - An empty value fails with `BackendFailure` (`method: "input"`) when nothing was deleted because the element
   *   stopped taking text first, or lost the focus; see `clear`.
   * - A fill with text can fail although it went in, where the page puts the old value back and locks the field: on
   *   Firefox, when an earlier window listener of the page's also stops the `input`; on Chromium, when such a listener
   *   stops `beforeinput` or `input` in a document where Strider couldn't listen first; and on stock WebKit, when an
   *   earlier window listener puts it back in a document `document.open()` rewrote, as `Page.setContent` does,
   *   unless such listeners stop both `beforeinput` and `input`.
   * - On stock WebKit, a fill that inserted nothing succeeds when earlier window listeners stop both `beforeinput`
   *   and `input` in a document `document.open()` rewrote, as `Page.setContent` does.
   * - On Chromium, a page's canceled `beforeinput` goes unseen when an earlier window listener stops it in a
   *   document where Strider couldn't listen first: one already open when Strider attached, a new page's or popup's
   *   first blank document, or one `document.open()` rewrote, as `Page.setContent` does. Where that handler also leaves
   *   the element unable to take text, or moves the focus to something that takes no text, to write the text itself
   *   later, the fill fails.
   * - An input whose value isn't typed (`date`, `time`, `color`, `range`, and their kin) has it set from that
   *   world, with `input` then `change` dispatched. Equivalent browser serialization is accepted, such as
   *   lowercase color hex or omitted zero seconds. A malformed value, or a range value changed by clamping
   *   or rounding, fails with `InvalidInput` without changing the value or dispatching those events.
   *   Validation runs before and after focus; changes made by a focus handler remain on refusal.
   * - An element that can't be edited fails at once with `NotEditable`. A read-only one is waited for, and a
   *   timeout reports it as `ReadOnly`. The `readonly` attribute doesn't apply to a `color` or `range` input,
   *   which is filled.
   * - The value must be a string, including inside `Redacted`; other runtime values fail with `InvalidInput`
   *   before contacting the browser.
   * - A number input takes an empty string to clear, or a finite HTML floating-point string: an optional minus,
   *   digits with an optional fractional part (or a leading decimal point and digits), and an optional exponent
   *   such as `1e2`. Whitespace, a leading plus, a trailing decimal point, hexadecimal, and non-finite values fail
   *   with `InvalidInput` before focus, selection, or mutation. The input's min, max, and step don't restrict fill.
   * - In a design-mode document, filling a non-input target blurs a different active input or textarea,
   *   including one inside open shadow roots. The target is resolved and its effective checks run again
   *   after blur handlers, before selection. If refocusing prevents preparation until the deadline,
   *   the timeout reports focus preparation in its history.
   * - Firefox cannot focus inputs in top-level design-mode documents. Filling one is unsupported:
   *   native typing can insert into the document body instead. Strider does not change design mode
   *   or synthesize input to work around this browser limitation.
   * - A `Redacted` value is typed into the page but never shown in spans, traces, or errors.
   *
   * **Example** (Choosing a delivery date)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const deliverOn = Effect.fn("deliverOn")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Delivery date").fill("2026-12-24")
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  fill(value: string | Redacted.Redacted<string>, options?: ActionOptions | undefined): ActionEffect
  /**
   * Focuses the one match and presses one key. Checks: notInert.
   *
   * **Details**
   *
   * A key is a UI Events `key` value (`"Enter"`, `"a"`, `"ArrowDown"`), one character, or a key's UI Events `code`
   * (`"ControlRight"`, `"Numpad1"`, `"KeyW"`), as `Keyboard.Key` describes; anything else fails with `InvalidInput`. `modifiers` are exactly the press's, replacing the modifiers held for it, though a character its layout types with Shift, such as `"A"`, still gets Shift; Shift turns `"a"` into `"A"`.
   *
   * The step that focuses it runs as a user gesture, which the page sees as user activation that may outlast it.
   * When another element then has the focus, as when this one can't take it or its focus handler moved it, the action
   * fails with `WrongElement` and sends no key, so no other field gets it. The focus may be on the element, inside it,
   * or on the editing host or design-mode document it edits in. When nothing specific has it, the keys are sent too,
   * so `press("Escape")` works on a plain `<div>`. They go where the browser sends them: usually the page's `body`, or
   * the root element (`<html>`) when it has the focus. For an element in a frame, the same holds in each document
   * above it, where the frame that leads to the element may have the focus. To send keys to whichever element has the
   * focus, use `page.keyboard`.
   *
   * An `<input>` that wasn't focused gets its caret at the start of its value first, so the key goes there rather
   * than over a selection it kept or one the browser makes on focus; a focused input, a textarea, and editable content
   * keep their caret and selection. On Firefox, an input whose type has no selection API, such as `number` or
   * `email`, keeps its caret where it last was.
   *
   * **Gotchas**
   *
   * When the pressed key's own `keydown` handler closes the page, the press completes on Chromium. On Firefox and
   * stock WebKit it can fail with `TargetGone`, though the page got the key, since the page goes before the key's
   * release. A page that closes on a modifier or a dead key pressed before it fails the press.
   *
   * **Example** (Submitting a search with Enter)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const search = Effect.fn("search")(function*(page: Page.Page) {
   *   yield* page.getByRole("searchbox").fill("headphones")
   *   yield* page.getByRole("searchbox").press("Enter")
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  press(key: Keyboard.Key | string, options?: PressOptions | undefined): ActionEffect
  /**
   * Focuses the one match and types text one key at a time. Checks: notInert.
   *
   * **Details**
   *
   * Accepts a string or a `Redacted` string; any other value fails with `InvalidInput` before contacting the browser.
   * `\n` is Enter and `\t` is Tab. `delay` waits between keys and must be a non-negative duration that fits in finite
   * milliseconds. An invalid delay fails with `InvalidInput` before the locator resolves. A `Redacted` text is never
   * shown in spans, traces, or errors.
   *
   * The step that focuses it runs as a user gesture, which the page sees as user activation that may outlast it.
   * When another element then has the focus, as when this one can't take it or its focus handler moved it, the action
   * fails with `WrongElement` and sends no key, so no other field gets it. The focus may be on the element, inside it,
   * or on the editing host or design-mode document it edits in. When nothing specific has it, the keys are sent too,
   * so `press("Escape")` works on a plain `<div>`. They go where the browser sends them: usually the page's `body`, or
   * the root element (`<html>`) when it has the focus. For an element in a frame, the same holds in each document
   * above it, where the frame that leads to the element may have the focus. To send keys to whichever element has the
   * focus, use `page.keyboard`.
   *
   * An `<input>` that wasn't focused gets its caret at the start of its value first, so the text goes there rather
   * than over a selection it kept or one the browser makes on focus; a focused input, a textarea, and editable content
   * keep their caret and selection. On Firefox, an input whose type has no selection API, such as `number` or
   * `email`, keeps its caret where it last was.
   *
   * **Example** (Typing into an autocomplete)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const chooseCity = Effect.fn("chooseCity")(function*(page: Page.Page) {
   *   yield* page.getByRole("combobox", { name: "City" }).pressSequentially("Lisbon", {
   *     delay: "50 millis"
   *   })
   *   yield* page.getByRole("option", { name: "Lisbon, Portugal" }).click()
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  pressSequentially(text: string | Redacted.Redacted<string>, options?: TypeOptions | undefined): ActionEffect
  /**
   * Selects the matched element's text without changing its contents.
   *
   * **Details**
   *
   * Waits for one visible match under the current deadline. Labels and their noninteractive descendants
   * select the associated control; descendants of buttons and button, checkbox, or radio roles target
   * that interactive ancestor. Inputs and textareas use native `select()`; other elements use a DOM
   * range over their contents, including nested text. Attempts to focus the target; an unfocusable
   * element can still have its contents selected. Requires owned access on every backend.
   *
   * **Gotchas**
   *
   * Native input selection depends on the browser and input type: number inputs support selection,
   * while inputs without selectable text, such as checkboxes, can succeed without selecting text.
   * Multiple matches fail with `StrictViolation`; an absent or hidden match waits until the deadline.
   * Checks only the matched element's visibility, before label retargeting, with no viewport, pointer
   * hit test, enabled, editable, or inert check. Native focus may scroll. `trial: true` checks without
   * focus or selection; `checks: { visible: false }` skips visibility. There is no blanket force option.
   * Focus and selection handlers can change the resulting selection; this operation does not lock it.
   *
   * The step that focuses it runs as a user gesture, since a browser may refuse focus from a script without one, as
   * stock WebKit does in a cross-origin frame; the page sees user activation from that step, which may outlast it.
   *
   * **Example** (Selecting a field's text)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const selectName = Effect.fn("selectName")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Name").selectText()
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   * @stability unstable
   * @since 0.1.0
   */
  selectText(options?: ActionOptions | undefined): ActionEffect

  /**
   * Chooses options of a `<select>`, by value, label, or index, and succeeds with the values of the options it
   * selected. Checks: visible, enabled.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control: the action acts on that control, and checks visibility on the match itself.
   *
   * The values are those of the chosen options that are still selected once `input` and `change` have run, read
   * as they are then, in document order. The action selects every matching option on a `<select>` with
   * `multiple`, and only the matching option that comes first in the document on one without it, so that gives one
   * value; an empty list of choices deselects every option, leaving a `<select>` without `multiple` with no option
   * selected, and gives `[]`. Event handlers can change what the action selected, so
   * the list can be shorter, or empty, when one selects another option. A `trial` selects nothing and gives `[]`.
   *
   * The options are chosen from an isolated world of Strider's, with `input` and `change` dispatched as for a
   * user's choice. The checks cover every option a choice matches, even on a `<select>` without `multiple`, which
   * selects only the first. While a choice matches no option the action waits, and a timeout reports it as
   * `NoSuchOption`. Enabled covers the matched options too: while one, or its `<optgroup>`, is disabled the action
   * waits, and a timeout reports it as `DisabledOption`; `checks.enabled: false` skips this. Any element but a
   * `<select>` fails at once with `WrongElement`.
   *
   * **Example** (Choosing a country)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const shipToPortugal = Effect.fn("shipToPortugal")(function*(page: Page.Page) {
   *   const selected = yield* page.getByLabel("Country").selectOption({ label: "Portugal" })
   *   yield* Effect.log(`Selected ${selected.join(", ")}`)
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  selectOption(
    choice: SelectOption | ReadonlyArray<SelectOption>,
    options?: ActionOptions | undefined
  ): Effect.Effect<ReadonlyArray<string>, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Sets the files of a file input. Checks: none.
   *
   * **Details**
   *
   * A match that is a label, or text inside one, stands for the label's control: the action acts on that control, and checks visibility on the match itself.
   *
   * Launched browsers read local paths directly; relative paths require the captured Effect `Path` service.
   * Attached browsers transfer local files through captured `FileSystem` and `Path` services. A local read failure
   * is `FileUnreadable`; an element other than a file input is `WrongElement`. Launched local paths can combine
   * with remote paths; attached local files can combine with bytes. Mixing native paths and transferred files
   * fails with `InvalidInput` before changing selection. Multiple files for an input without `multiple` also
   * fail with `InvalidInput`, and so does a selection of the wrong kind: a local folder for an input without
   * `webkitdirectory`, or a local file, bytes, or more than one local folder, for one with it; a `remote` path's
   * kind is left to the browser. On any of these refusals the selection isn't changed and no `input` or `change`
   * event fires. An empty list clears the input. Stock WebKit currently appends native paths on
   * multiple inputs rather than replacing an existing selection. A launched browser's local folder selects the
   * files under it, with their paths from the folder, where the capability `upload.folders` says so (Chromium);
   * Firefox and stock WebKit fail it, or a `remote` folder, with `Unsupported` before the input changes. Launched
   * stock WebKit fails native paths for an input that keeps another window's prototypes, such as one created in an
   * iframe's document and adopted, with `Unsupported` (`upload.otherWindowInput`) before the input changes, and for
   * an input that isn't an `instanceof` the page's current `Node` once the page replaces or removes its global `Node`
   * (`upload.replacedNode`); `FileInput.bytes` work there. It returns
   * once the input holds the new files, a folder's included. A launched browser's local path with no file is
   * `FileUnreadable`, naming the path, before the input changes: Strider checks it through the captured
   * `FileSystem` before the browser is asked. Without that service the browser decides: Firefox refuses it the same
   * way, while Chromium and stock WebKit put the file on the input and the page's read of it fails. See
   * `FileInput.local` for deployment caveats.
   *
   * **Gotchas**
   *
   * On Chromium, a folder's files arrive once the browser has listed the folder, and the call learns that from the
   * input's `input`, `change`, or `cancel` event. Strider's own listener sees these before the page's, except in
   * the cases below. There, a page listener that stops the event leaves the call to fail with `Deadline.Timeout` at
   * its deadline, although the input holds the files: a `cancel` from an input in a shadow tree, stopped on the
   * input's root (Chromium fires it, in place of `input` and `change`, only when it declines to list the folder);
   * any of the three events from an input under a closed shadow root, stopped on the input's root; a document that
   * was open before Strider attached to the browser, or that `document.open()` replaced, where the page's listener
   * was added first; and a page or frame that refused Strider's setup script.
   *
   * **Example** (Uploading a receipt)
   *
   * ```ts import.meta.vitest
   * import { FileInput, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const uploadReceipt = Effect.fn("uploadReceipt")(function*(page: Page.Page) {
   *   yield* page.getByLabel("Receipt").setInputFiles(FileInput.local("./receipt.pdf"))
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  setInputFiles(
    files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>,
    options?: ActionOptions | undefined
  ): ActionEffect
  /**
   * Drags the one match onto `target`, with the same checks and guard as `click`. The target's checks are
   * visible, enabled, notInert, and inViewport, after the element's and before any input, in a trial and a synthetic
   * drag too. The rendered override applies to both endpoints.
   *
   * **Details**
   *
   * - The drag is a press at the element's action point, `steps` moves with the button held, and a release at the
   *   target's, which drives pages that drag with pointer events.
   * - A target that matches several elements, or whose selector is invalid, fails the drag at once, naming the
   *   target. A target that matches nothing yet is waited for.
   * - An HTML drag (`draggable="true"` on the element or an ancestor) needs `input.dragAndDrop`, which Chromium
   *   has; elsewhere it fails with `Unsupported` before anything is sent.
   * - On Chromium, a native HTML drag fires `dragenter` at the target on the first move that reaches it,
   *   `dragover` on each move after, and `dragover` then `drop` at the release.
   * - With `html: "synthetic"`, the page dispatches the drag's events itself, on every backend: `dragstart` and
   *   `drag` on the element, `dragenter` and `dragover` where the target's point is, then `drop` there if a
   *   `dragover` handler accepted it, or `dragleave`, and `dragend` on the element. A document without the native
   *   `DataTransfer` and `DragEvent` constructors fails with `Unsupported` before any event is sent.
   * - With `html: "synthetic"`, the element and the target must be in one document.
   *
   * **Gotchas**
   *
   * - On macOS Chromium, Blink requires at least 150 ms between pressing on selected text and moving the held
   *   pointer (`kTextDragDelay`). `dragTo` can move sooner and extend the selection instead of dragging it. To drag
   *   selected text, hold the button with `page.mouse.hold`, wait 200 ms, and move to the drop target. Closing the
   *   scope releases the button at the target.
   * - On Chromium, a native HTML drag between a page and a cross-site iframe is incomplete. The document it leaves
   *   fires no `dragleave` or `dragend`. From the page into the iframe, the drag doesn't start with one move (the
   *   default `steps`), and with more the iframe fires no `dragenter`, `dragover`, or `drop`. From the iframe onto
   *   the page, one move drops, but with more the page fires none of the three. Pointer events, and HTML drags
   *   within one document, are unaffected.
   * - In a synthetic drag, only Firefox lets `dragend` see the `dropEffect` the target set: Chromium and WebKit
   *   ignore a `dropEffect` set on a `DataTransfer` that a script made, so `dragend` sees `"none"` there.
   * - A `target` from another page is a mistake in the program, so it throws at once instead of failing as an
   *   effect.
   *
   * **Example** (Moving a card to another column)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const markShipped = Effect.fn("markShipped")(function*(page: Page.Page) {
   *   const card = page.getByRole("listitem").filter({ hasText: "Order 1042" })
   *   yield* card.dragTo(page.getByRole("list", { name: "Shipped" }))
   * })
   * ```
   *
   * **Example** (Dragging selected text on macOS Chromium)
   *
   * ```ts import.meta.vitest
   * import { Mouse, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const dragSelectedText = Effect.fn("dragSelectedText")(function*(
   *   page: Page.Page,
   *   selectedText: Mouse.Point,
   *   dropTarget: Mouse.Point
   * ) {
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     yield* page.mouse.move(selectedText)
   *     yield* page.mouse.hold("left")
   *     yield* Effect.sleep("200 millis")
   *     yield* page.mouse.move(dropTarget)
   *   }))
   * })
   * ```
   *
   * @default checks.rendered: true; wait for a drawn frame
   */
  dragTo(target: ReadonlyLocator, options?: DragOptions | undefined): ActionEffect
  /**
   * Drops files or data onto the one match, as a drop from outside the page would arrive, with no element dragged.
   * Checks: visible, enabled, notInert, and inViewport.
   *
   * **Details**
   *
   * - The page dispatches the drop's events, untrusted, sharing one `DataTransfer` that holds the files, then the
   *   data entries: `dragenter` and `dragover` at the point, then `drop` there if a `dragover` handler canceled it.
   * - If no `dragover` handler cancels, the element refused the drop: it gets `dragleave`, and the drop fails with
   *   `DropRefused`.
   * - `FileInput.local` files are read on this machine, through the captured `FileSystem` and `Path`, and built in
   *   the page, for launched and attached browsers alike; a read failure is `FileUnreadable`. Files are sent in
   *   chunks, so a large one doesn't make one large message.
   * - A payload with no files and no data, or a `FileInput.remote` file, which the library can't read, fails with
   *   `InvalidInput` before any event is sent, and so does a document without the native `DataTransfer` and
   *   `DragEvent` constructors, with `Unsupported`.
   *
   * **Example** (Dropping a receipt onto an upload zone)
   *
   * ```ts import.meta.vitest
   * import { FileInput, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const dropReceipt = Effect.fn("dropReceipt")(function*(page: Page.Page) {
   *   yield* page.getByText("Drop files here").drop({
   *     files: FileInput.local("./receipt.pdf")
   *   })
   * })
   * ```
   *
   * @default checks.rendered: false; check current layout immediately
   */
  drop(payload: DropPayload, options?: DropOptions | undefined): ActionEffect
}

/**
 * Checks whether a value is a locator.
 *
 * **Gotchas**
 *
 * This identifies the kind, not the access: it narrows to `ReadonlyLocator`. A locator that can act comes
 * only from a page you control.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isLocator = (u: unknown): u is ReadonlyLocator => Predicate.hasProperty(u, TypeId)

const XPathTypeId = "~@usestrider/browser/Locator/XPath"

/**
 * An XPath expression for `locator`, built with `Locator.xpath`, so it is never mistaken for CSS.
 *
 * **Example** (Keeping an XPath expression to reuse)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 *
 * const paidCell: Locator.XPath = Locator.xpath("./td[2][.='Paid']")
 *
 * const paidRows = (page: Page.ReadonlyPage) =>
 *   page.locator("tr").filter({ has: Locator.relative.locator(paidCell) })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface XPath {
  readonly [XPathTypeId]: typeof XPathTypeId
  /** The expression, as given. */
  readonly expression: string
}

/**
 * An XPath expression for `locator`: elements it selects, in document order.
 *
 * **Details**
 *
 * The expression is evaluated with the browser's `document.evaluate`, and only the element nodes it selects are
 * kept: text and attribute nodes are skipped. A union (`a | b`) matches the elements of both, in document order.
 * From a page, or after `frame`, the expression starts from the document; chained after another query, it starts
 * from each element matched so far. There, a `/` that begins the first step, after optional whitespace, is read
 * from the element, so `//li` reads as `.//li` and searches inside it; a bare `/`, alone or before `|`, is the
 * root of the element's tree and is left as written. It has no namespace prefixes: an unprefixed name matches an
 * HTML element.
 *
 * An expression that doesn't parse, uses a prefix, or selects something other than nodes, such as `count(//li)`,
 * fails with `InvalidInput` each time the locator is used, without waiting, even when the query before it matches
 * nothing.
 *
 * **Gotchas**
 *
 * Chained, only the very start of the expression is read from the element. In `//a | //b` the second branch
 * searches the whole document; write `.//a | .//b` to keep both inside. Parentheses aren't looked into either, so
 * `(//a)[1]` stays document-relative; write `(.//a)[1]` for the first one inside.
 *
 * XPath doesn't cross into a shadow root, so from the page it never finds an element inside one. Chained from an
 * element that is itself inside a shadow root, it searches that shadow tree.
 *
 * **Example** (Finding the items that are named Two or have the id three)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 *
 * const items = (page: Page.ReadonlyPage) =>
 *   page.locator(Locator.xpath("//li[normalize-space()='Two'] | //li[@id='three']"))
 * ```
 *
 * **Example** (Keeping the rows whose second cell says Paid)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 *
 * const paidRows = (page: Page.ReadonlyPage) =>
 *   page.locator("tr").filter({
 *     has: Locator.relative.locator(Locator.xpath("./td[2][.='Paid']"))
 *   })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const xpath = (expression: string): XPath => ({ [XPathTypeId]: XPathTypeId, expression })

const RelativeLocatorTypeId = "~@usestrider/browser/Locator/RelativeLocator"

/**
 * A query relative to the element being filtered, valid only in `filter`'s `has` and `hasNot`.
 *
 * **Details**
 *
 * A locator that starts from the page would match anywhere on the page, so passing one to `has` or `hasNot` is a
 * type error.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface RelativeLocator extends Queries<RelativeLocator> {
  readonly [RelativeLocatorTypeId]: typeof RelativeLocatorTypeId
}

/**
 * The queries that build a `RelativeLocator`.
 *
 * **Example** (Finding the rows that have a Delete button)
 *
 * ```ts import.meta.vitest
 * import { Locator, Page } from "@usestrider/browser"
 *
 * const deletableRows = (page: Page.Page) =>
 *   page.getByRole("row").filter({
 *     has: Locator.relative.getByRole("button", { name: "Delete" })
 *   })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const relative: Queries<RelativeLocator> = Steps.relative

/**
 * An iframe's document, entered by its element; lazy like any locator.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReadonlyFrameLocator extends Queries<ReadonlyLocator> {
  locator(selector: string | XPath): ReadonlyLocator
  /**
   * The elements `other` finds in the iframe's document.
   *
   * **Details**
   *
   * `other` may be built from the page or from this frame locator: the frames it shares with this one are left out,
   * so its query runs in the iframe's document.
   *
   * **Gotchas**
   *
   * A locator from another page or frame, or a snapshot's ref, is a mistake in the program, so it throws at once
   * instead of failing as an effect.
   *
   * **Example** (Finding the page's search field in an embedded copy of the page)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const previewSearch = Effect.fn("previewSearch")(function*(page: Page.Page) {
   *   const search = page.getByRole("searchbox")
   *   yield* page.frame(page.locator("iframe#preview")).locator(search).fill("boots")
   * })
   * ```
   */
  locator(other: ReadonlyLocator): ReadonlyLocator
  /**
   * The iframe element.
   *
   * **Example** (Waiting for an embedded form to show)
   *
   * ```ts import.meta.vitest
   * import { Expect, Locator } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const paymentShown = Effect.fn("paymentShown")(
   *   function*(payment: Locator.ReadonlyFrameLocator) {
   *     yield* payment.owner.pipe(Expect.toBeVisible)
   *   }
   * )
   * ```
   */
  readonly owner: ReadonlyLocator
  /**
   * A handle on the frame the iframe holds now. The handle keeps to that frame: when the iframe is replaced or
   * removed, it reports `Detached`, while this frame locator finds the new iframe. It fails with `NoMatch` when no
   * iframe matches, or the one that matches holds no document yet, and with the locator's reason, such as
   * `StrictViolation`, when its iframe can't be entered. On launched stock WebKit, it fails with `Unsupported`
   * (`frames.contentFrame`) for an iframe that keeps another window's prototypes, such as one created in an iframe's
   * document and adopted, and, once the page replaces or removes its global `Node`, for an iframe that isn't an
   * `instanceof` the page's current `Node`.
   *
   * **Example** (Holding a frame across its navigations)
   *
   * ```ts import.meta.vitest
   * import type { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const frameOf = Effect.fn("frameOf")(function*(page: Page.ReadonlyPage) {
   *   const frame = yield* page.frame(page.locator("iframe")).resolve
   *   return frame.id
   * })
   * ```
   */
  readonly resolve: Effect.Effect<Frame.ReadonlyFrame, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Enters a nested iframe, found by a locator built from this frame locator.
   *
   * **Gotchas**
   *
   * An `iframe` from another page or frame is a mistake in the program, so it throws at once instead of failing as an
   * effect.
   *
   * **Example** (Reaching a card field two iframes deep)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const enterCard = Effect.fn("enterCard")(function*(page: Page.Page) {
   *   const checkout = page.frame(page.locator("iframe#checkout"))
   *   const card = checkout.frame(checkout.locator("iframe#card"))
   *   yield* card.getByLabel("Card number").fill("4242 4242 4242 4242")
   * })
   * ```
   */
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator
  /**
   * Searches this frame's document and the frames under it, at any depth, but not its parents.
   *
   * **Example** (Finding a button somewhere inside a checkout frame)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const payLabel = Effect.fn("payLabel")(function*(page: Page.ReadonlyPage) {
   *   const checkout = page.frame(page.locator("iframe#checkout"))
   *   return yield* checkout.anyFrame.getByRole("button", { name: "Pay" }).readText
   * })
   * ```
   */
  readonly anyFrame: ReadonlyAnyFrameLocator
}

/**
 * A search of a document and the frames under it, at any depth, for the frame a chain matches in: its locators
 * act in that one frame.
 *
 * **Details**
 *
 * Each part of a chain up to the next frame boundary is tested in every document of the search, so a chain never
 * matches across a frame boundary. When one document has matches, the operation goes on there, with the usual
 * strictness inside it. When none has, it is the same as a frame that isn't there yet: reads fail with `NoMatch`,
 * `count` returns 0, and actions and expectations wait. A frame with no document yet matches nothing and doesn't
 * hold the search up.
 *
 * **Gotchas**
 *
 * - When more than one document has matches, every operation fails with `Locator.StrictViolation`, `count` and
 *   `all` included, rather than picking one: which frame loaded first doesn't decide.
 * - `and` and `or` take operands built from the same search; `filter({ has })` takes a relative locator, as
 *   anywhere.
 *
 * **Example** (Reading a label in whichever frame holds it)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const brand = Effect.fn("brand")(function*(page: Page.ReadonlyPage) {
 *   return yield* page.anyFrame.getByTestId("card-brand").readText
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReadonlyAnyFrameLocator extends Queries<ReadonlyLocator> {
  locator(selector: string | XPath): ReadonlyLocator
  /**
   * The elements `other` finds in the one document of the search its query matches in.
   *
   * **Details**
   *
   * `other` may be built from the page or from this search: the frames and the search it shares with this one are
   * left out.
   *
   * **Gotchas**
   *
   * A locator from another page or frame, or a snapshot's ref, is a mistake in the program, so it throws at once
   * instead of failing as an effect.
   *
   * **Example** (Finding the page's pay button in whichever frame has it)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const pay = Effect.fn("pay")(function*(page: Page.Page) {
   *   const button = page.getByRole("button", { name: "Pay" })
   *   yield* page.anyFrame.locator(button).click()
   * })
   * ```
   */
  locator(other: ReadonlyLocator): ReadonlyLocator
  /**
   * Enters the frame an iframe this search found holds. The entered frame's own subframes aren't searched; use
   * its `anyFrame` for that.
   *
   * **Example** (Entering a frame found by the search)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const total = Effect.fn("total")(function*(page: Page.ReadonlyPage) {
   *   const checkout = page.anyFrame.frame(page.anyFrame.locator("iframe#checkout"))
   *   return yield* checkout.getByTestId("total").readText
   * })
   * ```
   */
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator
}

/**
 * A search across frames on a page you control, whose locators can act.
 *
 * **Example** (Paying in whichever frame holds the button)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pay = Effect.fn("pay")(function*(page: Page.Page) {
 *   yield* page.anyFrame.getByRole("button", { name: "Pay" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface AnyFrameLocator extends ReadonlyAnyFrameLocator {
  locator(other: ReadonlyLocator): Locator
  getByRole(role: AriaRole.AriaRole, options?: RoleOptions | undefined): Locator
  getByText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByLabel(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByPlaceholder(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByAltText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTitle(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTestId(id: string | RegExp): Locator
  locator(selector: string | XPath): Locator
  frame(iframe: ReadonlyLocator): FrameLocator
}

/**
 * An iframe's document on a page you control, whose locators can act.
 *
 * **Example** (Paying inside an embedded form)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pay = Effect.fn("pay")(function*(page: Page.Page) {
 *   const payment = page.frame(page.locator("iframe#payment"))
 *   yield* payment.getByLabel("Card number").fill("4242 4242 4242 4242")
 *   yield* payment.getByRole("button", { name: "Pay" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FrameLocator extends ReadonlyFrameLocator {
  getByRole(role: AriaRole.AriaRole, options?: RoleOptions | undefined): Locator
  getByText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByLabel(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByPlaceholder(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByAltText(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTitle(text: string | RegExp, options?: TextOptions | undefined): Locator
  getByTestId(id: string | RegExp): Locator
  locator(selector: string | XPath): Locator
  locator(other: ReadonlyLocator): Locator
  frame(iframe: ReadonlyLocator): FrameLocator
  readonly anyFrame: AnyFrameLocator
  readonly resolve: Effect.Effect<Frame.Frame, LocatorError | Target.TargetGone | Deadline.Timeout>
  /**
   * Adds a `<script>` element to the iframe's current document, returning it once it has loaded, run, or been
   * accepted: a URL's script loads, a classic inline script runs, and an inline module is accepted without waiting
   * for it to run.
   *
   * **Details**
   *
   * As `page.addScriptTag`, in the frame's document and main world: the frame's Content Security Policy applies,
   * and a cross-site frame works as a same-site one. The iframe must be in the page now; this doesn't wait for it.
   * See `ScriptTag` for what the call waits for.
   *
   * **Example** (A helper inside an embedded editor)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const prepareEditor = Effect.fn("prepareEditor")(function*(page: Page.Page) {
   *   const editor = page.frame(page.locator("iframe#editor"))
   *   yield* editor.addScriptTag({ source: "window.editorReady = true" })
   * })
   * ```
   */
  addScriptTag(
    script: ScriptTag.Source,
    options?: ScriptTag.Options | undefined
  ): Effect.Effect<
    JSHandle.JSHandle<HTMLScriptElement>,
    LocatorError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Adds a stylesheet to the iframe's current document, returning its element once the stylesheet has loaded and
   * its rules apply.
   *
   * **Details**
   *
   * As `page.addStyleTag`, in the frame's document and main world: the frame's Content Security Policy applies,
   * and a cross-site frame works as a same-site one. The iframe must be in the page now; this doesn't wait for it.
   * See `StyleTag` for what the call waits for.
   *
   * **Example** (Restyling an embedded widget)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const compactChat = Effect.fn("compactChat")(function*(page: Page.Page) {
   *   const chat = page.frame(page.locator("iframe#chat"))
   *   yield* chat.addStyleTag({ source: ".message { margin: 0 }" })
   * })
   * ```
   */
  addStyleTag(
    style: StyleTag.Source
  ): Effect.Effect<
    JSHandle.JSHandle<HTMLStyleElement | HTMLLinkElement>,
    LocatorError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
}

/**
 * Reason for an action or read that matched more than one element.
 *
 * **Details**
 *
 * `count` is how many elements match, and `candidates` describes the first ten of them. When exactly one of all
 * the matches is visible, `suggestions` holds the locator with `.filter({ visible: true })` added, which matches
 * it; otherwise it's empty.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class StrictViolation extends Schema.Error<StrictViolation>("@usestrider/browser/Locator/StrictViolation")({
  _tag: Schema.tag("StrictViolation"),
  /** How many elements match, which may be more than `candidates` describes. */
  count: Schema.Number,
  candidates: Schema.Array(Schema.Struct({ description: Schema.String, visible: Schema.Boolean })),
  suggestions: Schema.Array(Schema.String),
  hint: Schema.String
}) {
  override get message(): string {
    return `${this.count} matches (${this.hint})`
  }
}

/**
 * Reason for a snapshot ref that no longer points at its node.
 *
 * **Details**
 *
 * - `Replaced`: the document was replaced by a navigation.
 * - `Detached`: the node was removed.
 * - `Suspended`: the document is in the back/forward cache.
 * - `BindingLost`: Strider's script in the page was installed again, and the refs it gave went with it.
 * - `OtherSnapshot`: no snapshot of this document gave the ref.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class StaleRef extends Schema.Error<StaleRef>("@usestrider/browser/Locator/StaleRef")({
  _tag: Schema.tag("StaleRef"),
  why: Schema.Literals(["Replaced", "Detached", "Suspended", "BindingLost", "OtherSnapshot"]),
  hint: Schema.String
}) {
  override get message(): string {
    return `Stale ref: ${this.why} (${this.hint})`
  }
}

/**
 * Reason for a read that found nothing to read: a read never waits for a match (only for an already-pending
 * cross-document navigation to end), so it fails at once when nothing matches.
 *
 * **Example** (Reading a banner that may not be there)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const promotion = Effect.fn("promotion")(function*(page: Page.ReadonlyPage) {
 *   return yield* page.getByTestId("promo-banner").readText.pipe(
 *     Effect.map(Option.some),
 *     Effect.catchReason("LocatorError", "NoMatch", () => Effect.succeedNone)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NoMatch extends Schema.Error<NoMatch>("@usestrider/browser/Locator/NoMatch")({
  _tag: Schema.tag("NoMatch"),
  hint: Schema.String
}) {
  override get message(): string {
    return `Nothing matched (${this.hint})`
  }
}

/**
 * Reason for an action or read that the matched element's kind doesn't support, such as `readValue` of a `div`
 * or `check` of a button.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class WrongElement extends Schema.Error<WrongElement>("@usestrider/browser/Locator/WrongElement")({
  _tag: Schema.tag("WrongElement"),
  expected: Schema.String,
  element: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Expected ${this.expected}, found ${this.element} (${this.hint})`
  }
}

/**
 * Reason for a `check` or `uncheck` whose click didn't change the element's state, such as when the page
 * prevented it.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class StateUnchanged extends Schema.Error<StateUnchanged>("@usestrider/browser/Locator/StateUnchanged")({
  _tag: Schema.tag("StateUnchanged"),
  expected: Schema.Literals(["checked", "unchecked"]),
  hint: Schema.String
}) {
  override get message(): string {
    return `The element didn't become ${this.expected} (${this.hint})`
  }
}

/**
 * Reason for an input action on an element that can't take input.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NotEditable extends Schema.Error<NotEditable>("@usestrider/browser/Locator/NotEditable")({
  _tag: Schema.tag("NotEditable"),
  element: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `${this.element} is not editable (${this.hint})`
  }
}

/**
 * Reason for a local file that couldn't be read for upload.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class FileUnreadable extends Schema.Error<FileUnreadable>("@usestrider/browser/Locator/FileUnreadable")({
  _tag: Schema.tag("FileUnreadable"),
  path: Schema.String,
  hint: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `Can't read ${this.path} (${this.hint})`
  }
}

/**
 * Reason for a drop the element refused: no `dragover` handler canceled it, so it got `dragleave` and no `drop`.
 *
 * **Example** (Telling a refused drop apart)
 *
 * ```ts import.meta.vitest
 * import { FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const tryDrop = Effect.fn("tryDrop")(function*(page: Page.Page) {
 *   return yield* page.getByText("Drop files here").drop({
 *     files: FileInput.local("./photo.png")
 *   }).pipe(
 *     Effect.as(true),
 *     Effect.catchTag(
 *       "LocatorError",
 *       (error) =>
 *         error.reason._tag === "DropRefused" ? Effect.succeed(false) : Effect.fail(error)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DropRefused extends Schema.Error<DropRefused>("@usestrider/browser/Locator/DropRefused")({
  _tag: Schema.tag("DropRefused"),
  hint: Schema.String
}) {
  override get message(): string {
    return `The element refused the drop (${this.hint})`
  }
}

/**
 * Schema for the reasons a locator operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const LocatorErrorReason = Schema.Union([
  StrictViolation,
  StaleRef,
  NoMatch,
  WrongElement,
  StateUnchanged,
  NotEditable,
  FileUnreadable,
  DropRefused,
  Reason.InvalidInput,
  Reason.EvaluationThrown,
  Reason.NotSerializable,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure,
  Reason.PromptBlocking,
  Reason.LocatorHandlerFailed,
  Reason.ResourceFailed,
  Reason.RefusedByPolicy
])

/**
 * The reasons a locator operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type LocatorErrorReason = typeof LocatorErrorReason.Type

const LocatorErrorTypeId = "~@usestrider/browser/Locator/LocatorError"

/**
 * Error for a locator action or read that failed.
 *
 * **Details**
 *
 * `operation` names what was attempted, such as `Locator.click`, and `locator` describes the query, or its
 * `describe` label. URLs in the description and selector hints follow the active diagnostics preset. Under
 * `"strict"`, locator RegExp arguments and withheld URLs appear as `REDACTED`.
 * Ambiguity, a bad selector, and a stale ref fail at once. Waiting for checks to pass uses the deadline.
 *
 * **Example** (Recovering from an ambiguous locator)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Console, Effect } from "effect"
 *
 * const save = Effect.fn("save")(function*(page: Page.Page) {
 *   yield* page.getByText("Save").click().pipe(
 *     Effect.catchReason(
 *       "LocatorError",
 *       "StrictViolation",
 *       (reason) => Console.log(reason.suggestions)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class LocatorError extends Schema.TaggedError<LocatorError>(LocatorErrorTypeId)("LocatorError", {
  operation: Schema.String,
  locator: Schema.String,
  reason: LocatorErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [LocatorErrorTypeId] = LocatorErrorTypeId
  override get message(): string {
    return `${this.operation} ${this.locator}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `LocatorError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isLocatorError = (u: unknown): u is LocatorError => Predicate.hasProperty(u, LocatorErrorTypeId)
