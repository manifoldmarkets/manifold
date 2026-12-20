import { CheckIcon } from '@heroicons/react/solid'
import {
  matchesTemplate,
  type ReplayTemplate,
  type ReplaySettings,
} from './templates'
import { palette } from './themes'

// Small illustrations, not fabricated market quotes. The player is the
// live preview, so browsing templates never loads six copies of the tape.
function Illustration({
  item,
  board,
}: {
  item: ReplayTemplate
  board: boolean
}) {
  const { accent, yes, no, rule, slate, ink, paper, series } = palette(
    item.settings.theme
  )
  const id = item.id
  const dots = (x: number, y: number, color: string) => (
    <g fill={color}>
      {Array.from({ length: 18 }, (_, i) => (
        <circle
          key={i}
          cx={x + (i % 6) * 8 + (Math.floor(i / 6) % 2) * 4}
          cy={y + Math.floor(i / 6) * 7}
          r={3.1}
          opacity={i % 5 === 0 ? 0.48 : 0.85}
        />
      ))}
    </g>
  )
  const line = (d: string, color = accent, width = 3) => (
    <path
      d={d}
      fill="none"
      stroke={color}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  )
  const dot = (cx: number, cy: number, color = accent) => (
    <circle
      cx={cx}
      cy={cy}
      r="4.7"
      fill={color}
      stroke={paper}
      strokeWidth="1.7"
    />
  )
  const rise =
    'M23 61 L36 54 L44 56 L57 42 L64 46 L70 39 L78 44 L85 42 L93 49 L108 40 L117 43 L129 37 L139 20 L147 28 L159 24 L167 29 L184 16'
  const grid = (
    <path
      d="M21 20H189 M21 43H189 M21 66H189"
      stroke={rule}
      fill="none"
      strokeDasharray="3 4"
    />
  )
  if (board && id === 'quick')
    return (
      <>
        <path d="M25 42H185" stroke={rule} />
        {line(
          'M25 33 L43 30 L57 16 L72 21 L87 18 L103 32 L118 31 L131 13 L143 19 L166 17 L185 10',
          accent
        )}
        {line(
          'M25 50 L43 54 L57 68 L72 63 L87 66 L103 52 L118 53 L131 71 L143 65 L166 67 L185 74',
          yes
        )}
        {dot(185, 10, accent)}
        {dot(185, 74, yes)}
      </>
    )
  if (board && id === 'story')
    return (
      <g>
        {[110, 80, 53].map((w, i) => (
          <g
            key={w}
            transform={'translate(26 ' + (16 + i * 23) + ')'}
            fill={series[i]}
          >
            <circle cx={7} cy={5} r={6} />
            <rect x={24} width={w} height={10} rx={5} opacity=".85" />
            {Array.from({ length: 4 - i }, (_, j) => (
              <circle
                key={j}
                cx={w + 33 + j * 6}
                cy={5}
                r={4.4}
                stroke={paper}
              />
            ))}
          </g>
        ))}
      </g>
    )
  switch (id) {
    case 'story':
      return (
        <>
          {line(
            'M24 36 L36 30 L42 34 L53 22 L62 30 L73 24 L85 33 L92 28 L102 31 L118 16 L128 23 L135 21 L148 31 L160 26 L170 28 L183 18'
          )}
          {dot(183, 18)}
          {dots(43, 49, yes)}
          {dots(123, 49, no)}
          <path d="M105 44V69" stroke={rule} strokeWidth="1.5" />
        </>
      )
    case 'quick':
      return (
        <>
          {grid}
          <path d={rise + ' V70 H23Z'} fill={accent} opacity=".12" />
          {line(rise)}
          {dot(184, 16)}
        </>
      )
    case 'trader':
      return (
        <>
          <circle cx={48} cy={42} r={25} fill={accent} opacity=".17" />
          <circle
            cx={48}
            cy={42}
            r={25}
            stroke={accent}
            fill="none"
            strokeWidth={2}
          />
          <circle cx={48} cy={36} r={7.5} fill={accent} />
          <path
            d="M34 54 Q36 45 48 45 Q60 45 62 54 Q48 67 34 54"
            fill={accent}
          />
          <path d="M85 44H188" stroke={slate} strokeDasharray="3 4" />
          {line('M87 44 L99 56 L106 51 L118 61 L127 44', no)}
          {line('M127 44 L133 33 L141 39 L153 24 L162 32 L182 18', yes)}
          {dot(182, 18, yes)}
        </>
      )
    case 'log':
      return (
        <>
          {[yes, no, yes].map((color, i) => (
            <g
              key={i}
              transform={'translate(28 ' + (14 + i * 22) + ')'}
              opacity={i === 0 ? 1 : 1 - i * 0.22}
            >
              <circle cx={8} cy={6} r={7} fill={i === 1 ? slate : accent} />
              <rect
                x="24"
                y="3"
                width={[50, 64, 43][i]}
                height="6"
                rx="3"
                fill={ink}
                opacity=".72"
              />
              <rect x="100" y="2" width="16" height="8" rx="3" fill={color} />
              <rect
                x={i === 0 ? 124 : 134}
                y="2"
                width={i === 0 ? 26 : 16}
                height="8"
                rx="3"
                fill={color}
              />
            </g>
          ))}
        </>
      )
    case 'turns':
      return (
        <>
          {grid}
          <path
            d="M77 13V70 M124 13V70 M163 13V70"
            stroke={slate}
            strokeDasharray="3 4"
          />
          {line(
            'M22 54 L38 48 L46 52 L58 42 L64 45 L77 17 L88 35 L98 32 L111 47 L124 62 L135 55 L145 57 L163 19 L177 25 L187 21'
          )}
          {dot(77, 17, yes)}
          {dot(124, 62, no)}
          {dot(163, 19, yes)}
        </>
      )
    case 'crowd':
      return (
        <>
          {grid}
          {line(
            'M22 29 Q49 23 68 38 T104 48 T151 61 Q173 69 185 56',
            series[3]
          )}
          {line('M22 59 Q45 62 64 51 T98 31 T139 33 T185 16')}
          {dot(185, 16)}
          {dot(185, 56, series[3])}
        </>
      )
    case 'match':
      return (
        <>
          <path d="M43 41H167" stroke={accent} strokeDasharray="4 5" />
          {[42, 105, 168].map((x, i) => (
            <g key={x} transform={'translate(' + x + ' 41)'}>
              <circle
                r={i === 1 ? 20 : 13}
                stroke={i === 1 ? accent : slate}
                fill={paper}
                strokeWidth={2}
              />
              <path
                d="M0 -8 L8 -2 L5 7 H-5 L-8 -2Z"
                fill={i === 1 ? accent : slate}
              />
              {i === 1 && (
                <path
                  d="M0 -8V-20 M8 -2L19 -6 M5 7L11 16 M-5 7L-11 16 M-8 -2L-19 -6"
                  stroke={accent}
                  strokeWidth="2"
                />
              )}
            </g>
          ))}
        </>
      )
  }
}

