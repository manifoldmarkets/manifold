import { XIcon } from '@heroicons/react/outline'
import { getPerpTicker } from 'common/perps/ticker'
import { User } from 'common/user'
import { maybePluralize } from 'common/util/format'
import Link from 'next/link'
import { memo, useEffect, useState } from 'react'
import { TextButton } from 'web/components/buttons/text-button'
import { Col } from 'web/components/layout/col'
import { Modal } from 'web/components/layout/modal'
import { PerpTickerBadge } from 'web/components/perps/perp-market-badge'
import { Row } from 'web/components/layout/row'
import { Input } from 'web/components/widgets/input'
import { withTracking } from 'web/lib/service/analytics'
import {
  getLikedContracts,
  getLikedContractsCount,
  unreact,
} from 'web/lib/supabase/reactions'

type SearchLikedContent = Awaited<ReturnType<typeof getLikedContracts>>[number]

// Note: this button does NOT live update
export const UserLikedContractsButton = memo(
  function UserLikedContractsButton(props: { user: User; className?: string }) {
    const { user, className } = props
    const [isOpen, setIsOpen] = useState(false)

    const [likedContent, setLikedContent] = useState<
      SearchLikedContent[] | undefined
    >(undefined)
    const [likedContentCount, setLikedContentCount] = useState(0)
    const [query, setQuery] = useState('')
    useEffect(() => {
      getLikedContractsCount(user.id).then(setLikedContentCount)
    }, [user.id])

    useEffect(() => {
      if (!isOpen || likedContent !== undefined) return
      getLikedContracts(user.id).then(setLikedContent)
    }, [likedContent, isOpen, user.id])

    // filter by query
    const filteredLikedContent = likedContent?.filter((c) => {
      return (
        query === '' || c.question?.toLowerCase()?.includes(query.toLowerCase())
      )
    })

    return (
      <>
        <TextButton
          onClick={withTracking(
            () => setIsOpen(true),
            'click user likes button'
          )}
          className={className}
        >
          <span className="font-semibold">{likedContentCount}</span>{' '}
          {maybePluralize('Like', likedContentCount)}
        </TextButton>
        <Modal ariaLabel="Likes" open={isOpen} setOpen={setIsOpen} size={'lg'}>
          <Col className="bg-canvas-0 rounded p-6">
            <Row className={'mb-4 ml-2 items-center justify-between gap-4 '}>
              <span className={'text-xl'}>Likes</span>
              <Input
                placeholder="Search your likes"
                className={'!h-10'}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </Row>
            <Col className={'gap-4'}>
              {filteredLikedContent?.map((contract) => (
                <Row
                  key={contract.id}
                  className={'items-center justify-between gap-2'}
                >
                  <Col className={'w-full'}>
                    <Link
                      href={`/market/${contract.slug}`}
                      className={'text-primary-700 line-clamp-2 text-sm'}
                    >
                      {contract.outcome_type === 'PERP' && (
                        <PerpTickerBadge
                          ticker={getPerpTicker({
                            ticker: contract.ticker ?? undefined,
                            oracleFeedId: contract.oracle_feed_id ?? undefined,
                            slug: contract.slug ?? undefined,
                          })}
                          className="mr-1"
                        />
                      )}
                      {contract.question}
                    </Link>
                  </Col>
                  <button
                    type="button"
                    aria-label={`Unlike ${contract.question}`}
                    className="ml-2 shrink-0"
                    onClick={() => {
                      unreact(contract.id, 'contract', 'like')
                      setLikedContent((liked) =>
                        liked?.filter((c) => c.id !== contract.id)
                      )
                      setLikedContentCount(likedContentCount - 1)
                    }}
                  >
                    <XIcon className="h-5 w-5" aria-hidden="true" />
                  </button>
                </Row>
              ))}
            </Col>
          </Col>
        </Modal>
      </>
    )
  }
)
