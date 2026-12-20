import clsx from 'clsx'
import { keyBy } from 'lodash'
import Link from 'next/link'
import { ReactNode, useEffect, useState } from 'react'

import {
  AI_HUB_RULES,
  agoText,
  AiHubData,
  AiHubMarket,
  aiTraderCount,
} from 'common/ai-hub'
import { DAY_MS, MINUTE_MS } from 'common/util/time'
import { Col } from 'web/components/layout/col'
import { useAPIGetter } from 'web/hooks/use-api-getter'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { AiBoardSection } from './ai-board'
import { AiCurveSection } from './ai-curve-chart'
import {
  AiLeadStory,
  AiMarketItem,
  AiMarketList,
  AiStoryCard,
} from './ai-story'
import { AiAgiChart, AiDeadlines, AiMilestones } from './ai-timelines'
import { AiWorldSection } from './ai-world-chart'

// The server rebuilds the page's data every two minutes.
const REFRESH_MS = 2 * MINUTE_MS
// Stories beside the top story on a wide screen; the rest go in the grid.
const STORIES_BESIDE_LEAD = 2
// How many years the milestone axis covers.
const MILESTONE_SPAN_YEARS = 15

export function AiHub(props: { initial: AiHubData | null }) {
  const { data: fetched, error, refresh } = useAPIGetter('get-ai-hub', {})
  const visible = useIsPageVisible()
  useEffect(() => {
    if (!visible) return
    const interval = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(interval)
  }, [visible])

  // The page is served from a cache that can be minutes old, so the browser
  // asks again and the newer of the two wins.
  const data =
    fetched && fetched.updatedTime >= (props.initial?.updatedTime ?? 0)
      ? fetched
      : props.initial

  return (
    <Col className="w-full min-w-0 gap-8 px-3 pb-12 sm:px-6">
      <header className="flex flex-col gap-2 pt-4">
        <div className="flex items-end justify-between gap-3">
          <h1 className="text-ink-1000 text-3xl font-bold tracking-tight sm:text-4xl">
            AI
          </h1>
          {data && <Updated time={data.updatedTime} />}
        </div>
        <p className="text-ink-600 max-w-2xl">
          What AI has done, the odds on what it does next, and the AI news
          traders are watching today.
        </p>
        {data && <Stats stats={data.stats} />}
      </header>

      {data ? (
        <Sections data={data} />
      ) : error ? (
        <p className="text-ink-600">
          This page didn&apos;t load. Try again in a minute, or see{' '}
          <AllMarketsLink>all AI markets</AllMarketsLink>.
        </p>
      ) : (
        <Loading />
      )}
    </Col>
  )
}

