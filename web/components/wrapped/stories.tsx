import { ExternalLinkIcon } from '@heroicons/react/outline'
import clsx from 'clsx'
import { ReactNode, useState } from 'react'

import { formatMoney } from 'common/util/format'
import { useMarketLink } from 'web/components/usa-map/market-link'
import { WrappedMarket, wrappedPeriodDays, WrappedStats } from 'common/wrapped'
import { contractPath } from 'common/contract'
import { Matchups } from './matchups'
import { sparkle } from './sky'

export const number = (n: number) => n.toLocaleString('en-US')
const percent = (ratio: number) =>
  ratio > 0 && ratio < 0.01
    ? '<1%'
    : ratio < 1 && ratio > 0.99
    ? '>99%'
    : Math.round(ratio * 100) + '%'

const mana = (n: number) =>
  Number.isFinite(n) ? formatMoney(n) : 'Unavailable'

const months = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]
const dayName = (day: string) =>
  new Date(day).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'long',
  })
const count = (n: number, singular: string, plural = singular + 's') =>
  number(n) + ' ' + (n === 1 ? singular : plural)

function Spread({
  title,
  children,
  figure,
}: {
  title: string
  children: ReactNode
  figure: ReactNode
}) {
  return (
    <div className="wrapped-stats grid w-full items-center gap-7 py-4 md:grid-cols-2 md:gap-[7%] md:py-8">
      <div className="min-w-0">
        <h1 className="text-[clamp(2.35rem,7vw,5.5rem)] font-bold leading-[.98] tracking-[-.044em] [overflow-wrap:anywhere] [text-wrap:balance]">
          {title}
        </h1>
        <div className="wrapped-copy mt-5 space-y-4 text-lg leading-snug text-white/80 md:mt-8 md:text-2xl">
          {children}
        </div>
      </div>
      <div className="min-w-0">{figure}</div>
    </div>
  )
}

function Market({ market }: { market: WrappedMarket }) {
  const { linkProps, newTab } = useMarketLink()
  return (
    <a
      href={contractPath(market)}
      {...linkProps}
      className="group flex items-start gap-3 border-l-2 border-current pl-4 font-semibold text-[var(--pop)] hover:underline"
    >
      <span className="line-clamp-4 break-words">{market.question}</span>
      {newTab && <ExternalLinkIcon className="mt-1 h-5 w-5 shrink-0" />}
    </a>
  )
}

