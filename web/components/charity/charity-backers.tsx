import clsx from 'clsx'
import { XIcon } from '@heroicons/react/outline'
import { charities } from 'common/charity'
import { formatMoney } from 'common/util/format'
import { useEffect, useRef } from 'react'
import { Button } from 'web/components/buttons/button'
import { Col } from 'web/components/layout/col'
import { Row } from 'web/components/layout/row'
import { RelativeTimestampNoTooltip } from 'web/components/relative-timestamp'
import { Avatar } from 'web/components/widgets/avatar'
import { UserLink } from 'web/components/widgets/user-link'
import { useAPIGetter } from 'web/hooks/use-api-getter'

// Who backed one charity in a giveaway and how much each person put in, so you
// can tell whether a charity is carried by many people or by one big giver.
export function CharityBackers(props: {
  giveawayNum: number
  charityId: string
  color?: string
  charityTickets: number
  charityManaSpent: number
  totalTickets: number
  currentUserId?: string
  // Bumped after the viewer converts mana, so their new entries show up.
  refreshKey: number
  onClose: () => void
  onGetEntries?: () => void
  className?: string
}) {
  const {
    giveawayNum,
    charityId,
    color,
    charityTickets,
    charityManaSpent,
    totalTickets,
    currentUserId,
    refreshKey,
    onClose,
    onGetEntries,
    className,
  } = props

  const { data, error, refresh } = useAPIGetter(
    'get-charity-giveaway-backers',
    { giveawayNum, charityId },
    undefined,
    `get-charity-giveaway-backers-${giveawayNum}-${charityId}`
  )

  const lastRefreshKey = useRef(refreshKey)
  useEffect(() => {
    if (refreshKey === lastRefreshKey.current) return
    lastRefreshKey.current = refreshKey
    refresh()
  }, [refreshKey])

  const charity = charities.find((c) => c.id === charityId)
  const name = charity?.name ?? charityId
  const backers = data?.backers
  const totalBackers = data?.totalBackers
  const poolShare = totalTickets > 0 ? (charityTickets / totalTickets) * 100 : 0
  const hiddenCount =
    backers && totalBackers ? totalBackers - backers.length : 0

  return (
    <Col className={clsx('gap-4', className)}>
      <Row className="items-start gap-3">
        {charity?.photo ? (
          <img
            src={charity.photo}
            alt=""
            className="h-10 w-10 flex-shrink-0 rounded-lg object-cover"
          />
        ) : (
          <span
            className="mt-1.5 h-3 w-3 flex-shrink-0 rounded-full"
            style={{ backgroundColor: color }}
          />
        )}
        <Col className="min-w-0 flex-1 gap-0.5">
          <Row className="items-center gap-2">
            {charity?.photo && color && (
              <span
                className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
            )}
            <h4 className="text-ink-900 truncate font-semibold">
              Backers of {name}
            </h4>
          </Row>
          <div className="text-ink-500 text-sm">
            {poolShare.toFixed(1)}% of entries · {formatMoney(charityManaSpent)}
            {totalBackers !== undefined && (
              <>
                {' '}
                from {totalBackers.toLocaleString()}{' '}
                {totalBackers === 1 ? 'person' : 'people'}
              </>
            )}
          </div>
        </Col>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close backers"
          className="text-ink-400 hover:text-ink-700 hover:bg-canvas-50 -mr-1 rounded-md p-1 transition-colors"
        >
          <XIcon className="h-5 w-5" />
        </button>
      </Row>

      {error && !backers ? (
        <p className="text-ink-500 text-sm">
          Couldn't load backers.{' '}
          <button
            type="button"
            onClick={() => refresh()}
            className="text-primary-600 hover:underline"
          >
            Try again
          </button>
        </p>
      ) : !backers ? (
        <BackersSkeleton />
      ) : backers.length === 0 ? (
        <p className="text-ink-500 text-sm">
          No one has backed this charity yet.
        </p>
      ) : (
        <div className="-mx-5 overflow-x-auto">
          <table className="min-w-full">
            <thead>
              <tr className="border-canvas-50 bg-canvas-50 border-y">
                <th className="text-ink-500 py-2 pl-5 pr-2 text-left text-xs font-medium uppercase tracking-wider">
                  Backer
                </th>
                <th className="text-ink-500 px-2 py-2 text-right text-xs font-medium uppercase tracking-wider">
                  Mana
                </th>
                <th className="text-ink-500 hidden px-2 py-2 text-right text-xs font-medium uppercase tracking-wider sm:table-cell">
                  Entries
                </th>
                <th className="text-ink-500 py-2 pl-2 pr-5 text-right text-xs font-medium uppercase tracking-wider">
                  Share
                </th>
              </tr>
            </thead>
            <tbody className="divide-canvas-50 divide-y">
              {backers.map((backer) => {
                const isYou = backer.userId === currentUserId
                const share =
                  charityTickets > 0
                    ? (backer.totalTickets / charityTickets) * 100
                    : 0
                return (
                  <tr
                    key={backer.userId}
                    className={clsx(
                      isYou ? 'bg-primary-50' : 'hover:bg-canvas-50'
                    )}
                  >
                    <td className="py-2.5 pl-5 pr-2">
                      <Row className="min-w-0 items-center gap-2">
                        <Avatar
                          username={backer.username}
                          avatarUrl={backer.avatarUrl}
                          size="xs"
                        />
                        <Col className="min-w-0">
                          <UserLink
                            user={{
                              id: backer.userId,
                              username: backer.username,
                              name: backer.name,
                            }}
                            className="text-ink-900 text-sm font-medium"
                            maxLength={18}
                          />
                          <span className="text-ink-400 text-xs">
                            {isYou && 'You · '}
                            {backer.numEntries > 1 &&
                              `${backer.numEntries} conversions · `}
                            <RelativeTimestampNoTooltip
                              time={backer.lastEntryTime}
                              shortened
                            />{' '}
                            ago
                          </span>
                        </Col>
                      </Row>
                    </td>
                    <td className="text-ink-900 whitespace-nowrap px-2 py-2.5 text-right text-sm font-medium tabular-nums">
                      {formatMoney(backer.totalManaSpent)}
                    </td>
                    <td className="text-ink-600 hidden whitespace-nowrap px-2 py-2.5 text-right text-sm tabular-nums sm:table-cell">
                      {formatEntries(backer.totalTickets)}
                    </td>
                    <td className="text-ink-600 whitespace-nowrap py-2.5 pl-2 pr-5 text-right text-sm tabular-nums">
                      {formatShare(share)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {hiddenCount > 0 && (
            <div className="text-ink-400 border-canvas-50 border-t px-5 pt-2 text-xs">
              +{hiddenCount.toLocaleString()} smaller{' '}
              {hiddenCount === 1 ? 'backer' : 'backers'} not shown
            </div>
          )}
        </div>
      )}

      {onGetEntries && (
        <Button
          color="indigo-outline"
          size="sm"
          onClick={onGetEntries}
          className="self-start"
        >
          Get entries for {name}
        </Button>
      )}
    </Col>
  )
}

function BackersSkeleton() {
  return (
    <Col className="gap-3" aria-hidden>
      {[0, 1, 2].map((i) => (
        <Row key={i} className="animate-pulse items-center gap-2">
          <div className="bg-canvas-100 h-6 w-6 rounded-full" />
          <div className="bg-canvas-100 h-4 w-32 rounded" />
          <div className="bg-canvas-100 ml-auto h-4 w-16 rounded" />
        </Row>
      ))}
    </Col>
  )
}

function formatEntries(entries: number) {
  return entries.toLocaleString(undefined, {
    maximumFractionDigits: entries >= 1000 ? 0 : entries >= 1 ? 2 : 4,
  })
}

function formatShare(pct: number) {
  if (pct >= 99.95) return '100%'
  if (pct > 0 && pct < 0.1) return '<0.1%'
  return `${pct.toFixed(1)}%`
}
