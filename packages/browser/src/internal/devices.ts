/**
 * A page's keyboard and mouse: input to whatever has focus, and pointer input by
 * coordinates, with no element to check. Both build their events from the page's input state (`input.ts`) under
 * its input permit, as actions do, and hold keys and buttons as scoped acquisitions, released in the scope's
 * finalizer, so a failed step never leaves Shift held down.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Keyboard from "../Keyboard.ts"
import * as Mouse from "../Mouse.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as DurationInput from "./durationInput.ts"
import * as Input from "./input.ts"
import * as Keys from "./keys.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Runtime from "./runtime.ts"

type Failure = Reason.InvalidInput | Reason.Unsupported | Reason.BackendFailure

interface Owner {
  readonly runtime: Runtime.Runtime
  readonly page: Model.PageEntry
}

/**
 * The events as the backend is sent them: a native insertion of a single line break asks the browser what has the
 * focus first (`Runtime.insertedLineBreak`), under the input permit, so it asks after the input before it.
 */
const asInserted = (
  owner: Owner,
  events: ReadonlyArray<Adapter.InputEvent>,
  id: Diagnostics.OperationId
): Effect.Effect<ReadonlyArray<Adapter.InputEvent>> => {
  const event = events[0]
  return owner.runtime.model.adapter.textInsertion !== "native" || events.length !== 1 ||
      event?._tag !== "InsertText" || event.text !== "\n"
    ? Effect.succeed(events)
    : Effect.map(
      Runtime.insertedLineBreak(owner.runtime, owner.page, id),
      (text) => [{ _tag: "InsertText", text }]
    )
}

/** Sends a gesture under the page's input permit and the deadline in force, mapping failures through `fail`. */
const sending = <E>(
  owner: Owner,
  operation: string,
  fail: (reason: Failure, id: Diagnostics.OperationId) => E,
  build: (state: Input.State) => ReadonlyArray<Adapter.InputEvent> | Failure,
  after: (state: Input.State) => void = () => {}
): Effect.Effect<void, E | Target.TargetGone | Deadline.Timeout> =>
  Effect.gen(function*() {
    const record = yield* Operation.record
    const id = record.id
    // Input to a page is serialized: until the permit comes, the operation waits on another's input
    record.observe({ _tag: "InputBusy" })
    yield* owner.page.input.withPermit(Effect.gen(function*() {
      const state = owner.page.inputState
      // From here input may reach the page, a held one's release included
      record.markSent()
      const unknown = yield* Input.recover(
        state,
        (events) => owner.runtime.model.adapter.dispatchInput(owner.page.id, events)
      )
      if (Option.isSome(unknown)) {
        return yield* Effect.fail(fail(
          new Reason.BackendFailure({
            kind: "Rejected",
            method: "input",
            hint: `A held input's release failed (${unknown.value}), and failed again when sent before this ` +
              "gesture, so the page's input state is unknown"
          }),
          id
        ))
      }
      const built = build(state)
      if (!Array.isArray(built)) return yield* Effect.fail(fail(built as Failure, id))
      const events = yield* asInserted(owner, built as ReadonlyArray<Adapter.InputEvent>, id)
      const inserted = Runtime.insertsInPage(owner.runtime, events)
      if (Option.isSome(inserted)) {
        // Where the focus can't take text, the text goes nowhere, as a native insertion's does
        return yield* Runtime.insertText(owner.runtime, owner.page, inserted.value.text, inserted.value.beforeInput, id)
          .pipe(
            Effect.asVoid,
            Effect.mapError((failure) =>
              failure._tag === "Gone"
                ? failure.error
                : failure._tag === "Deadline"
                ? record.timeout(Option.fromUndefinedOr(failure.hint))
                : fail(
                  failure.reason._tag === "PromptBlocking"
                    ? new Reason.BackendFailure({ kind: "Rejected", method: "insertText", hint: failure.reason.hint })
                    : failure.reason,
                  id
                )
            )
          )
      }
      yield* owner.runtime.model.adapter.dispatchInput(owner.page.id, events).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            // A page that is gone took its input with it, and input refused before any of it was written left
            // nothing pressed; otherwise the gesture may have left input pressed
            if (Deadline.isTimeout(error) || (error.reason._tag !== "Gone" && error.unsent !== true)) {
              Input.uncertain(state, `${operation}: ${error.message}`, events)
            }
          }).pipe(Effect.andThen(restoring(owner, events)))
        ),
        // Cut short, by a deadline or a dialog, it may still have pressed something
        Effect.onInterrupt(() =>
          Effect.sync(() => Input.uncertain(state, `${operation}: interrupted`, events)).pipe(
            Effect.andThen(restoring(owner, events))
          )
        ),
        Effect.catch((error) => {
          const mapped = Operation.fromAdapter(error, id, owner.runtime.backend)
          return Effect.fail(mapped._tag !== "Reason" ? mapped.error : fail(mapped.reason, id))
        })
      )
      after(state)
    })).pipe((sending) =>
      record.bound(sending, () =>
        Option.some(
          record.dispatch._tag === "MayHaveBeenSent"
            ? "The browser hadn't confirmed the input by the deadline; a dialog it opened may still be deciding"
            : "Another action held the page's input until the deadline"
        ))
    )
  }).pipe(Operation.named(operation, { attributes: { "browser.page.id": owner.page.id } }))

