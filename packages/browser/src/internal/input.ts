/**
 * Each page's input state (CONCEPTS.md §5): the keys and buttons held, and where the
 * pointer is. Every gesture is built from it, and every event carries what is held, so the adapters keep no
 * state of their own: the CDP adapter never sent the buttons held, and WebKit's forgot them between calls. One
 * exception is which side of a modifier is held, which an event's flags don't say: stock WebKit's adapter keeps
 * the modifier keys a page holds by code, since each of Automation's states names the keys held. The other is the
 * BiDi adapter's record of the keys it left in each browsing context, the modifiers and any other key that may be
 * down, since Firefox keeps held keys by context.
 *
 * Modifiers are keys. A gesture that names no modifiers carries the ones held. One that names a list has exactly
 * those: in the same dispatch, it releases the held modifier keys the list leaves out and presses the listed ones not
 * held before it, then undoes both after it, the held keys pressed again last, by the side held. It also sets the
 * events' flags, which Firefox ignores: its adapter makes each context's held modifiers match them.
 *
 * Callers hold the page's input permit while they build and send, so the state matches what was sent.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Deadline from "../Deadline.ts"
import type * as Keyboard from "../Keyboard.ts"
import type * as Mouse from "../Mouse.ts"
import type * as Adapter from "./adapter.ts"
import * as Keys from "./keys.ts"
import * as Operation from "./operation.ts"

export interface State {
  /** The keys held, in the order they were pressed. */
  readonly keys: Array<Keys.Definition>
  readonly buttons: Set<Mouse.Button>
  position: { readonly x: number; readonly y: number }
  /**
   * What the page is owed after input failed: the release of what a failed gesture pressed or a held input's failed
   * release, and the press again of a held modifier a failed gesture lifted, which `restore` starts sending at once.
   * It is kept as intents, which key or button goes up or down, and their events are built from the input state
   * when they are sent, so a key released meanwhile isn't carried by another's flags. The next gesture sends what is
   * still owed first, and fails if that fails again (CONCEPTS.md §5, Compensation; QUIRKS.md, Q84).
   */
  broken: Option.Option<Broken>
  /**
   * Adapter releases still in flight for gestures that failed: the next gesture waits for them, under its own
   * deadline, before it sends the recorded release, which an adapter release that lands has already cleared.
   */
  cleanups: Array<Handover>
}

/** Input that failed: what it was, and what the page is owed for it, in order. */
export interface Broken {
  readonly description: string
  readonly release: ReadonlyArray<Owed>
}

/**
 * The out-of-process iframe a button event went to, where it wasn't the page's own session. `gone` is set once that
 * iframe is removed, its session ends, its renderer crashes, or it loads another document, any of which takes the
 * button with it.
 */
export interface Holder {
  gone: boolean
}

/**
 * A key or button the page is owed: pressed again, or released. Its flags and buttons are built when it is sent. A
 * button with a holder is owed only while its iframe is still there: once that is gone, its release is dropped rather
 * than sent to whatever is under the point now.
 */
export type Owed =
  | { readonly _tag: "Key"; readonly type: "down" | "up"; readonly key: string; readonly code: string }
  | {
    readonly _tag: "Mouse"
    readonly type: "up"
    readonly button: Mouse.Button
    readonly x: number
    readonly y: number
    readonly clickCount: number
    readonly holder?: Holder | undefined
  }

const owedRelease = (
  event: Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }>,
  button: Mouse.Button,
  holder: Holder | undefined
): Owed => ({
  _tag: "Mouse",
  type: "up",
  button,
  x: event.x,
  y: event.y,
  clickCount: event.clickCount,
  ...(holder === undefined ? {} : { holder })
})

/**
 * The events of a failed dispatch that may still need doing: none where the browser accepted them all, only the keys
 * it didn't accept where the frame took the pointer ({@link frameTookPointer}), and otherwise those after the ones
 * {@link answered}.
 */
const stillOpen = (events: ReadonlyArray<Adapter.InputEvent>): ReadonlyArray<Adapter.InputEvent> => {
  if (isAcknowledged(events)) return []
  const keys = keysRunWithoutFrame.get(events)
  return keys === undefined
    ? events.slice(eventsAnswered.get(events))
    : events.filter((event) => event._tag === "Key" && !keys.includes(event))
}

/**
 * What the page is owed for the events of a release that failed, each one {@link stillOpen} that releases or presses
 * anything.
 */
export const owing = (events: ReadonlyArray<Adapter.InputEvent>): Array<Owed> =>
  stillOpen(events).flatMap((event): Array<Owed> =>
    event._tag === "Key"
      ? [{ _tag: "Key", type: event.type, key: event.key, code: event.code }]
      : event._tag === "Mouse" && event.type === "up" && event.button !== "none"
      ? [owedRelease(event, event.button, holders.get(events))]
      : []
  )

