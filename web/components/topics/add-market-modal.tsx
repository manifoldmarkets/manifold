import clsx from 'clsx'
import { Contract } from 'common/contract'
import { Group } from 'common/group'
import { User } from 'common/user'
import { useEffect, useState } from 'react'
import { getGroupContractIds } from 'web/lib/supabase/group'
import { SelectMarkets } from '../contract-select-modal'
import { Col } from '../layout/col'
import { Modal, SCROLLABLE_MODAL_CLASS } from '../layout/modal'
import { UncontrolledTabs } from '../layout/tabs'
import {
  NewContractPanel,
  NewQuestionParams,
} from '../new-contract/new-contract-panel'
import { AddContractToGroupPermissionType } from './add-contract-to-group-modal'
import { DAY_MS } from 'common/util/time'
import {
  MOD_ACTION_TEXT_CLASS,
  ModActionBadge,
  ModActionTag,
} from '../moderation/mod-action'

export function AddMarketToGroupModal(props: {
  group: Group
  user: User
  open: boolean
  setOpen: (open: boolean) => void
  onAddMarkets: (contracts: Contract[]) => void | Promise<void>
  addPermission: AddContractToGroupPermissionType
  // What the user could do without site mod powers
  nonModPermission?: AddContractToGroupPermissionType
}) {
  const {
    group,
    user,
    open,
    setOpen,
    onAddMarkets,
    addPermission,
    nonModPermission,
  } = props
  const modAction = addPermission !== 'none' && nonModPermission === 'none'
  const modActionExisting =
    addPermission === 'any' &&
    nonModPermission !== undefined &&
    nonModPermission !== 'any'
  const [groupContractIds, setGroupContractIds] = useState<string[]>([])
  useEffect(() => {
    getGroupContractIds(group.id).then((ids) => setGroupContractIds(ids))
  }, [group.id])
  return (
    <Modal
      ariaLabel={`Add questions to ${group.name}`}
      open={open}
      setOpen={setOpen}
      size="lg"
    >
      <Col className="bg-canvas-0 gap-4 overflow-hidden rounded-md">
        <div className="bg-primary-100 text-primary-800 px-8 py-2">
          {modAction && <ModActionTag className="mr-2" />}
          Add questions to {group.name}
        </div>
        {addPermission === 'none' && (
          <Col className="w-full">
            <div className="px-2 pb-4">
              Sorry, you don't have permission to add questions to this{' '}
              <span className={'font-bold'}>{group.privacyStatus}</span> group.
            </div>
          </Col>
        )}
        {addPermission == 'new' && (
          <Col className="w-full">
            <NewContractFromGroup group={group} user={user} />
          </Col>
        )}
        {addPermission == 'any' && (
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
                      additionalFilter={{
                        excludeContractIds: groupContractIds,
                      }}
                      className={clsx(SCROLLABLE_MODAL_CLASS, 'w-full !px-4')}
                    />
                  ),
                },
              ]}
              className="px-4"
            />
          </Col>
        )}
      </Col>
    </Modal>
  )
}

export function NewContractFromGroup(props: { group: Group; user: User }) {
  const { group, user } = props
  const [params, setParams] = useState({
    q: '',
    description: '',
    closeTime: Date.now() + 7 * DAY_MS,
    groupIds: [group.id],
    shouldAnswersSumToOne: false,
  } as NewQuestionParams)

  return <NewContractPanel params={params} creator={user} />
}
