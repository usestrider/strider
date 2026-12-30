/**
 * Which iframe a pending history traversal moved. Firefox announces such a traversal on the iframe, under an
 * identity of its own, so while the page's frame announces nothing, this notes what each iframe does. A new document
 * says itself whether history made it. Some traversals commit none: a dismissed `beforeunload` prompt, a failed
 * request, a `204`, or a removed iframe.
 */
import type { NavigableEntry, NavigationEntry } from "./state.ts"

interface Candidate {
  readonly navigation: NavigationEntry
  /** Whether it was going to a URL its iframe has had, or had none, as one a prompt holds. */
  readonly returns: boolean
  committed: boolean
  /** Whether history made what it shows, once it says. */
  back: boolean | undefined
}

type Status = "back" | "other" | "undecided" | "ended"

export interface Watch {
  /** A cross-document navigation an iframe started. */
  readonly started: (navigation: NavigationEntry) => void
  /** An update of an iframe's URL, before its document takes it. */
  readonly updated: (navigation: NavigationEntry, url: string) => void
  /** A commit in an iframe. True where its document's navigation type is wanted, to be given to `read`. */
  readonly committed: (navigation: NavigationEntry) => boolean
  readonly read: (navigation: NavigationEntry, type: string | undefined) => void
  /** Notes the reply: after a successful one, only what had started by then is waited for. */
  readonly replied: () => void
  /**
   * The iframe's navigation the traversal made, `"none"` if no iframe's is, or undefined while that can't be told.
   * After a `timeout` reply the traversal goes on, so with no match it stays undefined. `held` says the page's own
   * frame has a history update that a successful reply would make the traversal's.
   */
  readonly verdict: (timedOut: boolean, held: boolean) => NavigationEntry | "none" | undefined
}

/** Watches the iframes `page` has documents in now: undefined where there are none. */
export const make = (
  navigables: Iterable<NavigableEntry>,
  page: NavigableEntry
): Watch | undefined => {
  const frames = new Set<NavigableEntry>()
  for (const navigable of navigables) {
    if (navigable !== page && navigable.page === page && navigable.document !== undefined) frames.add(navigable)
  }
  if (frames.size === 0) return undefined
  /** In the order they started. */
  const candidates: Array<Candidate> = []
  let awaited: ReadonlyArray<Candidate> = []
  const find = (navigation: NavigationEntry) => candidates.find((each) => each.navigation === navigation)
  const note = (navigation: NavigationEntry) => {
    const frame = navigation.navigable
    if (!frames.has(frame)) return undefined
    let candidate = find(navigation)
    if (candidate === undefined) {
      const url = navigation.url
      candidate = {
        navigation,
        returns: url === "" || frame.document?.urls.has(url) === true || frame.past.has(url) || frame.started.has(url),
        committed: false,
        back: undefined
      }
      candidates.push(candidate)
    }
    return candidate
  }
  const status = (candidate: Candidate): Status => {
    if (candidate.back !== undefined) return candidate.back ? "back" : "other"
    const { navigation } = candidate
    if (candidate.committed) return "undecided"
    if (!navigation.ended && !navigation.navigable.removed) return "undecided"
    // One its iframe replaced with another says nothing
    const later = candidates.slice(candidates.indexOf(candidate) + 1)
    return later.some((each) => each.navigation.navigable === navigation.navigable) ? "other" : "ended"
  }
  const undecided = (candidate: Candidate) => status(candidate) === "undecided"
  return {
    started: (navigation) => void note(navigation),
    updated: (navigation, url) => {
      const document = navigation.navigable.document!
      const candidate = note(navigation)
      // A same-document traversal goes to an entry this document made
      if (candidate !== undefined) candidate.back = document.urls.has(url) && document.url !== url
    },
    committed: (navigation) => {
      const candidate = note(navigation)
      if (candidate === undefined || candidate.back !== undefined) return false
      candidate.committed = true
      return true
    },
    read: (navigation, type) => {
      const candidate = find(navigation)
      if (candidate !== undefined) candidate.back = type === "back_forward"
    },
    replied: () => {
      awaited = candidates.slice()
    },
    verdict: (timedOut, held) => {
      const back = candidates.findIndex((each) => status(each) === "back")
      if (back >= 0) return candidates.slice(0, back).some(undecided) ? undefined : candidates[back]!.navigation
      if ((timedOut ? candidates : awaited).some(undecided)) return undefined
      // The page's own update comes before an iframe navigation with no document to ask
      if (!timedOut && held) return "none"
      const ended = candidates.filter((each) => status(each) === "ended")
      if (ended.length === 1 && ended[0]!.returns && !candidates.some(undecided)) return ended[0]!.navigation
      return timedOut ? undefined : "none"
    }
  }
}