/**
 * The events of what the page is owed, built from the input state now, and each event's flags and buttons follow the
 * ones before it. A key owed a press again was lifted for every hold of it, since a gesture sends one keyup for a key
 * however many holds it has: the page starts without any hold of it, and the press brings them all back. A key owed a
 * release is owed it for one hold: the page starts with one hold for each, and the release takes one away, so another
 * hold of the same key keeps its modifier's flag.
 */
export const owedEvents = (state: State, owed: ReadonlyArray<Owed>): Array<Adapter.InputEvent> => {
  const lifted = new Map<string, Array<Keys.Definition>>()
  for (const each of owed) {
    if (each._tag === "Key" && each.type === "down") lifted.set(each.code, [])
  }
  let keys: Array<Keys.Definition> = state.keys.filter((held) => {
    const holds = lifted.get(held.code)
    if (holds === undefined) return true
    holds.push(held)
    return false
  })
  for (const each of owed) {
    if (each._tag === "Key" && each.type === "up") keys.push({ key: each.key, code: each.code, text: undefined })
  }
  const held = new Set<Mouse.Button>(state.buttons)
  for (const each of owed) if (each._tag === "Mouse") held.add(each.button)
  const at = (): State => ({ ...state, keys, buttons: held })
  return owed.map((each) => {
    if (each._tag === "Mouse") {
      held.delete(each.button)
      return { ...mouse("up", each, each.button, each.clickCount, modifiers(at()), buttons(at())), inPlace: true }
    }
    const definition: Keys.Definition = { key: each.key, code: each.code, text: undefined }
    if (each.type === "down") {
      const event = key(at(), "down", definition, modifiers(at()))
      const holds = lifted.get(each.code)
      lifted.delete(each.code)
      keys = [...keys, ...(holds === undefined || holds.length === 0 ? [definition] : holds)]
      return event
    }
    keys = withoutOne(keys, each.code)
    return key(at(), "up", definition, modifiers(at()))
  })
}

/** The keys less the last hold of a key with this code, if any. */
const withoutOne = (keys: Array<Keys.Definition>, code: string): Array<Keys.Definition> => {
  const index = keys.findLastIndex((held) => held.code === code)
  return index < 0 ? keys : [...keys.slice(0, index), ...keys.slice(index + 1)]
}

export const make = (): State => ({
  keys: [],
  buttons: new Set(),
  position: { x: 0, y: 0 },
  broken: Option.none(),
  cleanups: []
})

/** Removes `owed` entries from `state.broken`, keeping any other owed entries added meanwhile. */
const clearOwed = (state: State, owed: ReadonlyArray<Owed>): void => {
  if (Option.isNone(state.broken)) return
  const cleared = new Set(owed)
  const rest = state.broken.value.release.filter((event) => !cleared.has(event))
  state.broken = rest.length === 0 ? Option.none() : Option.some({ ...state.broken.value, release: rest })
}

/**
 * Removes from what is owed what a failed dispatch of `sent`, built from `owed` one event for each entry in order,
 * no longer leaves {@link stillOpen}.
 */
const clearAnswered = (state: State, owed: ReadonlyArray<Owed>, sent: ReadonlyArray<Adapter.InputEvent>): void => {
  const open = new Set(stillOpen(sent))
  clearOwed(state, owed.filter((_, index) => !open.has(sent[index]!)))
}

/** Drops the releases whose iframe is gone from what the page is owed, and answers the rest of `owed`. */
const stillOwed = (state: State, owed: ReadonlyArray<Owed>): ReadonlyArray<Owed> => {
  const gone = owed.filter((each) => each._tag === "Mouse" && each.holder?.gone === true)
  if (gone.length === 0) return owed
  clearOwed(state, gone)
  return owed.filter((each) => !gone.includes(each))
}

/**
 * Before a gesture: on a page whose release failed, sends that release again, and forgets the failure if it gets
 * through, so the page's input is known again. `Some` says why the state is still unknown. When the browser accepts
 * the release before an operation's delivery wait times out, clears what was owed and preserves `Deadline.Timeout`.
 */
export const recover = <E>(
  state: State,
  dispatch: (events: ReadonlyArray<Adapter.InputEvent>) => Effect.Effect<void, E>
): Effect.Effect<Option.Option<string>, Extract<E, Deadline.Timeout>> =>
  settle(state).pipe(Effect.andThen(Effect.suspend(() => {
    if (Option.isNone(state.broken)) return Effect.succeed(Option.none())
    const broken = state.broken.value
    const owed = stillOwed(state, broken.release)
    // Everything owed went with its iframe
    if (owed.length === 0 && broken.release.length > 0) return Effect.succeed(Option.none())
    const sent = owedEvents(state, owed)
    return Effect.flatMap(Operation.current, (current) =>
      dispatch(sent).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            const accepted = Exit.isSuccess(exit) || isAcknowledged(sent)
            if (accepted) clearOwed(state, owed)
            else clearAnswered(state, owed, sent)
            if (Option.isSome(current)) {
              current.value.noteCleanup(
                accepted
                  ? { _tag: "Completed" }
                  : { _tag: "Failed", cause: Cause.pretty(exit.cause) }
              )
            }
          })
        ),
        Effect.as(Option.none<string>()),
        Effect.catch((error) =>
          isAcknowledged(sent) && Deadline.isTimeout(error)
            ? Effect.fail(error as Extract<E, Deadline.Timeout>)
            : Effect.succeed(Option.some(broken.description))
        )
      ))
  })))

