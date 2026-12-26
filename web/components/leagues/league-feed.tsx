import clsx from 'clsx'
import { keyBy, sortBy } from 'lodash'
import { useEffect, useState } from 'react'

import { Button } from 'web/components/buttons/button'
import { Col } from '../layout/col'
import { Row } from '../layout/row'
import { Bet } from 'common/bet'
import { ContractComment } from 'common/comment'
import { leagueActivity } from 'web/lib/api/api'
import { Contract, MarketContract } from 'common/contract'
import { FeedBet } from '../feed/feed-bets'
import { FeedComment } from '../comments/comment'
import { useIsAuthorized } from 'web/hooks/use-user'
import { ContractMention } from '../contract/contract-mention'
import { LoadMoreUntilNotVisible } from 'web/components/widgets/visibility-observer'
import { firebaseLogin } from 'web/lib/firebase/users'
import { LoadingIndicator } from '../widgets/loading-indicator'

export function LeagueFeed(props: { season: number; cohort: string }) {
  const { season, cohort } = props
  const { bets, comments, contracts, signedOut, loading, failed, load } =
    useLeagueFeed(season, cohort)

  const [maxItems, setMaxItems] = useState(100)

  const contractsById = keyBy(contracts, 'id')
  const items = sortBy([...bets, ...comments], 'createdTime')
    .reverse()
    .slice(0, maxItems)

  if (signedOut)
    return (
      <Row className="justify-center py-8">
        <Button color="gray-outline" onClick={() => firebaseLogin()}>
          Sign in to see activity
        </Button>
      </Row>
    )

  if (failed)
    return (
      <Col className="text-ink-600 items-center gap-3 py-8" role="alert">
        Couldn't load activity.
        <Button size="sm" color="gray-outline" onClick={load}>
          Try again
        </Button>
      </Col>
    )

  if (loading) return <LoadingIndicator />

  return (
    <Col>
      <Col className="bg-canvas-0 px-4">
        {items.map((item, i) => {
          const contract = contractsById[item.contractId]
          const prevItem = i > 0 ? items[i - 1] : null
          const prevContractTheSame = prevItem?.contractId === item.contractId

          return (
            <Col
              key={item.id}
              className={clsx('gap-2', prevContractTheSame ? 'pt-2' : 'pt-4')}
            >
              {!prevContractTheSame && <ContractMention contract={contract} />}
              {'amount' in item ? (
                <FeedBet
                  key={item.id}
                  bet={item as Bet}
                  contract={contract as MarketContract}
                  avatarSize="xs"
                />
              ) : (
                <FeedComment
                  key={item.id}
                  // TODO: fix
                  playContract={contract}
                  liveContract={contract}
                  comment={item}
                  trackingLocation={`league-S${season}-${cohort}`}
                />
              )}
            </Col>
          )
        })}

        <LoadMoreUntilNotVisible
          loadMore={async () => {
            setMaxItems((maxItems) => maxItems + 100)
            return maxItems < items.length
          }}
        />
      </Col>
    </Col>
  )
}

const useLeagueFeed = (season: number, cohort: string) => {
  const [data, setData] = useState<{
    bets: Bet[]
    comments: ContractComment[]
    contracts: Contract[]
  }>({ bets: [], comments: [], contracts: [] })
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  const isAuthorized = useIsAuthorized()

  const load = () => {
    setLoading(true)
    setFailed(false)
    leagueActivity({ season, cohort })
      .then(setData)
      .catch((e) => {
        console.error('Failed to load league activity', e)
        setFailed(true)
      })
      .finally(() => setLoading(false))
  }

  useEffect(() => {
    // The endpoint needs a signed-in user.
    if (isAuthorized) load()
  }, [isAuthorized, season, cohort])

  return { ...data, signedOut: isAuthorized === false, loading, failed, load }
}
