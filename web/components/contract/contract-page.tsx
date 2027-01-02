import dynamic from 'next/dynamic'
import { FilmIcon } from '@heroicons/react/outline'
import { canCreateReplay } from './replay/eligible'
import { MarketShareMenu } from './replay/share-menu'
import { Modal as ReplayModal } from 'web/components/layout/modal'
import { StarIcon, XIcon } from '@heroicons/react/solid'
import { useContractBets } from 'client-common/hooks/use-bets'
import { getMultiBetPointsFromBets } from 'client-common/lib/choice'
import clsx from 'clsx'
import { Answer } from 'common/answer'
import { hasAllAnswersForCopy } from 'common/answer-probs'
import { Bet } from 'common/bet'
import {
  HistoryPoint,
  MultiBase64Points,
  MultiPoints,
  unserializeBase64Multi,
} from 'common/chart'
import {
  isBinaryMulti,
  tradingAllowed,
  type Contract,
  type ContractParams,
  type PerpContract,
} from 'common/contract'
import { shouldHideGraph } from 'common/contract-params'
import { movedProbability } from 'common/multi-chart'
import { base64toPoints } from 'common/edge/og'
import { HOUSE_BOT_USERNAME, SPICE_MARKET_TOOLTIP } from 'common/envs/constants'
import { getSportsLeagueLabel } from 'common/sports-league-label'
import { DAY_MS } from 'common/util/time'
import { maxBy, uniqBy } from 'lodash'
import Image from 'next/image'
import Link from 'next/link'
import { useRouter } from 'next/router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { UserBetsSummary } from 'web/components/bet/user-bet-summary'
import { ScrollToTopButton } from 'web/components/buttons/scroll-to-top-button'
import {
  SidebarSignUpButton,
  SignUpButton,
} from 'web/components/buttons/sign-up-button'
import { BackButton } from 'web/components/contract/back-button'
import { ChangeBannerButton } from 'web/components/contract/change-banner-button'
import { ContractDescription } from 'web/components/contract/contract-description'
import { AuthorInfo } from 'web/components/contract/contract-details'
import { ContractLeaderboard } from 'web/components/contract/contract-leaderboard'
import { ContractOverview } from 'web/components/contract/contract-overview'
import { NextMarketPrompt } from 'web/components/bet/next-market-prompt'
import { AnswerBetTrackingLocationContext } from 'web/hooks/use-answer-bet-tracking-location'
import { ContractSummaryStats } from 'web/components/contract/contract-summary-stats'
import { ContractTabs } from 'web/components/contract/contract-tabs'
import { SportsGameSummary } from 'web/components/contract/sports-game-summary'
import { VisibilityIcon } from 'web/components/contract/contracts-table'
import { DangerZone } from 'web/components/contract/danger-zone'
import { EditableQuestionTitle } from 'web/components/contract/editable-question-title'
import { HeaderActions } from 'web/components/contract/header-actions'
import { MarketTopics } from 'web/components/contract/market-topics'
import {
  RelatedContractsGrid,
  SidebarRelatedContractsList,
} from 'web/components/contract/related-contracts-widget'
import { ExplainerPanel } from 'web/components/explainer-panel'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { Spacer } from 'web/components/layout/spacer'
import { NumericResolutionPanel } from 'web/components/numeric-resolution-panel'
import { MarketTitleLabel } from 'web/components/contract/market-title-label'
import { PerpMarketExplainer } from 'web/components/perps/perp-market-explainer'
import { ResolutionPanel } from 'web/components/resolution-panel'
import { Rating, ReviewPanel } from 'web/components/reviews/stars'
import { GradientContainer } from 'web/components/widgets/gradient-container'
import { Tooltip } from 'web/components/widgets/tooltip'
import { useAdmin, useTrusted } from 'web/hooks/use-admin'
import { precacheAnswers } from 'web/hooks/use-answers'
import { useLiveContractWithStatus } from 'web/hooks/use-contract'
import { useGraphUserFromUrl } from 'web/hooks/use-graph-user'
import { useHeaderIsStuck } from 'web/hooks/use-header-is-stuck'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { useRelatedMarkets } from 'web/hooks/use-related-contracts'
import { useReview } from 'web/hooks/use-review'
import { useSaveCampaign } from 'web/hooks/use-save-campaign'
import { useSaveReferral } from 'web/hooks/use-save-referral'
import { useSaveContractVisitsLocally } from 'web/hooks/use-save-visits'
import { useSavedContractMetrics } from 'web/hooks/use-saved-contract-metrics'
import { useStoreReviewNudge } from 'web/hooks/use-store-review-nudge'
import { useTracking } from 'web/hooks/use-tracking'
import { usePrivateUser, useUser } from 'web/hooks/use-user'
import { useDisplayUserById } from 'web/hooks/use-user-supabase'
import { api } from 'web/lib/api/api'
import { track } from 'web/lib/service/analytics'
import { scrollIntoViewCentered } from 'web/lib/util/scroll'
import {
  WIN_BET_MIN_PROFIT,
  WIN_BET_RECENT_RESOLUTION_MS,
} from 'common/store-review'
import { SpiceCoin } from 'web/public/custom-components/spiceCoin'
import { FollowMarketButton } from '../buttons/follow-market-button'
import { LogoIcon } from '../icons/logo-icon'
import { CreatorSharePanel, NonCreatorSharePanel } from './creator-share-panel'
import { YourTrades } from './your-trades'

