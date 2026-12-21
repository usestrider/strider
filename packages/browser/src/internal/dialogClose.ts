/**
 * The dialogs that closed on a page or in a context (`DialogClose`): which entries a filter takes and how one is
 * delivered.
 */
import * as Effect from "effect/Effect"
import * as DialogClose from "../DialogClose.ts"
import type * as Page from "../Page.ts"
import type * as UserContext from "../UserContext.ts"
import * as DialogImpl from "./dialog.ts"
import * as EventModule from "./eventModule.ts"
import * as Filters from "./filters.ts"
import * as Handles from "./handles.ts"
import type * as Model from "./model.ts"

const decidedBy = (decider: Model.DialogDecider): DialogClose.DecidedBy => {
  switch (decider._tag) {
    case "Handler":
      return { _tag: "Handler" }
    case "Policy":
      return { _tag: "Policy", policy: { _tag: "ContextOption", name: "dialogs", value: decider.policy } }
    case "Outside":
      return { _tag: "Outside" }
  }
}

const deliver = (event: Model.DialogCloseEvent): DialogClose.DialogClose =>
  new DialogClose.DialogClose({
    dialog: DialogImpl.toDialog(event.prompt),
    outcome: event.outcome,
    decidedBy: decidedBy(event.decidedBy),
    at: event.at
  })

export const { history, next, stream } = EventModule.make<
  Page.ObservedPage | UserContext.ObservedUserContext,
  DialogClose.Filter,
  Model.DialogCloseEvent,
  DialogClose.DialogClose
>({
  name: "DialogClose",
  noun: "a dialog's close",
  describe: (filter) =>
    Filters.described([
      Filters.describeAmong("of kind", filter?.kind),
      Filters.describeAmong("decided by", filter?.decidedBy)
    ]),
  // A backend that reports no dialogs, as attached stock WebKit's inspector doesn't, refuses to wait for one
  prepare: (target, filter, operation) => {
    const { behind } = Handles.target(target)
    const kind = Filters.among(filter?.kind)
    const decider = Filters.among(filter?.decidedBy)
    return Filters.requires(behind.runtime, operation, "prompts").pipe(Effect.as({
      channel: behind.entry.events.dialogClose,
      accepts: (entry: { readonly value: Model.DialogCloseEvent }) =>
        kind(DialogImpl.toDialog(entry.value.prompt)._tag) && decider(entry.value.decidedBy._tag),
      deliver
    }))
  }
})
