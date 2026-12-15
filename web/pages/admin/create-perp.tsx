import { useState, useEffect } from 'react'
import { toast } from 'react-hot-toast'
import { XIcon } from '@heroicons/react/solid'
import { Group } from 'common/group'
import {
  DEFAULT_PERP_CREATOR_ACCOUNT,
  PERP_CREATOR_ACCOUNT_LABELS,
  PERP_CREATOR_ACCOUNTS,
  PerpCreatorAccount,
} from 'common/perps/creator-accounts'
import {
  fundingPeriodNoun,
  fundingPeriodUnit,
  getPerpFundingBasis,
  PerpFundingBasis,
} from 'common/perps/funding'
import { fundingBasisLabel } from 'common/perps/funding-display'
import {
  PERP_TICKER_MAX_LENGTH,
  derivePerpTicker,
  isValidPerpTicker,
} from 'common/perps/ticker'
import { DAY_MS, HOUR_MS, MINUTE_MS, YEAR_MS } from 'common/util/time'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Page } from 'web/components/layout/page'
import { Row } from 'web/components/layout/row'
import { NoSEO } from 'web/components/NoSEO'
import { TopicSelector } from 'web/components/topics/topic-selector'
import { ChoicesToggleGroup } from 'web/components/widgets/choices-toggle-group'
import { Input } from 'web/components/widgets/input'
import { Title } from 'web/components/widgets/title'
import { ModActionTag } from 'web/components/moderation/mod-action'
import { useAdmin } from 'web/hooks/use-admin'
import { useRedirectIfSignedOut } from 'web/hooks/use-redirect-if-signed-out'
import { api } from 'web/lib/api/api'

