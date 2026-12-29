import {
  convertDashboardSqltoTS,
  Dashboard,
  DashboardItem,
  MAX_DASHBOARD_TITLE_LENGTH,
} from 'common/dashboard'
import { LinkPreviews } from 'common/link-preview'
import { useUser } from 'web/hooks/use-user'
import { useDashboardFromSlug } from 'web/hooks/use-dashboard'
import { useEffect, useRef, useState } from 'react'
import { ENV_CONFIG, isAdminId, isModId } from 'common/envs/constants'
import { useWarnUnsavedChanges } from 'web/hooks/use-warn-unsaved-changes'
import { SEO } from 'web/components/SEO'
import { isEqual, pickBy } from 'lodash'
import Head from 'next/head'
import { Col } from 'web/components/layout/col'
import { InputWithLimit } from 'web/components/dashboard/input-with-limit'
import { Row } from 'web/components/layout/row'
import { Title } from 'web/components/widgets/title'
import { CopyLinkOrShareButton } from 'web/components/buttons/copy-link-button'
import { FollowDashboardButton } from 'web/components/dashboard/follow-dashboard-button'
import { Button } from 'web/components/buttons/button'
import { ModActionBadge } from 'web/components/moderation/mod-action'
import { deleteDashboard, updateDashboard } from 'web/lib/api/api'
import { Avatar } from 'web/components/widgets/avatar'
import { UserLink } from 'web/components/widgets/user-link'
import { AddItemCard } from 'web/components/dashboard/add-dashboard-item'
import { DashboardContent } from 'web/components/dashboard/dashboard-content'
import { usePathname, useRouter } from 'next/navigation'
import { HeadlineTabs } from 'web/components/dashboard/header'
import { Headline } from 'common/news'
import { type Contract } from 'common/contract'
import { UserHovercard } from '../user/user-hovercard'
import clsx from 'clsx'
import toast from 'react-hot-toast'
import { useSaveCampaign } from 'web/hooks/use-save-campaign'
import { referralQuery } from 'common/util/share'
import { useSaveReferral } from 'web/hooks/use-save-referral'

export type DashboardEndpoints = 'news' | 'politics' | 'ai'