function Orbit({
  value,
  label,
  medal,
}: {
  value: string
  label: string
  medal?: boolean
}) {
  return (
    <div className="wrapped-world relative mx-auto grid aspect-square w-full max-w-[min(76vw,58vh)] place-items-center text-center [container-type:inline-size]">
      <svg
        className="absolute inset-0 h-full w-full overflow-visible"
        fill="none"
        viewBox="0 0 400 400"
        aria-hidden
      >
        <defs>
          <linearGradient id="world" x1=".1" x2=".7" y2=".95">
            <stop stopColor="var(--pop)" stopOpacity=".55" />
            <stop offset=".35" stopColor="var(--bloom)" stopOpacity=".64" />
            <stop offset="1" stopColor="#0d0a25" />
          </linearGradient>
        </defs>
        {medal ? (
          <g className="wrapped-float">
            {Array.from({ length: 36 }, (_, i) => (
              <path
                key={i}
                d="M180 50 200 8 220 50Z"
                transform={`rotate(${i * 10} 200 200)`}
                fill="var(--pop)"
              />
            ))}
            <circle cx="200" cy="200" r="160" fill="var(--pop)" />
            <circle cx="200" cy="200" r="142" fill="#17102c" />
            <circle
              cx="200"
              cy="200"
              r="132"
              stroke="var(--pop)"
              strokeWidth="3"
              strokeDasharray="1 8"
            />
            <path
              d={sparkle}
              transform="translate(200 106)"
              fill="var(--pop)"
            />
            <path
              d={sparkle}
              transform="translate(200 294) scale(.65)"
              fill="var(--pop)"
            />
          </g>
        ) : (
          <>
            <ellipse
              cx="200"
              cy="200"
              rx="221"
              ry="92"
              transform="rotate(-32 200 200)"
              stroke="var(--pop)"
              strokeOpacity=".8"
            />
            <circle
              cx="200"
              cy="200"
              r="167"
              fill="url(#world)"
              stroke="var(--pop)"
              strokeOpacity=".6"
            />
            <circle
              cx="200"
              cy="200"
              r="180"
              stroke="white"
              strokeOpacity=".54"
              strokeDasharray="1 8"
            />
            <path d={sparkle} transform="translate(74 70)" fill="var(--pop)" />
            <path
              d={sparkle}
              transform="translate(327 322) scale(.7)"
              fill="#fff"
            />
            <path
              d={sparkle}
              transform="translate(347 301) scale(.3)"
              fill="var(--pop)"
            />
            <circle cx="89" cy="350" r="5" fill="var(--pop)" />
          </>
        )}
      </svg>
      <div className="relative w-full px-[7%]">
        <div
          className="font-bold leading-none tracking-[-.05em] text-[var(--pop)]"
          style={{
            fontSize: Math.min(32, (medal ? 91 : 115) / value.length) + 'cqw',
          }}
        >
          {value}
        </div>
        <div className="mx-auto mt-2 max-w-[80%] text-base font-semibold sm:text-xl">
          {label}
        </div>
      </div>
    </div>
  )
}

