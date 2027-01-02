import { FilmIcon, LinkIcon, ShareIcon } from '@heroicons/react/outline'
import type { Contract } from 'common/contract'
import { getShareUrl } from 'common/util/share'
import toast from 'react-hot-toast'
import { buttonClass } from 'web/components/buttons/button'
import { useNativeInfo } from 'web/components/native-message-provider'
import DropdownMenu from 'web/components/widgets/dropdown-menu'
import { useUser } from 'web/hooks/use-user'
import { trackShareEvent } from 'web/lib/service/analytics'
import { copyToClipboard } from 'web/lib/util/copy'

export function MarketShareMenu(props: {
  contract: Contract
  onReplay: () => void
  compact?: boolean
}) {
  const { contract, onReplay, compact } = props
  const user = useUser()
  const { isNative } = useNativeInfo()
  const url = getShareUrl(contract, user?.username)
  return (
    <DropdownMenu
      closeOnClick
      menuWidth="w-48"
      anchor={{ to: 'bottom end', gap: 6, padding: 10 }}
      menuItemsClass="!z-[60]"
      buttonClass={
        compact
          ? buttonClass('xs', 'gray-white')
          : 'border border-ink-300 hover:bg-canvas-100 text-sm rounded-md gap-1.5 px-3 py-2 font-medium'
      }
      buttonContent={
        <>
          <ShareIcon aria-hidden className={compact ? 'h-5 w-5' : 'h-4 w-4'} />
          <span className={compact ? 'sr-only' : undefined}>Share</span>
        </>
      }
      items={[
        {
          name: isNative ? 'Share link' : 'Copy link',
          icon: <LinkIcon className="h-5 w-5" />,
          onClick: () => {
            copyToClipboard(url)
            if (!isNative) toast.success('Link copied!')
            trackShareEvent('copy market link', url, {
              contractId: contract.id,
            })
          },
        },
        {
          name: 'Create replay',
          icon: <FilmIcon className="h-5 w-5" />,
          onClick: onReplay,
        },
      ]}
    />
  )
}
