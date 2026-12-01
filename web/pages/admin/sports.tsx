import { isSportsBdlEnabled } from 'common/bdl/rollout'
import { ChevronDownIcon } from '@heroicons/react/solid'
import { sortBy } from 'lodash'
import { useEffect, useState } from 'react'
import { Page } from 'web/components/layout/page'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Title } from 'web/components/widgets/title'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { Button } from 'web/components/buttons/button'
import { LoadingIndicator } from 'web/components/widgets/loading-indicator'
import { Table } from 'web/components/widgets/table'
import { AlertBox } from 'web/components/widgets/alert-box'
import { ChoicesToggleGroup } from 'web/components/widgets/choices-toggle-group'
import ShortToggle from 'web/components/widgets/short-toggle'
import { NoSEO } from 'web/components/NoSEO'
import { useAdmin, useDev } from 'web/hooks/use-admin'
import { useIsAuthorized, useUser } from 'web/hooks/use-user'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'
import { api, getSimilarGroupsToContract } from 'web/lib/api/api'
import { APIResponse } from 'common/api/schema'
import { ENV, ENV_CONFIG } from 'common/envs/constants'
import { F1_DAYS_AHEAD } from 'common/f1-markets'
import { MAX_GROUPS_PER_MARKET } from 'common/group'
import { slugify } from 'common/util/slugify'
import {
  TOURNAMENT_CONFIGS,
  TournamentConfig,
  WORLD_CUP_2026,
  CHAMPIONS_LEAGUE_2026,
  PREMIER_LEAGUE_2526,
} from 'common/sports'
import { Flag } from 'web/components/sports/sports-match-card'
import {
  AdminLeagueFilter,
  type AdminLeagueSelection,
} from 'web/components/sports/admin-league-filter'
import { AdminLeagueAutomation } from 'web/components/sports/admin-league-automation'
import { AdminCompetitionSwitches } from 'web/components/sports/admin-competition-switches'
import { AdminSportsAttention } from 'web/components/sports/admin-sports-attention'
import { AdminProviderUsage } from 'web/components/sports/admin-provider-usage'
import { AdminScorePolling } from 'web/components/sports/admin-score-polling'
import { AdminKickoffLiquidity } from 'web/components/sports/admin-kickoff-liquidity'
import clsx from 'clsx'
import {
  calendarEntriesFor,
  SPORT_LEAGUE_LABEL,
  getSportsCalendar,
  SportId,
} from 'common/sports-calendar'

// ─── Types ───────────────────────────────────────────────────────────────────

type Fixture = APIResponse<'admin-sports-fixtures'>['fixtures'][number]
type Market = APIResponse<'sports-markets'>['markets'][number]
type CreateResult =
  APIResponse<'admin-sports-create-markets'>['results'][number]
type ResolveLogEntry = APIResponse<'admin-sports-resolve'>['log'][number]

const TOURNAMENTS = Object.values(TOURNAMENT_CONFIGS)

// ─── Sport / competition registry ────────────────────────────────────────────

type ActiveCompetition = {
  type: 'active'
  label: string
  config: TournamentConfig
}
type PendingCompetition = { type: 'pending'; label: string }
type OddsApiCompetition = {
  type: 'odds-api'
  label: string
  competitionId: string
  sportsLeague: string
  /** Why every phase is locked: the dry run creates nothing until it's unlocked. */
  locked?: string
}
// F1 from BALLDONTLIE (common/f1-markets.ts), created by hand on dev or prod.
// The daily job creates them too, for a phase switched on.
type F1Competition = {
  type: 'bdl-f1'
  label: string
  competitionId: string
  sportsLeague: string
}
type CompetitionOption =
  | ActiveCompetition
  | PendingCompetition
  | OddsApiCompetition
  | F1Competition

type SportCategory = {
  id: string
  label: string
  competitions: CompetitionOption[]
}

// Soccer competitions wired to football-data keep their TournamentConfig; every
// other competition comes from the sports calendar (common/sports-calendar.ts):
// with an Odds API key it can be created from here, without one it is pending.
const CALENDAR_SPORTS: { id: SportId; label: string }[] = [
  { id: 'nfl', label: 'NFL' },
  { id: 'cfb', label: 'College Football' },
  { id: 'f1', label: 'F1' },
  { id: 'tdf', label: 'Tour de France' },
  { id: 'mlb', label: 'MLB' },
  { id: 'nba', label: 'NBA' },
  { id: 'wnba', label: 'WNBA' },
  { id: 'nhl', label: 'NHL' },
  { id: 'cbb', label: 'College Basketball' },
  { id: 'football', label: 'Football' },
  { id: 'basketball', label: 'Basketball' },
  { id: 'wcbb', label: 'WNCAAB' },
  { id: 'hockey', label: 'Ice Hockey' },
  { id: 'afl', label: 'AFL' },
  { id: 'nrl', label: 'NRL' },
  { id: 'handball', label: 'Handball' },
  { id: 'tennis', label: 'Tennis' },
]

// Competitions that can be created from here come first; those locked until
// their settlement rule is validated follow, then those with no provider.
function calendarCompetitions(sport: SportId): CompetitionOption[] {
  const seen = new Set<string>()
  const out: CompetitionOption[] = []
  for (const e of getSportsCalendar()) {
    if (e.provider === 'bdl' || e.sport !== sport || seen.has(e.competitionId))
      continue
    seen.add(e.competitionId)
    const locked = calendarEntriesFor(e.competitionId).every((p) => p.locked)
      ? e.locked
      : undefined
    out.push(
      e.oddsKey
        ? {
            type: 'odds-api',
            label: e.competition,
            competitionId: e.competitionId,
            sportsLeague: SPORT_LEAGUE_LABEL[e.sport],
            locked,
          }
        : e.provider === 'bdl-f1'
        ? {
            type: 'bdl-f1',
            label: e.competition,
            competitionId: e.competitionId,
            sportsLeague: SPORT_LEAGUE_LABEL[e.sport],
          }
        : { type: 'pending', label: e.competition }
    )
  }
  return sortBy(out, (c) =>
    c.type === 'odds-api' ? (c.locked ? 1 : 0) : c.type === 'bdl-f1' ? 0 : 2
  )
}

const SPORT_CATEGORIES: SportCategory[] = [
  {
    id: 'soccer',
    label: 'Soccer',
    competitions: [
      { type: 'active', label: 'World Cup 2026', config: WORLD_CUP_2026 },
      {
        type: 'active',
        label: 'Champions League 2026',
        config: CHAMPIONS_LEAGUE_2026,
      },
      {
        type: 'active',
        label: 'Premier League 2025/26',
        config: PREMIER_LEAGUE_2526,
      },
      ...calendarCompetitions('soccer'),
    ],
  },
  ...CALENDAR_SPORTS.map(({ id, label }) => ({
    id,
    label,
    competitions: calendarCompetitions(id),
  })),
]

const STAGE_LABELS: Record<string, string> = {
  REGULAR_SEASON: 'Regular Season',
  GROUP_STAGE: 'Group Stage',
  LEAGUE_PHASE: 'League Phase',
  LAST_32: 'Round of 32',
  LAST_16: 'Round of 16',
  ROUND_OF_16: 'Round of 16',
  QUARTER_FINALS: 'Quarterfinal',
  SEMI_FINALS: 'Semifinal',
  THIRD_PLACE: 'Third Place',
  FINAL: 'Final',
}

const STATUS_COLORS: Record<string, string> = {
  created: 'text-green-600',
  'dry-run': 'text-blue-600',
  skipped: 'text-ink-400',
  error: 'text-red-600',
}

function todayStr() {
  return new Date().toISOString().slice(0, 10)
}
function plusDays(date: string, n: number) {
  const d = new Date(date)
  d.setDate(d.getDate() + n)
  return d.toISOString().slice(0, 10)
}

// ─── Section wrapper ──────────────────────────────────────────────────────────

function Section(props: {
  title: string
  children: React.ReactNode
  defaultOpen?: boolean
  keepMounted?: boolean
  visible?: boolean
}) {
  const [open, setOpen] = useState(props.defaultOpen ?? true)
  if (props.visible === false) return null
  return (
    <div className="border-ink-200 mb-6 rounded-lg border">
      <button
        onClick={() => setOpen((o) => !o)}
        className="bg-ink-50 hover:bg-ink-100 flex w-full items-center justify-between rounded-t-lg px-4 py-3 text-left"
      >
        <span className="text-ink-800 font-semibold">{props.title}</span>
        <span className="text-ink-400 text-sm">{open ? '▲' : '▼'}</span>
      </button>
      {(open || props.keepMounted) && (
        <div hidden={!open} className="p-4">
          {props.children}
        </div>
      )}
    </div>
  )
}

