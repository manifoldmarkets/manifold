import { Contract } from 'common/contract'
import { Group } from 'common/group'
import { User } from 'common/user'
import dynamic, { type DynamicOptionsLoadingProps } from 'next/dynamic'
import { useEffect, useState } from 'react'
import { getGroupContractIds } from 'web/lib/supabase/group'
import { Col } from '../layout/col'
import { Modal } from '../layout/modal'
import { LoadingIndicator } from '../widgets/loading-indicator'
import { AddContractToGroupPermissionType } from './add-contract-to-group-modal'
import { ModActionTag } from '../moderation/mod-action'

// The whole create-question form is in here, and this modal is on every page
// with a market list, so the form is only downloaded once the modal opens.
const AddMarketToGroupForm = dynamic(
  () => import('./add-market-form').then((m) => m.AddMarketToGroupForm),
  { loading: FormLoading }
)

function FormLoading({ error, pastDelay }: DynamicOptionsLoadingProps) {
  if (error) {
    return (
      <p className="px-8 pb-6">
        The form failed to load. Please refresh the page and try again.
      </p>
    )
  }
  return (
    // The form is taller than the screen, so this keeps the modal in place when
    // it arrives.
    <Col className="min-h-screen items-center justify-center">
      {pastDelay && <LoadingIndicator />}
    </Col>
  )
}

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
        {addPermission !== 'none' && (
          <AddMarketToGroupForm
            group={group}
            user={user}
            setOpen={setOpen}
            onAddMarkets={onAddMarkets}
            addPermission={addPermission}
            modActionExisting={modActionExisting}
            groupContractIds={groupContractIds}
          />
        )}
      </Col>
    </Modal>
  )
}