/** Starts pressing again at once the held keys a failed gesture lifted, with what else the page is owed. */
export const restoring = (owner: Owner, events: ReadonlyArray<Adapter.InputEvent>) =>
  Input.restore(
    owner.page.inputState,
    events,
    (owed) => owner.runtime.model.adapter.dispatchInput(owner.page.id, owed)
  )

/** Fails with `Unsupported`, before anything is sent, for a side button the backend can't deliver. */
const sideButton = Effect.fnUntraced(function*(owner: Owner, operation: string, button: Mouse.Button | undefined) {
  if (button !== "back" && button !== "forward") return
  const missing = yield* unsupported(owner, "input.sideButtons")
  if (Option.isSome(missing)) return yield* Effect.fail(mouseError(operation)(missing.value, Operation.idNow()))
})

/** Whether the backend reports a capability as unsupported, with its limitations. */
const unsupported = (owner: Owner, capability: string) =>
  Effect.map(SubscriptionRef.get(owner.runtime.model.adapter.capabilities), (capabilities) => {
    const entry = capabilities.entries.find((each) => each.name === capability)
    return entry === undefined || entry.status !== "unsupported"
      ? Option.none<Reason.Unsupported>()
      : Option.some(
        new Reason.Unsupported({
          capability,
          backend: owner.runtime.backend,
          hint: entry.limitations.join("; ") || `${owner.runtime.backend} can't do this`
        })
      )
  })

/**
 * What refuses a key the backend can't send as asked, read from its capability table before the input permit and
 * applied to the input state under it, with the modifiers the gesture holds:
 *
 * - a code naming a layout's place where a US keyboard types its character, with Shift or not, on another key, on
 *   a backend that sends characters rather than places, which would type it at its US place (`input.keyboardLayout`);
 * - a modifier's one side while its other side is held, or pressed by the same gesture as a modifier it asks for,
 *   on a backend that tracks a held key by its value, which would release both at the first release
 *   (`input.modifierSides`).
 */
export const keyRefusal = (owner: Owner) =>
  Effect.map(SubscriptionRef.get(owner.runtime.model.adapter.capabilities), (capabilities) => {
    const entryOf = (name: string) => capabilities.entries.find((each) => each.name === name)
    const layoutEntry = entryOf("input.keyboardLayout")
    const sidesEntry = entryOf("input.modifierSides")
    const refusal = (capability: string, hint: string) =>
      new Reason.Unsupported({ capability, backend: owner.runtime.backend, hint })
    return (
      state: Input.State,
      key: string,
      layout: Keyboard.Layout,
      wanted?: ReadonlyArray<Keyboard.Modifier> | undefined
    ): Reason.Unsupported | undefined => {
      const shift = Input.gestureModifiers(state, wanted).shift
      if (
        layoutEntry !== undefined && layoutEntry.status !== "supported" && Keys.placedOffUs(key, layout, shift)
      ) {
        return refusal(
          "input.keyboardLayout",
          `${key}${shift ? " with Shift" : ""} on the ${layout} layout: ${layoutEntry.limitations.join("; ")}`
        )
      }
      const definition = Keys.definition(key, layout)
      if (
        sidesEntry !== undefined && sidesEntry.status === "unsupported" && definition !== undefined &&
        Keys.otherSideHeld(Input.gestureKeys(state, wanted), definition)
      ) {
        return refusal(
          "input.modifierSides",
          `${key} while its other side is held: ${sidesEntry.limitations.join("; ")}`
        )
      }
      return undefined
    }
  })

