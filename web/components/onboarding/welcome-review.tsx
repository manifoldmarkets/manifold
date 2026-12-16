import { useRouter } from 'next/router'
import { LuChevronLeft, LuChevronRight } from 'react-icons/lu'

const versions = [
  'Original copy',
  'Inline totals',
  'Two live counters',
  'Trade total first',
  'Today on Manifold',
  'Seven-day chart',
  'Market creators',
  'Trades per day',
  'All time and today',
  'Compact totals',
]
export const welcomeNumber = (input: string | string[] | undefined) =>
  typeof input === 'string' && /^(?:[1-9]|10)$/.test(input) ? Number(input) : 3

export function WelcomeReview({ variant }: { variant: number }) {
  const router = useRouter()
  const select = (n: number) => {
    const next = ((n - 1 + versions.length) % versions.length) + 1
    void router.replace(
      {
        pathname: router.pathname,
        query: { ...router.query, welcome: String(next) },
      },
      undefined,
      { shallow: true, scroll: false }
    )
  }
  return (
    <div
      role="group"
      aria-label="Review welcome versions"
      className="bg-canvas-50 border-ink-200 flex shrink-0 items-center justify-between gap-1 rounded-xl border"
    >
      <button
        type="button"
        aria-label="Previous welcome version"
        className="text-primary-700 hover:bg-primary-500/10 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg"
        onClick={() => select(variant - 1)}
      >
        <LuChevronLeft aria-hidden className="h-5 w-5" />
      </button>
      <select
        aria-label="Welcome version"
        className="text-ink-800 h-11 min-w-0 flex-1 cursor-pointer border-none bg-transparent py-1 pl-1 pr-6 text-center text-sm font-semibold"
        value={variant}
        onChange={(e) => select(Number(e.target.value))}
      >
        {versions.map((title, i) => (
          <option
            className="bg-canvas-0 text-ink-900"
            key={title}
            value={i + 1}
          >
            {String(i + 1).padStart(2, '0')} · {title}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label="Next welcome version"
        className="text-primary-700 hover:bg-primary-500/10 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg"
        onClick={() => select(variant + 1)}
      >
        <LuChevronRight aria-hidden className="h-5 w-5" />
      </button>
    </div>
  )
}