function Lines({ entries }: { entries: [string, number | string][] }) {
  return (
    <dl className="divide-y divide-white/20 border-y border-white/20">
      {entries.map(([label, value]) => (
        <div
          key={label}
          className="flex items-center justify-between gap-3 py-4 md:py-6"
        >
          <dt className="min-w-0 break-words text-lg font-semibold md:text-2xl">
            {label}
          </dt>
          <dd className="text-right text-[clamp(1.6rem,4vw,3.3rem)] font-bold leading-none tracking-[-.045em] text-[var(--pop)]">
            {typeof value === 'number' ? number(value) : value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function comparison(s: WrappedStats) {
  const { trades, previousTrades: prior, year } = s
  if (!prior)
    return `You made no qualifying trades in the same stretch of ${year - 1}.`
  if (prior === trades)
    return `You matched your trade count for the same period of ${year - 1}.`
  if (trades >= prior * 2)
    return `You made ${number(
      Math.round((trades / prior) * 10) / 10
    )}× as many trades as in the same period of ${year - 1} (${number(prior)}).`
  return `You made ${percent(Math.abs(trades - prior) / prior)} ${
    trades > prior ? 'more' : 'fewer'
  } trades than in the same period of ${year - 1} (${number(prior)}).`
}

function Calendar({ s }: { s: WrappedStats }) {
  const peak = Math.max(...s.months)
  const best = s.months.indexOf(peak)
  const [guess, setGuess] = useState<number>()
  const [selected, setSelected] = useState(best)
  const active = s.months.map((_, i) => i).filter((i) => s.months[i] > 0)
  if (
    guess === undefined &&
    active.length >= 3 &&
    s.months.lastIndexOf(peak) === best
  ) {
    const options = [...active]
      .sort((a, b) => s.months[b] - s.months[a])
      .slice(0, 3)
      .sort((a, b) => a - b)
    return (
      <Spread
        title="Remember your busiest month?"
        figure={
          <div className="space-y-3">
            {options.map((i, k) => (
              <button
                key={i}
                className="flex w-full items-center gap-5 rounded-full border border-white/30 bg-white/5 px-6 py-4 text-xl font-semibold transition-colors hover:bg-white/20 sm:text-2xl"
                onClick={() => setGuess(i)}
              >
                <span className="text-base text-[var(--pop)]">{'ABC'[k]}</span>
                {months[i]}
              </button>
            ))}
            <button
              onClick={() => setGuess(-1)}
              className="w-full p-3 text-white/75 hover:underline"
            >
              Reveal the answer
            </button>
          </div>
        }
      >
        Which month did you make the most trades? Take a guess.
      </Spread>
    )
  }

  return (
    <Spread
      title={`${guess === best ? 'You got it! ' : ''}${months[best]} ${
        s.months.lastIndexOf(peak) === best
          ? 'took the lead.'
          : 'tied for first.'
      }`}
      figure={
        <div>
          <div
            className="mb-5 text-center text-lg font-semibold"
            aria-live="polite"
          >
            {months[selected]} · {count(s.months[selected], 'trade')}
          </div>
          <div className="flex h-[clamp(9rem,29vh,20rem)] items-end">
            {s.months.map((n, i) => (
              <button
                key={i}
                onClick={() => setSelected(i)}
                aria-label={months[i] + ', ' + count(n, 'trade')}
                aria-pressed={i === selected}
                className="flex h-full min-w-0 flex-1 flex-col justify-end gap-3 px-[.7%] text-sm font-medium"
              >
                <span
                  style={{ height: (n / peak) * 85 + '%' }}
                  className={clsx(
                    'wrapped-bar min-h-[3px] w-full rounded-t-full',
                    i === selected
                      ? 'bg-[var(--pop)]'
                      : n
                      ? 'bg-white/60 hover:bg-white/80'
                      : 'bg-white/20'
                  )}
                />
                <span>{months[i][0]}</span>
              </button>
            ))}
          </div>
        </div>
      }
    >
      <p>
        {guess !== undefined &&
          guess >= 0 &&
          guess !== best &&
          `${months[guess]} had ${count(s.months[guess], 'trade')}. `}
        You made {count(peak, 'trade')} in {months[best]}.
      </p>
      {s.busiestDay && (
        <p>
          Your busiest day was {dayName(s.busiestDay.day)}, with{' '}
          {count(s.busiestDay.trades, 'trade')}.
        </p>
      )}
    </Spread>
  )
}

function FirstPicks({ picks }: { picks: NonNullable<WrappedStats['picks']> }) {
  const actual = picks.correct / picks.total
  return (
    <Spread
      title="Your first instinct."
      figure={
        <div className="space-y-6">
          {[
            {
              label: 'Your picks that won',
              value: actual,
              color: 'bg-[var(--pop)]',
            },
            {
              label: 'Average market odds',
              value: picks.expected,
              color: 'bg-white',
            },
          ].map(({ label, value, color }) => (
            <div key={label}>
              <div className="mb-2 flex items-baseline justify-between gap-4">
                <span className="text-lg font-medium">{label}</span>
                <strong className="text-3xl tracking-tight sm:text-5xl">
                  {percent(value)}
                </strong>
              </div>
              <div className="h-7 overflow-hidden rounded-full bg-white/[0.15]">
                <div
                  className={clsx('h-full rounded-full', color)}
                  style={{ width: value * 100 + '%' }}
                />
              </div>
            </div>
          ))}
        </div>
      }
    >
      <p>
        On{' '}
        <b className="text-[var(--pop)]">
          {number(picks.correct)} of {number(picks.total)}
        </b>{' '}
        binary markets, the first side you bought won.
      </p>
      <p>
        At the time of those orders, the market gave your picks a{' '}
        {percent(picks.expected)} chance on average.
      </p>
    </Spread>
  )
}

function Sides({ s }: { s: WrappedStats }) {
  const total = s.yes + s.no
  const yes = (s.yes / total) * 100
  return (
    <Spread
      title={
        s.yes === s.no
          ? 'A perfect split.'
          : s.yes > s.no
          ? 'You leaned YES.'
          : 'You leaned NO.'
      }
      figure={
        <div
          className="relative mx-auto grid aspect-square max-w-[min(66vw,49vh)] place-items-center rounded-full"
          style={{
            background: `conic-gradient(var(--pop) ${yes}%, #ff81bf 0)`,
          }}
        >
          <div className="absolute inset-[15%] flex flex-col items-center justify-center rounded-full bg-[#0f0c26]">
            <b className="text-5xl tracking-tighter text-[var(--pop)] sm:text-7xl">
              {percent(yes / 100)}
            </b>
            <b className="text-lg">YES</b>
          </div>
        </div>
      }
    >
      <p>
        <b className="text-[var(--pop)]">{number(s.yes)} YES</b> and{' '}
        <b className="text-[#ff81bf]">{number(s.no)} NO</b> buys.
      </p>
      <p>You backed the less likely side on {count(s.against, 'buy')}.</p>
    </Spread>
  )
}

export function stories(s: WrappedStats, currentBettingStreak = 0) {
  const chapters: { label: string; content: ReactNode }[] = []
  const add = (label: string, content: ReactNode) =>
    chapters.push({ label, content })
  if (s.trades) {
    add(
      'Trading floor',
      <Spread
        title={`${count(s.markets, 'question')}.`}
        figure={
          <Orbit
            value={number(s.trades)}
            label={s.trades === 1 ? 'trade' : 'trades'}
          />
        }
      >
        <p>
          {comparison(s)} Your buys and sells totaled {mana(s.volume)}.
        </p>
        <p>
          You traded on{' '}
          <b className="text-[var(--pop)]">
            {number(s.days)} of {count(wrappedPeriodDays(s.year, s.end), 'day')}
          </b>
          .
        </p>
        {currentBettingStreak > 1 && (
          <p>
            Your prediction streak is at{' '}
            <b className="text-[var(--pop)]">
              {count(currentBettingStreak, 'day')}
            </b>
            .
          </p>
        )}
      </Spread>
    )
    if (s.days > 1) add('Peak activity', <Calendar s={s} />)
    if (s.yes + s.no) add('Taking sides', <Sides s={s} />)
    if (s.favorite && (s.topics.length || s.favorite.trades > 1))
      add(
        'On repeat',
        <Spread
          title={
            s.favorite.trades > 1 ? 'You kept coming back.' : 'Your top topics.'
          }
          figure={
            s.topics.length ? (
              <>
                <p className="mb-4 text-white/75">Topics by markets traded</p>
                <Lines entries={s.topics.map((t) => [t.name, t.markets])} />
              </>
            ) : (
              <Orbit
                value={number(s.favorite.trades)}
                label="trades on one market"
              />
            )
          }
        >
          <p>{count(s.favorite.trades, 'trade')} on your most traded market</p>
          <Market market={s.favorite} />
        </Spread>
      )
  }
  if (s.picks && s.picks.total >= 3)
    add('You vs. the market', <FirstPicks picks={s.picks} />)
  if (s.ally || s.rival)
    add('Your matchups', <Matchups ally={s.ally} rival={s.rival} />)
  if (s.longshot)
    add(
      'Long shot',
      <Spread
        title="The odds said otherwise."
        figure={
          <Orbit value={percent(s.longshot.price)} label="your entry price" />
        }
      >
        <p>
          You bought {s.longshot.side} at {percent(s.longshot.price)}. The
          market resolved {s.longshot.side}, and you finished in profit.
        </p>
        <Market market={s.longshot} />
      </Spread>
    )
  if (s.best)
    add(
      'Biggest win',
      <Spread
        title="Your best result."
        figure={
          <Orbit
            value={'+' + mana(s.best.profit)}
            label="market profit"
            medal
          />
        }
      >
        <Market market={s.best} />
        {s.best.total > 1 && (
          <p>
            You ranked{' '}
            <b className="text-[var(--pop)]">
              #{number(s.best.rank)} of {number(s.best.total)}
            </b>{' '}
            by profit on this market.
          </p>
        )}
      </Spread>
    )
  if (
    s.wins + s.losses ||
    s.portfolioChange ||
    (s.portfolioChange === 0 && s.trades) ||
    s.perpTrades
  )
    add(
      'The ledger',
      <Spread
        title="How it all added up."
        figure={
          <Lines
            entries={[
              ...(s.portfolioChange !== null
                ? [
                    ['Portfolio profit', mana(s.portfolioChange)] as [
                      string,
                      string
                    ],
                  ]
                : []),
              ['Profitable markets', s.wins],
              ['Losing markets', s.losses],
              ...(s.perpTrades
                ? [['Perp trades', s.perpTrades] as [string, number]]
                : []),
            ]}
          />
        }
      >
        {!!(s.wins + s.losses) && (
          <p>
            {percent(s.wins / (s.wins + s.losses))} of your settled markets made
            money, excluding break-evens.
          </p>
        )}
        {s.worst && (
          <>
            <p>Biggest loss · {mana(s.worst.profit)}</p>
            <Market market={s.worst} />
          </>
        )}
        {s.portfolioChange !== null && (
          <p className="text-sm text-white/70">
            Portfolio profit includes open positions and excludes net deposits.
          </p>
        )}
      </Spread>
    )
  if (s.league && s.league.total > 1) {
    const l = s.league
    add(
      'Leagues',
      <Spread
        title={`Your best season was #${l.season}.`}
        figure={
          <Orbit
            value={'#' + number(l.rank)}
            label={`of ${count(l.total, 'player')}`}
          />
        }
      >
        <p>
          Your best score across {count(l.seasons, 'completed season')} was{' '}
          {mana(l.score)}.
        </p>
        <p>
          {l.atOrAbove / l.total <= 0.5
            ? `That put you in the top ${Math.ceil(
                (l.atOrAbove * 100) / l.total
              )}% across all divisions that season.`
            : 'That’s your rank across all divisions that season.'}
        </p>
      </Spread>
    )
  }
  if (s.created)
    add(
      'Market creator',
      <Spread
        title={`You created ${count(s.created, 'market')}.`}
        figure={
          <Orbit
            value={number(s.biggestCreation?.traders ?? s.created)}
            label={
              s.biggestCreation
                ? 'traders on your top market'
                : 'markets created'
            }
          />
        }
      >
        {s.biggestCreation && (
          <>
            <p>Your question that attracted the most traders</p>
            <Market market={s.biggestCreation} />
          </>
        )}
      </Spread>
    )
  if (s.bonuses) {
    const { total, payments, streak, creator, referral } = s.bonuses
    add(
      'Bonus mana',
      <Spread
        title={`You earned ${mana(total)} in bonuses.`}
        figure={
          <Lines
            entries={[
              ['Trading streaks', mana(streak)],
              ['Unique traders', mana(creator)],
              ['Referrals', mana(referral)],
            ]}
          />
        }
      >
        <p>
          That’s {count(payments, 'bonus payment')} on top of your trading
          results.
        </p>
      </Spread>
    )
  }
  if (s.comments + s.posts + s.likesGiven + s.follows)
    add(
      'Community',
      <Spread
        title="Beyond the bets."
        figure={
          <Lines
            entries={[
              ['Market comments', s.comments],
              ['Yap posts & replies', s.posts],
              ['Likes given', s.likesGiven],
              ['People you followed', s.follows],
            ]}
          />
        }
      >
        {s.likesReceived ? (
          <p>
            Your {s.year} market comments have earned{' '}
            <b className="text-[var(--pop)]">
              {count(s.likesReceived, 'like')}
            </b>{' '}
            so far.
          </p>
        ) : (
          <p>Your year in conversations, reactions and new connections.</p>
        )}
      </Spread>
    )
  return chapters
}
