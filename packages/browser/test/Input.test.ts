/**
 * A page's input state after a release failed (QUIRKS.md, Q84): the next gesture sends that release again first,
 * and the page's input is known again once it gets through.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Reason } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Input from "../src/internal/input.ts"
import * as Keys from "../src/internal/keys.ts"
import * as Operation from "../src/internal/operation.ts"

const release: ReadonlyArray<Adapter.InputEvent> = [{
  _tag: "Mouse",
  type: "up",
  x: 10,
  y: 20,
  button: "left",
  clickCount: 1,
  modifiers: { alt: false, control: false, meta: false, shift: false },
  buttons: 0,
  inPlace: true
}]

const broken = (): Input.State => {
  const state = Input.make()
  state.broken = Option.some({ description: "mouse.up: the page didn't answer", release: Input.owing(release) })
  return state
}

describe("Input.recover", () => {
  it.effect("sends nothing when the page's input state is known", () =>
    Effect.gen(function*() {
      const sent: Array<ReadonlyArray<Adapter.InputEvent>> = []
      const unknown = yield* Input.recover(Input.make(), (events) => Effect.sync(() => void sent.push(events)))
      assert.isTrue(Option.isNone(unknown))
      assert.deepStrictEqual(sent, [])
    }))

  it.effect("sends the failed release again, and forgets the failure once it gets through", () =>
    Effect.gen(function*() {
      const state = broken()
      const sent: Array<ReadonlyArray<Adapter.InputEvent>> = []
      const unknown = yield* Input.recover(state, (events) => Effect.sync(() => void sent.push(events)))
      assert.isTrue(Option.isNone(unknown))
      assert.deepStrictEqual(sent, [release])
      assert.isTrue(Option.isNone(state.broken))
    }))

  for (const succeeds of [true, false]) {
    it.effect(`reports ${succeeds ? "completed" : "failed"} cleanup after retrying a held release`, () =>
      Effect.gen(function*() {
        const state = broken()
        const diagnostics = yield* Effect.gen(function*() {
          const unknown = yield* Input.recover(state, () => succeeds ? Effect.void : Effect.fail("refused"))
          assert.strictEqual(Option.isNone(unknown), succeeds)
          const record = yield* Operation.record
          return Operation.diagnostics(record.id)
        }).pipe(Operation.named("Locator.click"))
        assert.strictEqual(diagnostics.cleanup._tag, succeeds ? "Completed" : "Failed")
        if (diagnostics.cleanup._tag === "Failed") assert.isTrue(diagnostics.cleanup.cause.length > 0)
      }))
  }

  it.effect("keeps failed cleanup when later recovery succeeds, without changing earlier snapshots", () =>
    Effect.gen(function*() {
      yield* Effect.gen(function*() {
        const record = yield* Operation.record
        const before = record.diagnostics()
        yield* Input.recover(broken(), () => Effect.fail("release refused"))
        const failed = record.diagnostics()
        yield* Input.recover(broken(), () => Effect.void)
        assert.strictEqual(before.cleanup._tag, "NotNeeded")
        assert.strictEqual(failed.cleanup._tag, "Failed")
        assert.deepStrictEqual(record.diagnostics().cleanup, failed.cleanup)
      }).pipe(Operation.named("recover twice"))
    }))

  it.effect("says why the state is still unknown when the release fails again", () =>
    Effect.gen(function*() {
      const state = broken()
      const unknown = yield* Input.recover(state, () => Effect.fail("refused"))
      assert.deepStrictEqual(unknown, Option.some("mouse.up: the page didn't answer"))
      assert.isTrue(Option.isSome(state.broken))
    }))
})

describe("Input.singleClick", () => {
  const click = (count = 1) => Input.click(Input.make(), { x: 10, y: 20 }, "left", count)

  it("recognizes plain click sequences of one, two, or three clicks at the same point", () => {
    for (const count of [1, 2, 3] as const) {
      assert.isDefined(Input.singleClick(click(count)))
    }
    const heldModifier = Input.make()
    heldModifier.keys.push(Keys.modifier("Shift"))
    assert.isDefined(Input.singleClick(Input.click(heldModifier, { x: 10, y: 20 }, "right", 2)))
  })

  it("rejects held buttons, modifier transitions, stepped moves, moved points, and mismatched buttons or counts", () => {
    const held = Input.make()
    held.buttons.add("right")
    const doubleClick = click(2)
    for (
      const gesture of [
        Input.click(held, { x: 10, y: 20 }, "left", 1),
        Input.click(held, { x: 10, y: 20 }, "left", 2),
        Input.click(Input.make(), { x: 10, y: 20 }, "left", 1, ["Shift"]),
        Input.click(Input.make(), { x: 10, y: 20 }, "left", 2, ["Shift"]),
        Input.click(Input.make(), { x: 10, y: 20 }, "left", 1, [], 2),
        Input.click(Input.make(), { x: 10, y: 20 }, "left", 2, [], 2),
        click().map((event, index) => index === 2 && event._tag === "Mouse" ? { ...event, x: 50 } : event),
        doubleClick.map((event, index) => index === 3 && event._tag === "Mouse" ? { ...event, x: 50 } : event),
        doubleClick.map((event, index) => index === 4 && event._tag === "Mouse" ? { ...event, y: 50 } : event),
        doubleClick.map((event, index) =>
          index === 3 && event._tag === "Mouse" ? { ...event, button: "right" as const, buttons: 2 } : event
        ),
        doubleClick.map((event, index) =>
          index === 4 && event._tag === "Mouse" ? { ...event, button: "right" as const } : event
        ),
        doubleClick.map((event, index) => index === 3 && event._tag === "Mouse" ? { ...event, clickCount: 1 } : event),
        doubleClick.map((event, index) => index === 4 && event._tag === "Mouse" ? { ...event, clickCount: 3 } : event),
        doubleClick.map((event, index) =>
          index === 4 && event._tag === "Mouse"
            ? { ...event, modifiers: { ...event.modifiers, shift: true } }
            : event
        ),
        doubleClick.slice(0, 4)
      ]
    ) assert.isUndefined(Input.singleClick(gesture))
  })
})

describe("Input.click", () => {
  const presses = (events: ReadonlyArray<Adapter.InputEvent>) =>
    events.flatMap((event) =>
      event._tag === "Mouse" ? [`${event.type} ${event.button} ${event.clickCount} ${event.buttons}`] : []
    )

  it("presses the back and forward buttons as MouseEvent.buttons counts them, 8 and 16", () => {
    assert.deepStrictEqual(presses(Input.click(Input.make(), { x: 10, y: 20 }, "back", 1)), [
      "move none 0 0",
      "down back 1 8",
      "up back 1 0"
    ])
    assert.deepStrictEqual(presses(Input.click(Input.make(), { x: 10, y: 20 }, "forward", 1)), [
      "move none 0 0",
      "down forward 1 16",
      "up forward 1 0"
    ])
    assert.isDefined(Input.singleClick(Input.click(Input.make(), { x: 10, y: 20 }, "back", 1)))
  })

  it("counts each press of a triple click", () => {
    assert.deepStrictEqual(presses(Input.click(Input.make(), { x: 10, y: 20 }, "left", 3)), [
      "move none 0 0",
      "down left 1 1",
      "up left 1 0",
      "down left 2 1",
      "up left 2 0",
      "down left 3 1",
      "up left 3 0"
    ])
  })

  it("moves in steps from the pointer's position before the press", () => {
    const state = Input.make()
    state.position = { x: 0, y: 0 }
    const events = Input.click(state, { x: 30, y: 60 }, "left", 1, [], 3)
    assert.deepStrictEqual(
      events.flatMap((event) => event._tag === "Mouse" ? [[event.type, event.x, event.y]] : []),
      [["move", 10, 20], ["move", 20, 40], ["move", 30, 60], ["down", 30, 60], ["up", 30, 60]]
    )
  })
})

describe("Input.uncertain", () => {
  const releases = (state: Input.State) =>
    Option.isSome(state.broken)
      ? state.broken.value.release.map((event) => event.type)
      : []

  it("releases the button a double click pressed, once, and leaves the observed state alone", () => {
    const state = Input.make()
    Input.uncertain(state, "Mouse.click", Input.click(state, { x: 1, y: 2 }, "left", 2))
    assert.deepStrictEqual(releases(state), ["up"])
    assert.strictEqual(state.buttons.size, 0)
  })

  it("releases a drag's button and the modifiers it pressed, the button first", () => {
    const state = Input.make()
    Input.uncertain(state, "Mouse.drag", Input.drag(state, { x: 1, y: 2 }, { x: 5, y: 6 }, 3, ["Shift"]))
    assert.deepStrictEqual(releases(state), ["up", "up"])
    const [first, second] = Option.getOrThrow(state.broken).release
    assert.strictEqual(first?._tag, "Mouse")
    assert.strictEqual(second?._tag, "Key")
  })

  it("moves to exactly the point it releases at, whatever the arithmetic on the way rounds to", () => {
    const from = { x: 978.4470745167855, y: 978.4470745167855 }
    const to = { x: 52.29107001384348, y: 52.29107001384348 }
    for (const steps of [1, 3]) {
      const moves = Input.drag(Input.make(), from, to, steps).filter((event) => event._tag === "Mouse")
      const [last, up] = moves.slice(-2)
      assert.deepStrictEqual({ x: last!.x, y: last!.y }, to)
      assert.deepStrictEqual({ x: up!.x, y: up!.y }, to)
    }
  })

  it("releases a pressed key, and not a button or key that was already held", () => {
    const state = Input.make()
    state.buttons.add("left")
    Input.uncertain(state, "Mouse.click", Input.click(state, { x: 1, y: 2 }, "left", 1))
    assert.isTrue(Option.isNone(state.broken))
    Input.uncertain(state, "Keyboard.press", Input.type(state, "a", "us")!)
    assert.deepStrictEqual(releases(state), ["up"])
  })

  it("records nothing for a gesture that presses nothing", () => {
    const state = Input.make()
    Input.uncertain(state, "Mouse.move", Input.move(state, { x: 3, y: 4 }, 2))
    assert.isTrue(Option.isNone(state.broken))
  })
})

describe("uncertain modifier releases", () => {
  it("clears the released modifier's flag", () => {
    const state = Input.make()
    const events = Input.type(state, "A", "us")!
    Input.uncertain(state, "Keyboard.press", events)
    const expected = events.filter((event) => event._tag === "Key" && event.type === "up")
    assert.deepStrictEqual(Input.owedEvents(state, Option.getOrThrow(state.broken).release), expected)
  })
})

describe("Input.stoppedAt", () => {
  const owed = (state: Input.State) =>
    Option.match(state.broken, {
      onNone: () => [],
      onSome: ({ release }) => release.map((each) => `${each._tag} ${each.type}`)
    })

  it("owes only the release of Shift for a click refused at its move", () => {
    const state = Input.make()
    const events = Input.click(state, { x: 3, y: 1500 }, "left", 1, ["Shift"])
    assert.deepStrictEqual(events.map((event) => event._tag), ["Key", "Mouse", "Mouse", "Mouse", "Key"])
    Input.stoppedAt(events, 1)
    Input.uncertain(state, "click", events)
    assert.deepStrictEqual(owed(state), ["Key up"])
  })

  it("owes the release of the button for a drag refused at its end", () => {
    const state = Input.make()
    const events = Input.drag(state, { x: 3, y: 4 }, { x: 3, y: 1500 }, 1)
    Input.stoppedAt(events, events.findIndex((event) => event._tag === "Mouse" && event.y === 1500))
    Input.uncertain(state, "drag", events)
    assert.deepStrictEqual(owed(state), ["Mouse up"])
  })
})

describe("Input handover settlement", () => {
  for (const before of [true, false]) {
    it(`keeps older pending releases when cleanup settles ${before ? "before" : "after"} accounting`, () => {
      const state = broken()
      const events = Input.click(state, { x: 3, y: 4 }, "left", 1)
      Input.handOver(events)
      if (before) {
        Input.settled(events)
        Input.finished(events)
      }
      Input.uncertain(state, "new click", events)
      if (!before) {
        Input.settled(events)
        Input.finished(events)
      }
      assert.deepStrictEqual(Option.getOrThrow(state.broken), {
        description: "mouse.up: the page didn't answer",
        release: Input.owing(release)
      })
    })
  }

  it("does not clear a later gesture's release of the same button", () => {
    const state = Input.make()
    const first = Input.click(state, { x: 3, y: 4 }, "left", 1)
    Input.handOver(first)
    Input.uncertain(state, "first click", first)
    const second = Input.click(state, { x: 3, y: 4 }, "left", 1)
    Input.uncertain(state, "second click", second)
    const later = Option.getOrThrow(state.broken).release[0]!
    Input.settled(first)
    Input.finished(first)
    assert.deepStrictEqual(Option.getOrThrow(state.broken).release, [later])
    Input.settled(first)
    Input.finished(first)
    assert.deepStrictEqual(Option.getOrThrow(state.broken).release, [later])
  })

  for (const finishedBefore of [false, true]) {
    it(`records explicit handover owed releases when unsettled cleanup finishes ${finishedBefore ? "before" : "after"} accounting`, () => {
      const state = Input.make()
      const events = Input.click(state, { x: 3, y: 4 }, "left", 2)
      const secondRelease = events[4]!
      const owed = Input.owing([secondRelease])
      Input.handOver(events, owed)
      if (finishedBefore) Input.finished(events)
      Input.uncertain(state, "dblclick", events)
      if (!finishedBefore) Input.finished(events)
      assert.deepStrictEqual(Option.getOrThrow(state.broken), {
        description: "dblclick",
        release: owed
      })
    })
  }
})

it.effect("keeps an in-flight cleanup when a recovery waiter is interrupted", () =>
  Effect.gen(function*() {
    const state = Input.make()
    const events = Input.click(state, { x: 3, y: 4 }, "left", 1)
    Input.handOver(events)
    Input.uncertain(state, "click", events)
    const first = yield* Input.recover(state, () => Effect.void).pipe(Effect.forkChild({ startImmediately: true }))
    assert.isUndefined(first.pollUnsafe())
    yield* Fiber.interrupt(first)
    const next = yield* Input.recover(state, () => Effect.void).pipe(Effect.forkChild({ startImmediately: true }))
    assert.isUndefined(next.pollUnsafe(), "the next gesture must still wait for the unfinished cleanup")
    Input.settled(events)
    Input.finished(events)
    yield* Fiber.join(next)
  }))

it.effect("records unfinished cleanup before waking recovery and reports the resend on its operation", () =>
  Effect.gen(function*() {
    const state = Input.make()
    const events = Input.click(state, { x: 3, y: 4 }, "left", 1)
    Input.handOver(events)
    Input.uncertain(state, "failed click", events)
    const sent: Array<Adapter.InputEvent> = []
    yield* Effect.gen(function*() {
      const operation = yield* Operation.record
      const waiting = yield* Input.recover(state, (release) =>
        Effect.sync(() => {
          sent.push(...release)
        })).pipe(
          Effect.forkChild({ startImmediately: true })
        )
      assert.isUndefined(waiting.pollUnsafe())
      Input.finished(events)
      yield* Fiber.join(waiting)
      assert.strictEqual(sent.length, 1)
      const press = events[1]
      assert(press?._tag === "Mouse")
      assert.deepStrictEqual(sent[0], { ...press, type: "up", buttons: 0, inPlace: true })
      assert.strictEqual(operation.diagnostics().cleanup._tag, "Completed")
      assert.isTrue(Option.isNone(state.broken))
      assert.strictEqual(state.cleanups.length, 0)
    }).pipe(Operation.named("Mouse.click"))
  }))

describe("Input key events", () => {
  const keys = (events: ReadonlyArray<Adapter.InputEvent> | undefined) =>
    (events ?? []).flatMap((event) =>
      event._tag === "Key" ? [`${event.type}:${event.key}:${event.modifiers.meta}:${event.autoRepeat}`] : []
    )

  it("keeps a held modifier's flag when pressing or typing that modifier", () => {
    const state = Input.make()
    const meta = Keys.definition("Meta")!
    state.keys.push(meta)
    const expected = ["down:Meta:true:true", "up:Meta:true:false"]
    assert.deepStrictEqual(keys(Input.press(state, meta)), expected)
    assert.deepStrictEqual(keys(Input.type(state, "Meta", "us")), expected)
  })

  it("keeps the modifier flag when one of two holds of the same named key releases", () => {
    const state = Input.make()
    const first = Keys.definition("Meta")!
    const second = Keys.definition("Meta")!
    state.keys.push(first, second)
    assert.deepStrictEqual(keys([Input.keyUp(state, second)]), ["up:Meta:true:false"])
    state.keys.splice(state.keys.indexOf(second), 1)
    assert.deepStrictEqual(keys([Input.keyUp(state, first)]), ["up:Meta:false:false"])
  })

  it("records a modifier keyup without its own flag and leaves an existing hold alone", () => {
    const state = Input.make()
    Input.uncertain(state, "Keyboard.press", Input.type(state, "Meta", "us")!)
    assert.deepStrictEqual(keys(Input.owedEvents(state, Option.getOrThrow(state.broken).release)), [
      "up:Meta:false:false"
    ])
    const held = Input.make()
    held.keys.push(Keys.definition("Meta")!)
    Input.uncertain(held, "Keyboard.press", Input.type(held, "Meta", "us")!)
    assert.isTrue(Option.isNone(held.broken))
  })

  it("gives a modifier's keydown its own flag and its keyup none, pressed, typed or held", () => {
    const state = Input.make()
    const meta = Keys.modifier("Meta")
    const expected = ["down:Meta:true:false", "up:Meta:false:false"]
    assert.deepStrictEqual(keys(Input.press(state, meta)), expected)
    assert.deepStrictEqual(keys(Input.type(state, "Meta", "us")), expected)
    assert.deepStrictEqual(keys([Input.keyDown(state, meta)]), [expected[0]])
    state.keys.push(meta)
    assert.deepStrictEqual(keys([Input.keyUp(state, meta)]), [expected[1]])
  })

  it("marks a keydown for a key already held as a repeat, and only that one", () => {
    const state = Input.make()
    const a = Keys.definition("a", "us")!
    assert.deepStrictEqual(keys([Input.keyDown(state, a)]), ["down:a:false:false"])
    state.keys.push(a)
    const repeat = ["down:a:false:true", "up:a:false:false"]
    assert.deepStrictEqual(keys(Input.press(state, a)), repeat)
    assert.deepStrictEqual(keys(Input.type(state, "a", "us")), repeat)
    assert.deepStrictEqual(keys([Input.keyDown(state, a)]), ["down:a:false:true"])
    assert.deepStrictEqual(keys(Input.press(state, Keys.definition("b", "us")!)), [
      "down:b:false:false",
      "up:b:false:false"
    ])
  })
})

describe("modifiers given to a gesture while modifiers are held", () => {
  const shiftLeft = () => Keys.definition("Shift")!
  const held = (...definitions: ReadonlyArray<Keys.Definition>) => {
    const state = Input.make()
    state.keys.push(...definitions)
    return state
  }
  const flags = (modifiers: Adapter.Modifiers) =>
    (["alt", "control", "meta", "shift"] as const).filter((name) => modifiers[name]).join("+")
  const shown = (events: ReadonlyArray<Adapter.InputEvent> | undefined) =>
    (events ?? []).map((event) =>
      event._tag === "Key"
        ? `${event.type}:${event.code}:${flags(event.modifiers)}`
        : event._tag === "Mouse"
        ? `mouse.${event.type}:${flags(event.modifiers)}`
        : event._tag
    )

  it("carries what is held when the gesture names no modifiers", () => {
    const state = held(shiftLeft())
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1)), [
      "mouse.move:shift",
      "mouse.down:shift",
      "mouse.up:shift"
    ])
    assert.isTrue(Input.anyModifier(state))
  })

  it("lifts a held modifier for a gesture with an empty list, and presses it again after", () => {
    const state = held(shiftLeft())
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1, [])), [
      "up:ShiftLeft:",
      "mouse.move:",
      "mouse.down:",
      "mouse.up:",
      "down:ShiftLeft:shift"
    ])
    assert.isFalse(Input.anyModifier(state, []))
    // The state is the caller's: building the gesture changes nothing in it
    assert.deepStrictEqual(state.keys, [shiftLeft()])
  })

  it("replaces a held modifier with the ones given, restoring the held one last", () => {
    const state = held(shiftLeft())
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1, ["Control"])), [
      "up:ShiftLeft:",
      "down:ControlLeft:control",
      "mouse.move:control",
      "mouse.down:control",
      "mouse.up:control",
      "up:ControlLeft:",
      "down:ShiftLeft:shift"
    ])
  })

  it("keeps a held modifier the list names, without sending its key", () => {
    const state = held(shiftLeft())
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1, ["Shift"])), [
      "mouse.move:shift",
      "mouse.down:shift",
      "mouse.up:shift"
    ])
  })

  it("lifts and restores a modifier by the side held", () => {
    const state = held(Keys.definition("ShiftRight")!)
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1, [])), [
      "up:ShiftRight:",
      "mouse.move:",
      "mouse.down:",
      "mouse.up:",
      "down:ShiftRight:shift"
    ])
  })

  it("leaves a held key that isn't a modifier alone", () => {
    const state = held(Keys.definition("a", "us")!, shiftLeft())
    assert.deepStrictEqual(shown(Input.click(state, { x: 1, y: 2 }, "left", 1, [])), [
      "up:ShiftLeft:",
      "mouse.move:",
      "mouse.down:",
      "mouse.up:",
      "down:ShiftLeft:shift"
    ])
  })

  it("types the unshifted character for a press with an empty list while Shift is held", () => {
    const state = held(shiftLeft())
    const events = Input.type(state, "a", "us", [])!
    assert.deepStrictEqual(shown(events), ["up:ShiftLeft:", "down:KeyA:", "up:KeyA:", "down:ShiftLeft:shift"])
    const typed = events.find((event) => event._tag === "Key" && event.type === "down" && event.code === "KeyA")
    assert.deepStrictEqual(typed?._tag === "Key" ? typed.text : undefined, Option.some("a"))
  })

  it("keeps the other held modifiers for a character its layout shifts, when the press names none", () => {
    const state = held(Keys.definition("Control")!)
    assert.deepStrictEqual(shown(Input.type(state, "A", "us")), [
      "down:ShiftLeft:control+shift",
      "down:KeyA:control+shift",
      "up:KeyA:control+shift",
      "up:ShiftLeft:control"
    ])
  })

  it("does not repeat a modifier key that the gesture just lifted", () => {
    const state = held(shiftLeft())
    for (const events of [Input.type(state, "Shift", "us", [])!, Input.press(state, shiftLeft(), [])]) {
      const pressed = events.find((event) => event._tag === "Key" && event.type === "down")
      assert.strictEqual(pressed?._tag === "Key" ? pressed.autoRepeat : undefined, false)
    }
  })

  it("keeps a character's layout Shift while replacing the caller's held modifiers", () => {
    const state = held(Keys.definition("Control")!)
    const events = Input.type(state, "A", "us", [])!
    assert.deepStrictEqual(shown(events), [
      "up:ControlLeft:",
      "down:ShiftLeft:shift",
      "down:KeyA:shift",
      "up:KeyA:shift",
      "up:ShiftLeft:",
      "down:ControlLeft:control"
    ])
    const typed = events.find((event) => event._tag === "Key" && event.code === "KeyA" && event.type === "down")
    assert.deepStrictEqual(typed?._tag === "Key" ? typed.text : undefined, Option.some("A"))
  })

  it("lifts and restores held modifiers for a hover, a drag and a tap", () => {
    const state = held(shiftLeft())
    for (
      const events of [
        Input.move(state, { x: 3, y: 4 }, 1, []),
        Input.drag(state, { x: 1, y: 2 }, { x: 5, y: 6 }, 1, []),
        Input.tap(state, { x: 1, y: 2 }, [])
      ]
    ) {
      const shownEvents = shown(events)
      assert.strictEqual(shownEvents[0], "up:ShiftLeft:")
      assert.strictEqual(shownEvents.at(-1), "down:ShiftLeft:shift")
      assert.isTrue(
        events.every((event) => event._tag === "Key" || ("modifiers" in event && !event.modifiers.shift))
      )
    }
  })

  it("records pressing a lifted modifier again when the gesture fails, after releasing what it pressed", () => {
    const state = held(shiftLeft())
    Input.uncertain(state, "Mouse.click", Input.click(state, { x: 1, y: 2 }, "left", 1, ["Control"]))
    assert.deepStrictEqual(shown(Input.owedEvents(state, Option.getOrThrow(state.broken).release)), [
      "mouse.up:control",
      "up:ControlLeft:",
      "down:ShiftLeft:shift"
    ])
    // A gesture's own release of a held key isn't a lift: nothing presses it again
    const plain = held(Keys.definition("Meta")!)
    Input.uncertain(plain, "Keyboard.press", Input.type(plain, "Meta", "us")!)
    assert.isTrue(Option.isNone(plain.broken))
  })

  it.effect("presses the lifted modifier again before the next gesture, or leaves the state unknown", () =>
    Effect.gen(function*() {
      const state = held(shiftLeft())
      Input.uncertain(state, "Mouse.click", Input.click(state, { x: 1, y: 2 }, "left", 1, []))
      const failing = yield* Input.recover(state, () => Effect.fail("refused"))
      assert.isTrue(Option.isSome(failing))
      const sent: Array<ReadonlyArray<Adapter.InputEvent>> = []
      const unknown = yield* Input.recover(state, (events) => Effect.sync(() => void sent.push(events)))
      assert.isTrue(Option.isNone(unknown))
      assert.deepStrictEqual(sent.map(shown), [["mouse.up:", "down:ShiftLeft:shift"]])
    }))

  it("forgets pressing a held key again once that key is released", () => {
    const state = held(shiftLeft())
    Input.uncertain(state, "Mouse.click", Input.click(state, { x: 1, y: 2 }, "left", 1, []))
    const [shift] = state.keys.splice(0, 1)
    Input.released(state, shift!)
    assert.deepStrictEqual(shown(Input.owedEvents(state, Option.getOrThrow(state.broken).release)), ["mouse.up:"])
  })
})

describe("restoring held modifiers after a partial dispatch", () => {
  for (const failure of ["rejected", "timeout", "release"] as const) {
    const failedRelease = failure === "release"
    it.effect(
      failedRelease
        ? "preserves a pending modifier restore when another held key's release fails"
        : `starts restoring a lifted modifier after ${failure} without waiting for another gesture`,
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const reached = yield* Deferred.make<void>()
          const physicalKeys = new Set<string>()
          let failGesture = false
          let refuseRestore = false
          let refuseRelease = false
          const rejected = () =>
            Effect.fail(
              new Adapter.AdapterError({
                reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "test rejection" })
              })
            )
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              dispatchInput: Effect.fnUntraced(function*(_page, events) {
                for (const event of events) {
                  if (event._tag === "Mouse" && failGesture) {
                    failGesture = false
                    if (failure === "timeout") {
                      yield* Deferred.succeed(reached, undefined)
                      return yield* Effect.never
                    }
                    return yield* rejected()
                  }
                  if (event._tag !== "Key") continue
                  if (event.code === "ShiftLeft" && event.type === "down" && refuseRestore) {
                    return yield* rejected()
                  }
                  if (event.code === "KeyX" && event.type === "up" && refuseRelease) {
                    refuseRelease = false
                    return yield* rejected()
                  }
                  if (event.type === "down") physicalKeys.add(event.code)
                  else physicalKeys.delete(event.code)
                }
              })
            })))
          )
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const other = yield* page.keyboard.hold("x")
            yield* page.keyboard.hold("Shift")
            failGesture = true
            refuseRestore = failedRelease
            const click = page.mouse.click({ x: 1, y: 2 }, { modifiers: [] }).pipe(
              Deadline.within("1 second"),
              Effect.result
            )
            const pending = yield* click.pipe(Effect.forkScoped)
            if (failure === "timeout") {
              yield* Deferred.await(reached)
              yield* TestClock.adjust("1 second")
            }
            const result = yield* Fiber.join(pending)
            assert.strictEqual(result._tag, "Failure")
            if (failure === "timeout" && result._tag === "Failure") assert.isTrue(Deadline.isTimeout(result.failure))
            const state = Handles.page(page).entry.inputState
            // A detached cleanup is allowed, but it must already have been started by the failed gesture.
            for (const cleanup of state.cleanups) yield* Deferred.await(cleanup.done)
            if (failedRelease) {
              refuseRelease = true
              yield* other.release
              refuseRestore = false
              yield* page.keyboard.press("b")
            }
            assert.isTrue(physicalKeys.has("ShiftLeft"), "the scoped Shift must be restored on the page")
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped)
    )
  }
})

describe("a held release during detached restoration", () => {
  for (const interruptRelease of [false, true]) {
    it.effect(
      interruptRelease
        ? "still releases the scoped key after its explicit release is interrupted waiting for restoration"
        : "bounds the next gesture while detached restoration has not answered",
      () =>
        Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
          const restoring = yield* Deferred.make<void>()
          const answered = yield* Deferred.make<void>()
          let shiftDown = false
          let failed = false
          const layer = BrowserImpl.layer((sink) =>
            Fake.connect([], {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
            })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
              ...adapter,
              dispatchInput: Effect.fnUntraced(function*(_page, events) {
                if (
                  failed &&
                  events.some((event) => event._tag === "Key" && event.type === "down" && event.code === "ShiftLeft")
                ) {
                  yield* Deferred.succeed(restoring, undefined)
                  yield* Deferred.await(answered)
                }
                for (const event of events) {
                  if (!failed && event._tag === "Mouse") {
                    failed = true
                    return yield* Effect.fail(
                      new Adapter.AdapterError({
                        reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "test rejection" })
                      })
                    )
                  }
                  if (event._tag === "Key" && event.code === "ShiftLeft") shiftDown = event.type === "down"
                }
              })
            })))
          )
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* Effect.scoped(Effect.gen(function*() {
              const held = yield* page.keyboard.hold("Shift")
              const clicked = yield* page.mouse.click({ x: 1, y: 2 }, { modifiers: [] }).pipe(Effect.result)
              assert.strictEqual(clicked._tag, "Failure")
              yield* Deferred.await(restoring)
              // Always unblock the detached task, including when an assertion fails.
              yield* Effect.gen(function*() {
                if (interruptRelease) {
                  const releasing = yield* held.release.pipe(Effect.forkScoped)
                  // TestClock waits for the fibers to suspend; release is waiting for the restore's answer.
                  yield* TestClock.adjust("1 millis")
                  yield* Fiber.interrupt(releasing)
                } else {
                  const next = yield* page.keyboard.press("a").pipe(
                    Deadline.within("1 second"),
                    Effect.result,
                    Effect.forkScoped
                  )
                  yield* TestClock.adjust("1 second")
                  const result = yield* Fiber.join(next)
                  assert(result._tag === "Failure" && Deadline.isTimeout(result.failure))
                }
              }).pipe(Effect.ensuring(Deferred.succeed(answered, undefined)))
              yield* Input.settle(Handles.page(page).entry.inputState)
            }))
            assert.isFalse(shiftDown, "scope close must release Shift even after an interrupted explicit release")
            assert.strictEqual(Handles.page(page).entry.inputState.keys.length, 0)
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        }).pipe(Effect.scoped)
    )
  }
})

it("does not restore a released modifier through another pending key's flags", () => {
  const state = Input.make()
  const shift = Keys.definition("Shift")!
  const control = Keys.definition("Control")!
  state.keys.push(shift, control)
  Input.uncertain(state, "failed click", Input.click(state, { x: 1, y: 2 }, "left", 1, []))
  state.keys.splice(state.keys.indexOf(shift), 1)
  Input.released(state, shift)
  const remaining = Option.getOrThrow(state.broken).release
  assert.isTrue(
    remaining.some((event) => event._tag === "Key" && event.type === "down" && event.code === "ControlLeft")
  )
  // What is owed is built into events when sent, from the keys held then
  assert.isTrue(Input.owedEvents(state, remaining).every((event) => !("modifiers" in event) || !event.modifiers.shift))
})

it.effect("restores a lifted modifier without repeat or stale flags when the same key has two holds", () =>
  Effect.gen(function*() {
    const state = Input.make()
    state.keys.push(Keys.definition("Shift")!, Keys.definition("Shift")!)
    const events = Input.click(state, { x: 1, y: 2 }, "left", 1, [])
    // Both acquisitions share one physical key: the gesture lifts it once before the mouse input fails.
    assert.strictEqual(events.filter((event) => event._tag === "Key" && event.type === "up").length, 1)
    Input.uncertain(state, "failed plain click during two Shift holds", events)
    const sent: Array<ReadonlyArray<Adapter.InputEvent>> = []
    yield* Input.restore(state, events, (owed) => Effect.sync(() => void sent.push(owed)))
    yield* Input.settle(state)
    assert.deepStrictEqual(
      sent.flat().map((event) =>
        event._tag === "Key"
          ? { type: event.type, shift: event.modifiers.shift, repeat: event.autoRepeat }
          : event._tag === "Mouse"
          ? { type: event.type, shift: event.modifiers.shift }
          : { type: event._tag }
      ),
      [
        { type: "up", shift: false },
        { type: "down", shift: true, repeat: false }
      ]
    )
    assert.strictEqual(state.keys.length, 2)
  }))

for (const remainingCode of ["ShiftRight", "ShiftLeft"] as const) {
  it.effect(`keeps ${remainingCode} held when retrying another hold's failed release`, () =>
    Effect.gen(function*() {
      const state = Input.make()
      const released = Keys.definition("ShiftLeft")!
      const remaining = Keys.definition(remainingCode)!
      state.keys.push(released, remaining)
      const attempted = Input.keyUp(state, released)
      assert(attempted._tag === "Key" && attempted.modifiers.shift)
      // A held release forgets only its own acquisition before sending the keyup.
      state.keys.splice(0, 1)
      Input.owe(state, "failed ShiftLeft release", Input.owing([attempted]))
      const sent: Array<ReadonlyArray<Adapter.InputEvent>> = []
      const unknown = yield* Input.recover(state, (events) => Effect.sync(() => void sent.push(events)))
      assert.isTrue(Option.isNone(unknown))
      assert.deepStrictEqual(sent, [[attempted]])
      assert.deepStrictEqual(state.keys, [remaining])
    }))
}

describe("Input.owing", () => {
  const keyUp = (code = "ShiftLeft"): Adapter.InputEvent => {
    const state = Input.make()
    const definition = Keys.definition(code)!
    state.keys.push(definition)
    return Input.keyUp(state, definition)
  }

  it("leaves out the events the adapter counts as done", () => {
    const events = [...release, keyUp()]
    Input.answered(events, 1)
    assert.deepStrictEqual(Input.owing(events).map((each) => each._tag), ["Key"])
  })

  it("owes nothing for events the browser accepted", () => {
    const events = [...release, keyUp()]
    Input.acknowledged(events)
    assert.deepStrictEqual(Input.owing(events), [])
  })

  it("owes only the keys not accepted when the frame took the pointer", () => {
    const shift = keyUp()
    const events = [...release, shift, keyUp("KeyA")]
    Input.frameTookPointer(events, [shift])
    assert.deepStrictEqual(Input.owing(events).map((each) => each._tag === "Key" ? each.code : each._tag), ["KeyA"])
  })

  it.effect("sends again no button its frame took while it was being sent again", () =>
    Effect.gen(function*() {
      const state = Input.make()
      Input.owe(state, "mouse.up: the page didn't answer", Input.owing([...release, keyUp()]))
      yield* Input.recover(state, (events) => {
        Input.answered(events, 0)
        Input.frameTookPointer(events, [])
        return Effect.fail("crashed")
      })
      const sent: Array<string> = []
      yield* Input.recover(
        state,
        (events) => Effect.sync(() => void sent.push(...events.map((each) => each._tag)))
      )
      assert.deepStrictEqual(sent, ["Key"])
    }))

  it("records nothing when nothing is owed", () => {
    const state = Input.make()
    Input.owe(state, "mouse.up: the page didn't answer", [])
    assert.isTrue(Option.isNone(state.broken))
  })
})

describe("a held input whose release fails", () => {
  for (
    const { counted, input, name, owed } of [
      {
        name: "owes a button nothing when the adapter counts its release as done",
        input: "left",
        counted: true,
        owed: []
      },
      {
        name: "sends a button's release again before the next gesture",
        input: "left",
        counted: false,
        owed: ["Mouse up"]
      },
      { name: "sends a key's release again before the next gesture", input: "Shift", counted: false, owed: ["Key up"] }
    ] as const
  ) {
    it.effect(name, () =>
      Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
        const sent: Array<string> = []
        let failed = false
        const layer = BrowserImpl.layer((sink) =>
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            dispatchInput: (_page, events) =>
              Effect.suspend(() => {
                if (!failed && events.some((event) => "type" in event && event.type === "up")) {
                  failed = true
                  if (counted) Input.answered(events, events.length)
                  return Effect.fail(
                    new Adapter.AdapterError({
                      reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "no answer" })
                    })
                  )
                }
                for (const event of events) {
                  if (failed && (event._tag === "Key" || event._tag === "Mouse")) {
                    sent.push(`${event._tag} ${event.type}`)
                  }
                }
                return Effect.void
              })
          })))
        )
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const held = yield* input === "left" ? page.mouse.hold(input) : page.keyboard.hold(input)
          yield* held.release
          assert.isTrue(failed)
          yield* page.keyboard.press("x")
          assert.deepStrictEqual(sent, [...owed, "Key down", "Key up"])
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
      }).pipe(Effect.scoped))
  }
})