/** Waits for the cleanups still in flight for gestures that failed, so what is sent next follows them. */
export const settle = (state: State): Effect.Effect<void> =>
  Effect.suspend(() => {
    // Cleanups stay listed until they finish, so a waiter that is interrupted leaves the wait to the next gesture
    const flying = state.cleanups.filter((handover) => !handover.finished)
    return Effect.forEach(flying, (handover) => Deferred.await(handover.done), { discard: true }).pipe(
      Effect.andThen(Effect.sync(() => {
        state.cleanups = state.cleanups.filter((handover) => !handover.finished)
      }))
    )
  })

/**
 * After a gesture that lifted held modifiers failed: starts sending what the page is owed at once, the lifted keys
 * pressed again included, apart from the failed operation and its deadline. The next gesture, or a release, waits
 * for it; what it doesn't get through stays owed, so the next gesture sends it again first and fails if it fails
 * again. A gesture that lifted nothing leaves what it owes to the next gesture.
 */
export const restore = <E>(
  state: State,
  events: ReadonlyArray<Adapter.InputEvent>,
  dispatch: (events: ReadonlyArray<Adapter.InputEvent>) => Effect.Effect<void, E>
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (Option.isNone(state.broken) || !events.some((event) => lifts.has(event))) return Effect.void
    const owed = state.broken.value.release
    const handover: Handover = { settled: false, finished: false, done: Deferred.makeUnsafe<void>(), afterwards: [] }
    state.cleanups.push(handover)
    // Built when it runs, from the input state then
    return Effect.suspend(() => {
      const live = stillOwed(state, owed)
      if (live.length === 0 && owed.length > 0) {
        handover.settled = true
        return Effect.void
      }
      const sent = owedEvents(state, live)
      return dispatch(sent).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) || isAcknowledged(sent)) {
              handover.settled = true
              clearOwed(state, owed)
            } else clearAnswered(state, live, sent)
          })
        )
      )
    }).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => {
        handover.finished = true
        Deferred.doneUnsafe(handover.done, Effect.void)
      })),
      Operation.detached,
      Effect.forkDetach,
      Effect.asVoid
    )
  })

/**
 * A release that failed: what the page is owed is kept, and the release is added after it. Where nothing is owed,
 * the page's input isn't broken.
 */
export const owe = (state: State, description: string, release: ReadonlyArray<Owed>): void => {
  if (release.length === 0) return
  state.broken = Option.isSome(state.broken)
    ? Option.some({ ...state.broken.value, release: [...state.broken.value.release, ...release] })
    : Option.some({ description, release })
}

export interface Handover {
  settled: boolean
  finished: boolean
  readonly done: Deferred.Deferred<void>
  readonly afterwards: Array<() => void>
  readonly owed?: ReadonlyArray<Owed> | undefined
}

const handovers = new WeakMap<ReadonlyArray<Adapter.InputEvent>, Handover>()
const acknowledgedEvents = new WeakSet<ReadonlyArray<Adapter.InputEvent>>()

/**
 * Records that the browser accepted every event in `events` before a post-dispatch delivery wait failed or was
 * interrupted: `dispatchInput` calls this only on a post-dispatch delivery failure or interruption (never when
 * `dispatchInput` succeeds), so only presses or lifts still open at the end of `events` stay owed.
 */
export const acknowledged = (events: ReadonlyArray<Adapter.InputEvent>): void => {
  acknowledgedEvents.add(events)
}

/** Whether the browser accepted every event in `events` before any later failure. */
export const isAcknowledged = (events: ReadonlyArray<Adapter.InputEvent>): boolean => acknowledgedEvents.has(events)

const eventsRun = new WeakMap<ReadonlyArray<Adapter.InputEvent>, number>()

/**
 * Records that the browser refused `events` at the event at `index`, and ran only the ones before it: what a later
 * event presses never went down, so it is owed no release.
 */
export const stoppedAt = (events: ReadonlyArray<Adapter.InputEvent>, index: number): void => {
  eventsRun.set(events, index)
}

const eventsReached = new WeakMap<ReadonlyArray<Adapter.InputEvent>, number>()

/**
 * Records that the adapter has so far sent the first `count` of `events`, and no press or key after them: where the
 * dispatch then fails or is cut short unanswered, what a later event presses is owed no release. A press counts once
 * it is written, a key once its command is handed to the protocol client. An adapter that says nothing is taken to
 * have sent them all.
 */
export const reached = (events: ReadonlyArray<Adapter.InputEvent>, count: number): void => {
  eventsReached.set(events, count)
}

const eventsAnswered = new WeakMap<ReadonlyArray<Adapter.InputEvent>, number>()

