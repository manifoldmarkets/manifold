import { useQuery } from '@tanstack/react-query'
import type { Contract } from 'common/contract'
import { useEffect, useState } from 'react'
import { shortenedFromNow } from 'web/lib/util/shortenedFromNow'
import { DEFAULT_FILTERS } from '../browse-v2/lens-bar'
import { RailList } from '../browse-v2/market-shelves'
import { marketUrl } from './market-actions'
import {
  marketParams,
  publicMarket,
  readPublic,
  showMarket,
  Source,
} from './public-feed'

type Props = { source: Source; topic: string; hidden: string[]; now: number }
export function BrowseRail(props: Props) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)')
    const update = () => setVisible(desktop.matches)
    update()
    desktop.addEventListener('change', update)
    return () => desktop.removeEventListener('change', update)
  }, [])
  return visible ? (
    <>
      <Shelf {...props} lens="close-date" />
      <Shelf {...props} lens="new" />
    </>
  ) : null
}

// Use the site's shelves and selection rules with the same anonymous
// reader as the feed. Avoid live discovery hooks and their assignments.
function Shelf({
  source,
  topic,
  hidden,
  now,
  lens,
}: Props & { lens: 'close-date' | 'new' }) {
  const closing = lens === 'close-date'
  const request = {
    topic,
    lens,
    term: '',
    filters: DEFAULT_FILTERS,
    favorites: [],
  }
  const params = { ...marketParams(request), limit: closing ? 100 : 5 }
  const { data, isError, refetch } = useQuery({
    queryKey: ['browse-rail', source, params],
    queryFn: async ({ signal }) => {
      const markets = (await readPublic(
        source,
        'search-markets-full',
        params,
        signal
      )) as Contract[]
      return markets.filter(publicMarket)
    },
  })
  const visible = data
    ?.filter(
      (m) =>
        showMarket(m, request, now) &&
        !m.groupSlugs?.some((slug) => hidden.includes(slug)) &&
        (!closing || (m.uniqueBettorCount >= 5 && !!m.closeTime))
    )
    .slice(0, closing ? 6 : 5)
  const title = closing ? 'Closing soon' : 'Just created'
  if (isError)
    return (
      <button
        onClick={() => refetch()}
        className="text-primary-700 py-3 text-sm"
      >
        Retry {title.toLowerCase()}
      </button>
    )
  return (
    <RailList
      id={'preview-' + lens}
      section={title}
      title={title}
      contracts={visible}
      marketHref={(c) => marketUrl(c, source)}
      emptyMessage={
        closing ? 'No upcoming closures in these topics.' : undefined
      }
      detail={(c) =>
        closing && c.closeTime
          ? shortenedFromNow(c.closeTime) + ' left'
          : shortenedFromNow(c.createdTime) + ' ago'
      }
    />
  )
}