// Ticks or unticks every game an Odds API dry run would create.
function OddsApiSelectAll(props: {
  results: { eventId: string; status: string }[]
  selected: Set<string>
  setSelected: (selected: Set<string>) => void
}) {
  const { results, selected, setSelected } = props
  const creatable = results.filter((r) => r.status === 'dry-run')
  return (
    <Row className="items-center gap-2 text-sm">
      <input
        type="checkbox"
        aria-label="Tick every game"
        checked={creatable.length > 0 && selected.size === creatable.length}
        onChange={(e) =>
          setSelected(
            new Set(e.target.checked ? creatable.map((r) => r.eventId) : [])
          )
        }
      />
      <span className="text-ink-600">
        {selected.size} of {creatable.length} games ticked
      </span>
    </Row>
  )
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function SportsAdminPage() {
  return isSportsBdlEnabled() ? <ScopedSportsAdmin /> : <SportsAdmin />
}

function ScopedSportsAdmin() {
  const user = useUser()
  return <ProviderAdmin key={user?.id ?? 'signed-out'} />
}

type ProviderSection = 'bdl' | 'other'
function ProviderNav({
  section,
  choose,
  disabled,
}: {
  section: ProviderSection
  choose: (value: ProviderSection) => void
  disabled?: boolean
}) {
  return (
    <ChoicesToggleGroup
      className="mb-4"
      ariaLabel="Sports provider"
      color="gray"
      currentChoice={section}
      disabled={disabled}
      choicesMap={{ BALLDONTLIE: 'bdl', 'Other providers': 'other' }}
      setChoice={(v) => {
        if (v === 'bdl' || v === 'other') choose(v)
      }}
    />
  )
}

function ProviderAdmin() {
  useRedirectIfSignedOut()
  const user = useUser()
  const admin = useAdmin()
  const authorized = useIsAuthorized()
  const [section, setSection] = useState<ProviderSection>('bdl')
  const [league, setLeague] = useState<AdminLeagueSelection>('all')
  const [saving, setSaving] = useState(false)
  const [pollingWrites, setPollingWrites] = useState(0)
  const busy = saving || pollingWrites > 0
  if (!admin || !user) return <SportsAdmin />
  if (!authorized) return <LoadingIndicator />
  if (section === 'other') return <SportsAdmin chooseProvider={setSection} />
  return (
    <Page trackPageView="sports admin page">
      <NoSEO />
      <div className="mx-auto w-full min-w-0 max-w-5xl space-y-4 px-4 pb-16">
        <Title>
          Sports Admin <ModActionTag admin className="ml-2 align-middle" />
        </Title>
        <ProviderNav section={section} choose={setSection} disabled={busy} />
        <AdminProviderUsage />
        <AdminLeagueFilter value={league} choose={setLeague} disabled={busy} />
        <AdminLeagueAutomation
          key={league}
          selectedLeague={league}
          busy={busy}
          setBusy={setSaving}
        />
        <Section
          title="League operations"
          visible={league !== 'all'}
          defaultOpen={false}
        >
          <AdminScorePolling
            provider="bdl"
            league={league === 'all' ? undefined : league}
            onPendingChange={(delta) => setPollingWrites((n) => n + delta)}
          />
        </Section>
        <Section
          title="Markets needing attention"
          visible={league !== 'all'}
          defaultOpen={false}
        >
          <AdminSportsAttention providerGroup="bdl" overdue={[]} />
        </Section>
      </div>
    </Page>
  )
}

function SportsAdmin({
  chooseProvider,
}: {
  chooseProvider?: (value: ProviderSection) => void
}) {
  useRedirectIfSignedOut()
  // Both hooks run on every render; `useAdmin() || useDev()` skipped one.
  const admin = useAdmin()
  const dev = useDev()
  const isAdmin = admin || dev

  const [allSports, setAllSports] = useState(!!chooseProvider)
  const [savingSwitch, setSavingSwitch] = useState(false)
  const [pollingWrites, setPollingWrites] = useState(0)
  const [selectedSportId, setSelectedSportId] = useState<string>('soccer')
  const [selectedCompetition, setSelectedCompetition] =
    useState<CompetitionOption>(SPORT_CATEGORIES[0].competitions[0])

  const selectedSport = SPORT_CATEGORIES.find((s) => s.id === selectedSportId)!
  // Active competitions have a wired TournamentConfig; pending ones don't yet.
  const isApiConnected = selectedCompetition.type === 'active'
  const isOddsApi = selectedCompetition.type === 'odds-api'
  // F1 reuses the Odds API panel: preview, tick, create.
  const isF1 = selectedCompetition.type === 'bdl-f1'
  // Keep a non-null tournament reference for existing logic — falls back to WC
  // when a pending competition is selected so the rest of the page doesn't crash.
  const [tournament, setTournament] = useState<TournamentConfig>(TOURNAMENTS[0])

  // Tournament settings (persist to localStorage)
  const settingsKey = `sports_settings_${tournament.footballDataCode}`
  // How many extra tags actually fit: markets allow MAX_GROUPS_PER_MARKET topics
  // total, and the official + configured groups already consume some slots.
  const baseGroupCount =
    1 +
    (ENV === 'DEV'
      ? tournament.additionalGroupIds.dev
      : tournament.additionalGroupIds.prod
    ).length
  const maxExtraTags = Math.max(0, MAX_GROUPS_PER_MARKET - baseGroupCount)
  const [groupSlug, setGroupSlug] = useState(tournament.officialGroupSlug)
  const [dashboardUrl, setDashboardUrl] = useState(
    `${ENV_CONFIG.domain}${tournament.dashboardPath}`
  )
  const [customNote, setCustomNote] = useState('')
  const [stageTiers, setStageTiers] = useState<Record<string, number>>(
    tournament.stageLiquidityTiers as Record<string, number>
  )
  // Extra topic-group slugs every created market gets tagged with, on top of the
  // tournament's configured groups. Added manually or via the AI suggester.
  const [extraTags, setExtraTags] = useState<string[]>([])
  const [tagInput, setTagInput] = useState('')
  const [suggesting, setSuggesting] = useState(false)

  useEffect(() => {
    try {
      const saved = localStorage.getItem(settingsKey)
      if (saved) {
        const s = JSON.parse(saved)
        if (s.groupSlug) setGroupSlug(s.groupSlug)
        if (s.dashboardUrl) setDashboardUrl(s.dashboardUrl)
        if (s.customNote !== undefined) setCustomNote(s.customNote)
        if (s.stageTiers) setStageTiers(s.stageTiers)
        if (Array.isArray(s.extraTags)) setExtraTags(s.extraTags)
      }
    } catch {}
  }, [settingsKey])

  function saveSettings() {
    localStorage.setItem(
      settingsKey,
      JSON.stringify({
        groupSlug,
        dashboardUrl,
        customNote,
        stageTiers,
        extraTags,
      })
    )
    alert('Settings saved.')
  }

  function addTag(slug: string) {
    const s = slugify(slug)
    if (!s || extraTags.includes(s)) return
    if (extraTags.length >= maxExtraTags) {
      alert(
        `Only ${maxExtraTags} extra tag(s) fit — markets allow ${MAX_GROUPS_PER_MARKET} ` +
          `topics total and ${baseGroupCount} are used by the official/configured groups.`
      )
      return
    }
    setExtraTags((t) => [...t, s])
  }

  async function suggestTags() {
    setSuggesting(true)
    try {
      // Reuse Manifold's topic suggester (embedding similarity) on a
      // representative match question for this tournament.
      const sample = `${sampleTeams.home} vs ${sampleTeams.away} [${tournament.shortLabel}]`
      const res = (await getSimilarGroupsToContract({ question: sample })) as {
        groups?: Array<{ slug: string }>
        error?: string
      }
      if (res.error) {
        alert(`Suggester error: ${res.error}`)
        return
      }
      // Drop any suggestion that's already the official group, then merge/dedup
      // and cap to the slots that fit (the rest of the topic budget is reserved
      // for the official + configured groups).
      const slugs = (res.groups ?? [])
        .map((g) => g.slug)
        .filter((s) => s !== tournament.officialGroupSlug)
      if (slugs.length === 0) {
        alert(
          'No matching topics found. The suggester ranks by topic activity ' +
            '(importance score), which is ~0 on dev, so it generally only ' +
            'returns results on prod. Add tags manually here for now.'
        )
      } else {
        const merged = Array.from(new Set([...extraTags, ...slugs]))
        if (merged.length > maxExtraTags) {
          alert(
            `Added the first ${maxExtraTags} tag(s) that fit (markets allow ` +
              `${MAX_GROUPS_PER_MARKET} topics; ${baseGroupCount} already used). ` +
              `Some suggestions were dropped.`
          )
        }
        setExtraTags(merged.slice(0, maxExtraTags))
      }
    } catch (e) {
      alert(
        `Suggestion failed: ${e instanceof Error ? e.message : 'Unknown error'}`
      )
    } finally {
      setSuggesting(false)
    }
  }

  // Fixtures state
  const [dateFrom, setDateFrom] = useState(todayStr())
  const [dateTo, setDateTo] = useState(plusDays(todayStr(), 14))
  const [stageFilter, setStageFilter] = useState<string>('ALL')
  const [dryRun, setDryRun] = useState(true)
  const [fixtures, setFixtures] = useState<Fixture[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [fixturesLoading, setFixturesLoading] = useState(false)
  const [fixturesError, setFixturesError] = useState<string | null>(null)

  // Creation state
  const [dryRunReviewed, setDryRunReviewed] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createResults, setCreateResults] = useState<CreateResult[]>([])
  const [groupStatus, setGroupStatus] = useState<{
    id: string
    created: boolean
    restricted: boolean
  } | null>(null)

  // Markets state
  const [markets, setMarkets] = useState<Market[]>([])
  const [marketsLoading, setMarketsLoading] = useState(false)
  const [marketFilter, setMarketFilter] = useState<string>('ALL')

  // Community markets state
  const [communitySearch, setCommunitySearch] = useState('')
  const [communityAllMarkets, setCommunityAllMarkets] = useState<
    Array<{
      id: string
      question: string
      slug: string
      outcomeType: string
      sportsEventId?: string
    }>
  >([])
  const [communitySearching, setCommunitySearching] = useState(false)
  const [communityAdding, setCommunityAdding] = useState<string | null>(null)
  // A topic (slug) the admin browses to find community markets to add. We never
  // default to the official match group — ms-official markets are strictly the
  // fixtures, which live on the official dashboard and are excluded here.
  const [communityTopicDraft, setCommunityTopicDraft] = useState('')
  const [communityTopicSlug, setCommunityTopicSlug] = useState('')
  const [communityInitStatus, setCommunityInitStatus] = useState<{
    groupId: string
    groupCreated: boolean
    dashboardId: string
  } | null>(null)
  const [communityIniting, setCommunityIniting] = useState(false)

  // Load the chosen topic's markets; filter client-side for substring matching.
  useEffect(() => {
    if (!isAdmin || allSports) return
    const slug = communityTopicSlug.trim()
    if (!slug) {
      setCommunityAllMarkets([])
      return
    }
    let cancelled = false
    setCommunitySearch('')
    setCommunitySearching(true)
    ;(
      api('search-markets', {
        topicSlug: slug,
        limit: 200,
        filter: 'all',
        sort: 'newest',
      } as any) as Promise<any[]>
    )
      .then((data) => {
        // Exclude the official match markets (they carry sportsEventId): those
        // are strictly fixtures shown on the official dashboard and must never be
        // added to a community dashboard. What's left is community-eligible.
        if (!cancelled)
          setCommunityAllMarkets(
            (data ?? []).filter((m: any) => !m.sportsEventId)
          )
      })
      .catch(() => {
        if (!cancelled) setCommunityAllMarkets([])
      })
      .finally(() => {
        if (!cancelled) setCommunitySearching(false)
      })
    return () => {
      cancelled = true
    }
  }, [communityTopicSlug, isAdmin, allSports])

  // Resolution state
  const [resolveLog, setResolveLog] = useState<ResolveLogEntry[]>([])
  const [resolving, setResolving] = useState(false)
  const [lastResolved, setLastResolved] = useState<string | null>(null)

  // Odds API creation state (NFL, CFB, MLB, NBA, WNBA)
  const [oddsApiDryRun, setOddsApiDryRun] = useState(true)
  const [oddsApiCreating, setOddsApiCreating] = useState(false)
  const [oddsApiRan, setOddsApiRan] = useState(false)
  const [oddsApiResults, setOddsApiResults] = useState<
    Array<{
      eventId: string
      question: string
      status: string
      reason: string | null
    }>
  >([])
  const [oddsApiLogIsPreview, setOddsApiLogIsPreview] = useState(false)
  // The games ticked in the last dry run. Null until a dry run has listed
  // some; after that, creating makes only these.
  const [oddsApiSelected, setOddsApiSelected] = useState<Set<string> | null>(
    null
  )
  const oddsCompetitionId =
    selectedCompetition.type === 'odds-api' ||
    selectedCompetition.type === 'bdl-f1'
      ? selectedCompetition.competitionId
      : undefined
  useEffect(() => {
    setOddsApiResults([])
    setOddsApiRan(false)
    setOddsApiSelected(null)
    setOddsApiDryRun(true)
  }, [oddsCompetitionId])

  // Alerts: markets needing attention
  const alertMarkets = markets.filter((m) => m.needsAttention)
  const [handledAlerts, setHandledAlerts] = useState<Set<string>>(new Set())

  if (!isAdmin) return <></>

  async function fetchFixtures() {
    setFixturesLoading(true)
    setFixturesError(null)
    setDryRunReviewed(false)
    try {
      const data = await api('admin-sports-fixtures', {
        competitionCode: tournament.footballDataCode,
        dateFrom,
        dateTo,
        stage: stageFilter === 'ALL' ? undefined : stageFilter,
      })
      setFixtures(data.fixtures)
      setSelectedIds(
        new Set(
          data.fixtures
            .filter(
              (f) =>
                !f.existingMarketId && ['SCHEDULED', 'TIMED'].includes(f.status)
            )
            .map((f) => f.id)
        )
      )
    } catch (e: unknown) {
      setFixturesError(
        e instanceof Error ? e.message : 'Failed to fetch fixtures'
      )
    } finally {
      setFixturesLoading(false)
    }
  }

  async function fetchMarkets() {
    setMarketsLoading(true)
    try {
      const leagueLabel =
        selectedCompetition.type === 'odds-api' ||
        selectedCompetition.type === 'bdl-f1'
          ? selectedCompetition.sportsLeague
          : tournament.sportsLeague
      const data = await api('sports-markets', {
        sportsLeague: leagueLabel,
      })
      setMarkets(data.markets)
    } catch {}
    setMarketsLoading(false)
  }

  async function runCreate() {
    if (selectedIds.size === 0) return
    setCreating(true)
    setCreateResults([])
    try {
      const data = await api('admin-sports-create-markets', {
        competitionCode: tournament.footballDataCode,
        matchIds: [...selectedIds],
        dryRun,
        customNote: customNote || undefined,
        dashboardUrl: dashboardUrl || undefined,
        liquidityTierOverrides: stageTiers,
        extraGroupSlugs: extraTags.length > 0 ? extraTags : undefined,
      })
      setCreateResults(data.results)
      setGroupStatus({
        id: data.groupId,
        created: data.groupCreated,
        restricted: data.groupRestricted,
      })
      if (!dryRun) {
        setDryRunReviewed(false)
        await fetchMarkets()
      } else {
        setDryRunReviewed(true)
      }
    } catch (e: unknown) {
      alert(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`)
    } finally {
      setCreating(false)
    }
  }

  async function runResolve() {
    if (!isApiConnected) return
    setResolving(true)
    try {
      const data = await api('admin-sports-resolve', {
        competitionCode: tournament.footballDataCode,
      })
      setResolveLog(data.log)
      setLastResolved(new Date().toLocaleString())
      await fetchMarkets()
    } catch (e: unknown) {
      alert(
        `Resolution error: ${e instanceof Error ? e.message : 'Unknown error'}`
      )
    } finally {
      setResolving(false)
    }
  }

  async function runOddsApiCreate() {
    if (
      selectedCompetition.type !== 'odds-api' &&
      selectedCompetition.type !== 'bdl-f1'
    )
      return
    setOddsApiCreating(true)
    setOddsApiResults([])
    try {
      const picked =
        oddsApiDryRun || !oddsApiSelected ? undefined : [...oddsApiSelected]
      const data =
        selectedCompetition.type === 'bdl-f1'
          ? {
              results: (
                await api('admin-sports-create-f1-markets', {
                  competitionId: selectedCompetition.competitionId,
                  dryRun: oddsApiDryRun,
                  keys: picked,
                })
              ).results.map(({ key, ...r }) => ({ ...r, eventId: key })),
            }
          : await api('admin-sports-create-odds-markets', {
              competitionId: selectedCompetition.competitionId,
              dryRun: oddsApiDryRun,
              eventIds: picked,
            })
      setOddsApiResults(data.results)
      setOddsApiRan(true)
      setOddsApiLogIsPreview(oddsApiDryRun)
      if (oddsApiDryRun) {
        setOddsApiSelected(
          new Set(
            data.results
              .filter((r) => r.status === 'dry-run')
              .map((r) => r.eventId)
          )
        )
      } else {
        // Back to previewing, so a second click can't create the games that
        // were left unticked.
        setOddsApiSelected(null)
        setOddsApiDryRun(true)
      }
    } catch (e: unknown) {
      alert(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`)
    } finally {
      setOddsApiCreating(false)
    }
  }

  function onCommunitySearch(val: string) {
    setCommunitySearch(val)
  }

  const communityResults = communitySearch.trim()
    ? communityAllMarkets.filter((m) =>
        m.question.toLowerCase().includes(communitySearch.toLowerCase())
      )
    : communityAllMarkets

  async function addCommunityMarket(contractId: string) {
    setCommunityAdding(contractId)
    try {
      await api('admin-sports-community-market', {
        competitionCode: tournament.footballDataCode,
        contractId,
        action: 'add',
      })
      alert('Market added to community tab.')
    } catch (e: unknown) {
      alert(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`)
    } finally {
      setCommunityAdding(null)
    }
  }

  async function removeCommunityMarket(contractId: string) {
    if (!confirm('Remove this market from the community tab?')) return
    try {
      await api('admin-sports-community-market', {
        competitionCode: tournament.footballDataCode,
        contractId,
        action: 'remove',
      })
      alert('Market removed.')
    } catch (e: unknown) {
      alert(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`)
    }
  }

  async function initCommunity() {
    setCommunityIniting(true)
    try {
      const result = await api('admin-sports-init-community', {
        competitionCode: tournament.footballDataCode,
      })
      setCommunityInitStatus(result)
    } catch (e: unknown) {
      alert(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`)
    } finally {
      setCommunityIniting(false)
    }
  }

  // New, creatable fixtures — same predicate as the initial auto-select, so
  // "Select all" can't pick up POSTPONED/non-scheduled rows the user is shown
  // as greyed-out.
  const selectableFixtures = fixtures.filter(
    (f) => !f.existingMarketId && ['SCHEDULED', 'TIMED'].includes(f.status)
  )

  const filteredMarkets =
    marketFilter === 'ALL'
      ? markets
      : marketFilter === 'OVERDUE'
      ? markets.filter((m) => m.needsAttention)
      : marketFilter === 'RESOLVED'
      ? markets.filter((m) => m.resolution)
      : markets.filter((m) => !m.resolution)

  // Description preview — uses tournament-specific sample teams
  const sampleTeams =
    tournament.footballDataCode === 'CL'
      ? {
          home: 'Arsenal FC',
          away: 'Club Atlético de Madrid',
          stage: 'SF',
          date: 'Tue, 05 May 2026 19:00:00 UTC',
        }
      : {
          home: 'Brazil',
          away: 'Argentina',
          stage: 'Group E',
          date: 'Thu, 02 Jul 2026 19:00:00 UTC',
        }
  const sampleDashboardHref = dashboardUrl
    ? (() => {
        try {
          const u = new URL(
            dashboardUrl.startsWith('/') || dashboardUrl.startsWith('http')
              ? dashboardUrl
              : `https://${dashboardUrl}`
          )
          return u.pathname + u.search + u.hash
        } catch {
          return dashboardUrl.startsWith('/')
            ? dashboardUrl
            : `/${dashboardUrl}`
        }
      })()
    : null
  const sampleDesc = [
    `**${sampleTeams.home} vs ${sampleTeams.away} · ${sampleTeams.stage} · Kickoff ${sampleTeams.date}**`,
    `*Resolves to the winning team or draw (90 min regulation).*`,
    customNote || '[Your custom tournament note will appear here]',
    'This market resolves automatically after the match concludes based on official results.',
    sampleDashboardHref
      ? `[Visit the ${tournament.name} Dashboard](${sampleDashboardHref})`
      : '',
    `Created and managed by [@ManifoldSports](https://${ENV_CONFIG.domain}/ManifoldSports)`,
  ]
    .filter((l) => l !== undefined && l !== '')
    .join('\n\n\n')

  const busy =
    savingSwitch ||
    pollingWrites > 0 ||
    creating ||
    oddsApiCreating ||
    resolving ||
    communityAdding !== null ||
    communityIniting ||
    fixturesLoading ||
    marketsLoading ||
    communitySearching ||
    suggesting

  return (
    <Page trackPageView={'sports admin page'}>
      <NoSEO />
      <div className="mx-auto w-full min-w-0 max-w-5xl px-4 pb-16">
        <Title>
          Sports Admin
          {admin && <ModActionTag admin className="ml-2 align-middle" />}
        </Title>
        {chooseProvider && (
          <ProviderNav
            section="other"
            choose={chooseProvider}
            disabled={busy}
          />
        )}

        <div
          hidden={allSports}
          className="border-ink-200 bg-ink-50 text-ink-600 mb-6 rounded-lg border p-4 text-sm"
        >
          <p className="text-ink-800 mb-1 font-medium">How this works</p>
          <ul className="ml-4 list-disc space-y-1">
            <li>
              Game markets are created <strong>automatically</strong> by the{' '}
              <code>sports-odds-create</code> job at 6:07&nbsp;AM and
              12:07&nbsp;PM&nbsp;LA, two weeks ahead, for the phases switched on
              below, owned by <strong>@ManifoldSports</strong>. Use the Odds API
              section to <strong>preview</strong> (dry run) or create on demand.
            </li>
            <li>
              <code>sports-odds-resolve</code> writes live scores as often as
              set below and <strong>auto-resolves</strong> games from the final,
              whether or not their competition is switched on. The football-data
              pipeline (the World Cup) runs separately.
            </li>
            <li>
              Each market is tagged into the official group + any extra topics
              you set below, with all native columns populated (feed ranking,
              search, personalized feeds all work).
            </li>
          </ul>
        </div>

        <Section
          title="Scheduler switches"
          visible={!chooseProvider}
          defaultOpen
        >
          <AdminCompetitionSwitches otherProvidersOnly={isSportsBdlEnabled()} />
        </Section>

        <Section title="Kickoff liquidity">
          <AdminKickoffLiquidity />
        </Section>

        <Section
          title="Live scores and credits"
          visible={!allSports}
          defaultOpen
        >
          <AdminScorePolling
            provider={isSportsBdlEnabled() ? 'other' : undefined}
            onPendingChange={
              chooseProvider
                ? (delta) => setPollingWrites((n) => n + delta)
                : undefined
            }
          />
        </Section>

        {/* ── 1. Sport + Competition Selector ── */}
        <Section
          title={allSports ? 'Sport' : '1. Sport & Competition'}
          defaultOpen
        >
          <Row
            className={clsx(
              'flex-wrap items-end gap-4',
              allSports && '[&>:not(:first-child)]:hidden'
            )}
          >
            {/* Sport */}
            <Col className="gap-1">
              <label
                htmlFor="sports-admin-sport"
                className="text-ink-600 text-xs font-medium"
              >
                Sport
              </label>
              <div className="relative">
                <select
                  id="sports-admin-sport"
                  value={allSports ? 'all' : selectedSportId}
                  disabled={!!chooseProvider && busy}
                  onChange={(e) => {
                    const all = chooseProvider && e.target.value === 'all'
                    setAllSports(!!all)
                    if (all || e.target.value === selectedSportId) return
                    const sport = SPORT_CATEGORIES.find(
                      (s) => s.id === e.target.value
                    )!
                    if (!sport.competitions.length) return
                    setSelectedSportId(sport.id)
                    const first = sport.competitions[0]
                    setSelectedCompetition(first)
                    if (
                      first.type === 'active' &&
                      (!chooseProvider || first.config !== tournament)
                    ) {
                      setTournament(first.config)
                      setGroupSlug(first.config.officialGroupSlug)
                      setDashboardUrl(
                        `${ENV_CONFIG.domain}${first.config.dashboardPath}`
                      )
                      setStageTiers(
                        first.config.stageLiquidityTiers as Record<
                          string,
                          number
                        >
                      )
                      setCustomNote('')
                      setExtraTags([])
                    }
                    setFixtures([])
                    setMarkets([])
                    setCreateResults([])
                  }}
                  className="border-ink-300 bg-canvas-0 text-ink-900 w-36 appearance-none rounded border px-3 py-2 pr-8 text-sm"
                >
                  {chooseProvider && <option value="all">All sports</option>}
                  {SPORT_CATEGORIES.map((s) => (
                    <option
                      key={s.id}
                      value={s.id}
                      disabled={!!chooseProvider && !s.competitions.length}
                    >
                      {s.label}
                    </option>
                  ))}
                </select>
                <ChevronDownIcon className="text-ink-400 pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2" />
              </div>
            </Col>

            {/* Competition */}
            <Col className="gap-1">
              <label
                htmlFor="sports-admin-competition"
                className="text-ink-600 text-xs font-medium"
              >
                Competition
              </label>
              <div className="relative">
                <select
                  id="sports-admin-competition"
                  disabled={!!chooseProvider && busy}
                  value={selectedCompetition.label}
                  onChange={(e) => {
                    const comp = selectedSport.competitions.find(
                      (c) => c.label === e.target.value
                    )!
                    setSelectedCompetition(comp)
                    if (
                      comp.type === 'active' &&
                      (!chooseProvider || comp.config !== tournament)
                    ) {
                      setTournament(comp.config)
                      setGroupSlug(comp.config.officialGroupSlug)
                      setDashboardUrl(
                        `${ENV_CONFIG.domain}${comp.config.dashboardPath}`
                      )
                      setStageTiers(
                        comp.config.stageLiquidityTiers as Record<
                          string,
                          number
                        >
                      )
                      setCustomNote('')
                      setExtraTags([])
                    }
                    setFixtures([])
                    setMarkets([])
                    setCreateResults([])
                  }}
                  className="border-ink-300 bg-canvas-0 text-ink-900 w-56 appearance-none rounded border px-3 py-2 pr-8 text-sm"
                >
                  {selectedSport.competitions.map((c) => (
                    <option key={c.label} value={c.label}>
                      {c.label}
                      {c.type === 'pending'
                        ? ' (API pending)'
                        : c.type === 'odds-api' && c.locked
                        ? ' (needs validation)'
                        : ''}
                    </option>
                  ))}
                </select>
                <ChevronDownIcon className="text-ink-400 pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2" />
              </div>
            </Col>

            {/* Active competition metadata / pending notice */}
            {isApiConnected ? (
              <Col className="text-ink-500 gap-0.5 text-xs">
                <span>
                  {tournament.startDate} → {tournament.endDate}
                </span>
                <span className="font-mono">{tournament.footballDataCode}</span>
              </Col>
            ) : selectedCompetition.type === 'odds-api' &&
              selectedCompetition.locked ? (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                <span className="font-semibold">Needs validation</span> —{' '}
                {selectedCompetition.locked}. The dry run below creates nothing
                until the phase is unlocked in the calendar.
              </div>
            ) : isOddsApi ? (
              <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-700">
                <span className="font-semibold">The Odds API</span> — market
                creation available below
              </div>
            ) : isF1 ? (
              <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-700">
                <span className="font-semibold">BALLDONTLIE</span> — market
                creation available below. The daily job also creates them for a
                phase switched on above, and the resolver pays them out two
                hours after each closes.
              </div>
            ) : (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                <span className="font-semibold">API not yet connected</span> —
                this competition is in the calendar but market creation and
                resolution aren't available until the data provider is wired up.
              </div>
            )}
          </Row>
        </Section>

        <Section
          title="Scheduler switches"
          visible={!!chooseProvider}
          defaultOpen
        >
          <AdminCompetitionSwitches
            otherProvidersOnly
            sportScope={allSports ? 'all' : selectedSportId}
            onSaving={setSavingSwitch}
            supplemental={
              allSports
                ? SPORT_CATEGORIES.flatMap(({ id: sport, competitions }) =>
                    competitions
                      .filter(
                        (c) => c.type === 'active' || c.type === 'pending'
                      )
                      .map((c) => ({
                        sport,
                        label: c.label,
                        details:
                          c.type === 'active' ? (
                            <LegacyTournamentTiers
                              tournament={c.config}
                              onSave={
                                c.config === tournament
                                  ? setStageTiers
                                  : undefined
                              }
                            />
                          ) : (
                            <p className="text-ink-500 text-xs">
                              Calendar only · No creation feed
                            </p>
                          ),
                      }))
                  )
                : undefined
            }
          />
        </Section>

        {/* ── 2. Tournament Settings ── */}
        {!isOddsApi && !isF1 && (
          <Section
            visible={!allSports}
            title={`2. Competition Settings${
              !isApiConnected ? ' — unavailable' : ''
            }`}
          >
            {!isApiConnected ? (
              <p className="text-ink-400 text-sm">
                Select an active competition above to configure settings.
              </p>
            ) : null}
            <Col
              className="gap-5"
              style={
                !isApiConnected ? { opacity: 0.4, pointerEvents: 'none' } : {}
              }
            >
              {/* Tag + group status */}
              <Col className="gap-1.5">
                <label
                  htmlFor="sports-admin-group-slug"
                  className="text-ink-700 text-sm font-medium"
                >
                  Official group tag
                </label>
                <Row className="gap-2">
                  <input
                    id="sports-admin-group-slug"
                    type="text"
                    value={groupSlug}
                    onChange={(e) => setGroupSlug(e.target.value)}
                    placeholder="ms-official-wc2026"
                    className="border-ink-300 bg-canvas-0 text-ink-900 w-72 rounded border px-3 py-1.5 font-mono text-sm"
                  />
                </Row>
                <p className="text-ink-400 text-xs">
                  Convention: <code>ms-official-[tournament]-[year]</code>.
                  Group is auto-created as curated (admin-restricted) on first
                  creation run.
                </p>
                {groupStatus && (
                  <span
                    className={clsx(
                      'mt-1 text-xs font-medium',
                      groupStatus.restricted
                        ? 'text-green-600'
                        : 'text-yellow-600'
                    )}
                  >
                    {groupStatus.created
                      ? `✅ Group created (${groupStatus.id}) — admin-restricted`
                      : groupStatus.restricted
                      ? `✅ Group exists and restricted (${groupStatus.id})`
                      : `⚠️ Group exists but will be restricted on next run`}
                  </span>
                )}
              </Col>

              {/* Dashboard URL */}
              <Col className="gap-1.5">
                <label
                  htmlFor="sports-admin-dashboard-url"
                  className="text-ink-700 text-sm font-medium"
                >
                  Dashboard URL
                </label>
                <input
                  id="sports-admin-dashboard-url"
                  type="text"
                  value={dashboardUrl}
                  onChange={(e) => setDashboardUrl(e.target.value)}
                  placeholder="manifold.markets/dashboard/ms-official-wc2026"
                  className="border-ink-300 bg-canvas-0 text-ink-900 w-full max-w-lg rounded border px-3 py-1.5 text-sm"
                />
                <p className="text-ink-400 text-xs">
                  Auto-appended to every market description.
                </p>
              </Col>

              {/* Custom note */}
              <Col className="gap-1.5">
                <label
                  htmlFor="sports-admin-custom-note"
                  className="text-ink-700 text-sm font-medium"
                >
                  Custom tournament note
                </label>
                <p className="text-ink-400 text-xs">
                  Tokens available:{' '}
                  <code className="bg-ink-100 rounded px-1 text-xs">
                    {'{team1}'} {'{team2}'} {'{kickoff}'} {'{stage}'}{' '}
                    {'{dashboard_url}'}
                  </code>
                  . Written once, appears in all market descriptions.
                </p>
                <textarea
                  id="sports-admin-custom-note"
                  value={customNote}
                  onChange={(e) => setCustomNote(e.target.value)}
                  rows={3}
                  placeholder="e.g. 48 teams, 104 matches, 3 host nations (USA, Canada, Mexico). This is the first ever World Cup with a 48-team format."
                  className="border-ink-300 bg-canvas-0 text-ink-900 w-full rounded border px-3 py-2 text-sm"
                />
              </Col>

              {/* Description preview */}
              <Col className="gap-1.5">
                <span className="text-ink-700 text-sm font-medium">
                  Description preview
                </span>
                <pre className="bg-ink-50 border-ink-200 text-ink-600 whitespace-pre-wrap rounded border p-3 text-xs leading-relaxed">
                  {sampleDesc}
                </pre>
              </Col>

              {/* Extra topic tags */}
              <Col className="gap-1.5">
                <label className="text-ink-700 text-sm font-medium">
                  Extra topic tags ({extraTags.length}/{maxExtraTags})
                </label>
                <p className="text-ink-400 text-xs">
                  Markets are always tagged with the official group{' '}
                  <code className="bg-ink-100 rounded px-1 text-xs">
                    {tournament.officialGroupSlug}
                  </code>
                  . Add extra topic slugs here (e.g.{' '}
                  <code className="bg-ink-100 rounded px-1 text-xs">
                    soccer
                  </code>
                  ) to surface them in those feeds too. Unknown slugs are
                  ignored. Markets allow {MAX_GROUPS_PER_MARKET} topics total,
                  and {baseGroupCount} are used by the official/configured
                  groups, so up to <strong>{maxExtraTags}</strong> extra tag(s)
                  fit.
                </p>
                <Row className="flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        addTag(tagInput)
                        setTagInput('')
                      }
                    }}
                    placeholder="add a topic slug…"
                    className="border-ink-300 bg-canvas-0 text-ink-900 w-56 rounded border px-3 py-1.5 font-mono text-sm"
                  />
                  <Button
                    size="sm"
                    color="gray-outline"
                    disabled={extraTags.length >= maxExtraTags}
                    onClick={() => {
                      addTag(tagInput)
                      setTagInput('')
                    }}
                  >
                    Add
                  </Button>
                  <Button
                    size="sm"
                    color="indigo"
                    onClick={suggestTags}
                    disabled={suggesting || extraTags.length >= maxExtraTags}
                  >
                    {suggesting ? 'Suggesting…' : '✨ Suggest with AI'}
                  </Button>
                </Row>
                {extraTags.length > 0 && (
                  <Row className="flex-wrap gap-1.5">
                    {extraTags.map((slug) => (
                      <span
                        key={slug}
                        className="bg-ink-100 text-ink-700 flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-xs"
                      >
                        {slug}
                        <button
                          onClick={() =>
                            setExtraTags((t) => t.filter((x) => x !== slug))
                          }
                          className="text-ink-400 font-bold leading-none hover:text-red-600"
                          title="Remove tag"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </Row>
                )}
              </Col>

              <StageTierInputs
                prefix="sports-admin-tier"
                stageTiers={stageTiers}
                onChange={(code, value) =>
                  setStageTiers((t) => ({ ...t, [code]: value }))
                }
              />

              <Row>
                <Button size="sm" onClick={saveSettings}>
                  Save settings
                </Button>
              </Row>
            </Col>
          </Section>
        )}

        {/* ── 3b. Odds API Market Creation (NFL, CFB, MLB, NBA, WNBA) ── */}
        {(isOddsApi || isF1) && (
          <Section
            visible={!allSports}
            title={
              isF1
                ? '3. Create F1 Markets via BALLDONTLIE'
                : '3. Create Markets via The Odds API'
            }
            defaultOpen
          >
            <Col className="gap-4">
              {isF1 ? (
                <p className="text-ink-500 text-sm">
                  Fetches <strong>{selectedCompetition.label}</strong> sessions
                  in the next {F1_DAYS_AHEAD} days from BALLDONTLIE and creates
                  a race winner and a podium market per race, a sprint winner
                  per sprint and a pole market per qualifying, with the
                  season&apos;s driver standings as the answers and the opening
                  prices. Practice and sprint qualifying are listed but get no
                  market. Sessions that already have a market are skipped, and
                  one run creates at most 12. Before the season&apos;s first
                  weekend it also creates the drivers&apos; and
                  constructors&apos; title markets, with last season&apos;s
                  standings for the opening prices. Every phase is included,
                  switched on or not: the switch only decides what the daily job
                  creates. The sports-f1-resolve job resolves session markets
                  from the classification two hours after each closes, and the
                  titles from the final standings four days after the final
                  race.
                </p>
              ) : (
                <p className="text-ink-500 text-sm">
                  Fetches upcoming <strong>{selectedCompetition.label}</strong>{' '}
                  games from The Odds API (14-day window) and creates versus
                  markets (home vs away; home, away and Draw for soccer), opened
                  at the bookmakers&apos; devigged moneyline. Games that already
                  have a market are skipped and their kickoff is updated if the
                  provider has moved it; games with no line yet wait for the
                  next run, and one run creates at most 25 markets. Only phases
                  switched on above are included: switch one on to preview or
                  create its games.
                </p>
              )}
              <Row className="items-center gap-3">
                <span className="text-ink-600 text-xs">Dry run</span>
                <ShortToggle on={oddsApiDryRun} setOn={setOddsApiDryRun} />
                {oddsApiDryRun && (
                  <span className="text-xs font-medium text-blue-600">ON</span>
                )}
              </Row>
              <Row className="items-center gap-3">
                <Button
                  color={oddsApiDryRun ? 'blue' : 'green'}
                  onClick={runOddsApiCreate}
                  disabled={
                    oddsApiCreating ||
                    (!oddsApiDryRun && oddsApiSelected?.size === 0)
                  }
                >
                  {oddsApiCreating ? (
                    <Row className="gap-2">
                      <LoadingIndicator size="sm" /> Creating…
                    </Row>
                  ) : oddsApiDryRun ? (
                    isF1 ? (
                      'Preview upcoming sessions (dry run)'
                    ) : (
                      'Preview upcoming games (dry run)'
                    )
                  ) : oddsApiSelected ? (
                    `Create ${oddsApiSelected.size} ticked ${
                      oddsApiSelected.size === 1 ? 'market' : 'markets'
                    }`
                  ) : (
                    'Create markets'
                  )}
                </Button>
                {!oddsApiDryRun && (
                  <span className="text-xs font-medium text-amber-600">
                    Live mode — this will create real markets.
                  </span>
                )}
              </Row>
              {oddsApiRan &&
                oddsApiResults.length === 0 &&
                (isF1 ? (
                  <p className="text-ink-500 text-sm">
                    No sessions to create: BALLDONTLIE lists none for this
                    competition in the next {F1_DAYS_AHEAD} days.
                  </p>
                ) : (
                  <p className="text-ink-500 text-sm">
                    No games to create: nothing in this competition&apos;s
                    switched-on phases starts in the next 14 days. Switch a
                    phase on above; dates are set in common/sports-calendar.ts.
                  </p>
                ))}
              {oddsApiResults.length > 0 && (
                <Col className="gap-1">
                  <p className="text-ink-600 text-sm font-medium">
                    {oddsApiLogIsPreview ? 'Dry run preview' : 'Creation log'} (
                    {
                      oddsApiResults.filter(
                        (r) => r.status === 'created' || r.status === 'dry-run'
                      ).length
                    }{' '}
                    {isF1 ? 'markets' : 'games'},{' '}
                    {
                      oddsApiResults.filter((r) => r.status === 'skipped')
                        .length
                    }{' '}
                    skipped,{' '}
                    {oddsApiResults.filter((r) => r.status === 'error').length}{' '}
                    errors)
                  </p>
                  {oddsApiLogIsPreview && oddsApiSelected && (
                    <OddsApiSelectAll
                      results={oddsApiResults}
                      selected={oddsApiSelected}
                      setSelected={setOddsApiSelected}
                    />
                  )}
                  <div className="bg-ink-50 border-ink-200 max-h-64 overflow-y-auto rounded border p-3">
                    {oddsApiResults.map((r, i) => (
                      <Row
                        key={i}
                        className="items-center gap-2 py-0.5 text-xs"
                      >
                        {oddsApiLogIsPreview && oddsApiSelected && (
                          <input
                            type="checkbox"
                            aria-label={`Create ${r.question}`}
                            className={clsx(
                              r.status !== 'dry-run' && 'invisible'
                            )}
                            disabled={r.status !== 'dry-run'}
                            checked={oddsApiSelected.has(r.eventId)}
                            onChange={(e) => {
                              const next = new Set(oddsApiSelected)
                              if (e.target.checked) next.add(r.eventId)
                              else next.delete(r.eventId)
                              setOddsApiSelected(next)
                            }}
                          />
                        )}
                        <span
                          className={clsx(
                            'w-16 shrink-0 font-medium',
                            STATUS_COLORS[r.status] ?? 'text-ink-500'
                          )}
                        >
                          {r.status}
                        </span>
                        <span className="text-ink-700 flex-1 truncate">
                          {r.question}
                        </span>
                        {r.reason && (
                          <span
                            className={clsx(
                              'text-ink-400',
                              // An F1 preview's summary is long: wrap it.
                              isF1 ? 'min-w-0 flex-1' : 'shrink-0'
                            )}
                          >
                            — {r.reason}
                          </span>
                        )}
                      </Row>
                    ))}
                  </div>
                  {oddsApiDryRun &&
                    oddsApiResults.some((r) => r.status === 'dry-run') && (
                      <Row className="mt-2 items-center gap-2">
                        <Button
                          size="sm"
                          color="green"
                          onClick={() => setOddsApiDryRun(false)}
                        >
                          Looks good — switch to live mode
                        </Button>
                        <span className="text-ink-400 text-xs">
                          Untick any games you don&apos;t want, then create the
                          rest in live mode.
                        </span>
                      </Row>
                    )}
                </Col>
              )}
            </Col>
          </Section>
        )}

        {/* ── 3. Match Preview Panel ── */}
        <Section
          visible={!allSports}
          title={`3. Match Preview & Creation${
            !isApiConnected ? ' — unavailable' : ''
          }`}
          defaultOpen
        >
          {!isApiConnected && (
            <p className="text-ink-400 text-sm">
              Market creation requires an active competition with a connected
              data provider.
            </p>
          )}
          <Col
            className="gap-4"
            style={
              !isApiConnected ? { opacity: 0.4, pointerEvents: 'none' } : {}
            }
          >
            {/* Controls */}
            <Row className="flex-wrap items-end gap-4">
              <Col className="gap-1">
                <label
                  htmlFor="sports-admin-date-from"
                  className="text-ink-600 text-xs"
                >
                  Date from
                </label>
                <input
                  id="sports-admin-date-from"
                  type="date"
                  value={dateFrom}
                  onChange={(e) => {
                    const next = e.target.value
                    setDateFrom(next)
                    if (next > dateTo) setDateTo(plusDays(next, 7))
                  }}
                  className="border-ink-300 bg-canvas-0 text-ink-900 rounded border px-2 py-1.5 text-sm"
                />
              </Col>
              <Col className="gap-1">
                <label
                  htmlFor="sports-admin-date-to"
                  className="text-ink-600 text-xs"
                >
                  Date to
                </label>
                <input
                  id="sports-admin-date-to"
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="border-ink-300 bg-canvas-0 text-ink-900 rounded border px-2 py-1.5 text-sm"
                />
              </Col>
              <Col className="gap-1">
                <label
                  htmlFor="sports-admin-stage"
                  className="text-ink-600 text-xs"
                >
                  Stage
                </label>
                <select
                  id="sports-admin-stage"
                  value={stageFilter}
                  onChange={(e) => setStageFilter(e.target.value)}
                  className="border-ink-300 bg-canvas-0 text-ink-900 rounded border px-2 py-1.5 text-sm"
                >
                  <option value="ALL">All stages</option>
                  {Object.entries(STAGE_LABELS).map(([code, label]) => (
                    <option key={code} value={code}>
                      {label}
                    </option>
                  ))}
                </select>
              </Col>
              <Row className="items-center gap-2">
                <span className="text-ink-600 text-xs">Dry run</span>
                <ShortToggle
                  on={dryRun}
                  setOn={(v) => {
                    setDryRun(v)
                    setDryRunReviewed(false)
                  }}
                />
                {dryRun && (
                  <span className="text-xs font-medium text-blue-600">ON</span>
                )}
              </Row>
              <Button
                size="sm"
                onClick={fetchFixtures}
                disabled={fixturesLoading}
              >
                {fixturesLoading ? 'Fetching…' : 'Fetch games'}
              </Button>
            </Row>

            {fixturesError && (
              <AlertBox title="Error fetching games">{fixturesError}</AlertBox>
            )}

            {fixtures.length > 0 && (
              <>
                {/* Select all */}
                <Row className="items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={
                      selectableFixtures.length > 0 &&
                      selectableFixtures.every((f) => selectedIds.has(f.id))
                    }
                    onChange={(e) => {
                      setSelectedIds(
                        e.target.checked
                          ? new Set(selectableFixtures.map((f) => f.id))
                          : new Set()
                      )
                    }}
                  />
                  <span className="text-ink-600">
                    Select all ({selectedIds.size} selected /{' '}
                    {selectableFixtures.length} new)
                  </span>
                </Row>

                <div className="overflow-x-auto">
                  <Table>
                    <thead>
                      <tr>
                        <th />
                        <th>Home</th>
                        <th>Away</th>
                        <th>Kickoff (UTC)</th>
                        <th>Stage</th>
                        <th>Close</th>
                        <th>Liquidity</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fixtures.map((f) => (
                        <tr
                          key={f.id}
                          className={clsx(
                            f.existingMarketId && 'opacity-50',
                            f.status === 'POSTPONED' && 'opacity-40'
                          )}
                        >
                          <td>
                            <input
                              type="checkbox"
                              disabled={!!f.existingMarketId}
                              checked={selectedIds.has(f.id)}
                              onChange={(e) => {
                                setSelectedIds((prev) => {
                                  const next = new Set(prev)
                                  if (e.target.checked) next.add(f.id)
                                  else next.delete(f.id)
                                  return next
                                })
                              }}
                            />
                          </td>
                          <td>
                            <span className="inline-flex items-center gap-1">
                              <Flag emoji={f.homeFlag} />
                              {f.homeTeam.name}
                            </span>
                          </td>
                          <td>
                            <span className="inline-flex items-center gap-1">
                              <Flag emoji={f.awayFlag} />
                              {f.awayTeam.name}
                            </span>
                          </td>
                          <td className="text-xs">
                            {new Date(f.utcDate).toLocaleString('en-GB', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'UTC',
                            })}{' '}
                            UTC
                          </td>
                          <td className="text-xs">{f.stageLabel}</td>
                          <td className="text-xs">
                            {new Date(f.closeTime).toLocaleString('en-GB', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                              timeZone: 'UTC',
                            })}{' '}
                            UTC
                          </td>
                          <td className="text-xs">
                            {f.liquidityTier.toLocaleString()}
                          </td>
                          <td className="text-xs">
                            {f.existingMarketId ? (
                              <span className="text-ink-400">exists</span>
                            ) : f.status === 'POSTPONED' ? (
                              <span className="text-yellow-600">postponed</span>
                            ) : (
                              <span className="text-green-600">
                                will create
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                </div>

                {/* Create button */}
                <Row className="items-center gap-3">
                  <Button
                    color={dryRun ? 'blue' : 'green'}
                    disabled={
                      creating ||
                      selectedIds.size === 0 ||
                      (!dryRun && !dryRunReviewed)
                    }
                    onClick={runCreate}
                  >
                    {creating ? (
                      <Row className="gap-2">
                        <LoadingIndicator size="sm" /> Creating…
                      </Row>
                    ) : dryRun ? (
                      `Preview ${selectedIds.size} markets (dry run)`
                    ) : (
                      `Create ${selectedIds.size} markets`
                    )}
                  </Button>
                  {!dryRun && !dryRunReviewed && (
                    <span className="text-ink-500 text-xs">
                      Run a dry run first, then toggle dry run off to create.
                    </span>
                  )}
                </Row>
                <span className="text-ink-500 text-xs">
                  Markets are created and published as{' '}
                  <strong>@ManifoldSports</strong>.
                </span>

                {/* Creation log */}
                {createResults.length > 0 && (
                  <Col className="gap-1">
                    <p className="text-ink-600 text-sm font-medium">
                      {dryRun ? 'Dry run preview' : 'Creation log'} (
                      {createResults.length} items)
                    </p>
                    <div className="bg-ink-50 border-ink-200 max-h-64 overflow-y-auto rounded border p-3">
                      {createResults.map((r, i) => (
                        <Row key={i} className="gap-2 py-0.5 text-xs">
                          <span
                            className={clsx(
                              'w-16 shrink-0 font-medium',
                              STATUS_COLORS[r.status]
                            )}
                          >
                            {r.status}
                          </span>
                          <span className="text-ink-700 truncate">
                            {r.question}
                          </span>
                          {r.reason && (
                            <span className="text-ink-400 shrink-0">
                              — {r.reason}
                            </span>
                          )}
                        </Row>
                      ))}
                    </div>
                    {dryRun && (
                      <Row className="mt-2 items-center gap-2">
                        <Button
                          size="sm"
                          color="green"
                          onClick={() => {
                            setDryRunReviewed(true)
                            setDryRun(false)
                          }}
                        >
                          Looks good — switch to live mode
                        </Button>
                        <span className="text-ink-400 text-xs">
                          Toggle dry run off and click Create to proceed.
                        </span>
                      </Row>
                    )}
                  </Col>
                )}
              </>
            )}
          </Col>
        </Section>

        {/* ── 4. Market Status Monitor ── */}
        <Section visible={!allSports} title="4. Market Status">
          <Col className="gap-3">
            <Row className="items-center gap-3">
              <ChoicesToggleGroup
                currentChoice={marketFilter}
                choicesMap={{
                  All: 'ALL',
                  Open: 'OPEN',
                  Resolved: 'RESOLVED',
                  [isSportsBdlEnabled() ? 'Closed over 3h' : 'Needs attention']:
                    'OVERDUE',
                }}
                setChoice={(v) => setMarketFilter(v as string)}
                color="indigo-dark"
              />
              <Button size="sm" color="gray-outline" onClick={fetchMarkets}>
                {marketsLoading ? 'Loading…' : 'Refresh'}
              </Button>
            </Row>

            {!isSportsBdlEnabled() && alertMarkets.length > 0 && (
              <AlertBox
                title={`${alertMarkets.length} market(s) need attention`}
              >
                Past close time and unresolved — check the Alerts section below.
              </AlertBox>
            )}

            {marketsLoading ? (
              <LoadingIndicator />
            ) : filteredMarkets.length === 0 ? (
              <p className="text-ink-400 text-sm">
                {markets.length === 0
                  ? 'No markets found. Click Refresh to load.'
                  : 'No markets match this filter.'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <thead>
                    <tr>
                      <th>Market</th>
                      <th>Close (UTC)</th>
                      <th>Status</th>
                      <th>Resolved to</th>
                      <th>Volume</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMarkets.map((m) => (
                      <tr
                        key={m.id}
                        className={clsx(m.needsAttention && 'bg-red-50')}
                      >
                        <td>
                          <a
                            href={m.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-primary-600 hover:underline"
                          >
                            {m.question}
                          </a>
                          {m.needsAttention && (
                            <span className="ml-2 text-xs font-medium text-red-600">
                              {isSportsBdlEnabled()
                                ? 'Closed over 3h'
                                : '⚠ overdue'}
                            </span>
                          )}
                        </td>
                        <td className="text-xs">
                          {new Date(m.closeTime).toLocaleString('en-GB', {
                            day: '2-digit',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                            timeZone: 'UTC',
                          })}
                        </td>
                        <td className="text-xs">
                          {m.resolution ? (
                            <span className="text-green-600">resolved</span>
                          ) : (
                            <span className="text-blue-600">open</span>
                          )}
                        </td>
                        <td className="text-xs">{m.resolvedAnswer ?? '—'}</td>
                        <td className="text-xs">{m.volume.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </Col>
        </Section>

        {/* ── 5. Resolution Monitor ── */}
        <Section
          visible={!allSports}
          title={`5. Resolution Monitor${
            !isApiConnected && !isOddsApi ? ' — unavailable' : ''
          }`}
        >
          <Col
            className="gap-4"
            style={
              !isApiConnected && !isOddsApi
                ? { opacity: 0.4, pointerEvents: 'none' }
                : {}
            }
          >
            <Row className="flex-wrap items-center gap-4 text-sm">
              <Col className="gap-0.5">
                <span className="text-ink-500 text-xs">
                  Last manual resolve
                </span>
                <span className="font-medium">{lastResolved ?? 'Never'}</span>
              </Col>
              <Col className="gap-0.5">
                <span className="text-ink-500 text-xs">Auto-resolution</span>
                <span className="font-medium">
                  {isOddsApi
                    ? 'Every 5 minutes (Odds API scores job)'
                    : '~10s after full time (live poller) · 15-min backstop cron'}
                </span>
              </Col>
            </Row>

            <span className="text-ink-400 text-xs">
              {isOddsApi ? (
                'The Odds API scores job updates scores and resolves completed games every 5 minutes. Manual resolution is available on each market; this football-data.org sweep does not apply.'
              ) : (
                <>
                  Markets resolve automatically: the live poller resolves a
                  match within ~10s of the final whistle, and the{' '}
                  <code>sports-resolve</code> cron sweeps every 15 min as a
                  backstop. Use the button below only to force a sweep now.
                </>
              )}
            </span>

            <Row className="items-center gap-3">
              <Button
                color="indigo"
                onClick={runResolve}
                disabled={resolving || !isApiConnected}
              >
                {resolving ? (
                  <Row className="gap-2">
                    <LoadingIndicator size="sm" /> Resolving…
                  </Row>
                ) : (
                  'Run resolver now'
                )}
              </Button>
              <span className="text-ink-400 text-xs">
                Fetches finished matches from football-data.org and resolves any
                matching open markets.
              </span>
            </Row>

            {resolveLog.length > 0 && (
              <Col className="gap-1">
                <p className="text-ink-600 text-sm font-medium">
                  Resolution log ({resolveLog.length} items)
                </p>
                <div className="bg-ink-50 border-ink-200 max-h-64 overflow-y-auto rounded border p-3">
                  {resolveLog.map((entry, i) => (
                    <Row key={i} className="gap-2 py-0.5 text-xs">
                      <span
                        className={clsx(
                          'w-16 shrink-0 font-medium',
                          entry.status === 'resolved'
                            ? 'text-green-600'
                            : entry.status === 'error'
                            ? 'text-red-600'
                            : 'text-ink-400'
                        )}
                      >
                        {entry.status}
                      </span>
                      <span className="text-ink-700 flex-1 truncate">
                        {entry.question}
                      </span>
                      <span className="text-ink-500 shrink-0">
                        {entry.result}
                      </span>
                    </Row>
                  ))}
                </div>
              </Col>
            )}
          </Col>
        </Section>

        {isSportsBdlEnabled() ? (
          <Section visible={!allSports} title="6. Markets needing attention">
            <AdminSportsAttention
              providerGroup={chooseProvider ? 'other' : undefined}
              overdue={alertMarkets}
            />
          </Section>
        ) : (
          <Section
            visible={!allSports}
            title={`6. Alerts${
              alertMarkets.length > 0
                ? ` (${
                    alertMarkets.filter((m) => !handledAlerts.has(m.id)).length
                  } active)`
                : ''
            }`}
          >
            <Col className="gap-3">
              {alertMarkets.filter((m) => !handledAlerts.has(m.id)).length ===
              0 ? (
                <p className="text-sm text-green-600">✅ No active alerts.</p>
              ) : (
                alertMarkets
                  .filter((m) => !handledAlerts.has(m.id))
                  .map((m) => (
                    <Row
                      key={m.id}
                      className="items-start justify-between rounded border border-red-200 bg-red-50 p-3"
                    >
                      <Col className="gap-1">
                        <span className="text-sm font-medium text-red-700">
                          ⚠ Unresolved past close time
                        </span>
                        <a
                          href={m.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-primary-600 text-sm hover:underline"
                        >
                          {m.question}
                        </a>
                        <span className="text-ink-500 text-xs">
                          Closed:{' '}
                          {new Date(m.closeTime).toLocaleString('en-GB', {
                            timeZone: 'UTC',
                          })}{' '}
                          UTC
                        </span>
                      </Col>
                      <Button
                        size="xs"
                        color="gray-outline"
                        onClick={() =>
                          setHandledAlerts((prev) => new Set([...prev, m.id]))
                        }
                      >
                        Mark handled
                      </Button>
                    </Row>
                  ))
              )}

              {/* Handled alerts (collapsed) */}
              {handledAlerts.size > 0 && (
                <details className="text-ink-400 text-xs">
                  <summary className="cursor-pointer">
                    {handledAlerts.size} handled alert(s)
                  </summary>
                  <Col className="mt-2 gap-1">
                    {alertMarkets
                      .filter((m) => handledAlerts.has(m.id))
                      .map((m) => (
                        <span key={m.id} className="line-through">
                          {m.question}
                        </span>
                      ))}
                  </Col>
                </details>
              )}
            </Col>
          </Section>
        )}

        {/* ── 7. Community Markets ── */}
        <Section visible={!allSports} title="7. Community Markets">
          <Col className="gap-4">
            <Row className="flex-wrap items-start justify-between gap-3">
              <p className="text-ink-500 text-sm">
                Browse a topic to find community markets to add to the{' '}
                <strong>{tournament.name}</strong> community dashboard (and tag
                with{' '}
                <code className="bg-ink-100 rounded px-1 text-xs">
                  {tournament.communityGroupSlug}
                </code>
                ). The official match markets are excluded — they live only on
                the official dashboard and are never added here.
              </p>
              <Col className="gap-1">
                <Button
                  size="sm"
                  color="gray-outline"
                  onClick={initCommunity}
                  disabled={communityIniting}
                >
                  {communityIniting
                    ? 'Setting up…'
                    : 'Set up community group + dashboard'}
                </Button>
                {communityInitStatus && (
                  <span className="text-xs text-green-600">
                    ✅{' '}
                    {communityInitStatus.groupCreated
                      ? 'Group created'
                      : 'Group already existed'}{' '}
                    · ID {communityInitStatus.groupId.slice(0, 8)}…
                  </span>
                )}
              </Col>
            </Row>

            <Row className="flex-wrap items-end gap-4">
              <Col className="gap-1">
                <label
                  htmlFor="sports-admin-community-topic"
                  className="text-ink-600 text-xs"
                >
                  Browse a topic (slug) for community markets
                </label>
                <Row className="gap-2">
                  <input
                    id="sports-admin-community-topic"
                    type="text"
                    value={communityTopicDraft}
                    onChange={(e) => setCommunityTopicDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        setCommunityTopicSlug(slugify(communityTopicDraft))
                      }
                    }}
                    placeholder="e.g. soccer, world-cup-predictions…"
                    className="border-ink-300 bg-canvas-0 text-ink-900 w-72 rounded border px-3 py-1.5 font-mono text-sm"
                  />
                  <Button
                    size="sm"
                    color="gray-outline"
                    onClick={() =>
                      setCommunityTopicSlug(
                        communityTopicDraft.trim().toLowerCase()
                      )
                    }
                  >
                    Browse
                  </Button>
                </Row>
              </Col>
              {communityTopicSlug && (
                <Col className="gap-1">
                  <label
                    htmlFor="sports-admin-community-search"
                    className="text-ink-600 text-xs"
                  >
                    Filter results by title
                  </label>
                  <input
                    id="sports-admin-community-search"
                    type="text"
                    value={communitySearch}
                    onChange={(e) => onCommunitySearch(e.target.value)}
                    placeholder="Filter by title…"
                    className="border-ink-300 bg-canvas-0 text-ink-900 w-56 rounded border px-3 py-1.5 text-sm"
                  />
                </Col>
              )}
              {communitySearching && (
                <LoadingIndicator size="sm" className="self-end pb-2" />
              )}
            </Row>

            {communityResults.length > 0 && (
              <div className="overflow-x-auto">
                <Table>
                  <thead>
                    <tr>
                      <th>Market</th>
                      <th>Type</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {communityResults.map((m) => (
                      <tr key={m.id}>
                        <td>
                          <a
                            href={`https://${ENV_CONFIG.domain}/${m.slug}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-primary-600 hover:underline"
                          >
                            {m.question}
                          </a>
                        </td>
                        <td className="text-ink-500 text-xs">
                          {m.outcomeType}
                        </td>
                        <td>
                          <Row className="gap-2">
                            <Button
                              size="xs"
                              color="indigo"
                              disabled={communityAdding === m.id}
                              onClick={() => addCommunityMarket(m.id)}
                            >
                              {communityAdding === m.id ? 'Adding…' : 'Add'}
                            </Button>
                            <Button
                              size="xs"
                              color="gray-outline"
                              onClick={() => removeCommunityMarket(m.id)}
                            >
                              Remove
                            </Button>
                          </Row>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}

            {!communitySearching && !communityTopicSlug && (
              <p className="text-ink-400 text-sm">
                Enter a topic slug above and hit Browse to find community
                markets to add.
              </p>
            )}
            {!communitySearching &&
              communityTopicSlug &&
              communityResults.length === 0 && (
                <p className="text-ink-400 text-sm">
                  No community markets found in “{communityTopicSlug}” (official
                  match markets are excluded).
                </p>
              )}
          </Col>
        </Section>
      </div>
    </Page>
  )
}

function StageTierInputs({
  prefix,
  stageTiers,
  onChange,
}: {
  prefix: string
  stageTiers: Record<string, number>
  onChange: (code: string, value: number) => void
}) {
  return (
    <Col className="gap-2">
      <span className="text-ink-700 text-sm font-medium">
        Liquidity tiers (mana)
      </span>
      <p className="text-ink-400 text-xs">
        Valid Manifold tiers: 100 · 1,000 · 10,000 · 100,000
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {Object.entries(STAGE_LABELS).map(([code, label]) => (
          <Col key={code} className="gap-1">
            <label
              htmlFor={`${prefix}-${code}`}
              className="text-ink-500 text-xs"
            >
              {label}
            </label>
            <input
              id={`${prefix}-${code}`}
              type="number"
              value={stageTiers[code] ?? 1000}
              onChange={(e) => onChange(code, parseInt(e.target.value) || 1000)}
              className="border-ink-300 bg-canvas-0 text-ink-900 w-full rounded border px-2 py-1 text-sm"
            />
          </Col>
        ))}
      </div>
    </Col>
  )
}

function LegacyTournamentTiers({
  tournament,
  onSave,
}: {
  tournament: TournamentConfig
  onSave?: (tiers: Record<string, number>) => void
}) {
  const [draft, setDraft] = useState<Record<string, number>>()
  const [message, setMessage] = useState('')
  const key = 'sports_settings_' + tournament.footballDataCode
  function open() {
    try {
      const stored = JSON.parse(localStorage.getItem(key) ?? '{}')
      setDraft({ ...tournament.stageLiquidityTiers, ...stored.stageTiers })
      setMessage('')
    } catch {
      setMessage('Could not read the saved tournament settings.')
    }
  }
  function save() {
    if (!draft) return
    try {
      const current = JSON.parse(localStorage.getItem(key) ?? '{}')
      localStorage.setItem(
        key,
        JSON.stringify({ ...current, stageTiers: draft })
      )
      onSave?.(draft)
      setDraft(undefined)
      setMessage('Stage liquidity saved.')
    } catch {
      setMessage('Could not save tournament settings in this browser.')
    }
  }
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ink-500 text-xs">
          football-data.org · Manual tournament creation
        </span>
        {!draft && (
          <Button color="gray-outline" size="xs" onClick={open}>
            Stage liquidity
          </Button>
        )}
      </div>
      {draft && (
        <>
          <StageTierInputs
            prefix={'overview-tier-' + tournament.footballDataCode}
            stageTiers={draft}
            onChange={(code, value) => setDraft({ ...draft, [code]: value })}
          />
          <div className="flex gap-2">
            <Button size="xs" onClick={save}>
              Save stage liquidity
            </Button>
            <Button
              size="xs"
              color="gray-outline"
              onClick={() => setDraft(undefined)}
            >
              Cancel
            </Button>
          </div>
        </>
      )}
      {message && (
        <p role="status" className="text-ink-600 text-xs">
          {message}
        </p>
      )}
    </div>
  )
}
