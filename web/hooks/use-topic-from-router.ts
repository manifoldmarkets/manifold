import { useEffect } from 'react'
import { getGroupFromSlug } from 'web/lib/supabase/group'
import { usePersistentInMemoryState } from 'client-common/hooks/use-persistent-in-memory-state'
import { Group } from 'common/group'

export const useTopicFromRouter = (topicSlug: string | undefined) => {
  const [categoryFromRouter, setCategoryFromRouter] =
    usePersistentInMemoryState<Group | undefined>(
      undefined,
      'categoryFromRouter'
    )
  useEffect(() => {
    // An answer for the previous topic can come back after this one's.
    let stale = false
    if (topicSlug)
      getGroupFromSlug(topicSlug).then((g) => {
        if (!stale) setCategoryFromRouter(g ?? undefined)
      })
    else setCategoryFromRouter(undefined)
    return () => {
      stale = true
    }
  }, [topicSlug])
  return categoryFromRouter
}
