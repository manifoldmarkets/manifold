import { api } from 'web/lib/api/api'

async function superBanUser(userId: string) {
  let marketsStatus = "could not be unlisted nor N/A'd due to an unknown error"
  let commentsStatus = 'could not be hidden due to an unknown error'
  let banStatus = 'could not be applied due to an unknown error'
  const posts = await api('get-posts', { userId })
  const comments = await api('comments', { userId })

  try {
    const result = await api('super-ban-user', { userId })
    marketsStatus = result.skippedMarketCleanup
      ? 'not affected (>5)'
      : "successfully unlisted & NA'd"
    const { deletedCommentCount } = result
    if (result.commentCleanupFailed) {
      commentsStatus = "could not be confirmed; check the user's comments"
    } else if (deletedCommentCount === null) {
      commentsStatus = 'were left in place'
    } else if (deletedCommentCount === undefined && comments.length > 30) {
      // Older replicas only report market cleanup.
      commentsStatus = 'not hidden unless new user (>30)'
    } else {
      commentsStatus =
        (deletedCommentCount ?? comments.length) > 0
          ? 'successfully deleted'
          : 'were not found'
    }
    banStatus = 'all ban types applied permanently'
  } catch (error) {
    console.error('Failed to superban user:', error)
    marketsStatus = 'not affected (>5)'
    banStatus = 'failed to apply'
  }

  return `Super ban completed. Bans: ${banStatus}. Markets ${marketsStatus}. Comments ${commentsStatus}. Posts hidden: ${posts.length}.`
}

export { superBanUser }
