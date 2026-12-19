import { DownloadIcon, ShareIcon } from '@heroicons/react/outline'
import { useContext, useEffect, useRef, useState } from 'react'

import { NativeContext } from 'web/components/native-message-provider'
import { postMessageToNative } from 'web/lib/native/post-message'
import { tradingStyle, WrappedStats } from 'common/wrapped'
import { Crane } from './crane'
import { sparkle } from './sky'
import { number } from './stories'

// A small allowlist for export. Never serialize the full page or its market links.
function highlights(s: WrappedStats) {
  const values: [string, number][] = [
    ['Trades', s.trades],
    ['Markets traded', s.markets],
    ['Markets created', s.created],
    ['Day streak', s.streak > 1 ? s.streak : 0],
    ['Comments', s.comments],
    ['Perp trades', s.perpTrades],
    ['Trading days', s.days],
    ['Yap posts', s.posts],
    ['Likes given', s.likesGiven],
    ['New follows', s.follows],
    ['Profitable markets', s.wins],
    ['League seasons', s.league?.seasons ?? 0],
    ['Bonuses', s.bonuses?.payments ?? 0],
  ]
  return values.filter(([, value]) => value > 0).slice(0, 4)
}

async function cardFile(svg: SVGSVGElement, year: number) {
  const image = new Image()
  const xml = new XMLSerializer().serializeToString(svg)
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = 1080
  canvas.height = 1350
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas unavailable')
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve)
  )
  if (!blob) throw new Error('No image data')
  return new File([blob], `manifold-wrapped-${year}.png`, { type: 'image/png' })
}

