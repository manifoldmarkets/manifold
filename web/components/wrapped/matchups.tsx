import Image from 'next/image'
import { useState } from 'react'

import type { WrappedPerson, WrappedStats } from 'common/wrapped'
import { useMarketLink } from 'web/components/usa-map/market-link'
import { sparkle } from './sky'

export function Matchups({
  ally,
  rival,
}: Pick<WrappedStats, 'ally' | 'rival'>) {
  return (
    <div className="mx-auto flex max-w-5xl flex-col justify-center gap-8 py-6 md:flex-row md:gap-16 md:py-10">
      {ally && <Matchup person={ally} label="Biggest ally" />}
      {rival && <Matchup person={rival} label="Biggest rival" />}
    </div>
  )
}

function Matchup({
  person,
  label,
}: {
  person: WrappedPerson
  label: 'Biggest ally' | 'Biggest rival'
}) {
  const ally = label === 'Biggest ally'
  const [failed, setFailed] = useState(false)
  const { linkProps } = useMarketLink()
  const markets = person.markets.toLocaleString('en-US')
  const won = person.wins.toLocaleString('en-US')
  const lost = (person.markets - person.wins).toLocaleString('en-US')
  const handle = (
    <a
      href={`/${person.username}`}
      {...linkProps}
      className="font-bold hover:underline"
    >
      @{person.username}
    </a>
  )
  return (
    <section
      className="flex min-w-0 max-w-md flex-1 items-center gap-5 md:flex-col md:gap-7 md:text-center"
      style={{ color: ally ? '#e0ff82' : '#ff9ba8' }}
    >
      <div className="relative grid aspect-square w-[22vw] max-w-[7rem] shrink-0 place-items-center md:w-[min(16vw,24vh)] md:max-w-[13rem]">
        <svg
          className="absolute inset-0 h-full w-full overflow-visible"
          fill="none"
          viewBox="0 0 128 128"
          aria-hidden
        >
          <circle
            cx="64"
            cy="64"
            r="59"
            stroke="currentColor"
            opacity=".55"
            strokeDasharray="1 4"
          />
          <ellipse
            cx="64"
            cy="64"
            rx="76"
            ry="22"
            transform={ally ? 'rotate(-32 64 64)' : 'rotate(32 64 64)'}
            stroke="currentColor"
          />
          <path
            d={sparkle}
            fill="currentColor"
            transform={
              ally
                ? 'translate(26 20) scale(.44)'
                : 'translate(102 20) scale(.44)'
            }
          />
        </svg>
        <div className="relative grid h-3/4 w-3/4 place-items-center overflow-hidden rounded-full border-2 border-current bg-[#2c1b61] text-3xl font-bold md:text-6xl">
          {person.avatarUrl && !failed ? (
            <Image
              unoptimized
              src={person.avatarUrl}
              alt=""
              fill
              className="object-cover"
              onError={() => setFailed(true)}
            />
          ) : (
            <span aria-hidden>{person.username[0]?.toUpperCase()}</span>
          )}
        </div>
      </div>
      <div className="min-w-0">
        <h2 className="text-[clamp(1.65rem,4.5vw,3.6rem)] font-bold leading-none tracking-[-.045em]">
          {label}
        </h2>
        <p className="mt-2 truncate text-sm font-semibold text-white/75 md:text-lg">
          {person.name}
        </p>
        <p className="mt-3 text-base leading-snug text-white [overflow-wrap:anywhere] md:mt-4 md:text-2xl">
          {ally ? (
            <>
              {handle} was on your side in <b>{markets}</b> markets. You won{' '}
              <b>{won}</b> of them together.
            </>
          ) : (
            <>
              You and {handle} took opposite sides in <b>{markets}</b> markets.
              You won <b>{won}</b>, they won <b>{lost}</b>.
            </>
          )}
        </p>
      </div>
    </section>
  )
}