/**
 * Records that the browser answered the first `count` of `events`, or that the adapter counts them as done: what they
 * released is owed no release again, after a gesture or a held input's release. The one sent and not answered may or
 * may not have run. An adapter that says nothing is taken to have had no answer to any of them.
 */
export const answered = (events: ReadonlyArray<Adapter.InputEvent>, count: number): void => {
  eventsAnswered.set(events, count)
}

const holders = new WeakMap<ReadonlyArray<Adapter.InputEvent>, Holder>()

/** Records the iframe the button events of `events` go to. The first recorded for them stands. */
export const heldBy = (events: ReadonlyArray<Adapter.InputEvent>, holder: Holder): void => {
  if (!holders.has(events)) holders.set(events, holder)
}

const keysRunWithoutFrame = new WeakMap<ReadonlyArray<Adapter.InputEvent>, ReadonlyArray<Adapter.InputEvent>>()

/**
 * Records that the frame the pointer input of `events` went to detached or crashed under it, taking with it what that
 * input held, so no release of it is owed, however the dispatch ends, by a gesture or a held input. `keys` is the key
 * events the browser accepted, which the adapter goes on adding to as it sends the rest: what they leave pressed or
 * lifted is still owed, as is a held key's release that isn't among them.
 */
export const frameTookPointer = (
  events: ReadonlyArray<Adapter.InputEvent>,
  keys: ReadonlyArray<Adapter.InputEvent>
): void => {
  keysRunWithoutFrame.set(events, keys)
}

/**
 * Drops what {@link frameTookPointer}, {@link reached}, {@link answered} and {@link heldBy} recorded for `events` by
 * an earlier dispatch of them.
 */
export const forgetDispatch = (events: ReadonlyArray<Adapter.InputEvent>): void => {
  keysRunWithoutFrame.delete(events)
  eventsReached.delete(events)
  eventsAnswered.delete(events)
  holders.delete(events)
}

/**
 * An adapter that owes the release of what a gesture's events pressed, because the dispatch failed or was cut short,
 * says so with the events array it was given, until it knows the outcome. Until `settled`, the release is
 * uncertain: the caller's accounting records it, and `settled` clears that record. This way a release that
 * finishes after the caller has accounted for the gesture is neither lost nor sent twice. When the adapter knows
 * the exact releases still open (such as the current pair of a multi-click sequence), it passes `owed` so unsettled
 * accounting records those rather than reconstructing from the full `events` array.
 */
export const handOver = (events: ReadonlyArray<Adapter.InputEvent>, owed?: ReadonlyArray<Owed>): void => {
  handovers.set(events, {
    settled: false,
    finished: false,
    done: Deferred.makeUnsafe<void>(),
    afterwards: [],
    ...(owed === undefined ? {} : { owed })
  })
}

/** The adapter's release of a gesture handed over has ended, whether or not it settled it. */
export const finished = (events: ReadonlyArray<Adapter.InputEvent>): void => {
  const handover = handovers.get(events)
  if (handover === undefined || handover.finished) return
  handover.finished = true
  // What it left unsettled is recorded before a waiter on it resumes
  for (const record of handover.afterwards) record()
  Deferred.doneUnsafe(handover.done, Effect.void)
}

/** The adapter's release of a gesture handed over was accepted by the browser. */
export const settled = (events: ReadonlyArray<Adapter.InputEvent>): void => {
  const handover = handovers.get(events)
  if (handover !== undefined) handover.settled = true
}

const recordUnsettled = (
  state: State,
  description: string,
  events: ReadonlyArray<Adapter.InputEvent>,
  handover: Handover | undefined
): void => {
  if (handover?.owed !== undefined) {
    owe(state, description, handover.owed)
    return
  }
  const sent = eventsReached.get(events) ?? events.length
  const done = eventsAnswered.get(events)
  if (done === undefined) return record(state, description, events.slice(0, sent), holders.get(events))
  recordAcknowledged(
    state,
    description,
    events.slice(0, done),
    holders.get(events),
    sent > done ? events[done] : undefined
  )
}

/**
 * After a gesture's dispatch failed: records the release of what it may have left pressed, the buttons and keys
 * its sent events press that weren't already held, a button with the iframe it was pressed in, so the next gesture
 * sends it first. `buttons` and `keys` stay as observed: this is protocol uncertainty, not input seen held. Keeps an
 * earlier failure's release, which comes first.
 */
export const uncertain = (state: State, description: string, events: ReadonlyArray<Adapter.InputEvent>): void => {
  const handover = handovers.get(events)
  if (handover?.settled === true) return
  // The adapter's own release is still in flight: the next gesture waits for it, and what it leaves unsettled is
  // recorded when it ends, so a release that lands is never recorded, and one that fails is
  if (handover !== undefined && !handover.finished) {
    state.cleanups.push(handover)
    handover.afterwards.push(() => {
      if (!handover.settled) recordUnsettled(state, description, events, handover)
    })
    return
  }
  const keys = keysRunWithoutFrame.get(events)
  if (keys !== undefined) {
    recordAcknowledged(state, description, keys, holders.get(events))
    return
  }
  if (acknowledgedEvents.has(events)) {
    recordAcknowledged(state, description, events, holders.get(events))
    return
  }
  const run = eventsRun.get(events)
  if (run !== undefined) {
    recordAcknowledged(state, description, events.slice(0, run), holders.get(events))
    return
  }
  recordUnsettled(state, description, events, handover)
}

