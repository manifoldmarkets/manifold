import clsx from 'clsx'
import Link from 'next/link'

import type { AdminTodoItem, AdminTodoSeverity } from 'common/admin-todo'
import { Button, buttonClass } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { NoSEO } from 'web/components/NoSEO'
import { AlertBox } from 'web/components/widgets/alert-box'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Title } from 'web/components/widgets/title'
import { useAdmin } from 'web/hooks/use-admin'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'

// Outstanding work across the admin tools. Read-only on purpose: every item
// links to the tool that owns the action, and the confirmations live there.

const CATEGORY_LABEL: Record<AdminTodoItem['category'], string> = {
  merch: 'Merch',
  prizes: 'Prizes',
  perps: 'Perps',
}

const SEVERITY_STYLE: Record<
  AdminTodoSeverity,
  { pill: string; card: string; label: string }
> = {
  overdue: {
    pill: 'bg-scarlet-100 text-scarlet-700',
    card: 'border-scarlet-300',
    label: 'Overdue',
  },
  todo: {
    pill: 'bg-primary-100 text-primary-700',
    card: 'border-ink-300',
    label: 'To do',
  },
  check: {
    pill: 'bg-ink-200 text-ink-700',
    card: 'border-ink-300',
    label: 'Check',
  },
  waiting: {
    pill: 'bg-ink-200 text-ink-700',
    card: 'border-ink-200',
    label: 'Not today',
  },
}

export default function AdminTodoPage() {
  useRedirectIfSignedOut()
  const isAdmin = useAdmin()
  const { data, error, refresh, loading } = useAPIGetter(
    'admin-get-todo',
    {},
    undefined,
    undefined,
    isAdmin
  )

  if (!isAdmin) return <></>

  return (
    <Page trackPageView="admin todo page">
      <NoSEO />
      <Col className="mx-auto w-full max-w-3xl gap-4 p-4">
        <Row className="items-center justify-between gap-2">
          <Title className="!mb-0">
            To do
            <ModActionTag admin className="ml-2 align-middle" />
          </Title>
          <Row className="items-center gap-3">
            {data && (
              <span className="text-ink-500 text-sm">
                as of {new Date(data.generatedAt).toLocaleTimeString()}
              </span>
            )}
            <Button
              size="xs"
              color="gray-outline"
              loading={loading}
              onClick={refresh}
            >
              Refresh
            </Button>
          </Row>
        </Row>

        <p className="text-ink-500 text-sm">
          Work across merch, prizes and perps that needs a person.{' '}
          <Link className="underline" href="/admin/reports">
            Reports
          </Link>{' '}
          and{' '}
          <Link className="underline" href="/admin/spam">
            spam
          </Link>{' '}
          have their own queues.
        </p>

        {error && (
          <AlertBox title="Couldn't load the list">
            {error.message}
            {data && ' Showing the last version that loaded.'}
          </AlertBox>
        )}
        {!!data?.failedSources.length && (
          <AlertBox title="This list is incomplete">
            Couldn't check: {data.failedSources.join(', ')}. Refresh to try
            again, or check those tools directly.
          </AlertBox>
        )}

        {data ? (
          <TodoList
            items={data.items}
            complete={data.failedSources.length === 0}
          />
        ) : (
          !error && <LoadingIndicator />
        )}
      </Col>
    </Page>
  )
}

function TodoList(props: { items: AdminTodoItem[]; complete: boolean }) {
  const { items, complete } = props
  if (items.length === 0)
    // With a source missing, an empty list is not an all-clear.
    return complete ? (
      <Col className="border-ink-200 text-ink-700 items-center rounded-lg border border-dashed py-16 font-semibold">
        Nothing to do
      </Col>
    ) : null

  return (
    <Col className="gap-3">
      {items.map((item) => (
        <TodoCard key={item.id} item={item} />
      ))}
    </Col>
  )
}

function TodoCard(props: { item: AdminTodoItem }) {
  const { item } = props
  const style = SEVERITY_STYLE[item.severity]
  const hidden = item.count - item.entries.length

  return (
    <Col
      className={clsx('bg-canvas-0 gap-3 rounded-lg border p-4', style.card)}
    >
      <Row className="items-center gap-2 text-xs">
        <span
          className={clsx('rounded-full px-2 py-0.5 font-semibold', style.pill)}
        >
          {style.label}
        </span>
        <span className="text-ink-500">{CATEGORY_LABEL[item.category]}</span>
      </Row>

      <Col className="gap-1">
        <span className="text-lg font-semibold">{item.title}</span>
        <span className="text-ink-600 text-sm">{item.detail}</span>
      </Col>

      {item.entries.length > 0 && (
        <Col className="gap-1.5 text-sm">
          {item.entries.map((entry, i) => (
            <Col key={i} className="break-words">
              {entry.href ? (
                <Link
                  href={entry.href}
                  className="text-primary-700 hover:underline"
                >
                  {entry.label}
                </Link>
              ) : (
                <span>{entry.label}</span>
              )}
              {entry.sublabel && (
                <span className="text-ink-500 text-xs">{entry.sublabel}</span>
              )}
            </Col>
          ))}
          {hidden > 0 && (
            <span className="text-ink-500 text-xs">and {hidden} more</span>
          )}
        </Col>
      )}

      <Link
        href={item.actionHref}
        className={clsx(buttonClass('xs', 'indigo-outline'), 'self-start')}
      >
        {item.actionLabel}
      </Link>
    </Col>
  )
}