export function TemplatePicker({
  choices,
  board,
  settings,
  singleAnswer,
  choose,
}: {
  choices: ReplayTemplate[]
  board: boolean
  settings: ReplaySettings
  singleAnswer: boolean
  choose: (item: ReplayTemplate) => void
}) {
  const current = choices.find((item) =>
    matchesTemplate(settings, item, singleAnswer)
  )
  return (
    <div role="group" aria-label="Replay templates" className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="font-semibold">Templates</span>
        {!current && (
          <span className="text-ink-600 text-xs">Custom settings</span>
        )}
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-4 md:gap-4">
        {choices.map((item) => {
          const selected = item === current
          const colors = palette(item.settings.theme)
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={selected}
              aria-label={item.name}
              onClick={() => choose(item)}
              className="group min-w-0 rounded-xl text-left focus-visible:outline-offset-4"
            >
              <span
                style={{ backgroundColor: colors.paper }}
                className={
                  'mb-1.5 flex aspect-[2.5/1] w-full items-center justify-center overflow-hidden rounded-xl border transition-colors motion-reduce:transition-none md:aspect-[2.25/1] md:max-h-[clamp(3.5rem,calc(30dvh-9.5rem),6.25rem)] ' +
                  (selected
                    ? 'border-primary-600 ring-primary-600 ring-1'
                    : 'border-ink-200 group-hover:border-primary-500')
                }
              >
                <svg aria-hidden className="h-full w-full" viewBox="0 0 210 84">
                  <Illustration item={item} board={board} />
                </svg>
              </span>
              <span
                className={
                  'flex items-center gap-1 text-[13px] font-semibold min-[370px]:text-sm ' +
                  (selected ? 'text-primary-600' : 'text-ink-1000')
                }
              >
                {item.name}
                {selected && (
                  <CheckIcon
                    className="h-4 w-4 shrink-0 stroke-current"
                    aria-hidden
                  />
                )}
              </span>
              <span className="text-ink-600 block text-xs">{item.summary}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