/**
 * What is owed after the browser answered `events`, and `unanswered`, sent after them, may or may not have run: it
 * leaves the most owed, so what it presses or lifts is owed, and what it releases or presses again still is.
 */
const recordAcknowledged = (
  state: State,
  description: string,
  events: ReadonlyArray<Adapter.InputEvent>,
  holder: Holder | undefined,
  unanswered?: Adapter.InputEvent | undefined
): void => {
  const release: Array<Owed> = []
  const lifted: Array<Adapter.InputEvent & { readonly _tag: "Key" }> = []
  const wasLifted = new Set<string>()
  const held: ReadonlySet<string> = state.buttons
  for (const event of unanswered === undefined ? events : [...events, unanswered]) {
    const ran = event !== unanswered
    if (event._tag === "Mouse" && event.button !== "none") {
      if (event.type === "down") {
        if (held.has(event.button) || release.some((each) => each._tag === "Mouse" && each.button === event.button)) {
          continue
        }
        release.push(owedRelease(event, event.button, holder))
      } else if (event.type === "up" && ran) {
        const index = release.findIndex((each) => each._tag === "Mouse" && each.button === event.button)
        if (index >= 0) release.splice(index, 1)
      }
    } else if (event._tag === "Key") {
      if (event.type === "up") {
        const index = release.findIndex((each) => each._tag === "Key" && each.code === event.code)
        if (index >= 0) {
          if (ran) release.splice(index, 1)
        } else if (lifts.has(event) || wasLifted.has(event.code)) {
          wasLifted.add(event.code)
          if (!lifted.some((each) => each.code === event.code)) lifted.push(event)
        }
      } else {
        const liftedIndex = lifted.findIndex((each) => each.code === event.code)
        if (liftedIndex >= 0) {
          if (ran) lifted.splice(liftedIndex, 1)
        } else if (
          !state.keys.some((each) => each.code === event.code) &&
          !release.some((each) => each._tag === "Key" && each.code === event.code)
        ) {
          release.push({ _tag: "Key", type: "up", key: event.key, code: event.code })
        }
      }
    }
  }
  const pressAgain = lifted.reverse().map((event): Owed => ({
    _tag: "Key",
    type: "down",
    key: event.key,
    code: event.code
  }))
  if (release.length === 0 && pressAgain.length === 0) return
  const earlier = Option.isSome(state.broken) ? state.broken.value.release : []
  state.broken = Option.some({
    description: Option.isSome(state.broken) ? state.broken.value.description : description,
    release: [...earlier, ...release.reverse(), ...pressAgain]
  })
}

const record = (
  state: State,
  description: string,
  events: ReadonlyArray<Adapter.InputEvent>,
  holder: Holder | undefined
): void => {
  const release: Array<Owed> = []
  // Held modifier keys the gesture lifted, which it may not have pressed again
  const lifted: Array<Adapter.InputEvent & { readonly _tag: "Key" }> = []
  const held: ReadonlySet<string> = state.buttons
  const buttonsSeen = new Set<string>()
  const keysSeen = new Set<string>()
  for (const event of events) {
    if (event._tag === "Mouse" && event.type === "down" && event.button !== "none") {
      if (held.has(event.button) || buttonsSeen.has(event.button)) continue
      buttonsSeen.add(event.button)
      release.push(owedRelease(event, event.button, holder))
    } else if (event._tag === "Key" && lifts.has(event)) {
      if (!lifted.some((each) => each.code === event.code)) lifted.push(event)
    } else if (event._tag === "Key" && event.type === "down") {
      if (state.keys.some((held) => held.code === event.code) || keysSeen.has(event.code)) continue
      keysSeen.add(event.code)
      release.push({ _tag: "Key", type: "up", key: event.key, code: event.code })
    }
  }
  // Pressed again after what the gesture pressed is released, the first lifted last, as the gesture does
  const pressAgain = lifted.reverse().map((event): Owed => ({
    _tag: "Key",
    type: "down",
    key: event.key,
    code: event.code
  }))
  if (release.length === 0 && pressAgain.length === 0) return
  const earlier = Option.isSome(state.broken) ? state.broken.value.release : []
  state.broken = Option.some({
    description: Option.isSome(state.broken) ? state.broken.value.description : description,
    release: [...earlier, ...release.reverse(), ...pressAgain]
  })
}

/**
 * A held key released: a failed gesture's pending press of it again, which would leave it down, is dropped from
 * what the next gesture sends first. The other events owed are built when sent, without its flag.
 */
