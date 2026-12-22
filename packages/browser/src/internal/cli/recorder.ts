/**
 * What a session records for `strider export test` (CLI.md): the steps of its successful commands, and how it came
 * to know each page no command it repeats opened, so the test can declare the page where a statement names it.
 *
 * - **A popup** is declared by the wait the session had started on its opener when one was pending, `next popup`'s;
 *   otherwise it's given to the command acting on its opener as it opened, or, when none is, to the last that acted
 *   on it, and the test waits for it from just before that command. A command acts on the page it names, the page it
 *   opens, from the moment it opens, and the popups given to it; a segment, on every page. One that opened while a
 *   command the test leaves out
 *   acted on its opener, such as one that failed, or while two commands acted on it at once, which the session can't
 *   tell apart, is left to a placeholder (Q251, Q253).
 * - **A page found among the context's pages,** with no event saying what opened it, as every popup on stock WebKit
 *   is, is declared by its place there.
 * - **A segment's pages** are its own, which its placeholder declares: what the daemon finds new after it.
 *
 * Pages are told apart by their ids, since a name can change. Steps name pages by name, and the session frees a
 * page's name as the page closes, so a later page can take it: a `Closed` step says where a name stopped meaning its
 * page. A page that closes while commands acting on it run, such as a click on a button that closes it, closes
 * after the last of their steps, which name it. When another page takes its name first, by a step or a page the
 * session saw, it closes there instead, and a step those commands record later goes just before its close, in the
 * page's lifetime; a command's own step that gives the name, as the page it opens, still comes first. A popup seen
 * after the command it would go to, under a name that stopped meaning its page since, by a close or a rename, is
 * left to a placeholder: given to that command, it would take the other page's place in the statements between.
 */
import type * as ExportTest from "./exportTest.ts"

/** A command that may open pages as it runs: an action, or a segment, whose placeholder declares what it opened. */
export interface Running {
  readonly kind: "action" | "segment"
  /** The pages it acts on, by id: the one it names, the one it opens, once it has, and the popups given to it. */
  readonly pages: Set<string>
  /** The step it recorded, once it has. */
  step: ExportTest.Step | undefined
  /** The popups given to it as it ran. */
  readonly popups: Array<ExportTest.Opened>
  /** The pages it acts on that closed as it ran, recorded after its step. */
  readonly closed: Array<Held>
}

/** A page that closed while commands acting on it ran, whose close waits for the last of them to end. */
export interface Held {
  readonly name: string
  /** The commands still running that acted on it. */
  readonly holders: Set<Running>
  /** Its close, once recorded: when the last holder ended, or early, when another page took its name. */
  step: ExportTest.Step | undefined
}

export interface Recorder {
  /** The steps, in the order the test repeats them. */
  readonly steps: ReadonlyArray<ExportTest.Step>
  /** A command starts that may open pages, acting on `pages`, by id. */
  readonly begin: (kind: Running["kind"], pages?: Iterable<string>) => Running
  /** Records a step: `running`'s own, when it's given. */
  readonly record: (step: ExportTest.Step, running?: Running) => void
  /** A command `begin` started ends, with the step it recorded, if it succeeded. */
  readonly end: (running: Running) => void
  /** A page a recorded step declares itself: one it opened, a tab it took, or a popup a wait it collected gave. */
  readonly declared: (page: string) => void
  /** Whether the test declares a page. */
  readonly declares: (page: string) => boolean
  /** A popup wait the session started on a page, `next popup`'s, which gives the next popup that page opens. */
  readonly waiting: (wait: string, opener: string) => void
  /** A page the session found among its context's pages, at `index`, and named. */
  readonly listed: (page: { readonly id: string; readonly name: string; readonly index: number }) => void
  /** A popup a page of the session opened, by its name and its opener's as it opened. */
  readonly popup: (
    popup: { readonly id: string; readonly name: string; readonly opener: string; readonly openerName: string }
  ) => void
  /** A named page the session let go of, closed or released, which frees its name. */
  readonly closed: (page: { readonly id: string; readonly name: string }) => void
}

