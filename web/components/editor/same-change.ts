import { last } from 'lodash'
import { EditorState } from 'prosemirror-state'

type Doc = EditorState['doc']

// The one stretch where two documents differ. It starts at the same position
// in both, and ends at `endA` in `a` and at `endB` in `b`.
const diffRange = (a: Doc, b: Doc) => {
  const start = a.content.findDiffStart(b.content)
  const end = a.content.findDiffEnd(b.content)
  if (start === null || !end) return undefined
  // With repeated text the ends can come out before the start.
  const overlap = Math.max(0, start - Math.min(end.a, end.b))
  return { start, endA: end.a + overlap, endB: end.b + overlap }
}

// Makes to `base` the change that turned `before` into `after`.
//
// `before` is `base` plus whatever the user has typed, taken as one stretch.
// The change has to lie outside that stretch. Returns undefined when it
// doesn't, or when it can't be made.
export const applySameChange = (base: Doc, before: Doc, after: Doc) => {
  const change = diffRange(before, after)
  if (!change) return base
  const typed = diffRange(base, before)
  if (!typed) return after
  // Positions past the typed stretch sit this much further along in `base`.
  let shift = 0
  if (change.start >= typed.endB) shift = typed.endA - typed.endB
  else if (change.endA > typed.start) return undefined
  try {
    return EditorState.create({ doc: base }).tr.replace(
      change.start + shift,
      change.endA + shift,
      after.slice(change.start, change.endB)
    ).doc
  } catch {
    return undefined
  }
}

// `states` are the documents an edit box has held that the user's own edits
// didn't make: the one it opened with, then that after each change the editor
// made by itself. Adds the one that the editor's change from `before` to
// `after` makes.
export const withEditorChange = (states: Doc[], before: Doc, after: Doc) => {
  // With the user's typing in the box, the same change is made to the latest
  // state. If it can't be told apart from the typing nothing is added, and the
  // box then matches no state: the user's edits count as a change.
  const base = states.find((doc) => doc.eq(before)) ?? last(states)
  const next = base && applySameChange(base, before, after)
  return next && !states.some((doc) => doc.eq(next))
    ? [...states, next]
    : states
}