export const released = (state: State, definition: Keys.Definition): void => {
  if (Option.isNone(state.broken)) return
  const broken = state.broken.value
  const release = broken.release.filter((event) =>
    !(event._tag === "Key" && event.type === "down" && event.code === definition.code)
  )
  state.broken = release.length === 0 ? Option.none() : Option.some({ ...broken, release })
}

const bits: Readonly<Record<Mouse.Button, number>> = { left: 1, right: 2, middle: 4, back: 8, forward: 16 }

const sameModifiers = (a: Adapter.Modifiers, b: Adapter.Modifiers): boolean =>
  a.alt === b.alt && a.control === b.control && a.meta === b.meta && a.shift === b.shift

/**
 * One move followed by one or more press/release pairs at the same point, with the same button and modifiers and
 * no other buttons held or modifier transitions.
 */
export const singleClick = (events: ReadonlyArray<Adapter.InputEvent>) => {
  if (events.length < 3 || events.length % 2 === 0) return undefined
  const move = events[0]
  const firstDown = events[1]
  if (
    move?._tag !== "Mouse" || firstDown?._tag !== "Mouse" ||
    move.type !== "move" || move.buttons !== 0 || move.button !== "none" || move.clickCount !== 0 ||
    firstDown.type !== "down" || firstDown.button === "none"
  ) return undefined
  const button = firstDown.button
  const mask = bits[button]
  const pairs: Array<
    readonly [
      Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }>,
      Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }>
    ]
  > = []
  for (let index = 1; index < events.length; index += 2) {
    const count = (index + 1) / 2
    const down = events[index]
    const up = events[index + 1]
    if (
      down?._tag !== "Mouse" || up?._tag !== "Mouse" ||
      down.type !== "down" || down.button !== button || down.buttons !== mask || down.clickCount !== count ||
      down.x !== move.x || down.y !== move.y || !sameModifiers(down.modifiers, move.modifiers) ||
      up.type !== "up" || up.button !== button || up.buttons !== 0 || up.clickCount !== count ||
      up.x !== move.x || up.y !== move.y || !sameModifiers(up.modifiers, move.modifiers)
    ) return undefined
    pairs.push([down, up] as const)
  }
  return { move, pairs } as const
}

/** The modifier flags of what is held, with `extra`. */
export const modifiers = (
  state: State,
  extra: ReadonlyArray<Keyboard.Modifier> = []
): Adapter.Modifiers => {
  const held = new Set<Keyboard.Modifier>(extra)
  for (const key of state.keys) {
    const modifier = Keys.modifierOf(key.key)
    if (modifier !== undefined) held.add(modifier)
  }
  return { alt: held.has("Alt"), control: held.has("Control"), meta: held.has("Meta"), shift: held.has("Shift") }
}

/** The buttons held, as `MouseEvent.buttons` counts them, with `extra`. */
export const buttons = (state: State, extra?: Mouse.Button): number => {
  let mask = 0
  for (const button of state.buttons) mask |= bits[button]
  return extra === undefined ? mask : mask | bits[extra]
}

/** The modifier flags of a gesture: what is held, or exactly `wanted` when it names a list. */
export const gestureModifiers = (
  state: State,
  wanted: ReadonlyArray<Keyboard.Modifier> | undefined
): Adapter.Modifiers => wanted === undefined ? modifiers(state) : modifiers({ ...state, keys: [] }, wanted)

/** Whether a gesture has any modifier: what a backend without `input.pointerModifiers` can't carry. */
export const anyModifier = (state: State, wanted?: ReadonlyArray<Keyboard.Modifier> | undefined): boolean => {
  const flags = gestureModifiers(state, wanted)
  return flags.alt || flags.control || flags.meta || flags.shift
}

/**
 * The keys held during a gesture: those held, less the modifier keys a list of modifiers leaves out, with the
 * listed modifiers not held, which are the left-hand keys, added in the list's order.
 */
export const gestureKeys = (
  state: State,
  wanted: ReadonlyArray<Keyboard.Modifier> | undefined,
  extra: ReadonlyArray<Keyboard.Modifier> = []
): Array<Keys.Definition> => {
  const kept = state.keys.filter((held) => {
    const modifier = Keys.modifierOf(held.key)
    return wanted === undefined || modifier === undefined || wanted.includes(modifier) || extra.includes(modifier)
  })
  const added: Array<Keys.Definition> = []
  for (const modifier of [...(wanted ?? []), ...extra]) {
    if (![...kept, ...added].some((held) => held.key === modifier)) added.push(Keys.modifier(modifier))
  }
  return [...kept, ...added]
}

/**
 * One key event. A modifier key's keydown carries its own flag, as a real keyboard's does; its keyup carries only
 * the `flags` given, which hold it only if something else does. A keydown for a key whose `code` is already held is
 * a repeat.
 */
const key = (
  state: State,
  type: "down" | "up",
  definition: Keys.Definition,
  flags: Adapter.Modifiers,
  text?: string
): Adapter.InputEvent => {
  const modifier = Keys.modifierOf(definition.key)
  return {
    _tag: "Key",
    type,
    key: definition.key,
    code: definition.code,
    text: type === "down" && text !== undefined ? Option.some(text) : Option.none(),
    modifiers: type === "down" && modifier !== undefined ? { ...flags, [modifier.toLowerCase()]: true } : flags,
    autoRepeat: type === "down" && definition.code !== "" &&
      state.keys.some((held) => held.code === definition.code)
  }
}

