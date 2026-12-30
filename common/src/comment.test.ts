import { ContractComment, getModCommentThreadIds } from './comment'

const comment = (id: string, props: Partial<ContractComment> = {}) =>
  ({ id, ...props } as ContractComment)

describe('getModCommentThreadIds', () => {
  it('is empty when no comment is a mod comment', () => {
    const ids = getModCommentThreadIds([
      comment('a'),
      comment('a1', { replyToCommentId: 'a' }),
      comment('b', { isModComment: false }),
    ])
    expect([...ids]).toEqual([])
  })

  it('names the thread of a mod comment, whether it is on top or a reply', () => {
    const ids = getModCommentThreadIds([
      comment('top', { isModComment: true }),
      comment('top1', { replyToCommentId: 'top' }),
      comment('answered'),
      comment('answered1', {
        replyToCommentId: 'answered',
        isModComment: true,
      }),
      comment('answered2', {
        replyToCommentId: 'answered',
        isModComment: true,
      }),
      comment('plain'),
      comment('plain1', { replyToCommentId: 'plain' }),
    ])
    expect([...ids].sort()).toEqual(['answered', 'top'])
  })

  it('skips hidden and deleted mod comments', () => {
    const ids = getModCommentThreadIds([
      comment('hidden', { isModComment: true, hidden: true }),
      comment('deleted', { isModComment: true, deleted: true }),
      comment('kept'),
      comment('kept1', {
        replyToCommentId: 'kept',
        isModComment: true,
        hidden: true,
      }),
      comment('kept2', { replyToCommentId: 'kept', isModComment: true }),
    ])
    expect([...ids]).toEqual(['kept'])
  })

  it('goes by a label changed since the comments were loaded', () => {
    const comments = [
      comment('marked-later'),
      comment('unmarked-later', { isModComment: true }),
      comment('answered'),
      comment('answered1', { replyToCommentId: 'answered' }),
      comment('still-on', { isModComment: true }),
      comment('hidden', { hidden: true }),
    ]
    const ids = getModCommentThreadIds(comments, {
      'marked-later': true,
      'unmarked-later': false,
      // A reply marked later lifts its thread.
      answered1: true,
      // Turning the label on doesn't lift a hidden comment.
      hidden: true,
      // A comment that isn't loaded changes nothing.
      elsewhere: true,
    })
    expect([...ids].sort()).toEqual(['answered', 'marked-later', 'still-on'])
    // Without the changes, the comments' own labels decide.
    expect([...getModCommentThreadIds(comments)].sort()).toEqual([
      'still-on',
      'unmarked-later',
    ])
  })
})