export default function AdminCreatePerpPage() {
  useRedirectIfSignedOut()
  const isAdmin = useAdmin()

  const [form, setForm] = useState({
    question: '',
    description: '',
    oracleFeedId: '',
    ticker: '',
    // Who owns the market: pays the backing now, receives the residual pool
    // at settlement. The house account unless a partner feed says otherwise.
    creatorAccount: DEFAULT_PERP_CREATOR_ACCOUNT as PerpCreatorAccount,
    maxLeverage: 10,
    // Annualized max funding rate as a percentage (e.g. 50 means 50%/yr).
    fundingBasis: 'margin' as PerpFundingBasis,
    maxFundingRateAnnualPct: 50 as number | '',
    fundingSensitivity: 1,
    maxOraclePriceAgeHours: 6,
    // Per-side creator subsidy. Start symmetric; observed flow and stress
    // tests, not a structurally one-sided oracle, should justify any skew.
    subsidyLong: 500,
    subsidyShort: 500,
    // Prod rollout protocol: create unlisted, self-trade a sanity pass, then
    // flip public (see backend/shared/src/perps/README.md).
    unlisted: true,
  })
  const [topics, setTopics] = useState<Group[]>([])
  const [knownFeeds, setKnownFeeds] = useState<
    {
      id: string
      updatePeriodMs: number | null
      marketCreationEnabled: boolean
      description: string | null
      ticker: string | null
      launchLatencyRisk: string | null
      launchRecommendation: {
        question: string
        maxLeverage: number
        annualMaxFundingRate: number
        fundingSensitivity: number
        maxOraclePriceAgeMs: number
        subsidyLong: number
        subsidyShort: number
        requiredTopicNames: string[]
        creatorAuthorized: boolean
      } | null
      // Optional so the page stays usable against an API that predates the
      // creator selector during a rolling deploy (see creatorSelectorSupported).
      callerAuthorized?: boolean
      creatorAccounts?: {
        account: PerpCreatorAccount
        label: string
        allowed: boolean
        username: string | null
        unavailableReason: string | null
      }[]
    }[]
  >([])
  const [feedLatest, setFeedLatest] = useState<{
    feedId: string
    price: number
    ts: number
  } | null>(null)
  const [feedRegistryStatus, setFeedRegistryStatus] = useState<
    'loading' | 'ready' | 'error'
  >('loading')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!isAdmin) return
    setFeedRegistryStatus('loading')
    api('get-known-oracle-feeds', {})
      .then((feeds) => {
        setKnownFeeds(feeds)
        setFeedRegistryStatus('ready')
      })
      .catch(() => {
        setKnownFeeds([])
        setFeedRegistryStatus('error')
      })
  }, [isAdmin])

  // Live feed-health preview: show the chosen feed's latest point and its age
  // so a stale or mistyped feed is obvious before submitting.
  useEffect(() => {
    const feedId = form.oracleFeedId.trim()
    setFeedLatest(null)
    if (!feedId) return
    let cancelled = false
    const t = setTimeout(() => {
      api('get-oracle-price', { feedId })
        .then((res) => {
          if (cancelled || !res.latest) return
          setFeedLatest({
            feedId,
            price: res.latest.price,
            ts: res.latest.ts,
          })
        })
        .catch(() => {})
    }, 400)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [form.oracleFeedId])

  const update = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) =>
    setForm((f) => ({ ...f, [k]: v }))

  // The ticker follows the feed: a feed named in PERP_FEED_TICKERS has exactly
  // one (the API rejects any other), an unnamed one gets a derived default the
  // admin can edit. Recomputed whenever the feed changes so a label typed for
  // a previous choice can't be submitted for the new one.
  useEffect(() => {
    const feedId = form.oracleFeedId.trim()
    const canonical = knownFeeds.find((f) => f.id === feedId)?.ticker
    setForm((f) => ({
      ...f,
      ticker: feedId ? canonical ?? derivePerpTicker(feedId) : '',
    }))
  }, [form.oracleFeedId, knownFeeds])

  // A partner may only own its own feeds, so a choice made for one feed can't
  // survive switching to another where it is not allowed.
  useEffect(() => {
    const feedId = form.oracleFeedId.trim()
    const accounts = knownFeeds.find((f) => f.id === feedId)?.creatorAccounts
    if (!accounts) return
    setForm((f) =>
      accounts.some((a) => a.account === f.creatorAccount && a.allowed)
        ? f
        : { ...f, creatorAccount: DEFAULT_PERP_CREATOR_ACCOUNT }
    )
  }, [form.oracleFeedId, knownFeeds])

  const subsidyTotal = form.subsidyLong + form.subsidyShort

  // The engine stores maxFundingRate per FUNDING PERIOD, and the period is
  // derived server-side from the feed's cadence: max(1h, updatePeriodMs).
  // Mirror that derivation for the conversion — dividing an annual rate by
  // hours-per-year on a daily feed would understate the cap 24x (the engine
  // fires once a day, not hourly).
  const selectedFeed = knownFeeds.find((f) => f.id === form.oracleFeedId.trim())
  const launchRecommendation = selectedFeed?.launchRecommendation
  // Keep localhost usable while the web is briefly pointed at an older DEV
  // API during a rolling deploy. The old response contains only leverage,
  // oracle age, and backing.
  const hasCompleteLaunchRecommendation =
    launchRecommendation != null &&
    typeof launchRecommendation.question === 'string' &&
    Number.isFinite(launchRecommendation.annualMaxFundingRate) &&
    Number.isFinite(launchRecommendation.fundingSensitivity) &&
    Array.isArray(launchRecommendation.requiredTopicNames) &&
    typeof launchRecommendation.creatorAuthorized === 'boolean'
  const launchApiOutOfDate =
    launchRecommendation != null && !hasCompleteLaunchRecommendation
  const launchCreatorUnauthorized =
    hasCompleteLaunchRecommendation &&
    launchRecommendation?.creatorAuthorized === false
  // Older API responses carry no creator accounts. 'manifold' then means what
  // it always meant (the caller, which the API requires to be the official
  // account), but a partner selection must not be sent to an API that would
  // silently create the market under the caller instead.
  const creatorSelectorSupported =
    selectedFeed == null || Array.isArray(selectedFeed.creatorAccounts)
  const creatorAccounts =
    selectedFeed?.creatorAccounts ??
    PERP_CREATOR_ACCOUNTS.map((account) => ({
      account,
      label: PERP_CREATOR_ACCOUNT_LABELS[account],
      allowed: account === DEFAULT_PERP_CREATOR_ACCOUNT,
      username: null,
      unavailableReason: null,
    }))
  const selectedCreator = creatorAccounts.find(
    (a) => a.account === form.creatorAccount
  )
  const creatorBlockedReason =
    selectedFeed != null &&
    !creatorSelectorSupported &&
    form.creatorAccount !== DEFAULT_PERP_CREATOR_ACCOUNT
      ? 'Redeploy the current API before creating a market owned by another account.'
      : selectedCreator && !selectedCreator.allowed
      ? `${selectedCreator.label} cannot own a market on this feed.`
      : selectedCreator?.unavailableReason
      ? `${selectedCreator.label} is unavailable: ${selectedCreator.unavailableReason}.`
      : null
  // Every greyed-out option explains itself in place: a disabled toggle cannot
  // be selected to reveal why, so the reason for each one is listed below.
  const creatorApiOutOfDate = selectedFeed != null && !creatorSelectorSupported
  const disabledCreatorReasons = creatorApiOutOfDate
    ? []
    : creatorAccounts.flatMap((a) =>
        !a.allowed
          ? [
              {
                account: a.account,
                reason: selectedFeed
                  ? `${a.label} cannot own a market on this feed.`
                  : `${a.label} is only available on MNX feeds; choose the feed first.`,
              },
            ]
          : a.unavailableReason
          ? [
              {
                account: a.account,
                reason: `${a.label} is unavailable: ${a.unavailableReason}.`,
              },
            ]
          : []
      )
  const callerUnauthorized =
    launchCreatorUnauthorized || selectedFeed?.callerAuthorized === false
  const feedCreationDisabled = selectedFeed?.marketCreationEnabled === false
  const canonicalTicker = selectedFeed?.ticker ?? null
  const unregisteredFeed =
    feedCreationDisabled && selectedFeed?.updatePeriodMs == null
  const fundingPeriodMs = selectedFeed?.updatePeriodMs
    ? Math.max(HOUR_MS, selectedFeed.updatePeriodMs)
    : HOUR_MS

  // Convert annual % to the per-period fraction the engine stores.
  const basis = getPerpFundingBasis(form)
  const basisLabel = fundingBasisLabel(basis)
  const maxFundingRatePerPeriod =
    Number(form.maxFundingRateAnnualPct) / 100 / (YEAR_MS / fundingPeriodMs)
  const validCap =
    Number.isFinite(maxFundingRatePerPeriod) &&
    maxFundingRatePerPeriod > 0 &&
    maxFundingRatePerPeriod < 1

  const feedAgeMins = feedLatest
    ? Math.round((Date.now() - feedLatest.ts) / MINUTE_MS)
    : null
  const feedOlderThanMaxAge =
    feedLatest !== null &&
    Date.now() - feedLatest.ts > form.maxOraclePriceAgeHours * HOUR_MS

  const applyLaunchRecommendation = () => {
    if (!launchRecommendation || !hasCompleteLaunchRecommendation) return
    setForm((current) => ({
      ...current,
      question: launchRecommendation.question,
      maxLeverage: launchRecommendation.maxLeverage,
      fundingBasis: 'margin',
      maxFundingRateAnnualPct: launchRecommendation.annualMaxFundingRate * 100,
      fundingSensitivity: launchRecommendation.fundingSensitivity,
      maxOraclePriceAgeHours:
        launchRecommendation.maxOraclePriceAgeMs / HOUR_MS,
      subsidyLong: launchRecommendation.subsidyLong,
      subsidyShort: launchRecommendation.subsidyShort,
      unlisted: true,
    }))
  }

  const isUsingLaunchRecommendation =
    basis === 'margin' &&
    hasCompleteLaunchRecommendation &&
    launchRecommendation != null &&
    form.question === launchRecommendation.question &&
    form.maxLeverage === launchRecommendation.maxLeverage &&
    form.maxFundingRateAnnualPct ===
      launchRecommendation.annualMaxFundingRate * 100 &&
    form.fundingSensitivity === launchRecommendation.fundingSensitivity &&
    form.maxOraclePriceAgeHours ===
      launchRecommendation.maxOraclePriceAgeMs / HOUR_MS &&
    form.subsidyLong === launchRecommendation.subsidyLong &&
    form.subsidyShort === launchRecommendation.subsidyShort &&
    form.unlisted

  const addTopic = (group: Group) =>
    setTopics((ts) => (ts.some((t) => t.id === group.id) ? ts : [...ts, group]))
  const removeTopic = (id: string) =>
    setTopics((ts) => ts.filter((t) => t.id !== id))

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (feedRegistryStatus !== 'ready') {
      toast.error(
        'The oracle feed registry is unavailable. Reload after the API is healthy.'
      )
      return
    }
    if (feedCreationDisabled) {
      toast.error(
        unregisteredFeed
          ? 'This feed is not registered for perp market creation.'
          : 'This feed is disabled for new perp markets.'
      )
      return
    }
    if (launchApiOutOfDate) {
      toast.error('Redeploy the current API before creating this launch feed.')
      return
    }
    if (callerUnauthorized) {
      toast.error('Sign in as the official Manifold account to create a PERP.')
      return
    }
    if (creatorBlockedReason) {
      toast.error(creatorBlockedReason)
      return
    }
    if (!validCap) {
      toast.error(
        `Enter a funding cap for ${basisLabel} below 100% per funding period.`
      )
      return
    }
    if (!isValidPerpTicker(form.ticker.trim())) {
      toast.error(
        `Ticker must be one alphanumeric token of at most ${PERP_TICKER_MAX_LENGTH} characters, starting with a letter.`
      )
      return
    }
    setSubmitting(true)
    try {
      const res = await api('create-perp', {
        question: form.question,
        description: form.description || undefined,
        oracleFeedId: form.oracleFeedId.trim(),
        ticker: form.ticker.trim(),
        creatorAccount: form.creatorAccount,
        maxLeverage: form.maxLeverage,
        maxFundingRate: maxFundingRatePerPeriod,
        fundingBasis: basis,
        fundingSensitivity: form.fundingSensitivity,
        maxOraclePriceAgeMs: Math.round(form.maxOraclePriceAgeHours * HOUR_MS),
        subsidyLong: form.subsidyLong,
        subsidyShort: form.subsidyShort,
        groupIds: topics.length ? topics.map((t) => t.id) : undefined,
        visibility: form.unlisted ? 'unlisted' : 'public',
      })
      if (basis === 'notional' && getPerpFundingBasis(res) !== 'notional') {
        toast.error(
          `${res.question} was created on margin. Review its funding basis and cap before trading.`
        )
        return
      }
      toast.success(`Created ${res.question}`)
      window.location.href = res.url
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create perp')
    } finally {
      setSubmitting(false)
    }
  }

  if (!isAdmin) return <></>

  return (
    <Page trackPageView={'admin create perp page'}>
      <NoSEO />
      <div className="mx-8 max-w-2xl">
        <Title>
          Admin — Create perp market
          <ModActionTag admin className="ml-2 align-middle" />
        </Title>
        <form onSubmit={submit} className="space-y-4">
          <LabeledInput
            label="Question"
            value={form.question}
            onChange={(v) => update('question', v)}
            required
          />
          <div>
            <span className="text-ink-700 mb-2 block text-sm font-medium">
              Description
            </span>
            <textarea
              className="border-ink-300 bg-canvas-0 min-h-[120px] w-full rounded-md border px-3 py-2 text-sm"
              value={form.description}
              onChange={(e) => update('description', e.target.value)}
            />
          </div>

          <div>
            <span className="text-ink-700 mb-2 block text-sm font-medium">
              Oracle feed ID
            </span>
            <Input
              list="known-oracle-feeds"
              value={form.oracleFeedId}
              onChange={(e) => update('oracleFeedId', e.target.value)}
              required
              className="w-full"
              placeholder="e.g. btc-usd"
            />
            <datalist id="known-oracle-feeds">
              {knownFeeds
                .filter((f) => f.marketCreationEnabled)
                .map((f) => (
                  <option key={f.id} value={f.id} />
                ))}
            </datalist>
            {feedRegistryStatus === 'error' && (
              <p className="text-scarlet-700 mt-1 text-xs">
                Could not load the feed registry. Creation is disabled; reload
                after the API is healthy.
              </p>
            )}
            {feedLatest ? (
              <p
                className={
                  feedOlderThanMaxAge || feedCreationDisabled
                    ? 'text-scarlet-700 mt-1 text-xs'
                    : 'text-ink-500 mt-1 text-xs'
                }
              >
                Latest point: {feedLatest.price} · {feedAgeMins} min ago ·
                funding period {Math.round(fundingPeriodMs / HOUR_MS)}h (from
                feed cadence)
                {feedOlderThanMaxAge &&
                  ' — older than the max price age below; trading would be blocked until the feed updates'}
                {unregisteredFeed &&
                  ' — ⚠ not in the oracle feed registry; create will be rejected'}
              </p>
            ) : (
              <p className="text-ink-500 mt-1 text-xs">
                Must already exist in <code>oracle_prices</code>. Have an
                internal service write a price before creating.
              </p>
            )}
            {feedCreationDisabled && !unregisteredFeed && (
              <p className="text-scarlet-700 mt-1 text-xs">
                This feed is retained for runtime/history but is disabled for
                new perp markets.
              </p>
            )}
            {selectedFeed?.launchLatencyRisk && (
              <div className="border-primary-300 bg-primary-50 text-ink-700 mt-2 rounded-md border p-3 text-xs">
                <div className="font-semibold">
                  Exact-price oracle latency risk
                </div>
                <p className="mt-1">{selectedFeed.launchLatencyRisk}</p>
                {selectedFeed.launchRecommendation && (
                  <p className="mt-1">
                    Day-one recommendation: at most{' '}
                    {selectedFeed.launchRecommendation.maxLeverage}× leverage,
                    {hasCompleteLaunchRecommendation ? (
                      <>
                        annual funding cap{' '}
                        {selectedFeed.launchRecommendation
                          .annualMaxFundingRate * 100}
                        % of margin, sensitivity{' '}
                        {selectedFeed.launchRecommendation.fundingSensitivity},
                      </>
                    ) : null}{' '}
                    max oracle age{' '}
                    {selectedFeed.launchRecommendation.maxOraclePriceAgeMs >=
                    HOUR_MS
                      ? `${
                          selectedFeed.launchRecommendation
                            .maxOraclePriceAgeMs / HOUR_MS
                        }h`
                      : `${
                          selectedFeed.launchRecommendation
                            .maxOraclePriceAgeMs / MINUTE_MS
                        }m`}
                    , backing M$
                    {selectedFeed.launchRecommendation.subsidyLong} long / M$
                    {selectedFeed.launchRecommendation.subsidyShort} short.{' '}
                    {hasCompleteLaunchRecommendation ? (
                      <>
                        Required topic
                        {selectedFeed.launchRecommendation.requiredTopicNames
                          .length === 1
                          ? ''
                          : 's'}
                        :{' '}
                        {selectedFeed.launchRecommendation.requiredTopicNames.join(
                          ', '
                        )}{' '}
                        (attached automatically).
                      </>
                    ) : (
                      <>
                        Redeploy the current API before using this form's launch
                        defaults.
                      </>
                    )}
                  </p>
                )}
                {launchRecommendation && hasCompleteLaunchRecommendation && (
                  <>
                    <Row className="mt-2 items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        color="indigo-outline"
                        onClick={applyLaunchRecommendation}
                      >
                        Apply launch recommendation (margin)
                      </Button>
                      <span
                        className={
                          isUsingLaunchRecommendation
                            ? 'text-teal-700'
                            : 'text-scarlet-700'
                        }
                      >
                        {isUsingLaunchRecommendation
                          ? 'Current form matches.'
                          : 'Current form differs.'}
                      </span>
                    </Row>
                    {callerUnauthorized && (
                      <p className="text-scarlet-700 mt-2 font-semibold">
                        Sign in as the official Manifold account. The creator
                        account below pays the backing and receives the residual
                        at settlement, so another admin cannot create this
                        market under either name.
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          <div>
            <span className="text-ink-700 mb-2 block text-sm font-medium">
              Ticker
            </span>
            <Input
              type="text"
              value={form.ticker}
              onChange={(e) => update('ticker', e.target.value)}
              required
              disabled={canonicalTicker != null}
              maxLength={PERP_TICKER_MAX_LENGTH}
              className="w-full max-w-[12rem] font-mono"
              placeholder="e.g. BTC"
            />
            <p className="text-ink-500 mt-1 text-xs">
              {canonicalTicker != null
                ? 'Canonical for this feed (PERP_FEED_TICKERS in common/perps/ticker.ts); every market on the feed shows it.'
                : `Shown in front of the title in place of the market type, used as the label on /perps, and matched by search. One alphanumeric token of at most ${PERP_TICKER_MAX_LENGTH} characters, starting with a letter. To make it canonical for the feed, add it to PERP_FEED_TICKERS.`}
            </p>
          </div>

          <div>
            <span className="text-ink-700 mb-2 block text-sm font-medium">
              Creator account
            </span>
            <ChoicesToggleGroup
              currentChoice={form.creatorAccount}
              choicesMap={Object.fromEntries(
                creatorAccounts.map((a) => [
                  a.username ? `${a.label} · @${a.username}` : a.label,
                  a.account,
                ])
              )}
              disabledOptions={creatorAccounts
                .filter((a) => !a.allowed || a.unavailableReason)
                .map((a) => a.account)}
              setChoice={(choice) =>
                update('creatorAccount', choice as PerpCreatorAccount)
              }
            />
            <p className="text-ink-500 mt-1 text-xs">
              The selected account is the market's creator: it pays the backing
              at creation and receives the residual pool at settlement, and its
              name and badge show on the market. MNX can only own markets on MNX
              feeds; the official Manifold account can own any feed.
            </p>
            {disabledCreatorReasons.map(({ account, reason }) => (
              <p
                key={account}
                className={
                  account === form.creatorAccount
                    ? 'text-scarlet-700 mt-1 text-xs'
                    : 'text-ink-500 mt-1 text-xs'
                }
              >
                {reason}
              </p>
            ))}
            {creatorApiOutOfDate && (
              <p className="text-scarlet-700 mt-1 text-xs">
                This API predates the creator selector; redeploy it before
                relying on the options above.
              </p>
            )}
          </div>

          <div>
            <span className="text-ink-700 mb-2 block text-sm font-medium">
              Topics
            </span>
            {topics.length > 0 && (
              <Row className="mb-2 flex-wrap gap-1">
                {topics.map((t) => (
                  <span
                    key={t.id}
                    className="bg-primary-100 text-primary-800 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs"
                  >
                    {t.name}
                    <button
                      type="button"
                      onClick={() => removeTopic(t.id)}
                      aria-label={`Remove topic ${t.name}`}
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </Row>
            )}
            <TopicSelector
              setSelectedGroup={addTopic}
              selectedIds={topics.map((t) => t.id)}
              addingToContract={false}
            />
            <p className="text-ink-500 mt-1 text-xs">
              Tag topics so the market shows up on topic pages and in feeds.
            </p>
          </div>

          <Row className="flex-wrap gap-4">
            <NumberInput
              label="Max leverage"
              value={form.maxLeverage}
              onChange={(v) => update('maxLeverage', v)}
              step={1}
              min={1.01}
            />
            <label className="text-ink-700 min-w-[180px] flex-1 text-sm font-medium">
              Funding charged on
              <select
                className="border-ink-300 bg-canvas-0 mt-2 w-full rounded-md border p-2.5"
                value={basis}
                onChange={(e) => {
                  const fundingBasis = getPerpFundingBasis({
                    fundingBasis: e.target.value,
                  })
                  setForm((prev) => ({
                    ...prev,
                    fundingBasis,
                    maxFundingRateAnnualPct: '',
                  }))
                }}
              >
                <option value="margin">Margin</option>
                <option value="notional">Position value</option>
              </select>
            </label>
            <NumberInput
              label={`Max funding rate (% of ${basisLabel} per year)`}
              value={form.maxFundingRateAnnualPct}
              onChange={(v) => update('maxFundingRateAnnualPct', v)}
              step={1}
              min={0.01}
              max={8000}
              hint={
                !validCap
                  ? `Enter the annual cap as a percentage of ${basisLabel}.`
                  : `= ${(maxFundingRatePerPeriod * 100).toFixed(
                      4
                    )}%/${fundingPeriodUnit(fundingPeriodMs)} max${
                      fundingPeriodMs < DAY_MS
                        ? `, ${(
                            maxFundingRatePerPeriod *
                            (DAY_MS / fundingPeriodMs) *
                            100
                          ).toFixed(2)}%/day`
                        : ''
                    } of ${basisLabel}, charged once per ${fundingPeriodNoun(
                      fundingPeriodMs
                    )}`
              }
            />
            <NumberInput
              label="Funding sensitivity (k)"
              value={form.fundingSensitivity}
              onChange={(v) => update('fundingSensitivity', v)}
              step={0.1}
              min={0.01}
            />
            <NumberInput
              label="Max oracle price age (hours)"
              value={form.maxOraclePriceAgeHours}
              onChange={(v) => update('maxOraclePriceAgeHours', v)}
              step={1}
              min={0.0167} // ~1 minute
              hint="Opens/closes are blocked while the feed is older than this. Must be at least the feed's expected update interval."
            />
          </Row>

          <Row className="flex-wrap gap-4">
            <NumberInput
              label="Long subsidy (mana)"
              value={form.subsidyLong}
              onChange={(v) => update('subsidyLong', v)}
              step={100}
              min={1}
            />
            <NumberInput
              label="Short subsidy (mana)"
              value={form.subsidyShort}
              onChange={(v) => update('subsidyShort', v)}
              step={100}
              min={1}
              hint={`Total ${subsidyTotal} paid by ${
                selectedCreator?.label ??
                PERP_CREATOR_ACCOUNT_LABELS[form.creatorAccount]
              } at creation. Use symmetric pools for launch unless observed flow and stress tests support a deliberate skew.`}
            />
          </Row>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.unlisted}
              onChange={(e) => update('unlisted', e.target.checked)}
            />
            Create unlisted (prod rollout: sanity-check by self-trading, then
            flip public)
          </label>

          <Col>
            <Button
              type="submit"
              loading={submitting}
              disabled={
                submitting ||
                feedRegistryStatus !== 'ready' ||
                feedCreationDisabled ||
                launchApiOutOfDate ||
                callerUnauthorized ||
                creatorBlockedReason != null
              }
            >
              Create perp
            </Button>
          </Col>
        </form>
      </div>
    </Page>
  )
}

const LabeledInput = (props: {
  label: string
  value: string
  onChange: (v: string) => void
  required?: boolean
}) => (
  <div>
    <span className="text-ink-700 mb-2 block text-sm font-medium">
      {props.label}
    </span>
    <Input
      type="text"
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
      required={props.required}
      className="w-full"
    />
  </div>
)

const NumberInput = (props: {
  label: string
  value: number | ''
  onChange: (v: number) => void
  // Accepted for caller API compatibility but not forwarded to the DOM.
  // HTML5 step validation rejects values that aren't min + n*step, which
  // surprises users (e.g. min=1.01, step=1 rejects 100). We always use
  // step="any" and rely only on min/max bounds.
  step?: number
  min?: number
  max?: number
  hint?: string
}) => (
  <div className="min-w-[180px] flex-1">
    <span className="text-ink-700 mb-2 block text-sm font-medium">
      {props.label}
    </span>
    <Input
      type="number"
      value={props.value}
      onChange={(e) => props.onChange(Number(e.target.value))}
      step="any"
      min={props.min}
      max={props.max}
      className="w-full"
    />
    {props.hint && <p className="text-ink-500 mt-1 text-xs">{props.hint}</p>}
  </div>
)
