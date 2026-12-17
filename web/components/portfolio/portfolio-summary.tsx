import clsx from 'clsx'

import { User } from 'common/user'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsAuthorized, usePrivateUser, useUser } from 'web/hooks/use-user'
import { useTrophyPrizeAccount } from 'web/hooks/use-trophy-prize-account'
import { useUserTrophies } from 'web/hooks/use-user-trophies'
import { LoadingContractRow } from '../contract/contracts-table'
import { Col } from '../layout/col'
import { Search } from '../search'
import { TrophyOnboardingSection } from '../trophies/trophy-onboarding-section'
import { PortfolioValueSection } from './portfolio-value-section'
import { useEffect } from 'react'
import { useIsPageVisible } from 'web/hooks/use-page-visible'

export const PortfolioSummary = (props: { user: User; className?: string }) => {
  const { user, className } = props
  const currentUser = useUser()
  const privateUser = usePrivateUser()
  const isAuthed = useIsAuthorized()
  const isCurrentUser = currentUser?.id === user.id
  const isCreatedInLastWeek =
    user.createdTime > Date.now() - 7 * 24 * 60 * 60 * 1000

  const {
    data: portfolioData,
    refresh,
    loading,
  } = useAPIGetter('get-user-portfolio', {
    userId: user.id,
  })
  useEffect(() => {
    if (currentUser?.id === user.id && !loading) {
      refresh()
    }
  }, [currentUser?.balance, currentUser?.id])

  const visible = useIsPageVisible()
  useEffect(() => {
    if (visible && !loading) {
      refresh()
    }
  }, [visible])

  return (
    <Col className={clsx(className, 'gap-4')}>
      <PortfolioValueSection
        user={user}
        defaultTimePeriod={
          isCreatedInLastWeek
            ? 'allTime'
            : currentUser?.id === user.id
            ? 'weekly'
            : 'monthly'
        }
        portfolio={portfolioData}
      />

      {isCurrentUser && isAuthed && (
        <ProfileNextTrophy key={user.id} userId={user.id} />
      )}

      {isCurrentUser && (
        <Col className={clsx('border-ink-300 mb-6 mt-2 gap-2 border-t')}>
          <div className="text-ink-800 mx-2 pt-4 text-xl font-semibold lg:mx-0">
            Recently viewed
          </div>
          {!isAuthed && (
            <Col>
              <LoadingContractRow />
              <LoadingContractRow />
              <LoadingContractRow />
            </Col>
          )}
          {isAuthed && (
            <Search
              persistPrefix="recent"
              additionalFilter={{
                excludeContractIds: privateUser?.blockedContractIds,
                excludeGroupSlugs: privateUser?.blockedGroupSlugs,
                excludeUserIds: privateUser?.blockedUserIds,
              }}
              useUrlParams={false}
              isWholePage={false}
              headerClassName={'!hidden'}
              topicSlug="recent"
              contractsOnly
              refreshOnVisible
              hideContractFilters
              hideSearch
            />
          )}
        </Col>
      )}
    </Col>
  )
}

function ProfileNextTrophy({ userId }: { userId: string }) {
  const { trophies } = useUserTrophies(userId, 'if-stale')
  const snapshot = useTrophyPrizeAccount(!!trophies?.starter)
  if (!trophies?.starter) return null

  return (
    <TrophyOnboardingSection
      recommendationsOnly
      userId={userId}
      starter={trophies.starter}
      claims={trophies.claims}
      rewarded={trophies.rewarded}
      prizeAccount={snapshot?.account}
    />
  )
}
