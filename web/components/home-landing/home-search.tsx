import { ArrowRightIcon, SearchIcon } from '@heroicons/react/outline'
import { useRouter } from 'next/router'

export function HomeSearch() {
  const router = useRouter()
  return (
    <form
      role="search"
      action="/browse"
      onSubmit={(event) => {
        event.preventDefault()
        const q = String(
          new FormData(event.currentTarget).get('q') ?? ''
        ).trim()
        void router.push({ pathname: '/browse', query: { q } })
      }}
      className="border-ink-200 bg-canvas-0 focus-within:border-primary-500 focus-within:ring-primary-500 flex min-w-0 items-center gap-3 rounded-xl border py-1 pl-4 pr-1 focus-within:ring-1 md:w-1/3 md:max-w-sm md:shrink-0"
    >
      <SearchIcon aria-hidden className="text-ink-500 h-5 w-5 shrink-0" />
      <input
        type="search"
        name="q"
        aria-label="Search markets"
        placeholder="Search markets"
        className="text-ink-1000 placeholder:text-ink-500 min-w-0 flex-1 border-none bg-transparent px-0 text-base focus:ring-0"
      />
      <button
        type="submit"
        aria-label="Search"
        className="bg-primary-600 text-canvas-0 hover:bg-primary-700 rounded-lg p-2.5"
      >
        <ArrowRightIcon aria-hidden className="h-5 w-5" />
      </button>
    </form>
  )
}