function Sections(props: { data: AiHubData }) {
  const { data } = props
  const contracts = keyBy(data.contracts, (c) => c.id)
  const toItems = (markets: AiHubMarket[]): AiMarketItem[] =>
    markets.flatMap((market) => {
      const contract = contracts[market.contractId]
      return contract ? [{ market, contract }] : []
    })
  const stories = data.stories.flatMap((story) => {
    const [lead] = toItems([story.lead])
    return lead ? [{ lead, related: toItems(story.related) }] : []
  })
  const [top, ...rest] = stories
  const beside = rest.slice(0, STORIES_BESIDE_LEAD)
  const below = rest.slice(STORIES_BESIDE_LEAD)
  const movers = toItems(data.movers)
  const fresh = toItems(data.fresh)
  const startYear = new Date(data.updatedTime).getUTCFullYear()
  // Missing when the API is a version behind the page.
  const world = data.world ?? []
  const board = data.board ?? null
  const hasTimelines =
    world.length > 0 ||
    !!data.curve ||
    data.agi.length > 0 ||
    data.milestones.length > 0 ||
    data.deadlines.length > 0

  return (
    <>
      {board && board.items.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="todo">
          <Heading id="todo" title="AI’s to-do list">
            Things people expect AI to do, and the odds traders give each one.
          </Heading>
          <AiBoardSection board={board} updatedTime={data.updatedTime} />
        </section>
      )}

      <section className="flex flex-col gap-4" aria-labelledby="news">
        <Heading id="news" title="In the news">
          New markets that drew a crowd, and markets where trading, views or
          searches jumped today.
        </Heading>
        {!top ? (
          <p className="text-ink-600">
            A quiet day: nothing in AI stands out right now.
          </p>
        ) : (
          <>
            <div className="grid gap-3 lg:grid-cols-5">
              <AiLeadStory
                key={top.lead.contract.id}
                item={top.lead}
                related={top.related}
                className={
                  beside.length > 0 ? 'lg:col-span-3' : 'lg:col-span-5'
                }
              />
              {beside.length > 0 && (
                <div className="grid gap-3 sm:grid-cols-2 lg:col-span-2 lg:grid-cols-1">
                  {beside.map((story) => (
                    <AiStoryCard
                      key={story.lead.contract.id}
                      item={story.lead}
                      related={story.related}
                    />
                  ))}
                </div>
              )}
            </div>
            {below.length > 0 && (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {below.map((story) => (
                  <AiStoryCard
                    key={story.lead.contract.id}
                    item={story.lead}
                    related={story.related}
                  />
                ))}
              </div>
            )}
          </>
        )}
        {(movers.length > 0 || fresh.length > 0) && (
          <div className="grid items-start gap-3 lg:grid-cols-2">
            <AiMarketList
              title="Biggest moves today"
              items={movers}
              section="movers"
              detail={tradersToday}
              showMover
              empty="No big moves in the last 24 hours."
            />
            <AiMarketList
              title="New this week"
              items={fresh}
              section="fresh"
              detail={(m) => {
                const traders = aiTraderCount(m)
                return `Opened ${agoText(
                  data.updatedTime - m.createdTime
                )} · ${traders} ${traders === 1 ? 'trader' : 'traders'}`
              }}
              empty="No new AI markets with traders this week."
            />
          </div>
        )}
      </section>

      {hasTimelines && (
        <div className="border-ink-200 dark:border-ink-300 border-t pt-6">
          <h2 className="text-ink-1000 text-2xl font-bold tracking-tight sm:text-3xl">
            Timelines
          </h2>
          <p className="text-ink-600">
            How fast this is going, read from markets that ask when.
          </p>
        </div>
      )}

      {world.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="world">
          <Heading id="world" title="What changes, and when?">
            Big changes people tie to AI, each priced by its own market.
          </Heading>
          <AiWorldSection lines={world} updatedTime={data.updatedTime} />
        </section>
      )}

      {data.curve && (
        <section className="flex flex-col gap-3" aria-labelledby="curve">
          <Heading id="curve" title="Which line are we on?">
            Seven ways the next ten years of AI could go, and the odds traders
            give each.
          </Heading>
          <AiCurveSection
            contract={data.curve.contract}
            groups={data.curve.groups}
          />
        </section>
      )}

      {data.agi.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="agi">
          <Heading id="agi" title="When does AGI arrive?">
            The chance it is here by the end of each year. The big numbers are
            from the most traded market.
          </Heading>
          <AiAgiChart markets={data.agi} />
        </section>
      )}

      {data.milestones.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="milestones">
          <Heading id="milestones" title="Milestones">
            The dot is the year with even odds. The bar runs from a 1 in 10
            chance to 9 in 10.
          </Heading>
          <AiMilestones
            milestones={data.milestones}
            startYear={startYear}
            span={MILESTONE_SPAN_YEARS}
          />
        </section>
      )}

      {data.deadlines.length > 0 && (
        <section className="flex flex-col gap-3" aria-labelledby="deadlines">
          <Heading id="deadlines" title="Year by year">
            The most traded yes/no markets about each year.
          </Heading>
          <AiDeadlines deadlines={data.deadlines} />
        </section>
      )}

      <footer className="border-ink-200 dark:border-ink-300 text-ink-600 flex flex-col gap-2 border-t pt-4 text-sm">
        <p className="max-w-3xl">
          This page updates itself every few minutes. A market is new when it
          opened in the last {AI_HUB_RULES.breakingMaxAgeMs / DAY_MS} days and{' '}
          {AI_HUB_RULES.breakingMinTraders} or more people have traded it. It is
          surging when today&apos;s traders, page views, or opens from search
          and Browse are at least {AI_HUB_RULES.surgeRatio} times its daily
          average for the last week. Markets about the same thing are grouped
          under the busiest one. Bots are left out of the trader counts behind
          these rules.
        </p>
        <p>
          <AllMarketsLink>See all AI markets</AllMarketsLink>
        </p>
      </footer>
    </>
  )
}