// Keep the renderer and MP4 encoder off the normal market page.
const ReplayEditor = dynamic(() => import('./replay/editor'), {
  ssr: false,
  loading: () => (
    <div className="text-ink-500 p-8 text-center" role="status">
      Preparing replay…
    </div>
  ),
})

export function ContractPageContent(props: ContractParams) {
  const {
    comments,
    relatedContracts,
    pointsString,
    multiPointsString,
    chartAnnotations,
    topics,
    dashboards,
    pinnedComments,
    totalComments,
    totalAnswers,
    isMissingPoints,
  } = props

  // Just use the contract that was navigated to directly
  const { contract: liveContract, hasLoaded } = useLiveContractWithStatus(
    props.contract
  )
  // The server renders a big market with only its top answers; the rest arrive
  // with the live contract. Until then a duplicate would copy only those
  const hasAllAnswers = hasAllAnswersForCopy(
    props.contract,
    liveContract,
    totalAnswers,
    hasLoaded
  )

  const user = useUser()

  useSaveReferral(user, {
    defaultReferrerUsername: props.contract.creatorUsername,
    contractId: props.contract.id,
  })

  const myContractMetrics = useSavedContractMetrics(liveContract)
  const topContractMetrics = props.topContractMetrics

  const privateUser = usePrivateUser()
  const blockedUserIds = privateUser?.blockedUserIds ?? []

  useSaveCampaign()
  useTracking(
    'view market',
    {
      slug: props.contract.slug,
      contractId: props.contract.id,
      creatorId: props.contract.creatorId,
      isPromoted: liveContract.boosted,
    },
    true,
    [user?.id] // track user view market event if they sign up/sign in on this page
  )
  useSaveContractVisitsLocally(user === null, props.contract.id)

  useEffect(() => {
    if ('answers' in props.contract) {
      precacheAnswers(props.contract.answers)
    }
  }, [])

  // The answers whose chart line came with the page. A market with many
  // answers is rendered without chart points: every answer is listed, each
  // with an empty line.
  const serverPointAnswerIds = useMemo(
    () =>
      Object.keys(multiPointsString ?? {}).filter(
        (answerId) => multiPointsString?.[answerId]
      ),
    [multiPointsString]
  )

  const { bets, totalBets, yourNewBets, betPoints, latestNewBetTime } =
    useBetData({
      contractId: liveContract.id,
      outcomeType: liveContract.outcomeType,
      // The multiple choice chart draws the bets made since the page was
      // rendered by itself, from a feed that also has the rows that move the
      // other answers. A market of two answers is drawn as a binary one, by
      // a chart that does not.
      chartAddsNewBets:
        liveContract.outcomeType === 'MULTIPLE_CHOICE' &&
        !isBinaryMulti(liveContract),
      userId: user?.id,
      lastBetTime: props.lastBetTime,
      totalBets: props.totalBets,
      pointsString: pointsString,
      multiPointsString: multiPointsString,
      isMissingPoints: !!isMissingPoints,
    })

  const { isResolved, outcomeType, resolution, closeTime, creatorId } =
    liveContract
  const { coverImageUrl } = liveContract

  const tryOfferReview = useStoreReviewNudge('win-bet')
  // Boolean instead of raw profit so streaming-bet metric ticks don't
  // re-arm the 3s timer; we only care about the threshold transition.
  const winNudgeEligible =
    isResolved &&
    !!privateUser &&
    (myContractMetrics?.profit ?? 0) >= WIN_BET_MIN_PROFIT &&
    !!liveContract.resolutionTime &&
    Date.now() - liveContract.resolutionTime <= WIN_BET_RECENT_RESOLUTION_MS
  useEffect(() => {
    if (!winNudgeEligible) return
    const t = setTimeout(tryOfferReview, 3000)
    return () => clearTimeout(t)
  }, [winNudgeEligible, tryOfferReview])

  const description = liveContract.description
  const isPerp = liveContract.mechanism === 'perp'

  const isAdmin = useAdmin()
  const isMod = useTrusted()
  const isCreator = creatorId === user?.id
  const isClosed = !!(closeTime && closeTime < Date.now())
  const [showResolver, setShowResolver] = useState(false)
  const [showUnresolver, setShowUnresolver] = useState(false)
  const [imageError, setImageError] = useState(false)
  const [showReview, setShowReview] = useState(false)
  const [replayOpen, setReplayOpen] = useState(false)
  const onReplay = canCreateReplay(liveContract, totalBets)
    ? () => setReplayOpen(true)
    : undefined

  const [replyTo, setReplyTo] = useState<Answer | Bet>()

  const tabsContainerRef = useRef<null | HTMLDivElement>(null)
  const [activeTabIndex, setActiveTabIndex] = useState<number>(0)

  const initialHideGraph = shouldHideGraph(liveContract)
  const [hideGraph, setHideGraph] = useState(initialHideGraph)

  // Deep-linking to the graph (e.g. the elections page's "chart →" links): on
  // many-answer markets the graph is hidden by default, so `?graph` forces it
  // open. Done in an effect to avoid an SSR/hydration mismatch.
  const router = useRouter()
  useEffect(() => {
    if (router.isReady && router.query.graph) setHideGraph(false)
  }, [router.isReady, router.query.graph])

  const { graphUser, setGraphUser } = useGraphUserFromUrl()

  useEffect(() => {
    if (replyTo) {
      setActiveTabIndex(0)
      if (tabsContainerRef.current) {
        scrollIntoViewCentered(tabsContainerRef.current)
      } else {
        console.error('no ref to scroll to')
      }
    }
  }, [replyTo])

  const { contracts: relatedMarkets, loadMore } = useRelatedMarkets(
    props.contract,
    relatedContracts
  )

  // detect whether header is stuck by observing if title is visible
  const { ref: titleRef, headerStuck } = useHeaderIsStuck()

  const showExplainerPanel =
    user === null || (user && user.createdTime > Date.now() - 3 * DAY_MS)

  const [justNowReview, setJustNowReview] = useState<null | Rating>(null)
  const userReview = useReview(props.contract.id, user?.id)
  const userHasReviewed = userReview || justNowReview

  const isSpiceMarket = !!liveContract.isSpicePayout
  const isCashContract = liveContract.token === 'CASH'
  const creatorUser = useDisplayUserById(props.contract.creatorId)
  return (
    <>
      {replayOpen && onReplay && (
        <ReplayModal
          open
          setOpen={setReplayOpen}
          ariaLabel="Create replay"
          size="xl"
          closeButtonPosition="inside"
          className="bg-canvas-0 overflow-hidden rounded-t-2xl shadow-xl sm:rounded-2xl"
        >
          <ReplayEditor
            key={liveContract.id}
            contract={liveContract}
            initialAnswer={
              typeof router.query.answerId === 'string'
                ? router.query.answerId
                : undefined
            }
          />
        </ReplayModal>
      )}
      {/* Mobile header for signed-out users */}
      {!user && (
        <Row className="bg-canvas-0 sticky top-0 z-50 flex items-center justify-between px-4 py-2 md:hidden">
          <Link
            href="/"
            className="flex items-center gap-1 text-indigo-700 dark:text-white"
          >
            <LogoIcon className="h-8 w-8 stroke-indigo-700 dark:stroke-white" />
            <span className="text-lg font-thin">MANIFOLD</span>
          </Link>
          <Row className="items-center gap-2">
            {onReplay && (
              <MarketShareMenu
                compact
                contract={liveContract}
                onReplay={onReplay}
              />
            )}
            <SignUpButton location="market page header" />
          </Row>
        </Row>
      )}
      <Row className="w-full items-start justify-center gap-8">
        <Col
          className={clsx(
            'bg-canvas-0 dark:border-canvas-50 w-full max-w-3xl rounded-b-md lg:border lg:border-t-0  xl:w-[70%] ',
            // Keep content in view when scrolling related questions on desktop.
            'sticky bottom-0 min-h-screen self-end',
            // Accommodate scroll to top button at bottom of page.
            'pb-10 xl:pb-0'
          )}
        >
          <div
            className={clsx(
              'sticky z-20 flex items-end',
              !coverImageUrl
                ? 'bg-canvas-0 top-0 w-full'
                : 'top-[-92px] h-[140px]'
            )}
          >
            {coverImageUrl && !imageError && (
              <div className="absolute -top-10 bottom-0 left-0 right-0 -z-10">
                <Image
                  fill
                  alt=""
                  sizes="100vw"
                  className="object-cover"
                  src={coverImageUrl}
                  onError={() => {
                    track('image error on contract', {
                      contractId: props.contract.id,
                      imageUrl: coverImageUrl,
                    })
                    setImageError(true)
                  }}
                  priority
                />
                <ChangeBannerButton
                  contract={liveContract}
                  className="absolute right-4 top-12"
                />
              </div>
            )}

            <Row
              className={clsx(
                'sticky -top-px z-50 h-12 w-full transition-colors',
                headerStuck
                  ? 'dark:bg-canvas-50/80 bg-white/80 backdrop-blur-sm'
                  : '',
                // Hide on mobile for signed-out users (they have the logo header instead)
                !user && 'hidden md:flex'
              )}
            >
              <Row className="mr-4 grow items-center">
                {(headerStuck || !coverImageUrl) && (
                  <BackButton className="self-stretch pr-8" />
                )}
                {headerStuck && (
                  <span
                    role="button"
                    tabIndex={0}
                    className="text-ink-1000 line-clamp-2 cursor-pointer select-none first:ml-4"
                    onClick={() =>
                      window.scrollTo({ top: 0, behavior: 'smooth' })
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        window.scrollTo({ top: 0, behavior: 'smooth' })
                      }
                    }}
                  >
                    {isSpiceMarket && (
                      <Tooltip text={SPICE_MARKET_TOOLTIP}>
                        <SpiceCoin />
                      </Tooltip>
                    )}
                    <VisibilityIcon contract={props.contract} />{' '}
                    <MarketTitleLabel
                      contract={liveContract}
                      className="mr-1"
                    />
                    {props.contract.question}
                  </span>
                )}
              </Row>
              {(headerStuck || !coverImageUrl) && (
                <HeaderActions
                  onReplay={onReplay}
                  contract={liveContract}
                  hasAllAnswers={hasAllAnswers}
                  initialHideGraph={initialHideGraph}
                  hideGraph={hideGraph}
                  setHideGraph={setHideGraph}
                />
              )}
            </Row>
          </div>
          {coverImageUrl && (
            <Row
              className={clsx(
                'h-10 w-full justify-between',
                // Hide on mobile for signed-out users (they have the logo header instead)
                !user && 'hidden md:flex'
              )}
            >
              {/* Wrap in div so that justify-between works when BackButton is null. */}
              <div>
                <BackButton className="pr-8" />
              </div>
              <HeaderActions
                onReplay={onReplay}
                contract={liveContract}
                hasAllAnswers={hasAllAnswers}
                initialHideGraph={initialHideGraph}
                hideGraph={hideGraph}
                setHideGraph={setHideGraph}
              />
            </Row>
          )}

          <Col className={clsx('mb-4 p-4 pt-0 md:pb-8 lg:px-8')}>
            <Col className="w-full gap-3 lg:gap-4">
              <Col>
                <div ref={titleRef}>
                  <VisibilityIcon
                    contract={props.contract}
                    isLarge
                    className="mr-1"
                  />
                  <EditableQuestionTitle
                    contract={liveContract}
                    canEdit={isAdmin || isCreator || isMod}
                    modAction={!isCreator}
                    prefix={
                      isPerp ? (
                        <PerpMarketExplainer
                          contract={liveContract as PerpContract}
                        />
                      ) : getSportsLeagueLabel(liveContract) ? (
                        <MarketTitleLabel contract={liveContract} linkToSport />
                      ) : undefined
                    }
                  />
                </div>
              </Col>
              <Row className="text-ink-600 flex-wrap items-center justify-between gap-y-1 text-sm">
                <AuthorInfo
                  creatorId={props.contract.creatorId}
                  creatorName={props.contract.creatorName}
                  creatorUsername={props.contract.creatorUsername}
                  creatorAvatarUrl={props.contract.creatorAvatarUrl}
                  creatorCreatedTime={props.contract.creatorCreatedTime}
                  token={liveContract.token}
                  resolverId={liveContract.resolverId}
                />
                <ContractSummaryStats
                  contractId={props.contract.id}
                  creatorId={props.contract.creatorId}
                  question={props.contract.question}
                  financeContract={liveContract}
                  editable={isCreator || isAdmin || isMod}
                  modAction={!isCreator}
                  isCashContract={isCashContract}
                />
              </Row>
              <SportsGameSummary contract={liveContract} />
              <Col className="gap-2">
                <AnswerBetTrackingLocationContext.Provider value="contract page answer">
                  <ContractOverview
                    contract={liveContract}
                    key={liveContract.id} // reset state when switching play vs cash
                    betPoints={betPoints}
                    serverLastBetTime={props.pointsLatestBetTime}
                    serverPointAnswerIds={serverPointAnswerIds}
                    latestPageBetTime={latestNewBetTime}
                    hasLiveContract={hasLoaded}
                    showResolver={showResolver}
                    showUnresolver={showUnresolver}
                    resolutionRating={
                      userHasReviewed ? (
                        <Row className="text-ink-500 items-center gap-0.5 text-sm italic">
                          You rated this resolution{' '}
                          {justNowReview ?? userReview?.rating}{' '}
                          <StarIcon className="h-4 w-4" />
                        </Row>
                      ) : null
                    }
                    setShowResolver={setShowResolver}
                    setShowUnresolver={setShowUnresolver}
                    onAnswerCommentClick={setReplyTo}
                    chartAnnotations={chartAnnotations}
                    hideGraph={hideGraph}
                    setHideGraph={setHideGraph}
                    graphUser={graphUser}
                    setGraphUser={setGraphUser}
                  />
                  {isResolved && onReplay && (
                    <Row className="border-ink-200 my-1 flex-wrap items-center justify-between gap-2 border-t pt-3">
                      <span className="text-ink-600 text-sm">
                        See how the odds changed
                      </span>
                      <button
                        type="button"
                        onClick={onReplay}
                        className="text-primary-600 hover:bg-primary-50 inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-semibold"
                      >
                        <FilmIcon className="h-5 w-5" aria-hidden />
                        Create replay
                      </button>
                    </Row>
                  )}
                  <NextMarketPrompt
                    contract={liveContract}
                    placement="page"
                    className="mb-2"
                  />
                </AnswerBetTrackingLocationContext.Provider>

                {liveContract.mechanism !== 'perp' && (
                  <UserBetsSummary
                    className="border-ink-200 mb-2 "
                    contract={liveContract}
                    includeSellButton={
                      tradingAllowed(liveContract) &&
                      (outcomeType === 'NUMBER' ||
                        outcomeType === 'MULTIPLE_CHOICE' ||
                        isBinaryMulti(liveContract) ||
                        outcomeType === 'BINARY' ||
                        outcomeType === 'PSEUDO_NUMERIC' ||
                        outcomeType === 'STONK')
                        ? user
                        : undefined
                    }
                  />
                )}

                <YourTrades
                  contract={liveContract}
                  yourNewBets={yourNewBets}
                  contractMetric={myContractMetrics}
                />
              </Col>
            </Col>
            {showReview && user && (
              <div className="relative my-2">
                <ReviewPanel
                  marketId={props.contract.id}
                  title={props.contract.question}
                  author={props.contract.creatorName}
                  onSubmit={(rating: Rating) => {
                    setJustNowReview(rating)
                    setShowReview(false)
                  }}
                  creatorUser={creatorUser}
                  currentUser={user}
                  existingReview={
                    userReview
                      ? {
                          rating: userReview.rating as Rating,
                          content: userReview.content,
                        }
                      : undefined
                  }
                />
                <button
                  aria-label="Close review"
                  className="text-ink-400 hover:text-ink-600 absolute right-0 top-0 p-4"
                  onClick={() => setShowReview(false)}
                >
                  <XIcon className="h-5 w-5" />
                </button>
              </div>
            )}
            {showResolver &&
              user &&
              (outcomeType === 'PSEUDO_NUMERIC' ? (
                <GradientContainer className="my-2">
                  <NumericResolutionPanel
                    contract={liveContract}
                    onClose={() => setShowResolver(false)}
                  />
                </GradientContainer>
              ) : outcomeType === 'BINARY' ? (
                <GradientContainer className="my-2">
                  <ResolutionPanel
                    contract={liveContract}
                    onClose={() => setShowResolver(false)}
                  />
                </GradientContainer>
              ) : null)}

            <DangerZone
              contract={liveContract}
              showResolver={showResolver}
              setShowResolver={setShowResolver}
              showUnresolver={showUnresolver}
              setShowUnresolver={setShowUnresolver}
              showReview={showReview}
              setShowReview={setShowReview}
              userHasBet={!!myContractMetrics}
              hasReviewed={!!userHasReviewed}
            />
            {isPerp && (
              // Perps render the description directly above the boost/share
              // panel so the oracle context (e.g. "30-day trailing average
              // Trump approval rating") is visible near the top of the page
              // flow, rather than further down.
              <ContractDescription
                contractId={props.contract.id}
                creatorId={props.contract.creatorId}
                isSweeps={isCashContract}
                description={description}
                creatorBannedFromBetting={liveContract.creatorBannedFromBetting}
                contract={liveContract}
              />
            )}
            {!isResolved && !isClosed && isCreator && (
              <>
                {showResolver && <Spacer h={4} />}
                <CreatorSharePanel
                  onReplay={onReplay}
                  contract={liveContract}
                />
              </>
            )}
            {liveContract.token === 'CASH' ? (
              <span className="bg-canvas-50 rounded-md p-4">
                See parent question for description and comments:{' '}
                <Link
                  href={`/${
                    liveContract.creatorUsername
                  }/${liveContract.slug.replace('--cash', '')}`}
                >
                  {liveContract.question}
                </Link>
              </span>
            ) : isPerp ? null : ( // perps render description above the boost panel instead
              <ContractDescription
                contractId={props.contract.id}
                creatorId={props.contract.creatorId}
                isSweeps={isCashContract}
                description={description}
                creatorBannedFromBetting={liveContract.creatorBannedFromBetting}
                contract={liveContract}
              />
            )}
            {/* The "Market context" AI panel was removed here. The component
                (./market-context) and its get-market-context endpoint are all
                still in place — to bring the button back, restore the import
                and re-add:
                {props.contract.isRanked !== false && (
                  <MarketContext contractId={props.contract.id} />
                )} */}

            <Row className="mb-4 mt-2 items-center gap-2">
              <MarketTopics
                contract={props.contract}
                dashboards={dashboards}
                topics={topics}
                isSpiceMarket={isSpiceMarket}
              />
            </Row>

            <Row className="flex-wrap">
              {!isResolved && !isClosed && !isCreator && !!user ? (
                <NonCreatorSharePanel
                  onReplay={onReplay}
                  contract={liveContract}
                >
                  <FollowMarketButton contract={liveContract} user={user} />
                </NonCreatorSharePanel>
              ) : !isResolved && !isCreator ? (
                <FollowMarketButton contract={liveContract} user={user} />
              ) : null}
            </Row>

            <Row className="my-2 flex-wrap items-center justify-between gap-y-2"></Row>
            {!user && (
              <SidebarSignUpButton
                className="mb-4 flex md:hidden"
                location="market page"
              />
            )}

            {isResolved && resolution !== 'CANCEL' && (
              <>
                <ContractLeaderboard
                  topContractMetrics={topContractMetrics.filter(
                    (metric) => metric.userUsername !== HOUSE_BOT_USERNAME
                  )}
                  contractId={liveContract.id}
                  currentUser={user}
                  currentUserMetrics={myContractMetrics}
                  isCashContract={isCashContract}
                />
                <Spacer h={12} />
              </>
            )}
            {comments.length > 3 && (
              <RelatedContractsGrid
                contracts={relatedMarkets}
                loadMore={loadMore}
                showAll={false}
                className=" !pt-0 pb-4"
              />
            )}

            <div ref={tabsContainerRef} className="mb-4">
              <ContractTabs
                staticContract={props.contract}
                liveContract={liveContract}
                bets={bets}
                totalBets={totalBets}
                totalBetsUnknown={props.totalBetsUnknown}
                comments={comments}
                totalPositions={props.totalPositions}
                replyTo={replyTo}
                setReplyTo={setReplyTo}
                blockedUserIds={blockedUserIds}
                activeIndex={activeTabIndex}
                setActiveIndex={setActiveTabIndex}
                pinnedComments={pinnedComments}
                totalComments={totalComments}
                totalCommentsUnknown={props.totalCommentsUnknown}
                setGraphUser={setGraphUser}
                setHideGraph={setHideGraph}
              />
            </div>
            {showExplainerPanel && (
              <div className="bg-canvas-50 -mx-4 p-4 pb-0 lg:-mx-8 xl:hidden">
                <ExplainerPanel showAccuracy={false} />
              </div>
            )}
            <RelatedContractsGrid
              contracts={relatedMarkets}
              loadMore={loadMore}
              showAll={true}
            />
          </Col>
        </Col>
        <Col className="hidden min-h-full max-w-[375px] xl:flex">
          {showExplainerPanel && (
            <div>
              <ExplainerPanel showAccuracy={false} />
            </div>
          )}

          <SidebarRelatedContractsList
            contracts={relatedMarkets}
            loadMore={loadMore}
            topics={topics}
          />
        </Col>
      </Row>

      <ScrollToTopButton
        className={clsx(
          'fixed right-2 z-20 lg:bottom-2 xl:hidden',
          showResolver || showUnresolver ? 'bottom-40' : 'bottom-16'
        )}
      />
    </>
  )
}

