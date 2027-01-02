import { CheckCircleIcon, XCircleIcon } from '@heroicons/react/solid'
import { Contract } from 'common/contract'
import { Group } from 'common/group'
import toast from 'react-hot-toast'
import { api } from 'web/lib/api/api'
import { AddMarketToGroupModal } from './add-market-modal'
import { useUser } from 'web/hooks/use-user'
import {
  useGroupFromSlug,
  useGroupRoleInfo,
} from 'web/hooks/use-group-supabase'
import { Button } from 'web/components/buttons/button'
import { useState } from 'react'
import { getAddContractToGroupPermission } from 'web/components/topics/topic-options'
import { User } from 'common/user'
import { ModActionBadge } from 'web/components/moderation/mod-action'

export type AddContractToGroupPermissionType =
  | 'new' // user can add a new contract
  | 'any' // user can add a new or existing contract
  | 'none' // user cannot add any contract

export function AddContractToGroupModal(props: {
  group: Group
  open: boolean
  setOpen: (open: boolean) => void
  user: User
  className?: string
}) {
  const { group, open, user, setOpen, className } = props
  const { topicRole, isSiteMod } = useGroupRoleInfo(group.id, user)
  const addPermission = getAddContractToGroupPermission(
    group,
    topicRole,
    isSiteMod
  )
  // What the user could do without site mod powers
  const nonModPermission = getAddContractToGroupPermission(
    group,
    topicRole,
    false
  )
  async function onSubmit(contracts: Contract[]) {
    // Each question is added on its own, so report each failure: the API may
    // refuse some and accept others.
    const results = await Promise.allSettled(
      contracts.map((contract) =>
        api('market/:contractId/group', {
          groupId: group.id,
          contractId: contract.id,
        })
      )
    )
    const failures = results.flatMap((result, i) =>
      result.status === 'rejected'
        ? [
            {
              question: contracts[i].question,
              reason:
                result.reason instanceof Error
                  ? result.reason.message
                  : String(result.reason),
            },
          ]
        : []
    )
    const added = contracts.length - failures.length
    if (added > 0) {
      toast(`Added ${added} question${added === 1 ? '' : 's'}`, {
        icon: <CheckCircleIcon className={'h-5 w-5 text-green-500'} />,
      })
    }
    if (failures.length > 0) {
      const [first, ...rest] = failures
      console.error('Questions not added to topic', failures)
      toast(
        `Could not add "${first.question}"${
          rest.length ? ` and ${rest.length} more` : ''
        }: ${first.reason}`,
        {
          icon: <XCircleIcon className={'text-error h-5 w-5'} />,
          duration: 8000,
        }
      )
    }
  }
  if (user) {
    return (
      <div className={className}>
        <AddMarketToGroupModal
          group={group}
          user={user}
          open={open}
          setOpen={setOpen}
          onAddMarkets={onSubmit}
          addPermission={addPermission}
          nonModPermission={nonModPermission}
        />
      </div>
    )
  }
  return <></>
}

export const AddContractToGroupButton = (props: { groupSlug: string }) => {
  const { groupSlug } = props
  const group = useGroupFromSlug(groupSlug)
  const [open, setOpen] = useState(false)
  const user = useUser()
  const { topicRole, isSiteMod } = useGroupRoleInfo(group?.id ?? '_', user)
  if (!group) return <></>
  const addPermission = getAddContractToGroupPermission(
    group,
    topicRole,
    isSiteMod
  )
  const modAction =
    getAddContractToGroupPermission(group, topicRole, false) === 'none'
  return (
    <>
      {addPermission !== 'none' && (
        <Button
          color={modAction ? 'purple' : undefined}
          onClick={() => setOpen(true)}
        >
          {modAction && <ModActionBadge className="mr-1" />}
          Add a question
        </Button>
      )}
      {group && user && (
        <AddContractToGroupModal
          group={group}
          open={open}
          setOpen={setOpen}
          user={user}
        />
      )}
    </>
  )
}
