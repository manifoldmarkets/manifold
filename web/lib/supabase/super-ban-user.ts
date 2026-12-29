import { api } from 'web/lib/api/api'

/** Superbans the user and says what was done. Throws if it failed. */
async function superBanUser(userId: string) {
  try {
    const posts = await api('get-posts', { userId })
    const comments = await api('comments', { userId })
    const { skippedMarketCleanup } = await api('super-ban-user', { userId })

    const marketsStatus = skippedMarketCleanup
      ? 'not affected (>5)'
      : "successfully unlisted & NA'd"
    const postsStatus = skippedMarketCleanup
      ? 'not hidden (>5 markets)'
      : `hidden: ${posts.length}`
    const commentsStatus =
      comments.length > 30
        ? 'not hidden unless new user (>30)'
        : comments.length > 0
        ? 'successfully deleted'
        : 'were not found'

    return `Super ban completed. Bans: all ban types applied permanently. Markets ${marketsStatus}. Comments ${commentsStatus}. Posts ${postsStatus}.`
  } catch (error) {
    console.error('Failed to superban user:', error)
    const reason = error instanceof Error ? ` (${error.message})` : ''
    // The server changes their markets first and applies the bans last.
    throw new Error(
      `The superban failed. Their markets may already be unlisted or N/A'd. Check the user's bans, then try again.${reason}`
    )
  }
}

export { superBanUser }