const useBetData = (props: {
  contractId: string
  outcomeType: Contract['outcomeType'] | undefined
  // Whether the chart adds the bets made since the page was rendered itself.
  // If not, they are added to the points here.
  chartAddsNewBets: boolean
  userId: string | undefined
  lastBetTime: number | undefined
  totalBets: number
  pointsString: string | undefined
  multiPointsString: MultiBase64Points | undefined
  // Whether the page was built without the chart points it should have.
  isMissingPoints: boolean
}) => {
  const {
    contractId,
    userId,
    outcomeType,
    chartAddsNewBets,
    lastBetTime,
    pointsString,
    multiPointsString,
    isMissingPoints,
  } = props

  const isNumber = outcomeType === 'NUMBER'
  const isMultiNumeric =
    outcomeType === 'MULTI_NUMERIC' || outcomeType === 'DATE'

  const newBets = useContractBets(
    contractId,
    {
      afterTime: lastBetTime ?? 0,
      includeZeroShareRedemptions: true,
      // TODO: this shows the redemptions in the trades tab??
      filterRedemptions: !isNumber && !isMultiNumeric,
    },
    useIsPageVisible,
    (params) => api('bets', params)
  )

  const newBetsWithoutRedemptions = newBets.filter((bet) => !bet.isRedemption)
  const totalBets =
    props.totalBets +
    (isNumber
      ? uniqBy(newBetsWithoutRedemptions, 'betGroupId').length
      : newBetsWithoutRedemptions.length)
  const bets = useMemo(
    () => uniqBy(isNumber ? newBets : newBetsWithoutRedemptions, 'id'),
    [newBets.length]
  )
  const yourNewBets = newBets.filter((bet) => userId && bet.userId === userId)

  // Decoded once: the server's points never change while the page is open.
  const serverMultiPoints = useMemo(
    () =>
      (multiPointsString
        ? unserializeBase64Multi(multiPointsString)
        : {}) as MultiPoints,
    [multiPointsString]
  )
  const betPoints = useMemo(() => {
    if (chartAddsNewBets) return serverMultiPoints
    if (
      outcomeType === 'MULTIPLE_CHOICE' ||
      outcomeType === 'NUMBER' ||
      outcomeType === 'MULTI_NUMERIC' ||
      outcomeType === 'DATE'
    ) {
      // Drawn on their own, the bets made since would pass for the whole history.
      if (isMissingPoints) return {}
      const newData = getMultiBetPointsFromBets(newBets)
      // Only the answers with new bets get a new array, so a chart line with
      // nothing new is not rebuilt.
      const merged: MultiPoints = { ...serverMultiPoints }
      for (const answerId of Object.keys(newData)) {
        merged[answerId] = [
          ...(serverMultiPoints[answerId] ?? []),
          ...newData[answerId],
        ].sort((a, b) => a.x - b.x)
      }
      return merged
    } else {
      if (isMissingPoints) return []
      const points = pointsString ? base64toPoints(pointsString) : []
      const newPoints = newBetsWithoutRedemptions.map((bet) => ({
        x: bet.createdTime,
        y: bet.probAfter,
      }))
      return [...points, ...newPoints] as HistoryPoint<Partial<Bet>>[]
    }
  }, [
    pointsString,
    serverMultiPoints,
    newBets.length,
    chartAddsNewBets,
    isMissingPoints,
  ])

  // The time of the newest bet this feed has brought since the page was
  // rendered that moved a probability, if it has brought any. An order that
  // has not been filled moves nothing, and the chart has no use for it.
  const latestNewBetTime = useMemo(
    () =>
      maxBy(newBets.filter(movedProbability), (bet) => bet.createdTime)
        ?.createdTime,
    [newBets]
  )

  return {
    bets,
    totalBets,
    yourNewBets,
    betPoints,
    latestNewBetTime,
  }
}