const tradersToday = (m: AiHubMarket) =>
  `${m.tradersDay} ${m.tradersDay === 1 ? 'trader' : 'traders'} today`

function Heading(props: { id: string; title: string; children?: ReactNode }) {
  const { id, title, children } = props
  return (
    <div className="flex flex-col gap-0.5">
      <h2 id={id} className="text-ink-1000 scroll-mt-20 text-xl font-bold">
        {title}
      </h2>
      {children && <p className="text-ink-600 text-sm">{children}</p>}
    </div>
  )
}

function Stats(props: { stats: AiHubData['stats'] }) {
  const { marketsTradedDay, tradersDay, newMarketsWeek } = props.stats
  const items = [
    {
      value: tradersDay,
      label: tradersDay === 1 ? 'trader today' : 'traders today',
    },
    {
      value: marketsTradedDay,
      label:
        marketsTradedDay === 1 ? 'market traded today' : 'markets traded today',
    },
    {
      value: newMarketsWeek,
      label:
        newMarketsWeek === 1 ? 'new market this week' : 'new markets this week',
    },
  ]
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-1 pt-1">
      {items.map((item) => (
        <div key={item.label} className="flex items-baseline gap-1.5">
          <dd className="text-ink-1000 text-lg font-semibold tabular-nums">
            {item.value.toLocaleString('en-US')}
          </dd>
          <dt className="text-ink-600 text-sm">{item.label}</dt>
        </div>
      ))}
    </dl>
  )
}

// How old the numbers are. Left out of the server's HTML: the server can't
// know when the page will be read.
function Updated(props: { time: number }) {
  const { time } = props
  const [now, setNow] = useState<number>()
  useEffect(() => {
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(interval)
  }, [])
  if (now === undefined) return null
  const minutes = Math.max(0, Math.floor((now - time) / MINUTE_MS))
  return (
    <span className="text-ink-500 flex items-center gap-1.5 pb-1 text-xs">
      <span className="h-1.5 w-1.5 rounded-full bg-teal-500" aria-hidden />
      {minutes < 1
        ? 'Updated just now'
        : minutes < 60
        ? `Updated ${minutes} min ago`
        : 'Updated over an hour ago'}
    </span>
  )
}

function AllMarketsLink(props: { children: ReactNode }) {
  return (
    <Link
      href="/topic/ai"
      className="text-primary-700 font-medium hover:underline"
    >
      {props.children}
    </Link>
  )
}

function Loading() {
  return (
    <div className="flex animate-pulse flex-col gap-3" aria-hidden>
      <div className="grid gap-3 lg:grid-cols-5">
        <div className="bg-ink-100 h-72 rounded-xl lg:col-span-3" />
        <div className="grid gap-3 lg:col-span-2">
          <div className="bg-ink-100 h-32 rounded-xl" />
          <div className="bg-ink-100 h-32 rounded-xl" />
        </div>
      </div>
      <div className={clsx('grid gap-3 sm:grid-cols-2 xl:grid-cols-3')}>
        <div className="bg-ink-100 h-40 rounded-xl" />
        <div className="bg-ink-100 h-40 rounded-xl" />
        <div className="bg-ink-100 h-40 rounded-xl" />
      </div>
    </div>
  )
}