/** Releases a held input in its scope's finalizer; a release that fails on a live page breaks its input state. */
const releasing = (
  owner: Owner,
  describe: string,
  events: (state: Input.State) => ReadonlyArray<Adapter.InputEvent>,
  forget: (state: Input.State) => void
) => {
  let released = false
  // A failed gesture's restore still in flight goes first, so the release follows the keys it presses again. Only
  // once the input is forgotten is it released: a call interrupted before then, while it waits, leaves the release to
  // the next call, such as its scope's finalizer, and one past it runs to the end.
  // As a page closes, one that stops answering isn't waited for. The release keeps the input permit until it ends, so
  // a later gesture follows it, and finds what it failed to release before holding anything of its own.
  const release = Effect.suspend(() => {
    if (released) return Effect.void
    const releasing = owner.page.input.withPermit(Effect.andThen(
      Input.settle(owner.page.inputState),
      Effect.uninterruptible(Effect.suspend(() => {
        if (released) return Effect.void
        released = true
        const state = owner.page.inputState
        const sent = events(state)
        forget(state)
        return owner.runtime.model.adapter.dispatchInput(owner.page.id, sent).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              // A page that is gone took its input with it, and a release the browser already accepted before a
              // delivery wait failed left no input held
              if (!Input.isAcknowledged(sent) && (Deadline.isTimeout(error) || error.reason._tag !== "Gone")) {
                Input.owe(state, `${describe}: ${error.message}`, Input.owing(sent))
              }
            })
          ),
          // A release is cleanup, which no operation's deadline ends
          Operation.detached
        )
      }))
    ))
    return Effect.asVoid(owner.runtime.model.inPage(owner.page, releasing))
  })
  return release
}

const keyboardError = (operation: string) => (reason: Failure, id: Diagnostics.OperationId) =>
  new Keyboard.KeyboardError({ operation, reason, diagnostics: Operation.diagnostics(id) })

const mouseError = (operation: string) => (reason: Failure, id: Diagnostics.OperationId) =>
  new Mouse.MouseError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/**
 * The keyboard's refusal of an input to one of its operations on a page, in an operation of its own, as the
 * keyboard refuses a bad key; it dispatches nothing.
 */
export const keyboardRefusal = (page: string, operation: string, reason: Failure) =>
  Effect.flatMap(Operation.record, (record) => Effect.fail(keyboardError(operation)(reason, record.id))).pipe(
    Operation.named(operation, { attributes: { "browser.page.id": page } })
  )

const unknownKey = (key: string) =>
  new Reason.InvalidInput({
    input: "key",
    expected: "a UI Events key value, such as \"Enter\" or \"a\", or one character",
    hint: `${JSON.stringify(key)} isn't a key`
  })

/** The layout a page's context types with. */
export const layoutOf = (_runtime: Runtime.Runtime, page: Model.PageEntry): Keyboard.Layout =>
  page.contextEntry.state.getUnsafe().settings.keyboardLayout

