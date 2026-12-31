import clsx from 'clsx'
import type { GetServerSideProps } from 'next'
import Head from 'next/head'
import { useEffect, useRef, useState } from 'react'
import { canPreview } from 'web/components/new-discovery/preview-access'

type Mode = 'Home' | 'Browse' | 'Together'
type Props = { start: Mode }
export const getServerSideProps: GetServerSideProps<Props> = async ({
  query,
}) => {
  if (!canPreview()) return { notFound: true }
  return {
    props: {
      auth: null,
      start:
        query.mode === 'browse'
          ? 'Browse'
          : query.mode === 'together'
          ? 'Together'
          : 'Home',
    },
  }
}

export default function Compare({ start }: Props) {
  const [mode, setMode] = useState<Mode>(start)
  const [phone, setPhone] = useState(false)
  const [member, setMember] = useState(false)
  const base = '/lab/preview/browse?demo=' + (member ? 'member' : 'guest')
  const home = base + '&view=home'
  const paired = mode === 'Together'
  const panes = [
    {
      title: paired ? 'Home' : 'Current signed-out Browse',
      url: paired ? home : '/lab/preview/reference',
      note: paired ? '' : 'Public markets · layout only',
    },
    {
      title: mode === 'Home' ? 'New Home' : 'New Browse',
      url: mode === 'Home' ? home : base,
      note: 'Public markets · read only',
    },
  ]
  return (
    <main className="bg-canvas-50 text-ink-900 flex h-[100dvh] min-h-[420px] flex-col">
      <Head>
        <title>Compare Home and Browse · Manifold</title>
        <meta name="robots" content="noindex,nofollow" />
      </Head>
      <header className="bg-canvas-0 border-ink-200 flex flex-wrap items-center justify-between gap-2 border-b px-2 py-2 sm:px-4">
        <h1 className="text-base font-bold">Compare</h1>
        <div className="bg-canvas-50 flex shrink-0 items-center gap-1 rounded-xl p-1">
          {(['Home', 'Browse', 'Together'] as const).map((value) => (
            <button
              key={value}
              aria-pressed={value === mode}
              className={clsx(
                'h-8 rounded-lg px-2 text-sm font-semibold',
                mode === value
                  ? 'bg-primary-700 text-white dark:bg-indigo-600'
                  : 'text-ink-700'
              )}
              onClick={() => setMode(value)}
            >
              {value}
            </button>
          ))}
        </div>
        <div className="flex gap-4 text-xs font-medium">
          <label className="hidden items-center gap-1 md:flex">
            <input
              type="checkbox"
              checked={phone}
              onChange={() => setPhone(!phone)}
            />{' '}
            Phone width
          </label>
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={member}
              onChange={() => setMember(!member)}
            />{' '}
            Demo account
          </label>
        </div>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-auto p-1 sm:p-2 md:grid-cols-2">
        {panes.map(({ title, url, note }) => (
          <section
            key={url}
            className={clsx(
              'mx-auto flex min-h-[72dvh] w-full min-w-0 flex-col md:min-h-0',
              phone && 'md:max-w-[390px]'
            )}
          >
            <div className="text-ink-700 flex flex-wrap items-center justify-between gap-1 px-2 pb-1 text-xs">
              <a
                className="text-primary-700 py-1 font-semibold"
                href={url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {title} ↗
              </a>
              <span>{note}</span>
            </div>
            <PreviewFrame title={title} url={url} phone={phone} />
          </section>
        ))}
      </div>
    </main>
  )
}

// Two half-width iframes otherwise trigger the phone navigation even on
// desktop. Fit the site's grid to each pane, or show a phone at 1:1.
function PreviewFrame({
  title,
  url,
  phone,
}: {
  title: string
  url: string
  phone: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  useEffect(() => {
    const pane = ref.current
    if (!pane) return
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      setScale(
        !phone && window.innerWidth >= 1024 && width > 0
          ? Math.min(1, width / 1280)
          : 1
      )
    })
    observer.observe(pane)
    return () => observer.disconnect()
  }, [phone])
  return (
    <div
      ref={ref}
      className="bg-canvas-0 border-ink-200 relative min-h-0 flex-1 overflow-hidden rounded-xl border"
    >
      <iframe
        className="absolute inset-0 origin-top-left border-0"
        title={title}
        src={url}
        style={{
          width: 100 / scale + '%',
          height: 100 / scale + '%',
          transform: 'scale(' + scale + ')',
        }}
      />
    </div>
  )
}