export const make = (): Recorder => {
  const steps: Array<ExportTest.Step> = []
  const known = new Set<string>()
  const waits: Array<{ readonly wait: string; readonly opener: string; settled: boolean }> = []
  const running: Array<Running> = []
  /** A command that ended: in what order, and the step it recorded, or undefined when it failed. */
  interface Ended {
    readonly order: number
    step: ExportTest.Step | undefined
  }
  let ended = 0
  /** By page id, the last action that acted on the page. */
  const acted = new Map<string, Ended>()
  /** The last segment to end, which may have acted on any page. */
  let segment: Ended | undefined
  const inSegment = () => running.some((each) => each.kind === "segment")
  /** The closes commands hold back, not yet recorded. */
  const held: Array<Held> = []
  const release = (each: Held) => {
    held.splice(held.indexOf(each), 1)
    each.step = { _tag: "Closed", page: each.name }
    steps.push(each.step)
  }
  /**
   * A name given to a page: a page closed under it that commands hold back closes first, since the name means the
   * new page now; but not one `by` holds, whose own step gives the name.
   */
  const given = (name: string, by?: Running) => {
    for (const each of held.filter((each) => each.name === name && (by === undefined || !each.holders.has(by)))) {
      release(each)
    }
  }

  /** Adds a popup to the step that opened it, or to a segment's pages, and returns the step as it is now. */
  const attach = (step: ExportTest.Step, popup: ExportTest.Opened): ExportTest.Step => {
    const updated: ExportTest.Step = (step._tag === "Segment" || step._tag === "Eval")
      ? { ...step, pages: [...(step.pages ?? []), popup.page] }
      : step._tag === "NewPage" || step._tag === "Tool"
      ? { ...step, popups: [...(step.popups ?? []), popup] }
      : step
    steps[steps.indexOf(step)] = updated
    return updated
  }

  return {
    steps,
    begin: (kind, pages = []) => {
      const each: Running = { kind, pages: new Set(pages), step: undefined, popups: [], closed: [] }
      running.push(each)
      return each
    },
    record: (step, by) => {
      const gives = step._tag === "NewPage"
        ? step.page
        : step._tag === "Rename"
        ? step.to
        : step._tag === "Tool" && step.tool === "newPage"
        ? step.result ?? step.params.name
        : step._tag === "Tool" && step.tool === "control"
        ? step.result
        : undefined
      if (gives !== undefined) given(gives, by)
      // A command whose page closed early, as another took its name, ran in that page's lifetime
      const closes = (by?.closed ?? []).flatMap((each) => each.step === undefined ? [] : [steps.indexOf(each.step)])
      if (closes.length === 0) steps.push(step)
      else steps.splice(Math.min(...closes), 0, step)
      if (by !== undefined) by.step = step
    },
    end: (each) => {
      running.splice(running.indexOf(each), 1)
      let step = each.step
      if (step !== undefined) { for (const popup of each.popups) step = attach(step, popup) }
      // One record for every page it acted on, so a popup seen later on any of them updates the step once
      const last: Ended = { order: ended++, step }
      if (each.kind === "segment") segment = last
      else for (const page of each.pages) acted.set(page, last)
      for (const close of each.closed) {
        close.holders.delete(each)
        if (close.step === undefined && close.holders.size === 0) release(close)
      }
    },
    declared: (page) => void known.add(page),
    declares: (page) => known.has(page),
    waiting: (wait, opener) => void waits.push({ wait, opener, settled: false }),
    listed: ({ id, index, name }) => {
      if (known.has(id)) return
      given(name)
      if (inSegment()) return
      known.add(id)
      steps.push({ _tag: "Listed", page: name, index })
    },
    popup: ({ id, name, opener, openerName }) => {
      // Every wait pending on the opener gives this popup, the first one after it started
      const wait = waits.find((each) => !each.settled && each.opener === opener)
      for (const each of waits) if (each.opener === opener) each.settled = true
      if (known.has(id)) return
      given(name)
      if (inSegment()) return
      known.add(id)
      if (wait !== undefined) {
        steps.push({ _tag: "Popup", page: name, wait: wait.wait })
        return
      }
      // The command acting on its opener opened it, which then acts on the popup too, as on a popup of the popup;
      // two acting on it at once can't be told apart (Q253)
      const acting = running.filter((each) => each.kind === "action" && each.pages.has(opener))
      if (acting.length > 1) return
      const action = acting[0]
      if (action !== undefined) {
        action.pages.add(id)
        action.popups.push({ page: name, opener: openerName })
        return
      }
      // When none is: the last that acted on its opener, a segment acting on every page, under the opener's name
      // as it ran, before any rename
      const byPage = acted.get(opener)
      const last = segment !== undefined && (byPage === undefined || segment.order > byPage.order) ? segment : byPage
      if (last?.step === undefined) return
      // A page that closed under its name since that command would still have the name there: given to the
      // command, the popup would take the closed page's place in the statements between
      const after = steps.slice(steps.indexOf(last.step) + 1)
      const ended = (step: ExportTest.Step) =>
        (step._tag === "Closed" && step.page === name) || (step._tag === "Rename" && step.from === name)
      if (after.some(ended)) return
      acted.set(id, last)
      let as = openerName
      for (const step of steps.slice(steps.indexOf(last.step) + 1).reverse()) {
        if (step._tag === "Rename" && step.to === as) as = step.from
      }
      last.step = attach(last.step, { page: name, opener: as })
    },
    closed: ({ id, name }) => {
      const acting = running.filter((each) => each.pages.has(id))
      if (acting.length === 0) return void steps.push({ _tag: "Closed", page: name })
      const close: Held = { name, holders: new Set(acting), step: undefined }
      held.push(close)
      for (const each of acting) each.closed.push(close)
    }
  }
}
