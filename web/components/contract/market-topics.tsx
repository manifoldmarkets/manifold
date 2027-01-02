import {
  useGroupsWhereUserHasRole,
  useTopicsWithContract,
} from 'web/hooks/use-group-supabase'
import Link from 'next/link'
import { useState } from 'react'
import { useUser } from 'web/hooks/use-user'
import { PencilIcon, PlusIcon } from '@heroicons/react/solid'
import { Modal } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import { ContractTopicsList } from 'web/components/topics/contract-topics-list'
import { useAdminOrMod } from 'web/hooks/use-admin'
import { groupPath, Topic } from 'common/group'
import { canChangeMarketTopic } from 'common/topic-permissions'
import { track } from 'web/lib/service/analytics'
import { removeEmojis } from 'common/util/string'
import { Tooltip } from '../widgets/tooltip'
import { SPICE_MARKET_TOOLTIP } from 'common/envs/constants'
import { Row } from '../layout/row'
import { SpiceCoin } from 'web/public/custom-components/spiceCoin'
import clsx from 'clsx'
import { TopicTag } from '../topics/topic-tag'
import { MOD_ACTION_TEXT_CLASS } from '../moderation/mod-action'

const DashboardLink = (props: {
  dashboard: { slug: string; title: string }
}) => {
  const { dashboard } = props
  return (
    <Link
      className={clsx(
        'group items-center gap-1 text-teal-500 hover:bg-teal-100 hover:text-teal-700' +
          ' whitespace-nowrap rounded px-1 py-0.5 text-sm transition-colors'
      )}
      href={`/news/${dashboard.slug}`}
    >
      {dashboard.title}
    </Link>
  )
}

const TopicLink = (props: { topic: Topic; contractId: string }) => {
  const { topic, contractId } = props
  return (
    <Link
      key={topic.id}
      className="text-ink-500 hover:underline active:underline"
      href={groupPath(topic.slug)}
      onClick={() => {
        track('click category pill on market', {
          contractId: contractId,
          categoryName: topic.name,
        })
      }}
    >
      {removeEmojis(topic.name)}
    </Link>
  )
}

type TopicRowProps = {
  contract: { id: string; creatorId: string }
  dashboards: { slug: string; title: string }[]
  topics: Topic[]
  isSpiceMarket: boolean
}

export function MarketTopics(props: TopicRowProps) {
  const [open, setOpen] = useState(false)
  const { contract, dashboards, isSpiceMarket } = props
  const user = useUser()
  const isCreator = contract.creatorId === user?.id
  const myEditableGroupIds = useGroupsWhereUserHasRole(user?.id)
  const isMod = useAdminOrMod()
  const canEdit =
    isMod || isCreator || (myEditableGroupIds && myEditableGroupIds.length > 0)
  const modAction = isMod && !isCreator && !myEditableGroupIds?.length

  const topicPickerProps = useTopicsWithContract(contract.id, props.topics)
  const { topics } = topicPickerProps

  // Whether to offer the remove button on a topic: the rule the API applies.
  // (A creator cannot take Unranked off their own market, for one.)
  const canEditGroup = (groupId: string) => {
    const topic = topics.find((t) => t.id === groupId)
    if (!user || !topic) return false
    return canChangeMarketTopic({
      action: 'remove',
      userId: user.id,
      group: { id: topic.id, privacy_status: topic.privacyStatus },
      contract,
      // The ids are the topics where the user is an admin or moderator.
      role: myEditableGroupIds?.includes(groupId) ? 'moderator' : undefined,
    })
  }

  return (
    <>
      <div className="group mt-1 flex flex-wrap gap-x-1 gap-y-1 text-xs font-medium sm:text-sm">
        {isSpiceMarket && (
          <Link href="/browse?p=1&f=open">
            <Tooltip text={SPICE_MARKET_TOOLTIP}>
              <Row className="text-2xs select-none items-center gap-1 whitespace-nowrap rounded-full bg-amber-200 px-1.5 font-semibold text-amber-700 transition-colors hover:bg-amber-300 dark:hover:bg-amber-100">
                <SpiceCoin /> Prize Market
              </Row>
            </Tooltip>
          </Link>
        )}
        {dashboards.map((d) => (
          <DashboardLink key={d.slug} dashboard={d} />
        ))}
        {topics.map((t) => (
          <TopicTag
            key={t.id}
            topic={t}
            location="market page"
            onClick={() => {
              track('click category pill on market', {
                contractId: contract.id,
                categoryName: t.name,
              })
            }}
          />
        ))}
        {user && canEdit && (
          <button
            aria-label={topics.length ? 'Edit topics' : undefined}
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setOpen(true)
            }}
            className={clsx(
              'hover:bg-ink-400/20 flex items-center rounded-md text-xs sm:text-sm',
              modAction ? MOD_ACTION_TEXT_CLASS : 'text-ink-500',
              topics.length ? 'px-1' : 'px-2'
            )}
          >
            {topics.length ? (
              <PencilIcon className="h-4 w-4 " />
            ) : (
              <>
                <PlusIcon className="mr-1 h-3 " /> Topics
              </>
            )}
          </button>
        )}
      </div>
      <Modal open={open} setOpen={setOpen} size={'md'}>
        <Col className="bg-canvas-0 max-h-[70vh] min-h-[15rem] overflow-auto rounded-md px-4 py-5 sm:px-6 sm:py-6">
          <ContractTopicsList
            canEdit={!!canEdit}
            canEditTopic={canEditGroup}
            modAction={modAction}
            {...topicPickerProps}
          />
        </Col>
      </Modal>
    </>
  )
}