export function Finale({ s, username }: { s: WrappedStats; username: string }) {
  const isNative = useContext(NativeContext)?.isNative ?? false
  const { name, reason } = tradingStyle(s)
  const svg = useRef<SVGSVGElement>(null)
  // Prepare the PNG before the click. Some mobile browsers require the
  // native share call to run synchronously inside the tap handler.
  const [image, setImage] = useState<File | null>()
  useEffect(() => {
    if (isNative || !svg.current) return
    let active = true
    cardFile(svg.current, s.year).then(
      (file) => {
        if (active) setImage(file)
      },
      () => {
        if (active) setImage(null)
      }
    )
    return () => {
      active = false
    }
  }, [s, username, isNative])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const entries = highlights(s)
  const peers = [
    ...(s.ally
      ? [{ label: 'Biggest ally', username: s.ally.username, color: '#e0ff82' }]
      : []),
    ...(s.rival
      ? [
          {
            label: 'Biggest rival',
            username: s.rival.username,
            color: '#ff9ba8',
          },
        ]
      : []),
  ]
  const hasPeers = peers.length > 0
  const summary = [
    `My Manifold Wrapped ${s.year} · ${name}`,
    ...entries.map(([key, value]) => key + ' · ' + number(value)),
    ...peers.map((peer) => `${peer.label} · @${peer.username}`),
    'https://manifold.markets/wrapped',
  ].join('\n')

  const save = async (share: boolean) => {
    if (!svg.current || busy) return
    setBusy(true)
    setNotice('')
    try {
      if (isNative) {
        if (!postMessageToNative('share', { message: summary }))
          setNotice('Sharing unavailable. Please reopen the app.')
        return
      }
      if (share && !navigator.share) {
        await navigator.clipboard.writeText(summary)
        setNotice('Recap copied')
        return
      }
      const file = image ?? (await cardFile(svg.current, s.year))
      if (share) {
        await navigator.share(
          navigator.canShare?.({ files: [file] })
            ? { files: [file] }
            : { text: summary }
        )
      } else {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(file)
        link.download = file.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 30000)
      }
    } catch (e) {
      if (!(e instanceof Error && e.name === 'AbortError'))
        setNotice(
          share
            ? 'Sharing unavailable. Try saving the image.'
            : 'Couldn’t save the card. Please try again.'
        )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid w-full items-center gap-5 py-5 md:grid-cols-2 md:gap-[8%]">
      <div>
        <h1 className="text-[clamp(2.2rem,6.5vw,5.5rem)] font-bold leading-none tracking-[-.055em]">
          {name}
        </h1>
        <p className="my-4 text-lg text-white/80 md:my-7 md:text-2xl">
          {reason}
        </p>
        <div className="flex flex-wrap gap-3">
          {!isNative && (
            <button
              className="wrapped-action"
              onClick={() => save(false)}
              disabled={busy || image === undefined}
            >
              <DownloadIcon className="h-5 w-5" />
              Save card
            </button>
          )}
          <button
            className="flex items-center gap-2 rounded-full border border-white/40 px-5 py-3 font-bold hover:bg-white/10"
            onClick={() => save(true)}
            disabled={busy || (!isNative && image === undefined)}
          >
            <ShareIcon className="h-5 w-5" />
            {isNative ||
            (typeof navigator !== 'undefined' &&
              typeof navigator.share === 'function')
              ? 'Share'
              : 'Copy recap'}
          </button>
        </div>
        <p className="mt-2 min-h-[1.25rem] text-sm" role="status">
          {notice}
        </p>
      </div>
      <div className="mx-auto w-full max-w-[min(51vh,420px,74vw)] overflow-hidden rounded-2xl border border-white/30 shadow-2xl">
        <svg
          ref={svg}
          xmlns="http://www.w3.org/2000/svg"
          width="540"
          height="675"
          viewBox="0 0 540 675"
          style={{ width: '100%', height: 'auto' }}
          role="img"
          aria-label={summary}
        >
          <defs>
            <linearGradient id="cardSky" x1=".2" x2=".8" y2="1">
              <stop stopColor="#4e27b4" />
              <stop offset=".6" stopColor="#1a103f" />
              <stop offset="1" stopColor="#100b25" />
            </linearGradient>
            <linearGradient id="cardSun" x2="0" y2="1">
              <stop stopColor="#ffdb8e" />
              <stop offset="1" stopColor="#fd408a" />
            </linearGradient>
          </defs>
          <rect width="540" height="675" fill="url(#cardSky)" />
          <circle cx="389" cy="185" r="114" fill="url(#cardSun)" />
          <ellipse
            cx="389"
            cy="185"
            rx="222"
            ry="78"
            transform="rotate(-30 389 185)"
            fill="none"
            stroke="#ffbffd"
          />
          <g transform="translate(196 -5) scale(14.5)">
            <Crane id="cardWing" />
          </g>
          <path d={sparkle} transform="translate(210 171)" fill="#ffdf98" />
          <path
            d={sparkle}
            transform="translate(463 42) scale(.65)"
            fill="#fff"
          />
          <g fill="white" fontFamily="Arial, sans-serif" fontWeight="bold">
            <text x="36" y="55" fontSize="27" letterSpacing="-1">
              Manifold
            </text>
            <text
              x="36"
              y="100"
              fontSize="47"
              letterSpacing="-2"
              fill="#d0afff"
            >
              Wrapped
            </text>
            <text
              x="36"
              y="148"
              fontSize="46"
              letterSpacing="-2"
              fill="#e4ff80"
            >
              {s.year}
            </text>
            <text
              x="36"
              y="307"
              fontSize={Math.min(23, 590 / (username.length + 1))}
            >
              @{username}
            </text>
            <text
              x="33"
              y="369"
              fontSize={Math.min(58, 785 / name.length)}
              letterSpacing="-2"
              fill="#e4ff80"
            >
              {name}
            </text>
            {entries.map(([label, value], i) => (
              <g
                key={label}
                transform={`translate(${36 + 243 * (i % 2)} ${
                  hasPeers
                    ? 420 + 70 * Math.floor(i / 2)
                    : 438 + 101 * Math.floor(i / 2)
                })`}
              >
                <text
                  fontSize={Math.min(
                    hasPeers ? 38 : 46,
                    340 / number(value).length
                  )}
                >
                  {number(value)}
                </text>
                <text
                  y={hasPeers ? 23 : 30}
                  fontSize={hasPeers ? 18 : 20}
                  fill="#d0bffa"
                >
                  {label}
                </text>
              </g>
            ))}
            {peers.map(({ label, username, color }, i) => (
              <g
                key={label}
                transform={`translate(36 ${
                  peers.length === 1 ? 565 : 547 + 33 * i
                })`}
              >
                <text fontSize="21" fill={color}>
                  {label}
                </text>
                <text
                  x="468"
                  textAnchor="end"
                  fontSize={Math.min(23, 315 / (username.length + 1))}
                >
                  @{username}
                </text>
              </g>
            ))}
            <path d="M36 600H504" stroke="white" strokeOpacity=".35" />
            <text x="36" y="642" fontSize="20">
              manifold.markets/wrapped
            </text>
            <path
              d={sparkle}
              transform="translate(480 635) scale(.8)"
              fill="#e4ff80"
            />
          </g>
        </svg>
      </div>
    </div>
  )
}
