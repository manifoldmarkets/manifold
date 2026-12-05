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
})
