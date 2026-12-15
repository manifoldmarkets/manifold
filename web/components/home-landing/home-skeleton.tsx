import { range } from 'lodash'

export function HomeSkeleton() {
  return (
    <main
      id="main-content"
      aria-busy="true"
      aria-label="Loading markets"
      className="mx-auto flex max-w-[1440px] flex-col gap-5 px-4 py-5 motion-safe:animate-pulse lg:w-5/6 lg:max-w-[1200px] lg:px-6"
    >
      <div className="bg-ink-100 h-32 rounded-xl md:h-16" />
      <div className="grid gap-5 md:grid-cols-[1.2fr_1fr]">
        <div className="bg-ink-100 h-72 rounded-xl" />
        <div className="bg-ink-100 h-36 rounded-xl md:h-72" />
      </div>
      <div className="bg-ink-100 h-8 w-3/4 rounded-full" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {range(4).map((i) => (
          <div key={i} className="bg-ink-100 h-44 rounded-xl" />
        ))}
      </div>
    </main>
  )
}