export function DashboardPage(props: {
  initialDashboard: Dashboard
  previews: LinkPreviews
  initialContracts: Contract[]
  headlines: Headline[]
  slug: string
  editByDefault: boolean
  embeddedInParent?: boolean
  endpoint: DashboardEndpoints
  className?: string
}) {
  const user = useUser()
  useSaveReferral(user)
  useSaveCampaign()

  const router = useRouter()
  const pathName = usePathname() ?? ''

  const {
    initialDashboard,
    slug,
    editByDefault,
    previews,
    initialContracts,
    headlines,
    embeddedInParent,
    endpoint,
    className,
  } = props
  const fetchedDashboard = useDashboardFromSlug(slug)
  const [dashboard, setDashboard] = useState<Dashboard>(initialDashboard)
  // The last version from the server, for Cancel to go back to
  const [savedDashboard, setSavedDashboard] =
    useState<Dashboard>(initialDashboard)

  const isValid =
    dashboard.title.length > 0 &&
    dashboard.title.length <= MAX_DASHBOARD_TITLE_LENGTH

  // Update the dashboard state if a new fetchedDashboard becomes available. It
  // can be slow, so don't let it replace the parts they changed meanwhile, or
  // what they saved.
  const hasSaved = useRef(false)
  useEffect(() => {
    if (!fetchedDashboard) return
    const isAnother = (d: Dashboard) => d.id !== fetchedDashboard.id
    if (hasSaved.current && !isAnother(dashboard)) return
    setDashboard((d) =>
      isAnother(d)
        ? fetchedDashboard
        : {
            ...fetchedDashboard,
            ...pickBy(
              d,
              (value, key) =>
                !isEqual(value, savedDashboard[key as keyof Dashboard])
            ),
          }
    )
    setSavedDashboard(fetchedDashboard)
  }, [fetchedDashboard])

  const updateItems = (newItems: DashboardItem[]) =>
    setDashboard({ ...dashboard, items: newItems })

  const updateTitle = (newTitle: string) =>
    setDashboard({ ...dashboard, title: newTitle })

  const updateTopics = (newTopics: string[]) =>
    setDashboard({ ...dashboard, topics: newTopics })

  const isCreator = dashboard.creatorId === user?.id
  const isOnlyMod =
    !isCreator && user && (isAdminId(user.id) || isModId(user.id))

  const [editMode, setEditMode] = useState(editByDefault)
  useWarnUnsavedChanges(editMode)

  const [saving, setSaving] = useState(false)
  const save = async () => {
    setSaving(true)
    try {
      const data = await updateDashboard({
        dashboardId: dashboard.id,
        title: dashboard.title,
        items: dashboard.items,
        topics: dashboard.topics,
      })
      hasSaved.current = true
      setEditMode(false)
      // Don't pull the user back if they went to another page meanwhile
      if (window.location.pathname !== pathName) return
      if (data?.updateDashboard) {
        const updated = convertDashboardSqltoTS(
          data.updateDashboard
        ) as Dashboard
        setDashboard(updated)
        setSavedDashboard(updated)
      }
      router.replace(pathName)
    } catch (e) {
      console.error('error saving dashboard', e)
      toast.error(e instanceof Error ? e.message : 'Error saving dashboard')
    } finally {
      setSaving(false)
    }
  }

  const [deleting, setDeleting] = useState(false)
  const deleteAsSpam = async () => {
    setDeleting(true)
    try {
      await deleteDashboard({ dashboardId: dashboard.id })
      setEditMode(false)
      if (window.location.pathname !== pathName) return
      router.replace(pathName.split('?')[0])
    } catch (e) {
      console.error('error deleting dashboard', e)
      toast.error(e instanceof Error ? e.message : 'Error deleting dashboard')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      {!embeddedInParent && (
        <>
          <SEO
            title={dashboard.title}
            description={`dashboard created by ${dashboard.creatorName}`}
          />
          {!editMode && (
            <HeadlineTabs
              className="mb-3"
              headlines={headlines}
              currentSlug={slug}
              endpoint={endpoint}
            />
          )}

          {dashboard.visibility === 'deleted' && (
            <>
              <Head>
                <meta name="robots" content="noindex, nofollow" />
              </Head>
              <div className="bg-error w-full rounded p-6 text-center text-lg text-white">
                Deleted by mods
              </div>
            </>
          )}
        </>
      )}

      <Col
        className={clsx('w-full px-1 sm:px-2', className)}
        // Anything changed while saving would be lost when the answer comes.
        // Spread because the installed React types predate `inert`.
        {...{ inert: saving || deleting }}
      >
        <div className="my-2 sm:mt-4 lg:mt-0">
          {editMode ? (
            <InputWithLimit
              placeholder={'Dashboard Title'}
              text={dashboard.title}
              setText={updateTitle}
              limit={MAX_DASHBOARD_TITLE_LENGTH}
              className="!w-full !text-lg"
            />
          ) : (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              {/* Mobile stacks the title above the controls; sm+ is one row. */}
              <Title className="!mb-0 ">{dashboard.title}</Title>

              <div className="flex items-center">
                <CopyLinkOrShareButton
                  url={`https://${ENV_CONFIG.domain}/${endpoint}/${slug}${
                    user?.username ? referralQuery(user.username) : ''
                  }`}
                  eventTrackingName="copy dashboard link"
                  tooltip="Share"
                />

                <FollowDashboardButton
                  dashboardId={dashboard.id}
                  dashboardCreatorId={dashboard.creatorId}
                  ttPlacement="bottom"
                />
                {isCreator && (
                  <Button onClick={() => setEditMode(true)}>Edit</Button>
                )}
                {isOnlyMod && (
                  <Button
                    color="purple"
                    className="ml-6"
                    onClick={() => setEditMode(true)}
                  >
                    <ModActionBadge className="mr-1" />
                    Edit as Mod
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
        {editMode ? (
          <Row className="bg-canvas-50 sticky top-0 z-20 mb-2 w-full items-center justify-end gap-2 self-start py-1">
            {isOnlyMod && (
              <Button
                color="purple"
                className="mr-auto"
                loading={deleting}
                onClick={deleteAsSpam}
              >
                <ModActionBadge className="mr-1" />
                Delete (mark as spam)
              </Button>
            )}
            <Button
              color="gray"
              disabled={saving}
              onClick={() => {
                setDashboard(savedDashboard)
                setEditMode(false)
                router.replace(pathName.split('?')[0])
              }}
            >
              Cancel
            </Button>
            <Button disabled={!isValid} loading={saving} onClick={save}>
              Save
            </Button>
          </Row>
        ) : (
          <UserHovercard userId={dashboard.creatorId} className="mb-8">
            <Row className="items-center gap-2">
              <Avatar
                username={dashboard.creatorUsername}
                avatarUrl={dashboard.creatorAvatarUrl}
                size="xs"
              />
              <UserLink
                user={{
                  id: dashboard.creatorId,
                  name: dashboard.creatorName,
                  username: dashboard.creatorUsername,
                }}
                className="text-ink-700"
              />
            </Row>
          </UserHovercard>
        )}
        {editMode && (
          <div className="mb-4">
            <AddItemCard
              items={dashboard.items}
              setItems={updateItems}
              topics={dashboard.topics}
              setTopics={updateTopics}
            />
          </div>
        )}
        <DashboardContent
          key={dashboard.id} // make sure content re-renders when switching pages
          previews={previews}
          initialContracts={initialContracts}
          items={dashboard.items}
          setItems={updateItems}
          topics={dashboard.topics}
          setTopics={updateTopics}
          isEditing={editMode}
          hideTopicLinks={embeddedInParent}
        />
      </Col>
    </>
  )
}
