import { getSourceUrl, Notification } from './notification'

const postComment: Notification = {
  id: 'notification',
  userId: 'recipient',
  reason: 'reply_to_users_comment',
  createdTime: 1,
  isSeen: false,
  sourceType: 'comment',
  sourceId: 'reply',
  sourceSlug: 'post/discussion',
  sourceUserName: 'Author',
  sourceUserUsername: 'author',
  sourceUserAvatarUrl: '',
  sourceText: 'A reply',
}

describe('comment notification links', () => {
  it.each([
    'post/discussion',
    'post/discussion#reply',
    '/post/discussion#reply',
  ])('links to exactly one comment anchor for %s', (sourceSlug) => {
    expect(getSourceUrl({ ...postComment, sourceSlug })).toBe(
      '/post/discussion#reply'
    )
  })

  it('preserves the comment anchor on likes whose source ID is a reaction', () => {
    expect(
      getSourceUrl({
        ...postComment,
        sourceType: 'post_comment_like',
        sourceId: 'reaction',
        sourceSlug: 'post/discussion#reply',
      })
    ).toBe('/post/discussion#reply')
  })

  it('keeps market comments on the market page', () => {
    expect(
      getSourceUrl({
        ...postComment,
        sourceContractCreatorUsername: 'creator',
        sourceContractSlug: 'market',
        sourceSlug: 'market',
      })
    ).toBe('/creator/market#reply')
  })
})
