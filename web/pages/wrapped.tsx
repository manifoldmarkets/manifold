import { useEffect, useRef, useState } from 'react'

import { wrappedYear, WrappedStats } from 'common/wrapped'
import { SEO } from 'web/components/SEO'
import { Wrapped } from 'web/components/wrapped/wrapped'
import { useIsAuthorized, useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'

export default function WrappedPage() {
  const user = useUser()
  // During an account switch, Firebase can send the new account's token while
  // the previous profile is still in context. Wait until auth settles.
  const authorized = useIsAuthorized()
  const signedIn = authorized ? user : undefined
  const [year, setYear] = useState<number>()
  useEffect(() => setYear(wrappedYear()), [])
  return (
    <>
      <SEO
        title={year ? `Manifold Wrapped ${year}` : 'Manifold Wrapped'}
        description="Relive your year in predictions, from your busiest trading day to the long shots you called."
        url="/wrapped"
        image="https://manifold.markets/wrapped-cover.png"
        imageAlt="Manifold Wrapped"
        imageSize={{ width: 1200, height: 630 }}
      />
      {year ? (
        <AccountRecap
          key={signedIn?.id}
          year={year}
          setYear={setYear}
          username={user === null ? null : signedIn?.username}
          currentBettingStreak={signedIn?.currentBettingStreak}
        />
      ) : (
        <div className="min-h-screen bg-[#0d0a21]" />
      )}
    </>
  )
}

const pollSeconds = [3, 5, 8, 13, 21, 30]

// Account changes discard all cached years. Switching years keeps both the
// cache and the focused year picker, but aborts any abandoned fetch or poll.
function AccountRecap({
  year,
  setYear,
  username,
  currentBettingStreak,
}: {
  year: number
  setYear: (year: number) => void
  username: string | undefined | null
  currentBettingStreak?: number
}) {
  const [cache, setCache] = useState<Partial<Record<number, WrappedStats>>>({})
  const failures = useRef(new Map<number, number>())
  const [error, setError] = useState<{ year: number; retryable: boolean }>()
  const [attempt, setAttempt] = useState(0)
  const cached = cache[year]
  useEffect(() => {
    setError(undefined)
    if (!username || cached) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    let poll = 0
    const load = async () => {
      try {
        const result = await api('get-wrapped', { year }, { signal })
        if (signal.aborted) return
        if ('status' in result) {
          const delay = pollSeconds[Math.min(poll++, pollSeconds.length - 1)]
          timer = setTimeout(load, delay * 1000)
          return
        }
        failures.current.delete(year)
        setCache((previous) => ({ ...previous, [year]: result }))
      } catch {
        if (signal.aborted) return
        const count = failures.current.get(year) ?? 0
        failures.current.set(year, count + 1)
        setError({ year, retryable: false })
        timer = setTimeout(
          () => setError({ year, retryable: true }),
          Math.min(300, 5 * 2 ** count) * 1000
        )
      }
    }
    load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [year, username, cached, attempt])
  return (
    <Wrapped
      {...{ year, setYear, username, currentBettingStreak }}
      data={error?.year === year ? null : cached}
      login={() => firebaseLogin()}
      retryDisabled={error?.year === year && !error.retryable}
      retry={() => setAttempt((a) => a + 1)}
    />
  )
}
