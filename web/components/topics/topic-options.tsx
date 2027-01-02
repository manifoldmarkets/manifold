import { Group, GroupRole, PrivacyStatusType } from 'common/group'
import { getMarketTopicErrorFromFacts } from 'common/topic-permissions'
import { User } from 'common/user'
import { useState } from 'react'
import { useGroupRoleInfo } from 'web/hooks/use-group-supabase'
import { buildArray } from 'common/util/array'
import {
  DotsVerticalIcon,
  PencilIcon,
  PlusIcon,
  PlusCircleIcon,
  TrashIcon,
} from '@heroicons/react/solid'
import DropdownMenu, {
  DropdownItem,
} from 'web/components/widgets/dropdown-menu'
import clsx from 'clsx'
import { Modal } from 'web/components/layout/modal'
import { Col } from 'web/components/layout/col'
import { EditableTopicName } from 'web/components/topics/editable-topic-name'
import router from 'next/router'
import {
  AddContractToGroupModal,
  AddContractToGroupPermissionType,
} from 'web/components/topics/add-contract-to-group-modal'
import { BiSolidVolumeMute } from 'react-icons/bi'
import { usePrivateUser } from 'web/hooks/use-user'
import { blockGroup, unBlockGroup } from 'web/components/topics/topic-dropdown'
import { useIsMobile } from 'web/hooks/use-is-mobile'
import { DeleteTopicModal } from './delete-topic-modal'
import { JSONEmpty } from 'web/components/contract/contract-description'

export function TopicOptions(props: {
  group: Group
  user: User | null | undefined
  isMember: boolean
  unfollow: () => void
  addAbout: () => void
  className?: string
}) {
  const { group, user, isMember, addAbout, className } = props
  const privateUser = usePrivateUser()
  const [editingName, setEditingName] = useState(false)
  const [showAddContract, setShowAddContract] = useState(false)
  const [showDelete, setShowDelete] = useState(false)
  const {
    role: userRole,
    topicRole,
    isSiteMod,
  } = useGroupRoleInfo(group.id, user)
  // Site mods get topic admin powers on every topic
  const modAction = isSiteMod && topicRole !== 'admin'
  const isMobile = useIsMobile()

  const hasAbout = !!group.about && !JSONEmpty(group.about)

  const groupOptionItems = buildArray(
    isMember &&
      isMobile && {
        name: 'Add questions',
        icon: <PlusCircleIcon className="h-5 w-5" />,
        onClick: () => setShowAddContract(true),
      },
    userRole === 'admin' && {
      name: 'Edit name',
      icon: <PencilIcon className="h-5 w-5" />,
      onClick: () => setEditingName(true),
      modAction,
    },
    userRole === 'admin' &&
      !hasAbout && {
        name: 'Add description',
        icon: <PlusIcon className="h-5 w-5" />,
        onClick: addAbout,
        modAction,
      },
    !isMember &&
      privateUser && {
        name: privateUser.blockedGroupSlugs?.includes(group.slug)
          ? 'Unblock topic'
          : 'Block topic',
        icon: <BiSolidVolumeMute className="h-5 w-5" />,
        onClick: () =>
          privateUser.blockedGroupSlugs?.includes(group.slug)
            ? unBlockGroup(group.slug)
            : blockGroup(group.slug),
      },
    userRole === 'admin' && {
      name: 'Delete',
      icon: (
        <TrashIcon
          className={clsx('h-5 w-5', !modAction && 'text-scarlet-500')}
        />
      ),
      onClick: () => setShowDelete(true),
      modAction,
    }
  ) as DropdownItem[]
  return (
    <>
      <DropdownMenu
        closeOnClick={true}
        items={groupOptionItems}
        buttonContent={<DotsVerticalIcon className={clsx('h-5 w-5')} />}
        className={className}
        menuItemsClass="flex flex-col"
        withinOverflowContainer={true}
      />
      <Modal open={editingName} setOpen={setEditingName}>
        <Col className={'bg-canvas-50 rounded-md p-4'}>
          <span className={'text-lg font-bold'}>Edit Topic Name</span>
          <div className={''}>
            <EditableTopicName
              group={group}
              isEditing={editingName}
              onFinishEditing={(changed) => {
                setEditingName(false)
                if (changed) router.reload()
              }}
            />
          </div>
        </Col>
      </Modal>
      {showAddContract && user && (
        <AddContractToGroupModal
          group={group}
          open={showAddContract}
          setOpen={setShowAddContract}
          user={user}
        />
      )}
      <DeleteTopicModal
        group={group}
        open={showDelete}
        setOpen={setShowDelete}
      />
    </>
  )
}

// What the user may add to a topic, by the rule the API applies
// (common/topic-permissions). topicRole is their own role in the topic. Pass
// isSiteStaff false to ask what they could do without site mod powers.
export function getAddContractToGroupPermission(
  group: { id: string; privacyStatus: PrivacyStatusType },
  topicRole: GroupRole | null | undefined,
  isSiteStaff: boolean
): AddContractToGroupPermissionType {
  const canAdd = (isMarketCreator: boolean) =>
    getMarketTopicErrorFromFacts({
      action: 'add',
      group: { id: group.id, privacy_status: group.privacyStatus },
      role: topicRole,
      isSiteStaff,
      isMarketCreator,
    }) === undefined

  // Someone else's question, then a new one of their own.
  if (canAdd(false)) return 'any'
  if (canAdd(true)) return 'new'
  return 'none'
}