/** The keyups that lift a held modifier for a gesture, which a failed gesture's accounting presses again. */
const lifts = new WeakSet<Adapter.InputEvent>()

/** The keys that put a gesture's modifiers back after it. */
const restorations = new WeakSet<Adapter.InputEvent>()

/** Whether an event releases a key that an earlier one of `events` pressed. */
const releasesPressed = (
  event: Adapter.InputEvent,
  index: number,
  events: ReadonlyArray<Adapter.InputEvent>
): boolean =>
  event._tag === "Key" && event.type === "up" &&
  events.slice(0, index).some((each) =>
    each._tag === "Key" && each.type === "down" && each.key === event.key && each.code === event.code
  )

/**
 * The event by which a gesture's own input is delivered: the last that neither puts the keyboard back after it nor
 * releases a key that the gesture pressed. A page takes a key at its key down, where its handler may close the page
 * before the release is sent. A release sent alone, as a held key's is, is its own.
 */
export const finalEvent = (events: ReadonlyArray<Adapter.InputEvent>): Adapter.InputEvent | undefined =>
  events.findLast((event, index) => !restorations.has(event) && !releasesPressed(event, index, events))

/**
 * The events to send before a gesture and after it for its modifiers, and its flags: with `wanted` a list, the held
 * modifier keys it leaves out are released, the last pressed first, and pressed again after; the listed modifiers
 * not held are pressed, and released after. `extra` adds modifiers to either, as a layout's Shift does.
 */
const withModifiers = (
  state: State,
  wanted: ReadonlyArray<Keyboard.Modifier> | undefined,
  extra: ReadonlyArray<Keyboard.Modifier> = []
) => {
  const kept = gestureKeys(state, wanted, extra)
  const lifted: Array<Keys.Definition> = []
  for (const held of [...state.keys].reverse()) {
    if (!kept.includes(held) && !lifted.some((each) => each.code === held.code)) lifted.push(held)
  }
  const added = kept.filter((each) => !state.keys.includes(each))
  // The keys the page holds as each event is built
  let keys = [...state.keys]
  const at = (): State => ({ ...state, keys })
  const before: Array<Adapter.InputEvent> = []
  const after: Array<Adapter.InputEvent> = []
  for (const held of lifted) {
    keys = keys.filter((each) => each.code !== held.code)
    const event = key(at(), "up", held, modifiers(at()))
    lifts.add(event)
    before.push(event)
  }
  for (const definition of added) {
    before.push(key(at(), "down", definition, modifiers(at())))
    keys = [...keys, definition]
  }
  const flags = modifiers(at())
  const during: State = at()
  for (const definition of [...added].reverse()) {
    keys = keys.filter((each) => each !== definition)
    after.push(key(at(), "up", definition, modifiers(at())))
  }
  for (const held of [...lifted].reverse()) {
    after.push(key(at(), "down", held, modifiers(at())))
    keys = [...keys, held]
  }
  for (const event of after) restorations.add(event)
  return { before, after, flags, during }
}

/** The text a key inserts: none with Control, Alt or Meta, which make it a shortcut. */
const textOf = (definition: Keys.Definition, flags: Adapter.Modifiers) =>
  flags.control || flags.alt || flags.meta ? undefined : definition.text

/** One key pressed and released, with modifiers; Shift turns `a` into `A` on the layout. */
export const press = (
  state: State,
  definition: Keys.Definition,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined,
  layout: Keyboard.Layout = "us"
): Array<Adapter.InputEvent> => {
  const { after, before, during, flags } = withModifiers(state, wanted)
  const pressed = flags.shift ? Keys.withShift(definition, layout) : definition
  return [
    ...before,
    // Repeats read the keys held during the gesture: a key it just lifted is pressed afresh
    key(during, "down", pressed, flags, textOf(pressed, flags)),
    key(during, "up", pressed, flags),
    ...after
  ]
}

/**
 * A key or a character typed on a layout: each stroke with the Shift its layout holds for it, and
 * AltGr pressed around it as a key of its own, with the caller's modifiers; `undefined` for what isn't a key.
 */
export const type = (
  state: State,
  typed: string,
  layout: Keyboard.Layout,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined
): Array<Adapter.InputEvent> | undefined => {
  const strokes = Keys.strokes(typed, layout)
  if (strokes === undefined) return undefined
  return strokes.flatMap((stroke) => {
    const { after, before, during, flags } = withModifiers(state, wanted, stroke.shift ? ["Shift"] : [])
    // A layout's own Shift already made the character: the caller's turns an unshifted one, as `press` does
    const pressed = flags.shift && !stroke.shift ? Keys.withShift(stroke.definition, layout) : stroke.definition
    return [
      ...before,
      ...(stroke.altGraph ? [key(during, "down", Keys.altGraph, flags)] : []),
      key(during, "down", pressed, flags, textOf(pressed, flags)),
      key(during, "up", pressed, flags),
      ...(stroke.altGraph ? [key(during, "up", Keys.altGraph, flags)] : []),
      ...after
    ]
  })
}

