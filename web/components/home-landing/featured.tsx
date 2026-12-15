import clsx from 'clsx'
import dayjs from 'dayjs'
import { useEffect, useRef, useState } from 'react'

import { HomeFeatured } from 'common/home/home-types'
import { useIsPageVisible } from 'web/hooks/use-page-visible'
import { FeaturedMarket } from './featured-market'
import { useTrackHome } from './home-tracking'

export function Featured({ markets }: { markets: HomeFeatured[] }) {
  const firstId = markets[0].contract.id
  const [index, setIndex] = useState(() =>
    markets.length > 1 && seenOnEarlierDay(firstId) ? 1 : 0
  )
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [touched, setTouched] = useState(false)
  const touchTimer = useRef<number>()
  const visible = useIsPageVisible()
  const trackHome = useTrackHome()
  const paused = !visible || hovered || focused || touched

  useEffect(() => {
    try {
      localStorage.setItem(
        SEEN_KEY,
        JSON.stringify({ id: firstId, day: dayjs().format('YYYY-MM-DD') })
      )
    } catch {
      // Rotation works without storage.
    }
    return () => window.clearTimeout(touchTimer.current)
  }, [firstId])

  const pauseForTouch = () => {
    setTouched(true)
    window.clearTimeout(touchTimer.current)
    touchTimer.current = window.setTimeout(() => setTouched(false), 12000)
  }

  function select(next: number, auto: boolean) {
    if (index === next || (auto && (paused || document.hidden))) return
    setIndex(next)
    trackHome('home featured rotate', {
      block: 'featured',
      rank: next + 1,
      contractId: markets[next].contract.id,
      auto,
    })
  }

  return (
    <section
      aria-labelledby="home-featured"
      className="flex min-w-0 flex-col gap-3"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') setHovered(true)
      }}
      onPointerLeave={() => setHovered(false)}
      onFocus={(event) => setFocused(event.target.matches(':focus-visible'))}
      onBlur={() => setFocused(false)}
      onTouchStart={pauseForTouch}
      onTouchEnd={pauseForTouch}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="home-featured" className="text-xl font-semibold">
          Featured
        </h2>
        {markets.length > 1 && (
          <div className="flex gap-1">
            {markets.map(({ contract }, i) => (
              <button
                type="button"
                key={contract.id}
                aria-label={`Show featured market ${i + 1}: ${
                  contract.question
                }`}
                aria-pressed={i === index}
                onClick={() => select(i, false)}
                className="focus-visible:ring-primary-500 w-9 rounded px-0.5 py-3 focus-visible:ring-2"
              >
                <span
                  className={clsx(
                    'block h-1 overflow-hidden rounded-full',
                    index === i ? 'bg-primary-200' : 'bg-ink-200'
                  )}
                >
                  {i === index && (
                    // Let the progress animation be the clock. A pause keeps
                    // its place, and reduced motion never starts an animation.
                    <span
                      className="bg-primary-600 motion-safe:animate-progress block h-full rounded-full"
                      style={{
                        animationDuration: '8s',
                        animationPlayState: paused ? 'paused' : 'running',
                      }}
                      onAnimationEnd={() =>
                        select((index + 1) % markets.length, true)
                      }
                    />
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      <FeaturedMarket
        key={markets[index].contract.id}
        market={markets[index]}
        rank={index + 1}
      />
    </section>
  )
}

const SEEN_KEY = 'home-featured-first'

function seenOnEarlierDay(id: string) {
  try {
    const seen: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? 'null')
    return (
      !!seen &&
      typeof seen === 'object' &&
      'id' in seen &&
      seen.id === id &&
      'day' in seen &&
      typeof seen.day === 'string' &&
      seen.day < dayjs().format('YYYY-MM-DD')
    )
  } catch {
    return false
  }
}
