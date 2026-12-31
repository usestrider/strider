/**
 * What brings a page restored from the back/forward cache up to date with what changed while it was cached. A cached
 * document runs no script and no init script runs in it again, so whatever installs something in a page's documents
 * adds a step here, which runs as each of the context's pages is restored.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Handlers from "./handlers.ts"
import type * as Model from "./model.ts"

/** Brings the documents the restored page lists, its frames' included, up to date. */
export type Step = (page: Model.PageEntry) => Effect.Effect<void>

const steps = new WeakMap<Model.ContextEntry, Set<Step>>()
const lastSteps = new WeakMap<Model.ContextEntry, Set<Step>>()
const runs = new WeakMap<Model.DocumentEntry, Deferred.Deferred<void>>()

/** Adds a step, which with `last` runs after those without it: for one that runs the page's own code. */
export const addStep = (context: Model.ContextEntry, step: Step, options?: { readonly last: boolean }): void => {
  const into = options?.last === true ? lastSteps : steps
  const added = into.get(context)
  if (added === undefined) into.set(context, new Set([step]))
  else added.add(step)
}

/**
 * The work of a restore of `page` with `document`. The restore is recorded as this is called, so that `finished` can
 * be waited on from then; the steps run once the restored frames are listed.
 */
export const run = (
  adapter: Model.Model["adapter"],
  page: Model.PageEntry,
  document: Model.DocumentEntry
): Effect.Effect<void> => {
  const done = Deferred.makeUnsafe<void>()
  runs.set(document, done)
  return adapter.restored(document.id).pipe(
    Effect.ignore,
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(
          [...steps.get(page.contextEntry) ?? [], ...lastSteps.get(page.contextEntry) ?? []],
          (step) =>
            step(page).pipe(
              Effect.catchCause((cause) => Handlers.report("Bringing a restored page up to date failed", cause))
            ),
          { discard: true }
        )
      )
    ),
    Effect.ensuring(Deferred.succeed(done, undefined))
  )
}

/** Waits for the work of the restore that brought `document` back. `None` if it wasn't restored. */
export const finished = (document: Model.DocumentEntry): Option.Option<Effect.Effect<void>> =>
  Option.map(Option.fromNullishOr(runs.get(document)), Deferred.await)
