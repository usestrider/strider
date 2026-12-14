---
"@usestrider/browser": minor
---

The default snapshot, which adds interactivity, keeps a `generic` node with a ref for an element with no role that
has a name, such as a `title`, or holds text of its own. Such an element used to give its children to its parent, so
`<div title="Element title">Element content</div>` showed only its text, without the title or a ref, and separate
blocks of text merged into their parent's text. An inline element holding only text, such as a `span` in a
paragraph, stays part of its parent's text even when it has a name, and a wrapper with neither a name nor text still
gives its children to its parent. `snapshot({ sources: "aria" })`, which `Expect.toMatchAria` reads, is unchanged.
Breaking: a default snapshot's tree and text gain these `generic` nodes and their refs.
