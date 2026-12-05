import clsx from 'clsx'
import { uniqBy } from 'lodash'
import { ReactNode, useState } from 'react'

import { Group } from 'common/group'
import { TOPIC_IDS_YOU_CANT_FOLLOW } from 'common/supabase/groups'
import {
  BrowseTopicsProvider,
  useBrowseTopics,
} from 'web/components/browse-v2/browse-topics'
import { Button } from 'web/components/buttons/button'
import { Modal, SCROLLABLE_MODAL_CLASS } from 'web/components/layout/modal'
import { useTrendingTopics } from 'web/components/search/query-topics'
import { TopicSelector } from 'web/components/topics/topic-selector'
import { refreshUserTrophies } from 'web/hooks/use-user-trophies'

type TopicRef = Pick<Group, 'id' | 'slug' | 'name'>

// Follow topics without leaving the Trophies tab, for the Topics trophy. The
// trophy counts follows live, so each follow refreshes the card behind.
export function FollowTopicsModal(props: {
  userId: string
  open: boolean
  setOpen: (open: boolean) => void
}) {
  const { userId, open, setOpen } = props
  const close = () => {
    setOpen(false)
    void refreshUserTrophies(userId)
  }
  return (
    <Modal
      open={open}
      setOpen={(o) => (o ? setOpen(true) : close())}
      size="md"
      ariaLabel="Follow topics"
      className={clsx(
        'bg-canvas-0 text-ink-1000 flex flex-col gap-4 rounded-xl px-4 py-5 sm:px-6',
        SCROLLABLE_MODAL_CLASS
      )}
    >
      <BrowseTopicsProvider key={userId}>
        <FollowTopicsContent userId={userId} onDone={close} />
      </BrowseTopicsProvider>
    </Modal>
  )
}

function FollowTopicsContent(props: { userId: string; onDone: () => void }) {
  const { userId, onDone } = props
  const topics = useBrowseTopics()
  const trending = useTrendingTopics(40, 'trophies-follow-topics')
  // Topics found by search, newest first, so they stay in view once followed.
  const [found, setFound] = useState<TopicRef[]>([])

  const toggle = async (topic: TopicRef) => {
    if (topics.isFollowing(topic.slug)) await topics.unfollow(topic)
    else await topics.follow(topic)
    void refreshUserTrophies(userId)
  }

  const followable = (g: TopicRef) => !TOPIC_IDS_YOU_CANT_FOLLOW.includes(g.id)
  const popular = (trending ?? [])
    .filter((g) => followable(g) && !topics.isHidden(g.slug))
    .filter((g) => !found.some((f) => f.id === g.id))
    .slice(0, 12)
  const followedCount = topics.followed?.length ?? 0

  return (
    <>
      <div className="flex flex-col gap-1">
        <h2 className="text-ink-1000 m-0 text-xl font-semibold">
          Follow topics
        </h2>
        <p className="text-ink-600 m-0 text-sm">
          Search for a topic or pick some below.
          {followedCount > 0 && ` You follow ${followedCount}.`}
        </p>
      </div>

      <TopicSelector
        addingToContract={false}
        placeholder="Search topics"
        setSelectedGroup={(g) => {
          if (!followable(g)) return
          setFound((prev) => uniqBy([g, ...prev], 'id').slice(0, 5))
          if (!topics.isFollowing(g.slug)) void toggle(g)
        }}
      />

      {found.length > 0 && (
        <TopicList>
          {found.map((g) => (
            <TopicFollowRow key={g.id} topic={g} onToggle={toggle} />
          ))}
        </TopicList>
      )}

      {popular.length > 0 && (
        <section className="flex flex-col gap-1">
          <h3 className="text-ink-900 m-0 text-sm font-semibold">
            Popular topics
          </h3>
          <TopicList>
            {popular.map((g) => (
              <TopicFollowRow key={g.id} topic={g} onToggle={toggle} />
            ))}
          </TopicList>
        </section>
      )}

      <Button color="indigo" className="self-end" onClick={onDone}>
        Done
      </Button>
    </>
  )
}

function TopicFollowRow(props: {
  topic: TopicRef
  onToggle: (topic: TopicRef) => void
}) {
  const { topic, onToggle } = props
  const topics = useBrowseTopics()
  const following = topics.isFollowing(topic.slug)
  return (
    <div className="flex items-center justify-between gap-2 py-1.5">
      <span className="text-ink-900 min-w-0 truncate text-sm">
        {topic.name}
      </span>
      <Button
        size="xs"
        color={following ? 'indigo' : 'indigo-outline'}
        disabled={topics.isPending(topic.slug)}
        onClick={() => onToggle(topic)}
      >
        {following ? 'Following' : 'Follow'}
      </Button>
    </div>
  )
}

function TopicList(props: { children: ReactNode }) {
  return (
    <div className="divide-ink-100 dark:divide-ink-200 flex flex-col divide-y">
      {props.children}
    </div>
  )
}
