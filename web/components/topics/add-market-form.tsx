import clsx from 'clsx'
import { Contract } from 'common/contract'
import { Group } from 'common/group'
import { User } from 'common/user'
import { DAY_MS } from 'common/util/time'
import { useState } from 'react'
import { SelectMarkets } from '../contract-select-modal'
import { Col } from '../layout/col'
import { SCROLLABLE_MODAL_CLASS } from '../layout/modal'
import { UncontrolledTabs } from '../layout/tabs'
import { MOD_ACTION_TEXT_CLASS, ModActionBadge } from '../moderation/mod-action'
import {
  NewContractPanel,
  NewQuestionParams,
} from '../new-contract/new-contract-panel'

export function AddMarketToGroupForm(props: {
  group: Group
  user: User
  setOpen: (open: boolean) => void
  onAddMarkets: (contracts: Contract[]) => void | Promise<void>
  addPermission: 'new' | 'any'
  modActionExisting: boolean
  groupContractIds: string[]
}) {
  const {
    group,
    user,
    setOpen,
    onAddMarkets,
    addPermission,
    modActionExisting,
    groupContractIds,
  } = props

  if (addPermission === 'new') {
    return (
      <Col className="w-full">
        <NewContractFromGroup group={group} user={user} />
      </Col>
    )
  }
  return (
    <Col className="-mt-1 w-full">
      <UncontrolledTabs
        tabs={[
          {
            title: 'New question',
            content: <NewContractFromGroup group={group} user={user} />,
          },
          {
            title: 'Existing question',
            titleElement: modActionExisting ? (
              <span
                className={clsx(
                  'inline-flex items-center gap-1',
                  MOD_ACTION_TEXT_CLASS
                )}
              >
                <ModActionBadge />
                Existing question
              </span>
            ) : undefined,
            content: (
              <SelectMarkets
                submitLabel={(len) =>
                  `Add ${len} question${len !== 1 ? 's' : ''}`
                }
                onSubmit={async (contracts) => {
                  if (contracts.length) await onAddMarkets(contracts)
                  setOpen(false)
                }}
                additionalFilter={{ excludeContractIds: groupContractIds }}
                className={clsx(SCROLLABLE_MODAL_CLASS, 'w-full !px-4')}
              />
            ),
          },
        ]}
        className="px-4"
      />
    </Col>
  )
}

function NewContractFromGroup(props: { group: Group; user: User }) {
  const { group, user } = props
  const [params] = useState({
    q: '',
    description: '',
    closeTime: Date.now() + 7 * DAY_MS,
    groupIds: [group.id],
    shouldAnswersSumToOne: false,
  } as NewQuestionParams)

  return <NewContractPanel params={params} creator={user} />
}