/** A key held down, for `keyboard.hold`. */
export const keyDown = (state: State, definition: Keys.Definition): Adapter.InputEvent =>
  key(state, "down", definition, modifiers(state), textOf(definition, modifiers(state)))

/**
 * A held key released: one hold of it, as the release takes one entry from `keys`, so another hold of the same key
 * keeps its modifier's flag.
 */
export const keyUp = (state: State, definition: Keys.Definition): Adapter.InputEvent => {
  const index = state.keys.indexOf(definition)
  const keys = index < 0 ? state.keys : [...state.keys.slice(0, index), ...state.keys.slice(index + 1)]
  return key(state, "up", definition, modifiers({ ...state, keys }))
}

type Point = { readonly x: number; readonly y: number }

const mouse = (
  type: "move" | "down" | "up",
  point: Point,
  button: "none" | Mouse.Button,
  clickCount: number,
  flags: Adapter.Modifiers,
  held: number
): Extract<Adapter.InputEvent, { readonly _tag: "Mouse" }> => ({
  _tag: "Mouse",
  type,
  x: point.x,
  y: point.y,
  button,
  clickCount,
  modifiers: flags,
  buttons: held
})

/** Moves from the pointer's position to `to`, in `steps` events, the last at `to`. */
const path = (from: Point, to: Point, steps: number): Array<Point> =>
  Array.from({ length: Math.max(1, steps) }, (_, index) => {
    // The last is `to` itself: `from + (to - from)` can round to a neighbor, and a release is matched to it
    if (index + 1 >= steps) return to
    const share = (index + 1) / steps
    return { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share }
  })

export const move = (
  state: State,
  to: Point,
  steps: number,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined
): Array<Adapter.InputEvent> => {
  const { after, before, flags } = withModifiers(state, wanted)
  return [
    ...before,
    ...path(state.position, to, steps).map((point) => mouse("move", point, "none", 0, flags, buttons(state))),
    ...after
  ]
}

/** A move to `point` in `steps` events, then `clickCount` clicks there, the n-th with `clickCount: n`. */
export const click = (
  state: State,
  point: Point,
  button: Mouse.Button,
  clickCount: number,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined,
  steps = 1
): Array<Adapter.InputEvent> => {
  const { after, before, flags } = withModifiers(state, wanted)
  const events = [
    ...before,
    ...path(state.position, point, steps).map((each) => mouse("move", each, "none", 0, flags, buttons(state)))
  ]
  for (let count = 1; count <= clickCount; count++) {
    events.push(mouse("down", point, button, count, flags, buttons(state, button)))
    events.push(mouse("up", point, button, count, flags, buttons(state)))
  }
  return [...events, ...after]
}

/** A press at `from`, `steps` moves with the button held, and the release at `to`, in one dispatch. */
export const drag = (
  state: State,
  from: Point,
  to: Point,
  steps: number,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined
): Array<Adapter.InputEvent> => {
  const { after, before, flags } = withModifiers(state, wanted)
  const held = buttons(state, "left")
  return [
    ...before,
    mouse("move", from, "none", 0, flags, buttons(state)),
    mouse("down", from, "left", 1, flags, held),
    ...path(from, to, steps).map((point) => mouse("move", point, "none", 0, flags, held)),
    mouse("up", to, "left", 1, flags, buttons(state)),
    ...after
  ]
}

/** A touch at `point`: start and end. */
export const tap = (
  state: State,
  point: Point,
  wanted?: ReadonlyArray<Keyboard.Modifier> | undefined
): Array<Adapter.InputEvent> => {
  const { after, before, flags } = withModifiers(state, wanted)
  const points = [{ x: point.x, y: point.y, id: 0 }]
  return [
    ...before,
    { _tag: "Touch", type: "start", points, modifiers: flags },
    { _tag: "Touch", type: "end", points, modifiers: flags },
    ...after
  ]
}

/** A button pressed at the pointer and held. */
export const buttonDown = (state: State, button: Mouse.Button): Adapter.InputEvent =>
  mouse("down", state.position, button, 1, modifiers(state), buttons(state, button))

/** A held button released at the pointer. */
export const buttonUp = (state: State, button: Mouse.Button): Adapter.InputEvent => {
  const rest = new Set(state.buttons)
  rest.delete(button)
  return {
    ...mouse("up", state.position, button, 1, modifiers(state), buttons({ ...state, buttons: rest })),
    inPlace: true
  }
}

/** A wheel at the pointer. */
export const wheel = (state: State, delta: Point): Adapter.InputEvent => ({
  _tag: "Wheel",
  x: state.position.x,
  y: state.position.y,
  deltaX: delta.x,
  deltaY: delta.y,
  modifiers: modifiers(state)
})
