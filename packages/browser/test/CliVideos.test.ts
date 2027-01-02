/**
 * The recordings `strider video` keeps, without a browser: one a page, each finished once, by a stop, its page's
 * close, or the session's end, and none left behind by a start that failed or was interrupted.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"
import * as Videos from "../src/internal/cli/videos.ts"

/** A page whose recordings are counted as they open and close, and whose files finish when `finish` allows. */
const makePage = (id: string, finish: Effect.Effect<void> = Effect.void) => {
  const closed = Deferred.makeUnsafe<void>()
  const state = { open: 0, finished: 0 }
  const record = (path: string): Effect.Effect<Effect.Effect<string>, never, Scope.Scope> =>
    Effect.gen(function*() {
      yield* Effect.acquireRelease(
        Effect.sync(() => void state.open++),
        () => Effect.sync(() => void state.open--)
      )
      return finish.pipe(Effect.andThen(Effect.sync(() => {
        assert.strictEqual(state.open, 0, "the recording's scope closes before its file is read")
        state.finished++
        return path
      })))
    })
  return { id, closed, state, page: { id, closed: Deferred.await(closed) }, record }
}

describe("CLI video recordings", () => {
  it.effect("records a page once at a time, and again once it's finished", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const main = makePage("1")
      const start = (path: string) => videos.start({ name: "main", page: main.page, path, record: main.record(path) })
      yield* start("/a.webm")
      const again = yield* Effect.flip(start("/b.webm"))
      assert.include((again as Videos.VideoRefused).message, "main is already being recorded to /a.webm")
      assert.strictEqual(yield* videos.stop("main", "1"), "/a.webm")
      assert.deepStrictEqual(main.state, { open: 0, finished: 1 })
      assert.include(
        ((yield* Effect.flip(videos.stop("main", "1"))) as Videos.VideoRefused).message,
        "isn't being recorded"
      )
      yield* start("/b.webm")
      assert.strictEqual(yield* videos.stop("main", "1"), "/b.webm")
    })))

  it.effect("refuses a file another page is recording to", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const [one, two] = [makePage("1"), makePage("2")]
      yield* videos.start({ name: "one", page: one.page, path: "/a.webm", record: one.record("/a.webm") })
      const refused = yield* Effect.flip(
        videos.start({ name: "two", page: two.page, path: "/a.webm", record: two.record("/a.webm") })
      )
      assert.include((refused as Videos.VideoRefused).message, "one is being recorded to /a.webm")
      assert.strictEqual(two.state.open, 0)
    })))

  it.effect("finishes a page's file when it closes, which a later stop names once, by the page's latest name", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const main = makePage("1")
      yield* videos.start({ name: "p1", page: main.page, path: "/a.webm", record: main.record("/a.webm") })
      videos.renamed("1", "main")
      yield* Deferred.succeed(main.closed, undefined)
      assert.strictEqual(yield* videos.stop("main", undefined), "/a.webm")
      assert.strictEqual(main.state.finished, 1)
      assert.isTrue((yield* Effect.exit(videos.stop("main", undefined)))._tag === "Failure")
    })))

  it.effect("leaves nothing behind when a start fails or is interrupted", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const main = makePage("1")
      const opened = yield* Deferred.make<void>()
      const start = <E>(then: Effect.Effect<void, E>) =>
        videos.start({
          name: "main",
          page: main.page,
          path: "/a.webm",
          record: Effect.tap(main.record("/a.webm"), () => then)
        })
      assert.strictEqual(yield* Effect.flip(start(Effect.fail("unsupported"))), "unsupported")
      const waiting = yield* Effect.forkChild(
        start(Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never)))
      )
      yield* Deferred.await(opened)
      yield* Fiber.interrupt(waiting)
      assert.strictEqual(main.state.open, 0)
      yield* start(Effect.void)
      assert.strictEqual(yield* videos.stop("main", "1"), "/a.webm")
    })))

  for (const event of ["release", "session stop"] as const) {
    it.effect(`ends a recording when ${event} arrives during acquisition`, () =>
      Effect.scoped(Effect.gen(function*() {
        const videos = Videos.make(yield* Effect.scope)
        const main = makePage("1")
        const acquired = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const path = "/a.webm"
        const starting = yield* videos.start({
          name: "main",
          page: main.page,
          path,
          record: Effect.tap(
            main.record(path),
            () => Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          )
        }).pipe(Effect.forkChild)
        yield* Deferred.await(acquired)
        const ending = yield* (event === "release" ? videos.ended(main.id) : videos.finish).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        yield* Deferred.succeed(resume, undefined)
        const started = yield* Fiber.await(starting)
        yield* Fiber.join(ending)
        // Completing acquisition can schedule the finalizer in the session's scope.
        yield* Effect.yieldNow
        assert.strictEqual(main.state.open, 0)
        if (started._tag === "Success") {
          assert.strictEqual(
            event === "release" ? yield* videos.stop("main", undefined) : videos.finished[0]?.path,
            path
          )
          assert.strictEqual(main.state.finished, 1)
        }
      })))
  }

  it.effect("ends the session without waiting forever for, or reporting, a recording that fails to start", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const main = makePage("1")
      const acquired = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const starting = yield* videos.start({
        name: "main",
        page: main.page,
        path: "/a.webm",
        record: Effect.tap(main.record("/a.webm"), () =>
          Deferred.succeed(acquired, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(Effect.fail("unsupported"))
          ))
      }).pipe(Effect.forkChild)
      yield* Deferred.await(acquired)
      const ending = yield* Effect.forkChild(videos.finish, { startImmediately: true })
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(ending)
      assert.strictEqual((yield* Fiber.await(starting))._tag, "Failure")
      assert.strictEqual(main.state.open, 0)
      assert.isEmpty(videos.finished)
    })))

  it.effect("keeps finishing a file whose stop is interrupted", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const encoded = yield* Deferred.make<void>()
      const encoding = yield* Deferred.make<void>()
      const main = makePage(
        "1",
        Deferred.succeed(encoding, undefined).pipe(Effect.andThen(Deferred.await(encoded)))
      )
      yield* videos.start({ name: "main", page: main.page, path: "/a.webm", record: main.record("/a.webm") })
      const stopping = yield* Effect.forkChild(videos.stop("main", "1"))
      yield* Deferred.await(encoding)
      yield* Fiber.interrupt(stopping)
      yield* Deferred.succeed(encoded, undefined)
      assert.strictEqual(yield* videos.stop("main", "1"), "/a.webm")
      assert.strictEqual(main.state.finished, 1)
    })))

  it.effect("reports an uncollected failure after a released tab is taken and recorded again", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const tab = makePage("1")
      const finalizer = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
      yield* videos.start({
        name: "original",
        page: tab.page,
        path: "/first.webm",
        record: Effect.as(
          tab.record("/first.webm"),
          Effect.gen(function*() {
            yield* Deferred.succeed(finalizer, yield* Effect.fiber)
            return yield* Effect.fail("writer failed")
          })
        )
      })
      yield* videos.ended(tab.id)
      yield* Fiber.await(yield* Deferred.await(finalizer))
      yield* videos.start({ name: "retaken", page: tab.page, path: "/next.webm", record: tab.record("/next.webm") })
      yield* videos.stop("retaken", tab.id)
      yield* videos.finish
      assert.deepStrictEqual(videos.finished.map((file) => [file.name, file.path, file.exit._tag]), [
        ["original", "/first.webm", "Failure"]
      ])
    })))

  it.effect("keeps a page's earlier file for a later stop, unless another recording replaced it", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const tab = makePage("1")
      const take = Effect.fnUntraced(function*(name: string, path: string) {
        const settled = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
        yield* videos.start({
          name,
          page: tab.page,
          path,
          record: Effect.map(
            tab.record(path),
            (file) => Effect.flatMap(Effect.fiber, (fiber) => Effect.andThen(Deferred.succeed(settled, fiber), file))
          )
        })
        yield* videos.ended(tab.id)
        yield* Fiber.await(yield* Deferred.await(settled))
      })
      yield* take("first", "/a.webm")
      yield* take("second", "/b.webm")
      assert.strictEqual(yield* videos.stop("first", undefined), "/a.webm")
      yield* take("third", "/b.webm")
      yield* videos.finish
      assert.deepStrictEqual(videos.finished.map((file) => [file.name, file.path]), [["third", "/b.webm"]])
    })))

  it.effect("finishes every file as the session ends, and starts no more", () =>
    Effect.scoped(Effect.gen(function*() {
      const videos = Videos.make(yield* Effect.scope)
      const [one, two] = [makePage("1"), makePage("2")]
      yield* videos.start({ name: "one", page: one.page, path: "/a.webm", record: one.record("/a.webm") })
      yield* videos.start({
        name: "two",
        page: two.page,
        path: "/b.webm",
        record: Effect.as(two.record("/b.webm"), Effect.fail("the encoder failed"))
      })
      yield* videos.finish
      assert.deepStrictEqual(
        videos.finished.map((each) => [each.name, each.path, each.exit._tag]),
        [["one", "/a.webm", "Success"], ["two", "/b.webm", "Failure"]]
      )
      const late = yield* Effect.flip(
        videos.start({ name: "one", page: one.page, path: "/c.webm", record: one.record("/c.webm") })
      )
      assert.include((late as Videos.VideoRefused).message, "stopping")
      assert.deepStrictEqual([one.state.open, two.state.open], [0, 0])
    })))
})
