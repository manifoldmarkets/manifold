import Head from 'next/head'
import { useState, useEffect } from 'react'
import { wrappedYear, WrappedStats } from 'common/wrapped'
import { useUser } from 'web/hooks/use-user'
import { api } from 'web/lib/api/api'
import { firebaseLogin } from 'web/lib/firebase/users'
import { Wrapped } from 'web/components/wrapped/wrapped'

export default function WrappedPage() {
  const user = useUser()
  // The static page can outlive a year boundary.
  const [year, setYear] = useState<number>()
  useEffect(() => setYear(wrappedYear()), [])
  return (
    <>
      <Head>
        <title>{year ? `Manifold Wrapped ${year}` : 'Manifold Wrapped'}</title>
        <meta
          name="description"
          content="Your year in predictions on Manifold."
        />
      </Head>
      {year ? (
        <Edition
          key={`${user?.id}-${year}`}
          year={year}
          setYear={setYear}
          username={user === null ? null : user?.username}
        />
      ) : (
        <div className="min-h-screen bg-[#0d0a21]" />
      )}
    </>
  )
}

// Remount on account or year changes so old results cannot flash on screen.
function Edition({
  year,
  setYear,
  username,
}: {
  year: number
  setYear: (year: number) => void
  username: string | undefined | null
}) {
  const [data, setData] = useState<WrappedStats | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!username) return
    let active = true
    api('get-wrapped', { year }).then(
      (response) => {
        if (active) setData(response)
      },
      () => {
        if (active) setData(null)
      }
    )
    return () => {
      active = false
    }
  }, [year, username, attempt])
  return (
    <Wrapped
      {...{ year, setYear, username, data }}
      login={() => firebaseLogin()}
      retry={() => {
        setData(undefined)
        setAttempt((a) => a + 1)
      }}
    />
  )
}
