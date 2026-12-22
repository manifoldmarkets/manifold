import { useEffect, useState } from 'react'
import { Button } from 'web/components/buttons/button'
import { ConfirmationButton } from 'web/components/buttons/confirmation-button'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { NoSEO } from 'web/components/NoSEO'
import ShortToggle from 'web/components/widgets/short-toggle'
import { Title } from 'web/components/widgets/title'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { useAdmin } from 'web/hooks/use-admin'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'
import { handleCreateSportsMarkets } from 'web/lib/admin/create-sports-markets'
import { api } from 'web/lib/api/api'
import { db } from 'web/lib/supabase/db'
import { LabCard } from '../lab'

export default function AdminPage() {
  useRedirectIfSignedOut()
  const isAdmin = useAdmin()
  const [manaStatus, setManaStatus] = useState(true)
  const [loanStatus, setLoanStatus] = useState(true)
  const [togglesEnabled, setTogglesEnabled] = useState(false)

  const [isLoading, setIsLoading] = useState(false)
  const [isFinished, setIsFinished] = useState(false)
  // Fetched here purely so the count is visible before clicking through —
  // the rest of this page is a directory and says nothing about what is
  // actually waiting.
  const { data: todo } = useAPIGetter(
    'get-admin-todo',
    {},
    undefined,
    undefined,
    isAdmin
  )

  useEffect(() => {
    db.from('system_trading_status')
      .select('*')
      .then((result) => {
        const statuses = result.data ?? []
        setManaStatus(statuses.find((s) => s.token === 'MANA')?.status ?? true)
        setLoanStatus(statuses.find((s) => s.token === 'LOAN')?.status ?? true)
      })
  }, [])

  const toggleStatus = async (token: 'MANA' | 'LOAN') => {
    if (!togglesEnabled) return
    const result = await api('toggle-system-trading-status', { token })
    if (token === 'MANA') {
      setManaStatus(result.status)
    } else {
      setLoanStatus(result.status)
    }
  }

  if (!isAdmin) return <></>

  return (
    <Page trackPageView={'admin page'}>
      <NoSEO />
      <div className="mx-8">
        <Title>
          Admin
          <ModActionTag admin className="ml-2 align-middle" />
        </Title>
        <Row className="mb-4 flex items-center justify-around gap-2 p-2">
          <span> Toggles: {togglesEnabled ? 'Unlocked' : 'Locked'} </span>
          <ShortToggle
            on={togglesEnabled}
            setOn={setTogglesEnabled}
            disabled={false}
          />
          <span>Mana trading: {manaStatus ? 'Enabled' : 'Disabled'}</span>
          <ShortToggle
            on={manaStatus}
            setOn={() => toggleStatus('MANA')}
            disabled={!togglesEnabled}
          />
          <span>Loans: {loanStatus ? 'Enabled' : 'Disabled'}</span>
          <ShortToggle
            on={loanStatus}
            setOn={() => toggleStatus('LOAN')}
            disabled={!togglesEnabled}
          />
        </Row>

        <LabCard
          title={
            todo && todo.openCount > 0
              ? `📋 today — ${todo.openCount} waiting on you`
              : '📋 today'
          }
          description="Unshipped merch, unpaid prizes, perp tasks — one feed"
          href="/admin/todo"
        />

        <LabCard title="🧾 sales" href="/admin/sales" />
        <LabCard title="🎟️ manifest tickets" href="/admin/tickets" />
        <LabCard title="🆕 new users" href="/admin/new-users" />
        <LabCard title="🎁 prize payouts" href="/admin/prize" />
        <LabCard title="💼 job alerts" href="/admin/job-alerts" />
        <LabCard title="🐋 whales" href="/admin/whales" />
        <LabCard title="💹 stats" href="/stats" />
        <LabCard
          title="🍚 umami"
          href="https://analytics.eu.umami.is/websites/ee5d6afd-5009-405b-a69f-04e3e4e3a685"
        />
        <LabCard
          title="🍥 grafana"
          description="db performance"
          href="https://manifoldmarkets.grafana.net/d/TFZtEJh4k/supabase"
        />
        <LabCard
          title="💤 postgres logs"
          href="https://app.supabase.com/project/pxidrgkatumlvfqaxcll/logs/postgres-logs"
        />
        <LabCard title="⚽ sports markets" href="/admin/sports" />
        <LabCard title="📈 create perp market" href="/admin/create-perp" />
        <LabCard title="MNX partner dashboard" href="/admin/mnx" />
        <LabCard
          title="🧭 OpenRouter classifications"
          href="/admin/model-classifications"
        />
        <LabCard title="🤬 reports" href="/admin/reports" />
        <LabCard title="👕 merch management" href="/admin/merch" />
        <LabCard title="🎨 design system" href="/styles" />
        <LabCard title="🌑 test new user" href="/admin/test-user" />
        <LabCard title="👤 update user" href="/admin/update-user" />
        <LabCard
          title="👤 user info & account management"
          href="/admin/user-info"
        />
        <Row className="gap-2">
          <Button onClick={() => api('refresh-all-clients', {})}>
            Refresh all clients
          </Button>
          <ConfirmationButton
            openModalBtn={{
              label: isLoading ? 'Creating...' : 'Create Sports Markets',
              disabled: isLoading,
            }}
            submitBtn={{
              label: 'Create',
              isSubmitting: isLoading,
              color: 'green',
            }}
            onSubmit={() =>
              handleCreateSportsMarkets(setIsLoading, setIsFinished)
            }
          >
            <p>Are you sure you want to create new sports markets?</p>
            <p>
              Make sure you are logged into the Manifold account and have
              ~50,000 mana.
            </p>
          </ConfirmationButton>
          {isFinished && (
            <div className="mt-4 text-green-600">
              ✅ Sports markets created successfully!
            </div>
          )}
        </Row>
      </div>
    </Page>
  )
}
