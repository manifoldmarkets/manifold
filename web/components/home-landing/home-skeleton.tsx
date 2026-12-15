import { range } from 'lodash'

import { Page } from 'web/components/layout/page'

export function HomeSkeleton() {
  return (
    <Page
      trackPageView={false}
      className="min-w-0 px-3 py-4 sm:px-5 lg:col-span-10 lg:px-6"
    >
      <div
        aria-busy="true"
        aria-label="Loading markets"
        className="flex flex-col gap-5 motion-safe:animate-pulse"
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
      </div>
    </Page>
  )
}
