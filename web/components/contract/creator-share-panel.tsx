import { MarketShareMenu } from './replay/share-menu'
import { LinkIcon } from '@heroicons/react/outline'
import { ShareIcon } from '@heroicons/react/solid'
import clsx from 'clsx'
import { Contract, isMultiCpmm } from 'common/contract'
import { getShareUrl } from 'common/util/share'
import toast from 'react-hot-toast'
import { trackShareEvent } from 'web/lib/service/analytics'
import { copyToClipboard } from 'web/lib/util/copy'
import { Button } from '../buttons/button'
import { TweetButton } from '../buttons/tweet-button'
import { Row } from '../layout/row'
import { GradientContainer } from '../widgets/gradient-container'
import { AddBountyButton, CancelBountyButton } from './bountied-question'
import { useNativeInfo } from 'web/components/native-message-provider'
import { formatMoney } from 'common/util/format'
import { getUniqueBettorBonusAmount } from 'common/economy'
import { AddBoostButton } from './add-boost-button'
import { BoostAnalytics } from './boost-analytics'
import { Col } from '../layout/col'
import { useUser } from 'web/hooks/use-user'
import { LuShare } from 'react-icons/lu'

export function CreatorSharePanel(props: {
  contract: Contract
  onReplay?: () => void
}) {
  const { contract } = props
  return (
    <GradientContainer className="mt-4 flex w-full">
      <Col className="w-full gap-4">
        <Row className="flex-wrap items-center gap-2">
          {contract.outcomeType == 'BOUNTIED_QUESTION' && (
            <AddBountyButton contract={contract} />
          )}
          <AddBoostButton contract={contract} />
          <ShareLinkButton
            onReplay={props.onReplay}
            contract={contract}
            preferLink={true}
          />
          <TweetButton
            tweetText={
              'I created a question. ' +
              getShareUrl(contract, contract.creatorUsername)
            }
          />
          {contract.outcomeType == 'BOUNTIED_QUESTION' && (
            <CancelBountyButton contract={contract} />
          )}
        </Row>

        {(contract.mechanism === 'cpmm-1' || isMultiCpmm(contract)) && (
          <div className="text-ink-500 text-base">
            Earn{' '}
            {formatMoney(
              getUniqueBettorBonusAmount(
                contract.totalLiquidity,
                'answers' in contract ? contract.answers.length : 0
              )
            )}{' '}
            for each new trader.
          </div>
        )}

        <BoostAnalytics contract={contract} />
      </Col>
    </GradientContainer>
  )
}

export function NonCreatorSharePanel(props: {
  onReplay?: () => void
  contract: Contract
  children?: React.ReactNode
}) {
  const { contract, children } = props

  return (
    <Row className="my-4 flex-wrap items-center gap-2">
      {contract.outcomeType == 'BOUNTIED_QUESTION' && (
        <AddBountyButton contract={contract} />
      )}
      <AddBoostButton contract={contract} />
      {children}
      <ShareLinkButton onReplay={props.onReplay} contract={contract} />
      <TweetButton
        tweetText={getShareUrl(contract, contract.creatorUsername)}
        className="hidden sm:flex"
      />
    </Row>
  )
}

const ShareLinkButton = (props: {
  onReplay?: () => void
  contract: Contract
  preferLink?: boolean
  className?: string
}) => {
  const { contract, preferLink, className } = props
  const { isNative, isIOS } = useNativeInfo()
  const user = useUser()
  const url = getShareUrl(contract, user?.username)

  if (props.onReplay)
    return <MarketShareMenu contract={contract} onReplay={props.onReplay} />

  const onClick = () => {
    if (!url) return
    copyToClipboard(url)
    if (!isNative) toast.success('Link copied!')

    trackShareEvent('copy market link', url, { contractId: contract.id })
  }

  return (
    <Button
      color="gray-outline"
      size="sm"
      onClick={onClick}
      className={clsx('gap-1.5', className)}
    >
      {isIOS ? (
        <LuShare className={'h-4 w-4'} aria-hidden />
      ) : isNative ? (
        <ShareIcon className={'h-4 w-4'} aria-hidden />
      ) : (
        <LinkIcon className={'h-4 w-4'} aria-hidden />
      )}
      {preferLink ? (
        <span>Link</span>
      ) : (
        <>
          <span className="sm:hidden">Share</span>
          <span className="hidden sm:inline">Link</span>
        </>
      )}
    </Button>
  )
}
