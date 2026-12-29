import { useState } from 'react'

import { Group } from 'common/group'
import { Visibility } from 'common/contract'
import { canPostSocially } from 'common/user'
import { removeUndefinedProps } from 'common/util/object'
import clsx from 'clsx'
import Link from 'next/link'
import Router from 'next/router'
import { SEO } from 'web/components/SEO'
import { Button } from 'web/components/buttons/button'
import { BackButton } from 'web/components/contract/back-button'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { Spacer } from 'web/components/layout/spacer'
import { ExpandingInput } from 'web/components/widgets/expanding-input'
import {
  getEditorLocalStorageKey,
  TextEditor,
  useTextEditor,
} from 'web/components/widgets/editor'
import { InfoTooltip } from 'web/components/widgets/info-tooltip'
import ShortToggle from 'web/components/widgets/short-toggle'
import { linkClass } from 'web/components/widgets/site-link'
import { Title } from 'web/components/widgets/title'
import { NewAccountGateNotice } from 'web/components/user/new-account-gate-notice'
import { useAdmin } from 'web/hooks/use-admin'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { useUser } from 'web/hooks/use-user'
import { api, APIError } from 'web/lib/api/api'
import { safeLocalStorage } from 'web/lib/util/local'

export async function getServerSideProps(context: any) {
  return {
    props: removeUndefinedProps({
      title: context.query?.title,
      content: context.query?.text,
    }),
  }
}

export default function CreatePostPage(props: {
  title?: string
  content?: string
}) {
  return (
    <Page trackPageView={'create post page'}>
      <SEO
        title="Create a post"
        description="Write a post for the Manifold community."
        url="/create-post"
      />
      <CreatePostForm
        defaultTitle={props.title}
        defaultContent={props.content}
      />
    </Page>
  )
}

export function CreatePostForm(props: {
  group?: Group
  defaultContent?: string
  defaultTitle?: string
}) {
  const { group, defaultContent, defaultTitle } = props

  const [title, setTitle] = useState(defaultTitle || '')
  const [postVisibility, setPostVisibility] = useState<Visibility>('public')

  const [error, setError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isAnnouncement, setIsAnnouncement] = useState(false)
  const [isChangeLog, setIsChangeLog] = useState(false)

  const key = `post ${group?.id || ''}`
  const editor = useTextEditor({
    key,
    size: 'lg',
    defaultValue: defaultContent,
  })

  const isValid = editor && title.length > 0 && !editor.isEmpty

  const user = useUser()
  const isAdmin = useAdmin()
  const canCreate = user && canPostSocially(user)

  async function savePost(title: string) {
    if (!editor) return
    const newPost = {
      title: title,
      content: editor.getJSON(),
      groupId: group?.id,
      isAnnouncement,
      visibility: postVisibility,
      isChangeLog,
    }

    const result = await api('create-post', newPost).catch((e) => {
      if (e instanceof APIError) {
        if (e.message.includes('validating request')) {
          const details = e.details as { field: string; error: string }[]
          const detail = details[0]
          setError(`${detail.field}: ${detail.error}`)
        } else setError(e.message)
      } else {
        console.error(e)
        setError('There was an error creating the post, please try again')
      }
      return e
    })
    if (result.post) {
      editor.commands.clearContent(true)
      // Force clear save, because it can fail if the editor unmounts.
      safeLocalStorage?.removeItem(getEditorLocalStorageKey(key))
      await Router.push(`/post/${result.post.slug}`)
    }
  }
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-3">
      <Title className="!mb-4">
        <BackButton /> Create post
      </Title>
      {canCreate ? (
        <>
          <form>
            <div className="flex w-full flex-col">
              <label className="px-1 py-2">
                <span className="mb-1">
                  Title<span className={'text-scarlet-500'}> *</span>
                </span>
              </label>
              <ExpandingInput
                autoFocus
                maxLength={160} // the API's limit for a new post
                value={title}
                onChange={(e) => setTitle(e.target.value || '')}
              />
              <Spacer h={6} />
              <label className="px-1 py-2">
                <span className="mb-1">
                  Content<span className={'text-scarlet-500'}> *</span>
                </span>
              </label>
              <TextEditor editor={editor} />
              <Spacer h={6} />
              {isAdmin && (
                <>
                  <Row className="items-center gap-2 px-1 py-2">
                    <ShortToggle
                      colorMode="warning"
                      on={isAnnouncement}
                      setOn={setIsAnnouncement}
                      ariaLabel="Announcement (sends a notification to all users)"
                    />
                    <span
                      className={clsx(
                        'mb-1',
                        isAnnouncement && 'text-scarlet-500'
                      )}
                    >
                      Announcement (sends a notification to all users)
                    </span>
                    <ModActionTag admin />
                  </Row>
                  <Row className="items-center gap-2 px-1 py-2">
                    <ShortToggle
                      on={isChangeLog}
                      setOn={setIsChangeLog}
                      ariaLabel="Changelog"
                    />
                    <span className="mb-1">
                      Changelog (shows up on the{' '}
                      <Link
                        href="/posts?filter=changelog"
                        className={linkClass}
                      >
                        changelog page
                      </Link>
                      )
                    </span>
                    <ModActionTag admin />
                  </Row>
                </>
              )}
              <Row className="items-center gap-2 px-1 py-2">
                <ShortToggle
                  on={postVisibility === 'public'}
                  setOn={(on) => setPostVisibility(on ? 'public' : 'unlisted')}
                  ariaLabel="Publicly listed"
                />
                <span className="mb-1">
                  Publicly listed{' '}
                  <InfoTooltip text="Public posts show up on the browse and search pages. Unlisted posts are only visible via link." />
                </span>
              </Row>
              <Spacer h={6} />
              {error !== '' && <div className="text-scarlet-500">{error}</div>}
            </div>
          </form>
          <Button
            type="submit"
            size="xl"
            loading={isSubmitting}
            disabled={!isValid || editor.storage.upload.mutation.isLoading}
            onClick={async () => {
              setIsSubmitting(true)
              setError('')
              await savePost(title)
              setIsSubmitting(false)
            }}
          >
            {isSubmitting ? 'Creating...' : 'Create post'}
          </Button>
        </>
      ) : (
        user && <NewAccountGateNotice user={user} action="Posting" />
      )}
    </div>
  )
}