export const keyboard = (owner: Owner): Keyboard.Keyboard => ({
  press: Effect.fnUntraced(function*(key: Keyboard.Key | string, options?: Keyboard.PressOptions) {
    const layout = layoutOf(owner.runtime, owner.page)
    const refused = yield* keyRefusal(owner)
    const wanted = options?.modifiers
    yield* sending(
      owner,
      "Keyboard.press",
      keyboardError("Keyboard.press"),
      (state) => refused(state, key, layout, wanted) ?? Input.type(state, key, layout, wanted) ?? unknownKey(key)
    )
  }),
  pressSequentially: (text, options) => {
    const operation = "Keyboard.pressSequentially"
    const delay = options?.delay === undefined ? Option.some(0) : DurationInput.toNonNegativeMillis(options.delay)
    if (Option.isNone(delay)) {
      return keyboardRefusal(
        owner.page.id,
        operation,
        new Reason.InvalidInput({
          input: "delay",
          expected: "a finite, non-negative duration",
          hint: "The delay between keys must fit in milliseconds"
        })
      )
    }
    const characters = Array.from(Redacted.isRedacted(text) ? Redacted.value(text) : text)
    return Effect.forEach(characters, (character, index) =>
      Effect.andThen(
        // On the browser's clock: Effect's would stop under TestClock (QUIRKS.md, Q235)
        index > 0 && delay.value > 0
          ? BrowserClock.sleep(delay.value)
          : Effect.void,
        sending(
          owner,
          operation,
          keyboardError(operation),
          (state) => Input.type(state, character, layoutOf(owner.runtime, owner.page))!
        )
      ), { discard: true }).pipe(
        Operation.named(operation, {
          attributes: { "browser.page.id": owner.page.id, "browser.action.redacted": Redacted.isRedacted(text) }
        })
      )
  },
  insertText: (text) =>
    sending(owner, "Keyboard.insertText", keyboardError("Keyboard.insertText"), () => [{
      _tag: "InsertText",
      text: Redacted.isRedacted(text) ? Redacted.value(text) : text
    }]),
  hold: Effect.fnUntraced(function*(key: Keyboard.Key | string) {
    const layout = layoutOf(owner.runtime, owner.page)
    const unshifted = Keys.definition(key, layout)
    if (unshifted === undefined) {
      return yield* Effect.fail(keyboardError("Keyboard.hold")(unknownKey(key), Operation.idNow()))
    }
    const refused = yield* keyRefusal(owner)
    // The key Shift held makes of it, as a press would: the one held, and the one its release sends
    let definition = unshifted
    yield* sending(
      owner,
      "Keyboard.hold",
      keyboardError("Keyboard.hold"),
      (state) => {
        const refusal = refused(state, key, layout)
        if (refusal !== undefined) return refusal
        definition = Input.modifiers(state).shift ? Keys.withShift(unshifted, layout) : unshifted
        return [Input.keyDown(state, definition)]
      },
      (state) => state.keys.push(definition)
    )
    const release = releasing(owner, `the ${key} key`, (state) => [Input.keyUp(state, definition)], (state) => {
      const index = state.keys.indexOf(definition)
      if (index >= 0) state.keys.splice(index, 1)
      // A failed gesture that lifted the key owes pressing it again, which would now leave it down
      if (!state.keys.some((held) => held.code === definition.code)) Input.released(state, definition)
    })
    yield* Effect.addFinalizer(() => release)
    return { release } satisfies Keyboard.HeldKey
  })
})

export const mouse = (owner: Owner): Mouse.Mouse => ({
  position: Effect.sync(() => owner.page.inputState.position),
  move: (to, options) =>
    sending(
      owner,
      "Mouse.move",
      mouseError("Mouse.move"),
      (state) => Input.move(state, { x: to.x, y: to.y }, options?.steps ?? 1),
      (state) => {
        state.position = { x: to.x, y: to.y }
      }
    ),
  click: Effect.fnUntraced(function*(at: Mouse.Point, options?: Mouse.ClickOptions) {
    const modifiers = options?.modifiers
    if (Input.anyModifier(owner.page.inputState, modifiers)) {
      const missing = yield* unsupported(owner, "input.pointerModifiers")
      if (Option.isSome(missing)) {
        return yield* Effect.fail(mouseError("Mouse.click")(missing.value, Operation.idNow()))
      }
    }
    yield* sideButton(owner, "Mouse.click", options?.button)
    yield* sending(
      owner,
      "Mouse.click",
      mouseError("Mouse.click"),
      (state) =>
        Input.click(
          state,
          { x: at.x, y: at.y },
          options?.button ?? "left",
          options?.clickCount ?? 1,
          modifiers,
          options?.steps ?? 1
        ),
      (state) => {
        state.position = { x: at.x, y: at.y }
      }
    )
  }),
  hold: Effect.fnUntraced(function*(button: Mouse.Button) {
    yield* sideButton(owner, "Mouse.hold", button)
    yield* sending(
      owner,
      "Mouse.hold",
      mouseError("Mouse.hold"),
      (state) => [Input.buttonDown(state, button)],
      (state) => state.buttons.add(button)
    )
    const release = releasing(owner, `the ${button} button`, (state) => [Input.buttonUp(state, button)], (state) => {
      state.buttons.delete(button)
    })
    yield* Effect.addFinalizer(() => release)
    return { release } satisfies Mouse.HeldButton
  }),
  wheel: (delta) =>
    sending(
      owner,
      "Mouse.wheel",
      mouseError("Mouse.wheel"),
      (state) => [Input.wheel(state, { x: delta.x, y: delta.y })]
    )
})
