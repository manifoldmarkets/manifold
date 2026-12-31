import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { HIDE_FROM_NEW_USER_SLUGS } from 'common/envs/constants'
import {
  SearchCategory,
  SearchSection,
  SearchTabs,
} from '../browse-v2/search-results'
import { useSearchResults } from '../browse-v2/use-search-results'
import { Avatar } from '../widgets/avatar'
import { safeAvatar } from './browse-market'
import { host } from './market-actions'
import { ResultKind, searchPage, searchPageSize, Source } from './public-feed'

export function usePreviewSearch(input: string) {
  const [term, setTerm] = useState('')
  const [category, setCategory] = useState<SearchCategory>('all')
  const text = input.trim()
  useEffect(() => {
    if (!text) {
      setCategory('all')
      setTerm('')
      return
    }
    const timer = setTimeout(() => setTerm(text), 300)
    return () => clearTimeout(timer)
  }, [text])
  return {
    category,
    setCategory,
    term,
    pending: text !== term,
    searching: !!text,
    showMarkets: !text || category === 'all' || category === 'markets',
  }
}

const kinds = ['users', 'topics', 'posts'] as const
type ResultsProps = {
  source: Source
  hidden: string[]
  search: ReturnType<typeof usePreviewSearch>
}

export function BrowseSearch({ source, hidden, search }: ResultsProps) {
  const { category, setCategory, pending } = search
  return (
    <div className="flex min-w-0 flex-col gap-1 py-1">
      <h2 className="sr-only">Search results</h2>
      <SearchTabs category={category} onCategory={setCategory} />
      {pending ? (
        <p className="text-ink-600 py-1 text-sm" role="status">
          Searching…
        </p>
      ) : (
        kinds.map(
          (kind) =>
            (category === 'all' || category === kind) && (
              <Category
                key={kind}
                source={source}
                hidden={hidden}
                kind={kind}
                search={search}
              />
            )
        )
      )}
    </div>
  )
}

function Category({
  kind,
  search,
  hidden,
  source,
}: ResultsProps & { kind: ResultKind }) {
  const { term, category, setCategory } = search
  const state = useSearchResults(term, searchPageSize, (q, offset, signal) =>
    searchPage(source, kind, q, offset, signal)
  )
  const preview = category === 'all'
  const visible = state.items.filter(
    (hit) =>
      !hit.excluded &&
      hit.label &&
      (!hit.slug ||
        (!hidden.includes(hit.slug) &&
          !HIDE_FROM_NEW_USER_SLUGS.includes(hit.slug)))
  )
  const preferred = visible.filter((hit) => !hit.lowPriority)
  const chips = preview && kind !== 'posts'
  const hits = preview
    ? (preferred.length ? preferred : visible).slice(0, chips ? 4 : 2)
    : visible
  return (
    <SearchSection
      label={kind[0].toUpperCase() + kind.slice(1)}
      state={state}
      count={visible.length}
      preview={preview}
      previewSize={2}
      showAll={() => setCategory(kind)}
    >
      <div
        className={clsx(
          'flex min-w-0 gap-1',
          chips ? 'items-center' : 'flex-col'
        )}
      >
        {hits.map((hit, i) => (
          <a
            key={hit.id}
            href={host(source) + hit.path}
            target="_blank"
            rel="noopener noreferrer"
            title={hit.label}
            className={clsx(
              'hover:bg-primary-50 hover:text-primary-700 flex min-w-0 items-center gap-1.5 rounded-md text-left',
              chips
                ? 'bg-canvas-50 h-7 max-w-full px-2 text-xs sm:max-w-[12rem]'
                : preview
                ? 'h-7 text-sm'
                : 'gap-2 px-2 py-2 text-sm',
              chips && i >= 2 && 'hidden sm:flex'
            )}
          >
            {hit.username && (
              <Avatar
                username={hit.username}
                avatarUrl={safeAvatar(hit.avatar)}
                noLink
                size={preview ? '2xs' : 'xs'}
              />
            )}
            <span className="min-w-0">
              <span
                className={
                  preview
                    ? 'block truncate'
                    : 'line-clamp-2 font-medium [overflow-wrap:anywhere]'
                }
              >
                {hit.label}
              </span>
              {!preview && hit.detail && (
                <span className="text-ink-600 block truncate text-xs">
                  {hit.detail}
                </span>
              )}
            </span>
          </a>
        ))}
      </div>
    </SearchSection>
  )
}
